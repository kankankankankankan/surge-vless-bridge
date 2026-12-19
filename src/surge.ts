/**
 * [INPUT]: 按协议筛选的订阅、原生参数映射、单端点 AnyTLS 设置与 Surge CLI。
 * [OUTPUT]: 提供 External 和原生多协议同步、优选候选名单、策略组编辑、备份与检查。
 * [POS]: 桥接核心；engines 分发运行方式，Mihomo 复用档案编辑能力。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { execFile } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { Resolver, lookup } from 'node:dns/promises';
import { mkdir, readFile, readdir, rename, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { isIP } from 'node:net';
import { basename, join, resolve } from 'node:path';
import { connect as connectTls } from 'node:tls';
import { promisify } from 'node:util';

import { getVlessSubscriptionNodes } from './parse';
import { applyAnyTlsSniOverride } from './native/anytls-sni';
import { nativeXhttpParameters } from './native/xhttp';
import { nativePolicyParameters } from './native/parameters';
import { compatibleNativeTlsParameters, nativeVlessTlsParameters, normalizeCertificateFingerprint, validateTlsName } from './native/tls';
import { SubscriptionError } from './utils/subscription-error';
import { pruneSubscriptionCache, readSubscriptionCache, writeSubscriptionCache } from './utils/subscription-cache';
import { acceptsSubscriptionProtocol, filterSubscriptionNodes, subscriptionCacheCoversProtocols, subscriptionOptionsForUrl, subscriptionProtocolCounts } from './utils/subscription-options';
import { withBridgeOperation, withDirectoryLock } from './utils/operation-lock';
import type { AddressResolverConfig, CliConfig, PolicyGroupTargetMode } from './types/cli-config';
import type { SingBoxVlessOutbound } from './types/sing-box-vless-outbound';
import { parseTemplate } from './utils/parse-template';
import { pathExists, readJsonFile, readTextFile, writeBinaryFile, writeTextFile } from './utils/fs';
import { parseVlessNode } from './utils/parse-vless-node';
import { stopManagedSingBoxProcesses } from './utils/managed-processes';
import { parseHttpApiSettings, reloadSurgeProfile } from './utils/surge-reload';
import { planStablePorts, stableNodeIdentity, stableNodeVariant, stablePortFile, type PortEntry, type PortIdentity } from './utils/stable-ports';
import { findSurgeCli, supportsSurge613Tls, validateSurgeProfile } from './utils/surge-cli';
import { buildNativeProxyLine, parseNativeProxy, quoteSurgeValue, type NativeProxyNode } from './native/proxy';
import { directSource, managedProxyBlock, qualityExclusions, qualityPolicy, qualitySourceId, readQualityPolicies, readQualityState,
  writeQualityManifest, writeQualityState, type QualityPolicy, type QualitySources } from './node-quality';
import { guardQualityGroups, type QualityGroup } from './node-quality-groups';

const POLICY_REGEX_FILTER = /^((?!Remain|Expired|官网|如需|套餐|去除|剩余|距离|Reset|重置|流量).)+$/;
const MANAGED_CONFIG_PATTERN = /^sing-box\[\d+\]\.json$/;
const MANIFEST_FILE_NAME = 'manifest.json';
const SING_BOX_CHECK_CONCURRENCY = 8;
const SING_BOX_CHECK_TIMEOUT_MS = 15_000;
const DOH_RECORD_TYPES = {
  A: 1,
  AAAA: 28,
} as const;

type GeneratedNode = {
  nodeName: string;
  port: number;
  configPath: string;
  server: string;
};

type StagedGeneratedNode = GeneratedNode & {
  stagedConfigPath: string;
  index: number;
};

type ManagedConfigManifest = {
  version: 1;
  files: string[];
};

type SingBoxConfig = {
  outbounds?: Array<{
    tag?: string;
    server?: string;
  }>;
};

const execFileAsync = promisify(execFile);

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Bounded so a large subscription does not spawn one sing-box process per node at once.
const mapWithConcurrency = async <T, R>(items: T[], limit: number, run: (item: T) => Promise<R>) => {
  const results: R[] = new Array(items.length);
  let cursor = 0;

  const worker = async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await run(items[index]!);
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
};

const isSurgeFakeIp = (address: string) => {
  if (isIP(address) !== 4) {
    return false;
  }

  const [first, second] = address.split('.').map((part) => Number(part));
  return first === 198 && (second === 18 || second === 19);
};

// A/AAAA records arrive in an unstable order. IPv4 comes first so the written addresses remain
// deterministic and usable on IPv4-only networks.
const uniqueRealAddresses = (addresses: string[], resolverConfig: AddressResolverConfig) =>
  [
    ...new Set(
      addresses.filter((address) => isIP(address) && (!resolverConfig.filterSurgeFakeIp || !isSurgeFakeIp(address))),
    ),
  ].sort((left, right) => Number(isIP(right) === 4) - Number(isIP(left) === 4));

const resolveWithSystem = async (server: string) => {
  const records = await lookup(server, { all: true });
  return records.map((record) => record.address);
};

const resolveWithDnsServers = async (server: string, dnsServers: string[]) => {
  const resolver = new Resolver();
  if (dnsServers.length > 0) {
    resolver.setServers(dnsServers);
  }

  const settled = await Promise.allSettled([resolver.resolve4(server), resolver.resolve6(server)]);
  return settled.flatMap((result) => (result.status === 'fulfilled' ? result.value : []));
};

const encodeDnsName = (name: string) => {
  const labels = name.replace(/\.$/, '').split('.');
  const parts = labels.map((label) => {
    const bytes = Buffer.from(label, 'ascii');
    if (bytes.length === 0 || bytes.length > 63) throw new Error(`Invalid DNS label in ${name}.`);
    return Buffer.concat([Buffer.from([bytes.length]), bytes]);
  });
  return Buffer.concat([...parts, Buffer.from([0])]);
};

const buildDnsQuery = (name: string, recordType: keyof typeof DOH_RECORD_TYPES) => {
  const id = randomInt(0, 0x10000);
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id, 0);
  header.writeUInt16BE(0x0100, 2);
  header.writeUInt16BE(1, 4);
  const question = Buffer.alloc(4);
  question.writeUInt16BE(DOH_RECORD_TYPES[recordType], 0);
  question.writeUInt16BE(1, 2);
  return { id, packet: Buffer.concat([header, encodeDnsName(name), question]) };
};

const skipDnsName = (packet: Buffer, start: number) => {
  let offset = start;
  while (offset < packet.length) {
    const length = packet[offset]!;
    if ((length & 0xc0) === 0xc0) return offset + 2;
    if (length === 0) return offset + 1;
    offset += length + 1;
  }
  throw new Error('Truncated DNS name.');
};

const parseDnsAddresses = (
  packet: Buffer,
  expectedId: number,
  recordType: keyof typeof DOH_RECORD_TYPES,
) => {
  if (packet.length < 12 || packet.readUInt16BE(0) !== expectedId) throw new Error('Invalid DNS response.');
  const flags = packet.readUInt16BE(2);
  if ((flags & 0x8000) === 0 || (flags & 0x000f) !== 0) return [];
  const questionCount = packet.readUInt16BE(4);
  const answerCount = packet.readUInt16BE(6);
  let offset = 12;
  for (let index = 0; index < questionCount; index += 1) {
    offset = skipDnsName(packet, offset) + 4;
    if (offset > packet.length) throw new Error('Truncated DNS question.');
  }

  const expectedType = DOH_RECORD_TYPES[recordType];
  const addresses: string[] = [];
  for (let index = 0; index < answerCount; index += 1) {
    offset = skipDnsName(packet, offset);
    if (offset + 10 > packet.length) throw new Error('Truncated DNS answer.');
    const type = packet.readUInt16BE(offset);
    const dataLength = packet.readUInt16BE(offset + 8);
    const dataOffset = offset + 10;
    const end = dataOffset + dataLength;
    if (end > packet.length) throw new Error('Truncated DNS record data.');
    if (type === expectedType && type === 1 && dataLength === 4) {
      addresses.push([...packet.subarray(dataOffset, end)].join('.'));
    }
    if (type === expectedType && type === 28 && dataLength === 16) {
      addresses.push(
        Array.from({ length: 8 }, (_, part) => packet.readUInt16BE(dataOffset + part * 2).toString(16)).join(':'),
      );
    }
    offset = end;
  }
  return addresses;
};

const queryDohJsonAddresses = async (
  server: string,
  recordType: keyof typeof DOH_RECORD_TYPES,
  dohEndpoint: string,
) => {
  const url = new URL(dohEndpoint);
  url.searchParams.set('name', server);
  url.searchParams.set('type', recordType);
  const response = await fetch(url, { headers: { accept: 'application/dns-json' } });
  if (!response.ok) return [];
  const payload = (await response.json()) as { Answer?: Array<{ type?: number; data?: string }> };
  if (!Array.isArray(payload.Answer)) return [];
  const answerType = DOH_RECORD_TYPES[recordType];
  return payload.Answer
    .filter((answer) => answer.type === answerType && typeof answer.data === 'string')
    .map((answer) => answer.data as string);
};

const queryDohAddresses = async (server: string, recordType: keyof typeof DOH_RECORD_TYPES, dohEndpoint: string) => {
  const { id, packet } = buildDnsQuery(server, recordType);
  try {
    const response = await fetch(dohEndpoint, {
      method: 'POST',
      headers: { accept: 'application/dns-message', 'content-type': 'application/dns-message' },
      body: packet,
    });
    if (response.ok) {
      return parseDnsAddresses(Buffer.from(await response.arrayBuffer()), id, recordType);
    }
  } catch {
    // Some older DoH endpoints only implement the JSON query form.
  }
  return queryDohJsonAddresses(server, recordType, dohEndpoint);
};

const resolveWithDoh = async (server: string, dohEndpoint: string) => {
  const settled = await Promise.allSettled([
    queryDohAddresses(server, 'A', dohEndpoint),
    queryDohAddresses(server, 'AAAA', dohEndpoint),
  ]);
  return settled.flatMap((result) => (result.status === 'fulfilled' ? result.value : []));
};

const queryDotAddresses = async (
  server: string,
  recordType: keyof typeof DOH_RECORD_TYPES,
  dotEndpoint: string,
) => {
  const endpoint = new URL(dotEndpoint);
  const host = endpoint.hostname.replace(/^\[(.*)]$/, '$1');
  const port = endpoint.port ? Number(endpoint.port) : 853;
  const { id, packet } = buildDnsQuery(server, recordType);

  return new Promise<string[]>((resolvePromise, reject) => {
    let response = Buffer.alloc(0);
    let complete = false;
    const finish = (error?: Error, addresses?: string[]) => {
      if (complete) return;
      complete = true;
      socket.destroy();
      if (error) reject(error);
      else resolvePromise(addresses ?? []);
    };
    const socket = connectTls({
      host,
      port,
      ...(isIP(host) ? {} : { servername: host }),
    });
    socket.setTimeout(8_000);
    socket.once('secureConnect', () => {
      const framed = Buffer.alloc(packet.length + 2);
      framed.writeUInt16BE(packet.length, 0);
      packet.copy(framed, 2);
      socket.write(framed);
    });
    socket.on('data', (chunk) => {
      response = Buffer.concat([response, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      if (response.length < 2) return;
      const messageLength = response.readUInt16BE(0);
      if (response.length < messageLength + 2) return;
      try {
        finish(undefined, parseDnsAddresses(response.subarray(2, messageLength + 2), id, recordType));
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
    socket.once('timeout', () => finish(new Error('DoT query timed out.')));
    socket.once('error', (error) => finish(error));
    socket.once('end', () => {
      if (!complete) finish(new Error('DoT server closed the connection before responding.'));
    });
  });
};

const resolveWithDot = async (server: string, dotEndpoint: string) => {
  const settled = await Promise.allSettled([
    queryDotAddresses(server, 'A', dotEndpoint),
    queryDotAddresses(server, 'AAAA', dotEndpoint),
  ]);
  return settled.flatMap((result) => (result.status === 'fulfilled' ? result.value : []));
};

export const sanitizePolicyName = (tag: string, index: number) => {
  const candidate = POLICY_REGEX_FILTER.test(tag) ? tag : `node${index + 1}`;
  const sanitized = candidate
    .replace(/[,\n\r=]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return sanitized || `node${index + 1}`;
};

type ResolverAttempt = {
  label: string;
  run: () => Promise<string[]>;
};

export const ensureUniquePolicyName = (nodeName: string, seenNames: Map<string, number>) => {
  const previousCount = seenNames.get(nodeName) ?? 0;
  seenNames.set(nodeName, previousCount + 1);

  if (previousCount === 0) {
    return nodeName;
  }

  return `${nodeName} ${previousCount + 1}`;
};

// `subscriptionUrl` and `subscriptionUrls` are merged rather than one shadowing the other: a user
// adding a second provider usually keeps the legacy single-URL field, and dropping it silently would
// remove every node of their original subscription. The legacy field stays first so existing node
// order, and therefore the assigned local ports, do not shift.
export const getSubscriptionUrls = (config: CliConfig) => {
  const urls = [config.subscriptionUrl, ...(config.subscriptionUrls ?? [])];

  return [
    ...new Set(
      urls.filter((url): url is string => typeof url === 'string' && url.trim() !== '').map((url) => url.trim()),
    ),
  ];
};

export const getConfiguredVlessNodes = (config: CliConfig) =>
  (config.vlessNodes ?? [])
    .filter((node): node is string => typeof node === 'string' && node.trim() !== '')
    .map((node) => node.trim());

export const collectVlessNodes = (config: CliConfig, sources?: QualitySources) => withDirectoryLock(join(config.outputDir, '.subscription-operation.lock'), async () => {
  const subscriptionUrls = getSubscriptionUrls(config);
  if (config.runtimeMode !== 'surge-native' && getConfiguredVlessNodes(config).some(link => !/^vless:\/\//i.test(link))) {
    throw new Error('直接节点包含当前外部内核模式尚未支持的协议，请切回 Surge 原生或移除这些直接节点。');
  }
  const failures: string[] = [];
  await pruneSubscriptionCache(config, subscriptionUrls);
  const describeSubscription = (index: number) => `Subscription ${index + 1} of ${subscriptionUrls.length}`;
  const vlessNodesBySubscription = await Promise.all(
    subscriptionUrls.map(async (subscriptionUrl, index) => {
      const savedOptions = subscriptionOptionsForUrl(config, subscriptionUrl);
      const options = config.runtimeMode === 'surge-native' ? savedOptions : { ...savedOptions, protocols: undefined };
      if (!options.enabled) return [];
      const previous = await readSubscriptionCache(config, subscriptionUrl);
      const checkedAt = new Date().toISOString();
      const skippedReasons: string[] = [];
      const notices: string[] = [];
      const protocolCounts: Record<string, number> = Object.create(null);
      const protocolExcludedCount = (counts: Record<string, number>) => Object.entries(counts)
        .filter(([type]) => !acceptsSubscriptionProtocol(type, options.protocols)).reduce((sum, [, count]) => sum + count, 0);
      let nodes: string[];
      try {
        nodes = await getVlessSubscriptionNodes({
          subscriptionUrl,
          requestHeaders: config.requestHeaders,
          proxyUrl: config.subscriptionProxyUrl,
          parseOptions: { native: config.runtimeMode === 'surge-native', skipUnsupported: options.skipUnsupported, protocols: options.protocols,
            onProtocol: type => { protocolCounts[type] = (protocolCounts[type] ?? 0) + 1; },
            onSkipped: reason => skippedReasons.push(reason), onNotice: message => notices.push(message) },
        });
        nodes.forEach((node, nodeIndex) => {
          if (config.runtimeMode === 'surge-native' && !/^vless:\/\//i.test(node)) parseNativeProxy(node, nodeIndex);
          else parseVlessNode(node, nodeIndex);
        });
      } catch (error) {
        const detail = error instanceof SubscriptionError ? error.message : '订阅读取失败。';
        failures[index] = `订阅 ${index + 1}：${detail}`;
        // A partial snapshot cannot satisfy a later strict import request.
        const usableCache = Boolean(previous?.lastSuccessAt && (options.skipUnsupported || !previous.skippedCount)
          && subscriptionCacheCoversProtocols(previous.protocols, options, config.runtimeMode));
        const cached = usableCache ? previous!.nodes : [];
        const selected = filterSubscriptionNodes(cached, options);
        await writeSubscriptionCache(config, subscriptionUrl, {
          version: 1, nodes: previous?.nodes ?? [], count: selected.length, checkedAt,
          lastSuccessAt: previous?.lastSuccessAt,
          sourceCount: previous?.sourceCount ?? cached.length,
          filteredCount: filterSubscriptionNodes(cached, { ...options, include: '', exclude: '' }).length - selected.length,
          skippedCount: previous?.skippedCount,
          skippedReasons: previous?.skippedReasons,
          notices: previous?.notices,
          protocols: previous?.protocols,
          protocolCounts: previous?.protocolCounts,
          protocolFilteredCount: protocolExcludedCount(previous?.protocolCounts ?? subscriptionProtocolCounts(cached)),
          state: usableCache ? 'cached' : 'failed', detail,
        });
        console.warn(`${describeSubscription(index)}: ${detail}${usableCache
          ? ` 使用 ${previous!.lastSuccessAt} 的缓存（${selected.length} 个节点）。`
          : ' 无可用缓存，已跳过。'}`);
        return selected;
      }
      const selected = filterSubscriptionNodes(nodes, options);
      // A valid empty document replaces the old snapshot; only failures use cached nodes.
      await writeSubscriptionCache(config, subscriptionUrl, {
        version: 1, nodes, count: selected.length, checkedAt, lastSuccessAt: checkedAt, state: 'fresh',
        sourceCount: nodes.length + skippedReasons.length,
        filteredCount: nodes.length - selected.length,
        skippedCount: skippedReasons.length,
        skippedReasons,
        notices,
        protocols: options.protocols,
        protocolCounts,
        protocolFilteredCount: protocolExcludedCount(protocolCounts),
      });
      if (skippedReasons.length) console.warn(`${describeSubscription(index)}: 已跳过 ${skippedReasons.length} 个不兼容节点。\n${skippedReasons.join('\n')}`);
      if (notices.length) console.warn(`${describeSubscription(index)}: 兼容提示\n${notices.join('\n')}`);
      if (nodes.length === 0) {
        failures[index] = options.protocols !== undefined
          ? `订阅 ${index + 1}：所选协议没有可导入节点，请检查协议选择。`
          : `订阅 ${index + 1}：已识别订阅，但没有${config.runtimeMode === 'surge-native' ? '可转换为 Surge 原生的' : ' VLESS '}节点。`;
        console.warn(`${describeSubscription(index)} returned no VLESS nodes.`);
      }
      if (nodes.length && !selected.length) failures[index] = `订阅 ${index + 1}：筛选后没有匹配节点。`;
      return selected;
    }),
  );

  const direct = getConfiguredVlessNodes(config);
  if (sources) {
    const mark = (links: string[], source: string) => {
      for (const link of links) {
        const key = link.trim();
        const entries = sources.get(key) ?? new Set<string>();
        entries.add(source);
        sources.set(key, entries);
      }
    };
    vlessNodesBySubscription.forEach((links, index) => mark(links, qualitySourceId(subscriptionUrls[index]!)));
    mark(direct, directSource);
  }
  const nodes = [...new Set([...vlessNodesBySubscription.flat(), ...direct].map(node => node.trim()))].filter(Boolean);
  if (nodes.length === 0) {
    throw new Error([config.runtimeMode === 'surge-native'
      ? '没有可转换为 Surge 原生的节点，已保留现有 Surge 配置。'
      : 'No VLESS nodes from any configured source; refusing to update the Surge profile.', ...failures.filter(Boolean)].join('\n'));
  }
  return nodes;
});

const resolveAddresses = async (server: string, resolverConfig: AddressResolverConfig) => {
  if (resolverConfig.strategy === 'off') {
    return [];
  }

  if (isIP(server)) {
    return uniqueRealAddresses([server], resolverConfig);
  }

  const encrypted: ResolverAttempt = resolverConfig.strategy === 'dot'
    ? {
        label: 'dot',
        run: () => resolveWithDot(server, resolverConfig.dohEndpoint),
      }
    : {
        label: 'doh',
        run: () => resolveWithDoh(server, resolverConfig.dohEndpoint),
      };
  const dns: ResolverAttempt = {
    label: 'dns',
    run: () => resolveWithDnsServers(server, resolverConfig.dnsServers),
  };
  const system: ResolverAttempt = {
    label: 'system',
    run: () => resolveWithSystem(server),
  };

  // Surge's enhanced mode answers system DNS with fake IPs (198.18.0.0/15), which would pin an
  // unusable address into the external proxy line. Every strategy therefore falls back to the
  // resolvers that bypass the system resolver before giving up.
  const chain: ResolverAttempt[] =
    resolverConfig.strategy === 'dns'
      ? [dns, encrypted, system]
      : resolverConfig.strategy === 'system'
        ? [system, encrypted, dns]
        : [encrypted, dns, system];

  let sawFakeIp = false;

  for (const attempt of chain) {
    let addresses: string[];
    try {
      addresses = await attempt.run();
    } catch (error) {
      console.error(`Failed to resolve ${server} via ${attempt.label}:`, error);
      continue;
    }

    const usable = uniqueRealAddresses(addresses, resolverConfig);
    if (usable.length > 0) {
      if (sawFakeIp) {
        console.warn(`Resolved ${server} via ${attempt.label} after discarding Surge fake IP results.`);
      }

      return usable;
    }

    if (resolverConfig.filterSurgeFakeIp && addresses.some(isSurgeFakeIp)) {
      sawFakeIp = true;
      console.warn(
        `Discarded Surge fake IP result for ${server} from ${attempt.label}; trying the next resolver.`,
      );
    }
  }

  console.error(`Failed to resolve a usable address for ${server}; the external proxy entry will omit addresses=.`);
  return [];
};

const buildExternalProxyLine = async ({
  nodeName,
  port,
  configPath,
  server,
  singBoxBinary,
  addressResolver,
  udpRelay,
  udpTestEnabled,
  udpTestTarget,
}: GeneratedNode & {
  singBoxBinary: string;
  addressResolver: AddressResolverConfig;
  udpRelay: boolean;
  udpTestEnabled: boolean;
  udpTestTarget: string;
}) => {
  const addresses = await resolveAddresses(server, addressResolver);
  const addressArg = addresses.map((address) => `, addresses=${address}`).join('');
  const udpRelayArg = udpRelay ? ', udp-relay=true' : '';
  if (udpRelay && udpTestEnabled) {
    const [hostname, address, extra] = udpTestTarget.split('@');
    if (!hostname || /\s/.test(hostname) || !address || extra || isIP(address) !== 4) {
      throw new Error(`Invalid UDP test target: ${udpTestTarget}. Expected hostname@IPv4.`);
    }
  }
  const udpTestArg = udpRelay && udpTestEnabled ? `, test-udp=${udpTestTarget}` : '';
  return `${nodeName} = external, exec=${singBoxBinary}, args=run, args=-c, args=${configPath}, local-port=${port}${addressArg}${udpRelayArg}${udpTestArg}`;
};

export const ensureRequiredConfig = (config: CliConfig) => {
  if (getSubscriptionUrls(config).length === 0 && getConfiguredVlessNodes(config).length === 0) {
    throw new Error(
      'Missing subscriptionUrl/subscriptionUrls/vlessNodes. Run `surge-vless-bridge init` and fill the config, or pass --subscription-url.',
    );
  }

  if (!config.surgeConfigPath) {
    throw new Error(
      'Missing surgeConfigPath. Run `surge-vless-bridge init` and fill the config, or pass --surge-config.',
    );
  }
};

// Checked before anything is generated: a wrong sing-box path produces nodes Surge can never start,
// and the failure is far easier to understand here than as a Surge popup.
const ensureRuntimePaths = async (config: CliConfig) => {
  if (!config.surgeConfigPath || !(await pathExists(config.surgeConfigPath))) {
    throw new Error(`Surge profile not found: ${config.surgeConfigPath || 'missing'}`);
  }

  if (!config.singBoxBinary || !(await pathExists(config.singBoxBinary))) {
    throw new Error(`sing-box binary not found: ${config.singBoxBinary || 'missing'}`);
  }
};

const ensureSurgeNativePaths = async (config: CliConfig) => {
  if (!config.surgeConfigPath || !(await pathExists(config.surgeConfigPath))) {
    throw new Error(`Surge profile not found: ${config.surgeConfigPath || 'missing'}`);
  }
};

export const ensureWritableDirs = async (config: CliConfig) => {
  await mkdir(config.outputDir, { recursive: true, mode: 0o700 });
  await mkdir(config.backupDir, { recursive: true, mode: 0o700 });
};

// `sing-box check` validates structure only: it rejects malformed JSON, unknown outbound types and
// out-of-range values, but accepts an outbound with missing or nonsensical fields. It is a guard
// against this tool generating structurally broken configs, not a connectivity test.
const validateSingBoxConfig = async (singBoxBinary: string, configPath: string) => {
  try {
    await execFileAsync(singBoxBinary, ['check', '-c', configPath], {
      maxBuffer: 1024 * 1024,
      timeout: SING_BOX_CHECK_TIMEOUT_MS,
    });
  } catch (error) {
    const stderr = error && typeof error === 'object' && 'stderr' in error ? String(error.stderr).trim() : String(error);
    throw new Error(`sing-box rejected ${basename(configPath)}${stderr ? `: ${stderr}` : ''}`);
  }
};

// The manifest records exactly which files the last sync produced. Without it `rebuild` globs the
// output directory and resurrects nodes that have since been removed from the subscription.
const readManagedConfigEntries = async (outputDir: string) => {
  const manifestPath = join(outputDir, MANIFEST_FILE_NAME);
  if (await pathExists(manifestPath)) {
    const manifest = await readJsonFile<ManagedConfigManifest>(manifestPath);
    if (
      manifest.version !== 1 ||
      !Array.isArray(manifest.files) ||
      manifest.files.some((entry) => !MANAGED_CONFIG_PATTERN.test(entry))
    ) {
      throw new Error(`Invalid managed config manifest: ${manifestPath}`);
    }

    return [...new Set(manifest.files)].sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));
  }

  // No manifest yet: fall back to globbing so an install that predates the manifest still rebuilds.
  return (await readdir(outputDir))
    .filter((entry) => MANAGED_CONFIG_PATTERN.test(entry))
    .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));
};

const promoteGeneratedConfigs = async (config: CliConfig, generated: StagedGeneratedNode[]) => {
  for (const entry of generated) {
    await rename(entry.stagedConfigPath, entry.configPath);
  }

  const manifest: ManagedConfigManifest = {
    version: 1,
    files: generated.map((entry) => basename(entry.configPath)),
  };
  await writeTextFile(join(config.outputDir, MANIFEST_FILE_NAME), `${JSON.stringify(manifest, null, 2)}\n`);
};

const removeStaleConfigs = async (outputDir: string, generated: GeneratedNode[]) => {
  const expected = new Set(generated.map((entry) => basename(entry.configPath)));
  const staleFiles = (await readdir(outputDir)).filter(
    (entry) => MANAGED_CONFIG_PATTERN.test(entry) && !expected.has(entry),
  );

  await Promise.all(staleFiles.map((entry) => rm(join(outputDir, entry), { force: true })));
  return staleFiles.length;
};

// Every sync, rebuild and clean writes a backup, so without pruning the directory grows without
// bound: a daily sync leaves 365 profiles behind in a year.
const pruneBackups = async (backupDir: string, keep: number) => {
  if (!Number.isFinite(keep) || keep <= 0) {
    return 0;
  }

  const backups = await listBackups(backupDir);
  const stale = backups.slice(keep);
  await Promise.all(stale.map((path) => rm(path, { force: true })));
  return stale.length;
};

export const backupSurgeProfile = async (config: CliConfig) => {
  await mkdir(config.backupDir, { recursive: true, mode: 0o700 });

  const bytes = await readJsonCompatibleBinary(config.surgeConfigPath);
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = join(config.backupDir, `${basename(config.surgeConfigPath, '.conf')}-${timestamp}.conf`);

  await writeBinaryFile(backupPath, bytes);
  await pruneBackups(config.backupDir, config.backupKeep);
  return backupPath;
};

const updatePolicyGroup = ({
  surgeText,
  policyGroupName,
  nodeNames,
}: {
  surgeText: string;
  policyGroupName: string;
  nodeNames: string[];
}) => {
  const sectionPattern = /(\[Proxy Group\])([\s\S]*?)(?=\n\[|$)/;
  const groupPattern = new RegExp(`^${escapeRegExp(policyGroupName)}\\s*=.*$`, 'm');
  const groupLine = `${policyGroupName} = url-test, ${nodeNames.join(', ')}, no-alert=0, hidden=0`;

  return surgeText.replace(sectionPattern, (match, sectionTitle, sectionBody) => {
    if (groupPattern.test(sectionBody)) {
      return `${sectionTitle}${sectionBody.replace(groupPattern, () => groupLine)}`;
    }

    return `${match}\n${groupLine}`;
  });
};

type PolicyGroupToken = {
  value: string;
  start: number;
  end: number;
  separatorBefore?: number;
};

const splitPolicyGroupTokens = (value: string): PolicyGroupToken[] => {
  const tokens: PolicyGroupToken[] = [];
  let start = 0;
  let separatorBefore: number | undefined;
  let quote: '"' | "'" | undefined;
  let escaped = false;

  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (character === quote) {
        quote = undefined;
      }
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === ',') {
      tokens.push({ value: value.slice(start, index).trim(), start, end: index, separatorBefore });
      separatorBefore = index;
      start = index + 1;
    }
  }

  tokens.push({ value: value.slice(start).trim(), start, end: value.length, separatorBefore });
  return tokens;
};

const findInlineRequirementIndex = (value: string) => {
  let quote: '"' | "'" | undefined;
  let escaped = false;

  for (let index = 0; index < value.length - 1; index += 1) {
    const character = value[index]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (character === quote) {
        quote = undefined;
      }
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === '#' && value[index + 1] === '!' && (index === 0 || /\s/.test(value[index - 1]!))) {
      return index;
    }
  }

  return value.length;
};

const policyGroupParameterIndex = (tokens: PolicyGroupToken[]) =>
  tokens.findIndex((token, index) => index > 0 && /^[A-Za-z][A-Za-z0-9-]*\s*=/.test(token.value));

const includeOtherGroupNames = (tokens: PolicyGroupToken[]) => {
  const token = tokens.find((entry) => /^include-other-group\s*=/i.test(entry.value));
  if (!token) {
    return [];
  }

  const rawValue = token.value.slice(token.value.indexOf('=') + 1).trim();
  const quote =
    rawValue.length >= 2 &&
    (rawValue[0] === '"' || rawValue[0] === "'") &&
    rawValue.at(-1) === rawValue[0]
      ? rawValue[0]
      : undefined;
  const value = quote ? rawValue.slice(1, -1) : rawValue;
  return value
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
};

const hasPolicyGroupParameter = (tokens: PolicyGroupToken[], name: string) =>
  tokens.some((token) => new RegExp(`^${escapeRegExp(name)}\\s*=`, 'i').test(token.value));

const resolvePolicyGroupTargetMode = (
  tokens: PolicyGroupToken[],
  requestedMode: PolicyGroupTargetMode,
): Exclude<PolicyGroupTargetMode, 'auto'> => {
  if (requestedMode !== 'auto') {
    return requestedMode;
  }

  const groupType = tokens[0]?.value.toLowerCase();
  return groupType === 'smart' ||
    hasPolicyGroupParameter(tokens, 'include-other-group') ||
    hasPolicyGroupParameter(tokens, 'policy-regex-filter')
    ? 'merge'
    : 'reference';
};

export const inspectPolicyGroups = ({ surgeText, policyGroupName }: { surgeText: string; policyGroupName: string }) => {
  const section = surgeText.match(/\[Proxy Group\]([\s\S]*?)(?=\n\[|$)/)?.[1];
  if (!section) {
    return [];
  }

  const seen = new Set<string>();
  return section.split('\n').flatMap((line) => {
    const equalsIndex = line.indexOf('=');
    if (equalsIndex < 0 || line.trimStart().startsWith('#')) {
      return [];
    }

    const name = line.slice(0, equalsIndex).trim();
    if (!name || name === policyGroupName || seen.has(name)) {
      return [];
    }
    seen.add(name);

    const right = line.slice(equalsIndex + 1);
    const definition = right.slice(0, findInlineRequirementIndex(right));
    const tokens = splitPolicyGroupTokens(definition);
    const parameterIndex = policyGroupParameterIndex(tokens);
    const memberEnd = parameterIndex < 0 ? tokens.length : parameterIndex;
    const containsDirectMember = tokens.slice(1, memberEnd).some((token) => token.value === policyGroupName);
    const containsIncludedGroup = includeOtherGroupNames(tokens).includes(policyGroupName);
    const groupType = tokens[0]?.value.toLowerCase() ?? '';
    const hasIncludeOtherGroup = hasPolicyGroupParameter(tokens, 'include-other-group');
    const hasPolicyRegexFilter = hasPolicyGroupParameter(tokens, 'policy-regex-filter');
    const membershipMode: 'merge' | 'reference' | 'both' | undefined =
      containsDirectMember && containsIncludedGroup
        ? 'both'
        : containsIncludedGroup
          ? 'merge'
          : containsDirectMember
            ? 'reference'
            : undefined;

    return [
      {
        name,
        containsPolicyGroup: containsDirectMember || containsIncludedGroup,
        membershipMode,
        groupType,
        hasIncludeOtherGroup,
        hasPolicyRegexFilter,
        recommendedMode: resolvePolicyGroupTargetMode(tokens, 'auto'),
      },
    ];
  });
};

const removeDirectPolicyGroupMembers = (definition: string, memberName: string) => {
  let updated = definition;

  while (true) {
    const tokens = splitPolicyGroupTokens(updated);
    const parameterIndex = policyGroupParameterIndex(tokens);
    const memberEnd = parameterIndex < 0 ? tokens.length : parameterIndex;
    const memberIndex = tokens.findIndex(
      (token, index) => index > 0 && index < memberEnd && token.value === memberName,
    );
    if (memberIndex < 0) {
      return updated;
    }

    const token = tokens[memberIndex]!;
    updated = `${updated.slice(0, token.separatorBefore!)}${updated.slice(token.end)}`;
  }
};

const replacePolicyGroupToken = (definition: string, token: PolicyGroupToken, replacement: string) => {
  const rawToken = definition.slice(token.start, token.end);
  const leadingSpace = rawToken.match(/^\s*/)?.[0] ?? '';
  const trailingSpace = rawToken.match(/\s*$/)?.[0] ?? '';
  return `${definition.slice(0, token.start)}${leadingSpace}${replacement}${trailingSpace}${definition.slice(token.end)}`;
};

const updateIncludedPolicyGroup = (definition: string, memberName: string, action: 'add' | 'remove') => {
  const tokens = splitPolicyGroupTokens(definition);
  const parameterIndex = policyGroupParameterIndex(tokens);
  const includeToken = tokens.find((token) => /^include-other-group\s*=/i.test(token.value));

  if (!includeToken) {
    if (action === 'remove') {
      return definition;
    }

    if (parameterIndex >= 0) {
      const insertionIndex = tokens[parameterIndex]!.separatorBefore!;
      return `${definition.slice(0, insertionIndex)}, include-other-group=${memberName}${definition.slice(insertionIndex)}`;
    }

    const trailingSpace = definition.match(/\s*$/)?.[0] ?? '';
    return `${definition.slice(0, definition.length - trailingSpace.length)}, include-other-group=${memberName}${trailingSpace}`;
  }

  const equalsIndex = includeToken.value.indexOf('=');
  const prefix = includeToken.value.slice(0, equalsIndex + 1);
  const rawValue = includeToken.value.slice(equalsIndex + 1).trim();
  const existingQuote =
    rawValue.length >= 2 &&
    (rawValue[0] === '"' || rawValue[0] === "'") &&
    rawValue.at(-1) === rawValue[0]
      ? rawValue[0]
      : undefined;
  const names = includeOtherGroupNames([includeToken]).filter((name) => name !== memberName);
  if (action === 'add') {
    names.push(memberName);
  }

  if (names.length === 0) {
    return `${definition.slice(0, includeToken.separatorBefore!)}${definition.slice(includeToken.end)}`;
  }

  const quote = existingQuote ?? (names.length > 1 ? '"' : '');
  const value = `${quote}${names.join(',')}${quote}`;
  return replacePolicyGroupToken(definition, includeToken, `${prefix}${value}`);
};

const updatePolicyGroupMember = (
  line: string,
  memberName: string,
  action: 'add' | 'remove',
  requestedMode: PolicyGroupTargetMode = 'auto',
) => {
  const equalsIndex = line.indexOf('=');
  if (equalsIndex < 0) {
    return line;
  }

  const right = line.slice(equalsIndex + 1);
  const requirementIndex = findInlineRequirementIndex(right);
  let definition = right.slice(0, requirementIndex);
  const requirement = right.slice(requirementIndex);
  let tokens = splitPolicyGroupTokens(definition);
  const groupType = tokens[0]?.value.toLowerCase();
  const resolvedMode = resolvePolicyGroupTargetMode(tokens, requestedMode);

  if (action === 'remove') {
    definition = removeDirectPolicyGroupMembers(definition, memberName);
    definition = updateIncludedPolicyGroup(definition, memberName, 'remove');
  } else if (resolvedMode === 'merge') {
    definition = removeDirectPolicyGroupMembers(definition, memberName);
    definition = updateIncludedPolicyGroup(definition, memberName, 'add');
  } else {
    if (groupType === 'smart') {
      throw new Error(`Smart policy group cannot reference ${memberName} directly: ${line.slice(0, equalsIndex).trim()}`);
    }
    definition = updateIncludedPolicyGroup(definition, memberName, 'remove');
    tokens = splitPolicyGroupTokens(definition);
    const parameterIndex = policyGroupParameterIndex(tokens);
    const memberEnd = parameterIndex < 0 ? tokens.length : parameterIndex;
    const containsDirectMember = tokens
      .slice(1, memberEnd)
      .some((token) => token.value === memberName);

    if (includeOtherGroupNames(tokens).includes(memberName)) {
      definition = updateIncludedPolicyGroup(definition, memberName, 'remove');
    }
    if (containsDirectMember) {
      return `${line.slice(0, equalsIndex + 1)}${definition}${requirement}`;
    } else if (parameterIndex >= 0) {
      const insertionIndex = tokens[parameterIndex]!.separatorBefore!;
      definition = `${definition.slice(0, insertionIndex)}, ${memberName}${definition.slice(insertionIndex)}`;
    } else {
      const trailingSpace = definition.match(/\s*$/)?.[0] ?? '';
      definition = `${definition.slice(0, definition.length - trailingSpace.length)}, ${memberName}${trailingSpace}`;
    }
  }

  return `${line.slice(0, equalsIndex + 1)}${definition}${requirement}`;
};

const configuredPolicyGroupTargets = (config: CliConfig) => [
  ...new Set(
    (config.policyGroupTargets ?? [])
      .filter((name): name is string => typeof name === 'string')
      .map((name) => name.trim())
      .filter((name) => name && name !== config.policyGroupName),
  ),
];

const configuredPolicyGroupExclusions = (config: CliConfig) => {
  const targets = new Set(configuredPolicyGroupTargets(config));
  return [
    ...new Set(
      (config.policyGroupExclusions ?? [])
        .filter((name): name is string => typeof name === 'string')
        .map((name) => name.trim())
        .filter((name) => name && name !== config.policyGroupName && !targets.has(name)),
    ),
  ];
};

const configuredPolicyGroupTargetModes = (config: CliConfig) =>
  Object.fromEntries(
    configuredPolicyGroupTargets(config).map((name) => [name, config.policyGroupTargetModes?.[name] ?? 'auto']),
  ) as Record<string, PolicyGroupTargetMode>;

const updatePolicyGroupTargets = ({
  surgeText,
  policyGroupName,
  targetNames,
  action,
  targetModes = {},
}: {
  surgeText: string;
  policyGroupName: string;
  targetNames: string[];
  action: 'add' | 'remove';
  targetModes?: Record<string, PolicyGroupTargetMode>;
}) => {
  if (targetNames.length === 0) {
    return surgeText;
  }

  const sectionPattern = /(\[Proxy Group\])([\s\S]*?)(?=\n\[|$)/;
  const found = new Set<string>();
  const updated = surgeText.replace(sectionPattern, (_match, sectionTitle: string, sectionBody: string) => {
    const lines = sectionBody.split('\n').map((line) => {
      const equalsIndex = line.indexOf('=');
      if (equalsIndex < 0 || line.trimStart().startsWith('#')) {
        return line;
      }

      const name = line.slice(0, equalsIndex).trim();
      if (!targetNames.includes(name)) {
        return line;
      }

      found.add(name);
      return updatePolicyGroupMember(line, policyGroupName, action, targetModes[name] ?? 'auto');
    });
    return `${sectionTitle}${lines.join('\n')}`;
  });

  if (action === 'add') {
    const missing = targetNames.filter((name) => !found.has(name));
    if (missing.length > 0) {
      throw new Error(`Policy groups not found in [Proxy Group]: ${missing.join(', ')}`);
    }
  }

  return updated;
};

const policyGroupLines = (surgeText: string) => {
  const section = surgeText.match(/\[Proxy Group\]([\s\S]*?)(?=\n\[|$)/)?.[1];
  const lines = new Map<string, string>();
  for (const line of section?.split('\n') ?? []) {
    const equalsIndex = line.indexOf('=');
    if (equalsIndex < 0 || line.trimStart().startsWith('#')) {
      continue;
    }
    const name = line.slice(0, equalsIndex).trim();
    if (name) {
      lines.set(name, line);
    }
  }
  return lines;
};

export const applyQualityCandidates = (config: CliConfig, profile: string, names: string[], exclusions: Set<string>) => {
  const bridge = config.policyGroupName;
  const groups = new Map<string, QualityGroup>();
  if (exclusions.size) {
    for (const [name, line] of policyGroupLines(profile)) {
      const definition = line.slice(line.indexOf('=') + 1);
      const tokens = splitPolicyGroupTokens(definition.slice(0, findInlineRequirementIndex(definition)));
      const parameterIndex = policyGroupParameterIndex(tokens);
      const parameter = (key: string) => tokens.find(token => new RegExp(`^${key}\\s*=`, 'i').test(token.value))
        ?.value.replace(/^[^=]+=\s*/, '').replace(/^(["'])(.*)\1$/, '$2');
      groups.set(name, {
        explicit: tokens.slice(1, parameterIndex < 0 ? undefined : parameterIndex).map(token => token.value),
        includes: includeOtherGroupNames(tokens),
        includeAll: /^(1|true)$/i.test(parameter('include-all-proxies') ?? ''),
        regex: parameter('policy-regex-filter'),
      });
    }
  }
  const allProxies = [...(profile.match(/\[Proxy\]([\s\S]*?)(?=\n\[|$)/)?.[1] ?? '')
    .matchAll(/^[ \t]*([^#;=\r\n]+?)\s*=/gm)].map(match => match[1]!.trim());
  const plan = guardQualityGroups({ groups, bridge, names, allProxies, exclusions });
  return { ...plan, updated: updatePolicyGroup({ surgeText: profile, policyGroupName: bridge, nodeNames: plan.candidates }) };
};

const policyGroupChangePreview = ({ source, updated, config }: { source: string; updated: string; config: CliConfig }) => {
  const beforeLines = policyGroupLines(source);
  const afterLines = policyGroupLines(updated);
  const targets = new Set(configuredPolicyGroupTargets(config));
  const names = [...targets, ...configuredPolicyGroupExclusions(config)];
  const targetModes = configuredPolicyGroupTargetModes(config);

  return names.flatMap((name) => {
    const before = beforeLines.get(name);
    const after = afterLines.get(name);
    if (!before || !after || before === after) {
      return [];
    }

    const action = targets.has(name) ? 'add' : 'remove';
    const mode = action === 'add' ? targetModes[name] ?? 'auto' : 'auto';
    const definition = before.slice(before.indexOf('=') + 1);
    const tokens = splitPolicyGroupTokens(definition.slice(0, findInlineRequirementIndex(definition)));
    const resolvedMode = resolvePolicyGroupTargetMode(tokens, mode);
    return [{ name, action, mode, resolvedMode, before, after }];
  });
};

const removeLegacyManagedProxyLines = ({ surgeText, outputDir }: { surgeText: string; outputDir: string }) => {
  const proxySectionPattern = /(\[Proxy\])([\s\S]*?)(?=\n\[|$)/;
  const normalizedOutputDir = outputDir.replace(/\\/g, '/');

  return surgeText.replace(proxySectionPattern, (_match: string, sectionTitle: string, sectionBody: string) => {
    let insideManagedBlock = false;
    const cleanedLines = sectionBody.split('\n').filter((line: string) => {
      if (line.includes('# vless start')) {
        insideManagedBlock = true;
        return true;
      }

      if (line.includes('# vless end')) {
        insideManagedBlock = false;
        return true;
      }

      if (insideManagedBlock) {
        return true;
      }

      const normalizedLine = line.replace(/\\/g, '/');
      const isLegacyManagedProxy =
        normalizedLine.includes('= external') &&
        normalizedLine.includes(normalizedOutputDir) &&
        /sing-box\[\d+\]\.json/.test(normalizedLine);

      return !isLegacyManagedProxy;
    });

    return `${sectionTitle}${cleanedLines.join('\n')}`;
  });
};

const updateProxyBlock = ({
  surgeText,
  proxyLines,
  outputDir,
}: {
  surgeText: string;
  proxyLines: string[];
  outputDir: string;
}) => {
  const proxyStartMarker = '# vless start';
  const proxyEndMarker = '# vless end';
  const cleanedSurgeText = removeLegacyManagedProxyLines({ surgeText, outputDir });

  const blockPattern = new RegExp(
    `(${escapeRegExp(proxyStartMarker)})([\\s\\S]*?)(${escapeRegExp(proxyEndMarker)})`,
    'm',
  );

  if (cleanedSurgeText.includes(proxyStartMarker) && cleanedSurgeText.includes(proxyEndMarker)) {
    return cleanedSurgeText.replace(blockPattern, (_, start, __, end) => `${start}\n${proxyLines.join('\n')}\n${end}`);
  }

  const proxySectionPattern = /(\[Proxy\])([\s\S]*?)(?=\n\[|$)/;
  const proxyBlock = `\n${proxyStartMarker}\n${proxyLines.join('\n')}\n${proxyEndMarker}`;

  if (!proxySectionPattern.test(cleanedSurgeText)) {
    throw new Error('Surge profile is missing the [Proxy] section.');
  }

  return cleanedSurgeText.replace(proxySectionPattern, (match) => {
    const trimmed = match.replace(/\s*$/, '');
    return `${trimmed}${proxyBlock}\n`;
  });
};

const updateMihomoProcessRule = ({
  surgeText,
  enabled,
  processName,
}: {
  surgeText: string;
  enabled: boolean;
  processName?: string;
}) => {
  const startMarker = '# surge-vless-bridge mihomo rule start';
  const endMarker = '# surge-vless-bridge mihomo rule end';
  const blockPattern = new RegExp(`\\n?${escapeRegExp(startMarker)}[\\s\\S]*?${escapeRegExp(endMarker)}\\n?`, 'm');
  const withoutManagedRule = surgeText.replace(blockPattern, '\n');
  if (!enabled) return withoutManagedRule;

  const sectionPattern = /(\[Rule\])([\s\S]*?)(?=\n\[|$)/;
  if (!sectionPattern.test(withoutManagedRule)) {
    throw new Error('Surge profile is missing the [Rule] section.');
  }
  const resolvedProcessName = processName?.trim();
  if (!resolvedProcessName || /[,\r\n]/.test(resolvedProcessName)) {
    throw new Error(`Invalid Mihomo process name for Surge rule: ${processName || 'missing'}`);
  }
  return withoutManagedRule.replace(sectionPattern, (_match, title: string, body: string) => {
    const normalizedBody = body.startsWith('\n') ? body : `\n${body}`;
    return `${title}\n${startMarker}\nPROCESS-NAME,${resolvedProcessName},DIRECT\n${endMarker}${normalizedBody}`;
  });
};

export const buildSurgeProfile = async ({
  config,
  proxyLines,
  nodeNames,
  qualityPolicies,
}: {
  config: CliConfig;
  proxyLines: string[];
  nodeNames: string[];
  qualityPolicies?: QualityPolicy[];
}) => {
  const source = await readTextFile(config.surgeConfigPath);
  const withProxyBlock = updateProxyBlock({
    surgeText: source,
    proxyLines,
    outputDir: config.outputDir,
  });

  const withSelectedTargets = updatePolicyGroupTargets({
    surgeText: updatePolicyGroup({
      surgeText: withProxyBlock,
      policyGroupName: config.policyGroupName,
      nodeNames,
    }),
    policyGroupName: config.policyGroupName,
    targetNames: configuredPolicyGroupTargets(config),
    action: 'add',
    targetModes: configuredPolicyGroupTargetModes(config),
  });

  const withTargets = updatePolicyGroupTargets({
    surgeText: withSelectedTargets,
    policyGroupName: config.policyGroupName,
    targetNames: configuredPolicyGroupExclusions(config),
    action: 'remove',
  });

  const fullProfile = updateMihomoProcessRule({
    surgeText: withTargets,
    enabled: config.runtimeMode === 'mihomo',
    processName: basename(config.mihomo.binary),
  });
  const previousPolicies = qualityPolicies ?? await readQualityPolicies(config, source);
  const state = await readQualityState(config);
  const exclusions = state?.approved ? qualityExclusions(previousPolicies, state) : new Set<string>();
  const updated = exclusions.size ? applyQualityCandidates(config, fullProfile, nodeNames, exclusions).updated : fullProfile;

  return {
    source,
    updated,
    policyGroupChanges: policyGroupChangePreview({ source, updated, config }),
    commitQuality: async () => {
      if (qualityPolicies || (previousPolicies.length === nodeNames.length
        && previousPolicies.every(policy => nodeNames.includes(policy.name)))) {
        await writeQualityManifest(config, updated, previousPolicies).catch(() => {
          console.warn('节点优选索引未能保存，请检查输出目录权限后重新同步。');
        });
        const qualityState = await readQualityState(config);
        if (qualityState?.issue) {
          const currentIds = new Set(previousPolicies.map(policy => policy.id));
          const records = Object.fromEntries(Object.entries(qualityState.records)
            .filter(([id]) => currentIds.has(id)));
          await writeQualityState(config, { ...qualityState, issue: undefined, records }).catch(() => {
            console.warn('节点优选状态未能刷新，请重新运行一次优选预览。');
          });
        }
      }
    },
  };
};

export const reloadSurgeIfEnabled = async (config: CliConfig, surgeText: string) => {
  if (!config.autoReload) {
    return;
  }

  const { reloaded, via } = await reloadSurgeProfile(surgeText);
  if (reloaded) console.log(`Surge profile reloaded via ${via}.`);
};

const maybeReloadSurge = async (config: CliConfig, surgeText: string) => {
  if (!config.autoReload) return;

  const stopped = await stopManagedSingBoxProcesses({
    singBoxBinary: config.singBoxBinary,
    outputDir: config.outputDir,
  });
  if (stopped.length > 0) {
    console.log(`Stopped ${stopped.length} managed sing-box process${stopped.length === 1 ? '' : 'es'} before reload.`);
  }

  await reloadSurgeIfEnabled(config, surgeText);
};

const generateConfigsFromOutbounds = async ({
  outbounds,
  unnamed,
  config,
  stagingDir,
}: {
  outbounds: SingBoxVlessOutbound[];
  unnamed: boolean[];
  config: CliConfig;
  stagingDir: string;
}) => {
  const previous: PortEntry[] = [];
  const previousNames: PortIdentity[] = [];
  for (const file of await readManagedConfigEntries(config.outputDir)) {
    const json = await readJsonFile<{ outbounds?: SingBoxVlessOutbound[] }>(join(config.outputDir, file));
    const node = json.outbounds?.[0];
    const port = Number(file.match(/\[(\d+)\]/)?.[1]);
    if (node?.tag && node.server && node.uuid && Number.isInteger(port)) {
      const identity = { name: node.tag, server: node.server, serverPort: node.server_port, uuid: node.uuid, variant: stableNodeVariant(node) };
      previous.push({ id: stableNodeIdentity(identity), port });
      previousNames.push(identity);
    }
  }
  const names = stablePolicyNames(outbounds, previousNames, unnamed);
  const allocation = await planStablePorts({
    filePath: stablePortFile(config.outputDir, 'external'), portStart: config.portStart, previous,
    identities: outbounds.map((node, index) => stableNodeIdentity({ name: names[index]!, server: node.server, serverPort: node.server_port, uuid: node.uuid })),
  });

  const generated = await Promise.all(
    outbounds.map(async (outbound, index) => {
      const port = allocation.ports[index]!;
      const nodeName = names[index]!;
      const fileName = `sing-box[${port}].json`;
      const stagedConfigPath = join(stagingDir, fileName);
      const serverConfig = parseTemplate({
        node: {
          ...outbound,
          tag: nodeName,
          ...(config.tcpFastOpen ? { tcp_fast_open: true } : {}),
          ...(config.connectTimeoutEnabled ? { connect_timeout: `${config.connectTimeoutSeconds}s` } : {}),
        },
        port,
      });

      await writeTextFile(stagedConfigPath, `${JSON.stringify(serverConfig, null, 2)}\n`);

      return {
        nodeName,
        port,
        configPath: join(config.outputDir, fileName),
        stagedConfigPath,
        server: outbound.server,
        index,
      } satisfies StagedGeneratedNode;
    }),
  );
  generated.sort((left, right) => left.port - right.port);

  await mapWithConcurrency(generated, SING_BOX_CHECK_CONCURRENCY, (entry) =>
    validateSingBoxConfig(config.singBoxBinary, entry.stagedConfigPath),
  );

  const proxyLines = await Promise.all(
    generated.map((entry) =>
      buildExternalProxyLine({
        ...entry,
        singBoxBinary: config.singBoxBinary,
        addressResolver: config.addressResolver,
        udpRelay: config.udpRelay,
        udpTestEnabled: config.udpTestEnabled,
        udpTestTarget: config.udpTestTarget,
      }),
    ),
  );

  return {
    generated,
    proxyLines,
    nodeNames: generated.map((entry) => entry.nodeName),
    commitPorts: allocation.commit,
  };
};

export const parseSyncVlessNodes = (links: string[]) => {
  const unnamed = links.map(link => !decodeURIComponent(new URL(link).hash.replace(/^#/, '')).trim());
  const outbounds = links.map((link, index) => {
    const node = parseVlessNode(link, index);
    if (unnamed[index]) node.tag = `vless-${stableNodeVariant(node).slice(0, 12)}`;
    return node;
  });
  return { outbounds, unnamed };
};

export const stablePolicyNames = (outbounds: Array<SingBoxVlessOutbound | NativeProxyNode>, previous: PortIdentity[] = [], unnamed: boolean[] = [], reserved: string[] = []) => {
  const used = new Set<string>(reserved);
  const names: string[] = new Array(outbounds.length);
  const entries = outbounds.map((node, index) => ({ node, index, name: sanitizePolicyName(node.tag, index), variant: stableNodeVariant(node) }));
  entries.sort((left, right) => left.name.localeCompare(right.name)
    || stableNodeIdentity({ name: left.name, server: left.node.server, serverPort: left.node.server_port, uuid: left.node.uuid ?? left.variant })
      .localeCompare(stableNodeIdentity({ name: right.name, server: right.node.server, serverPort: right.node.server_port, uuid: right.node.uuid ?? right.variant }))
    || left.variant.localeCompare(right.variant));
  for (const entry of entries) {
    const candidates = previous.filter(node => node.server === entry.node.server && node.serverPort === entry.node.server_port
      && node.uuid === entry.node.uuid
      && (node.name === entry.name || new RegExp(`^${escapeRegExp(entry.name)} [0-9]+$`).test(node.name)
        || (unnamed[entry.index] && /^vless-(?:[0-9]+|[a-f0-9]{12})(?: [0-9]+)?$/.test(node.name))));
    const siblings = entries.filter(other => other.node.server === entry.node.server && other.node.server_port === entry.node.server_port
      && other.node.uuid === entry.node.uuid && (other.name === entry.name || (unnamed[other.index] && unnamed[entry.index])));
    const old = candidates.find(node => !used.has(node.name) && node.variant === entry.variant)
      ?? (siblings.length === 1 && candidates.length === 1 && !used.has(candidates[0]!.name) ? candidates[0] : undefined);
    if (old) { names[entry.index] = old.name; used.add(old.name); }
  }
  for (const entry of entries) {
    if (names[entry.index]) continue;
    let name = entry.name;
    let suffix = 2;
    while (used.has(name)) name = `${entry.name} ${suffix++}`;
    names[entry.index] = name;
    used.add(name);
  }
  return names;
};

const appendSurgeParameter = (parameters: string[], key: string, value?: string) => {
  if (value === undefined || value === '') return;
  parameters.push(`${key}=${quoteSurgeValue(value)}`);
};

export const buildNativeVlessProxyLine = ({
  nodeName,
  outbound,
  config,
  policyParameters = {},
  sourceParameters,
  supportsSurge613 = false,
  onNotice,
}: {
  nodeName: string;
  outbound: SingBoxVlessOutbound;
  config: Pick<CliConfig, 'tcpFastOpen'>;
  policyParameters?: Record<string, string>;
  sourceParameters?: URLSearchParams;
  supportsSurge613?: boolean;
  onNotice?: (message: string) => void;
}) => {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(outbound.uuid)
    && (Buffer.byteLength(outbound.uuid) < 1 || Buffer.byteLength(outbound.uuid) > 30)) {
    throw new SubscriptionError('VLESS 用户 ID 必须为标准 UUID 或 1～30 字节的字符串。');
  }
  const parameters = [`${nodeName} = vless`, quoteSurgeValue(outbound.server), String(outbound.server_port)];
  appendSurgeParameter(parameters, 'username', outbound.uuid);
  appendSurgeParameter(parameters, 'flow', outbound.flow);
  appendSurgeParameter(parameters, 'encryption', outbound.encryption);

  if (outbound.tls?.reality?.public_key) {
    parameters.push('tls=true');
    appendSurgeParameter(parameters, 'reality-public-key', outbound.tls.reality.public_key);
    appendSurgeParameter(parameters, 'reality-short-id', outbound.tls.reality.short_id);
  } else if (outbound.tls?.enabled) {
    parameters.push('tls=true');
  }
  if (outbound.tls?.server_name) appendSurgeParameter(parameters, 'sni', validateTlsName(outbound.tls.server_name, 'SNI'));
  if (outbound.tls?.insecure) parameters.push('skip-cert-verify=true');
  if (!outbound.tls?.reality) {
    if (outbound.tls?.certificate_fingerprint_sha256) appendSurgeParameter(parameters, 'server-cert-fingerprint-sha256',
      normalizeCertificateFingerprint(outbound.tls.certificate_fingerprint_sha256));
    if (outbound.tls?.certificate_verify_name) appendSurgeParameter(parameters, 'server-cert-verify-name',
      validateTlsName(outbound.tls.certificate_verify_name, '证书校验名称'));
  }
  const tlsParameters = sourceParameters ? compatibleNativeTlsParameters(
    nativeVlessTlsParameters(sourceParameters), supportsSurge613, onNotice,
  ) : {};
  // Let newer Surge negotiate implicit ALPN for each transport and fingerprint.
  const explicitAlpn = sourceParameters?.has('alpn');
  if (outbound.tls?.alpn?.length && (!outbound.tls.reality || (supportsSurge613 && explicitAlpn)) &&
      (!supportsSurge613 || !sourceParameters || explicitAlpn)) {
    appendSurgeParameter(parameters, 'alpn', outbound.tls.alpn.join(','));
  }

  const transport = outbound.transport;
  if (transport?.type === 'ws') {
    parameters.push('ws=true');
    appendSurgeParameter(parameters, 'ws-path', transport.path ?? '/');
    const host = transport.headers?.Host;
    if (host) appendSurgeParameter(parameters, 'ws-headers', `Host:${host}`);
  } else if (transport?.type === 'httpupgrade') {
    parameters.push('ws=true', 'ws-http-upgrade=true');
    appendSurgeParameter(parameters, 'ws-path', transport.path ?? '/');
    if (transport.host) appendSurgeParameter(parameters, 'ws-headers', `Host:${transport.host}`);
  } else if (transport?.type === 'grpc') {
    parameters.push('grpc=true');
    appendSurgeParameter(parameters, 'grpc-service-name', transport.service_name ?? 'grpc');
    appendSurgeParameter(parameters, 'grpc-authority', transport.authority);
    if (transport.mode === 'multi') parameters.push('grpc-mode=multi');
  } else if (transport?.type === 'xhttp') {
    parameters.push('xhttp=true');
    appendSurgeParameter(parameters, 'xhttp-path', transport.path ?? '/');
    appendSurgeParameter(parameters, 'xhttp-host', transport.host);
    appendSurgeParameter(parameters, 'xhttp-mode', transport.mode);
    if (transport.extra) {
      for (const [key, value] of Object.entries(nativeXhttpParameters(transport.extra, transport.mode))) {
        appendSurgeParameter(parameters, key, value);
      }
    }
  }

  const common = { ...(config.tcpFastOpen ? { tfo: 'true' } : {}), 'ip-version': 'prefer-v4', ...policyParameters, ...tlsParameters };
  for (const [key, value] of Object.entries(common)) appendSurgeParameter(parameters, key, value);
  return parameters.join(', ');
};

const removeNativeManagedFiles = async (config: CliConfig) => {
  const entries = await readdir(config.outputDir).catch(() => []);
  const managed = entries.filter((entry) => MANAGED_CONFIG_PATTERN.test(entry) || entry === MANIFEST_FILE_NAME);
  await Promise.all(managed.map((entry) => rm(join(config.outputDir, entry), { force: true })));
  await Promise.all([
    rm(stablePortFile(config.outputDir, 'external'), { force: true }),
    rm(stablePortFile(config.outputDir, 'mihomo'), { force: true }),
  ]);
};

export const syncNativeSurgeToSurge = async (config: CliConfig, { dryRun = false }: { dryRun?: boolean } = {}) => {
  ensureRequiredConfig(config);
  await ensureSurgeNativePaths(config);
  await ensureWritableDirs(config);

  const sources: QualitySources = new Map();
  const vlessNodes = await collectVlessNodes(config, sources);
  const unnamed = vlessNodes.map(link => /^vless:\/\//i.test(link) && !decodeURIComponent(new URL(link).hash.slice(1)).trim());
  const outbounds = vlessNodes.map((link, index) => {
    if (!/^vless:\/\//i.test(link)) return applyAnyTlsSniOverride(parseNativeProxy(link, index), config.anytlsSniOverrides);
    const node = parseVlessNode(link, index);
    if (unnamed[index]) node.tag = `vless-${stableNodeVariant(node).slice(0, 12)}`;
    return node;
  });
  const currentProfile = await readTextFile(config.surgeConfigPath);
  const unmanagedProfile = currentProfile.replace(new RegExp(`${escapeRegExp(config.proxyStartMarker)}[\\s\\S]*?${escapeRegExp(config.proxyEndMarker)}`), '');
  const reserved = unmanagedProfile.split('\n').map(line => line.match(/^\s*([^#;\[\]=][^=]*?)\s*=/)?.[1]?.trim())
    .filter((name): name is string => Boolean(name));
  const names = stablePolicyNames(outbounds, [], unnamed, [...reserved, config.policyGroupName]);
  const cli = await findSurgeCli();
  const supportsSurge613 = await supportsSurge613Tls(cli);
  const notices = new Set<string>();
  const onNotice = (message: string) => { notices.add(message); };
  const proxyLines = outbounds.map((outbound, index) => {
    if (outbound.type !== 'vless') return buildNativeProxyLine(names[index]!, outbound, config.tcpFastOpen, config.udpRelay, supportsSurge613, onNotice);
    const sourceParameters = new URL(vlessNodes[index]!).searchParams;
    return buildNativeVlessProxyLine({ nodeName: names[index]!, outbound, config, sourceParameters, supportsSurge613, onNotice,
      policyParameters: nativePolicyParameters(sourceParameters) });
  });
  for (const notice of notices) console.warn(notice);
  const qualityPolicies = names.map((name, index) => qualityPolicy(name, vlessNodes[index]!, sources,
    outbounds[index]!.type === 'anytls' ? JSON.stringify(outbounds[index]) : ''));
  const surgeProfile = await buildSurgeProfile({ config, proxyLines, nodeNames: names, qualityPolicies });
  const validation = await validateSurgeProfile(surgeProfile.updated, config.surgeConfigPath, { cliPath: cli ?? null });
  const previousNativeBlock = surgeProfile.source.match(/# vless start([\s\S]*?)# vless end/)?.[1] ?? '';
  const previousNativeNames = previousNativeBlock
    .split('\n')
    .map((line) => line.match(/^\s*(.*?)\s*=\s*(?:vless|ss|vmess|trojan|anytls|hysteria2|tuic(?:-v5)?)\s*,/i)?.[1]?.trim())
    .filter((name): name is string => Boolean(name));
  const previousNativeNameSet = new Set(previousNativeNames);
  const nextNativeNameSet = new Set(names);

  if (dryRun) {
    const source = surgeProfile.source;
    return {
      dryRun: true as const,
      backupPath: undefined,
      count: names.length,
      preview: {
        count: names.length,
        added: names.filter((name) => !previousNativeNameSet.has(name)).length,
        removed: previousNativeNames.filter((name) => !nextNativeNameSet.has(name)).length,
        profileChanged: source !== surgeProfile.updated,
        policyGroupName: config.policyGroupName,
        policyGroupTargets: configuredPolicyGroupTargets(config),
        policyGroupExclusions: configuredPolicyGroupExclusions(config),
        policyGroupTargetModes: configuredPolicyGroupTargetModes(config),
        policyGroupChanges: surgeProfile.policyGroupChanges,
        udpRelay: config.udpRelay,
        udpTestEnabled: false,
        udpTestTarget: config.udpTestTarget,
        tcpFastOpen: config.tcpFastOpen,
        connectTimeoutEnabled: false,
        connectTimeoutSeconds: config.connectTimeoutSeconds,
        surgeConfigPath: config.surgeConfigPath,
        outputDir: config.outputDir,
        runtimeMode: 'surge-native' as const,
        engineLabel: 'Surge 原生',
        proxyFormat: '原生多协议',
        validationSummary: [validation.checked ? 'Surge 原生 VLESS / 多协议配置已通过校验' : validation.warning!, ...notices].join('。'),
        nodes: names.map((name, index) => ({ name, server: outbounds[index]!.server, port: outbounds[index]!.server_port })),
      },
    };
  }

  const backupPath = await backupSurgeProfile(config);
  await writeTextFile(config.surgeConfigPath, surgeProfile.updated);
  await surgeProfile.commitQuality();
  await removeNativeManagedFiles(config);
  if (config.subscriptionOutputPath) await writeTextFile(config.subscriptionOutputPath, `${vlessNodes.join('\n')}\n`);
  await maybeReloadSurge(config, surgeProfile.updated);
  return { dryRun: false as const, backupPath, count: names.length };
};

const reportDryRun = async ({
  config,
  generated,
  qualityPolicies,
}: {
  config: CliConfig;
  generated: { generated: StagedGeneratedNode[]; proxyLines: string[]; nodeNames: string[] };
  qualityPolicies: QualityPolicy[];
}) => {
  const { source, updated, policyGroupChanges } = await buildSurgeProfile({
    config,
    proxyLines: generated.proxyLines,
    nodeNames: generated.nodeNames,
    qualityPolicies,
  });
  const surgeValidation = await validateSurgeProfile(updated, config.surgeConfigPath);

  console.log(`Would write ${generated.nodeNames.length} nodes:`);
  for (const entry of generated.generated) {
    console.log(`  ${String(entry.port).padEnd(6)} ${entry.nodeName}`);
  }

  const existing = new Set(
    (await readdir(config.outputDir).catch(() => [])).filter((entry) => MANAGED_CONFIG_PATTERN.test(entry)),
  );
  const expected = new Set(generated.generated.map((entry) => basename(entry.configPath)));
  const added = [...expected].filter((entry) => !existing.has(entry)).length;
  const removed = [...existing].filter((entry) => !expected.has(entry)).length;

  console.log(`Node configs: +${added} / -${removed} in ${config.outputDir}`);
  console.log(
    updated === source
      ? `Surge profile unchanged: ${config.surgeConfigPath}`
      : `Surge profile would change: ${config.surgeConfigPath}`,
  );
  console.log(`Policy group: ${policyGroupLines(updated).get(config.policyGroupName) ?? config.policyGroupName}`);
  const policyGroupTargets = configuredPolicyGroupTargets(config);
  const policyGroupExclusions = configuredPolicyGroupExclusions(config);
  const policyGroupTargetModes = configuredPolicyGroupTargetModes(config);
  if (policyGroupTargets.length > 0) {
    console.log(`Add ${config.policyGroupName} to policy groups: ${policyGroupTargets.join(', ')}`);
  }
  if (policyGroupExclusions.length > 0) {
    console.log(`Remove ${config.policyGroupName} from policy groups: ${policyGroupExclusions.join(', ')}`);
  }

  return {
    count: generated.nodeNames.length,
    added,
    removed,
    profileChanged: updated !== source,
    validationSummary: surgeValidation.checked ? 'sing-box 与 Surge 配置已通过校验' : `sing-box 配置已通过校验；${surgeValidation.warning}`,
    policyGroupName: config.policyGroupName,
    policyGroupTargets,
    policyGroupExclusions,
    policyGroupTargetModes,
    policyGroupChanges,
    udpRelay: config.udpRelay,
    udpTestEnabled: config.udpTestEnabled,
    udpTestTarget: config.udpTestTarget,
    tcpFastOpen: config.tcpFastOpen,
    connectTimeoutEnabled: config.connectTimeoutEnabled,
    connectTimeoutSeconds: config.connectTimeoutSeconds,
    surgeConfigPath: config.surgeConfigPath,
    outputDir: config.outputDir,
    nodes: generated.generated.map((entry) => ({
      name: entry.nodeName,
      port: entry.port,
      server: entry.server,
    })),
  };
};

export const prepareManagedCleanup = async (config: CliConfig) => {
  if (!config.surgeConfigPath || !(await pathExists(config.surgeConfigPath))) {
    throw new Error(`Surge profile not found: ${config.surgeConfigPath || 'missing'}`);
  }

  const source = await readTextFile(config.surgeConfigPath);

  // Drops the managed block and the generated policy group, leaving the rest of the profile as is.
  const withoutBlock = source.replace(
    new RegExp(`\\n?${escapeRegExp(config.proxyStartMarker)}[\\s\\S]*?${escapeRegExp(config.proxyEndMarker)}\\n?`, 'm'),
    '\n',
  );
  const withoutGroup = withoutBlock.replace(
    new RegExp(`^${escapeRegExp(config.policyGroupName)}\\s*=\\s*url-test,.*$\\n?`, 'm'),
    '',
  );
  const withoutTargets = updatePolicyGroupTargets({
    surgeText: withoutGroup,
    policyGroupName: config.policyGroupName,
    targetNames: [...new Set([...configuredPolicyGroupTargets(config), ...configuredPolicyGroupExclusions(config)])],
    action: 'remove',
  });

  const withoutMihomoRule = updateMihomoProcessRule({ surgeText: withoutTargets, enabled: false });
  await validateSurgeProfile(withoutMihomoRule, config.surgeConfigPath);
  return withoutMihomoRule;
};

export const cleanManagedArtifacts = async (config: CliConfig, preparedProfile?: string) => {
  const withoutMihomoRule = preparedProfile ?? await prepareManagedCleanup(config);
  const backupPath = await backupSurgeProfile(config);
  await writeTextFile(config.surgeConfigPath, withoutMihomoRule);

  const entries = (await readdir(config.outputDir).catch(() => [])).filter(
    (entry) => MANAGED_CONFIG_PATTERN.test(entry) || entry === MANIFEST_FILE_NAME,
  );
  await Promise.all(entries.map((entry) => rm(join(config.outputDir, entry), { force: true })));
  await Promise.all(['external', 'mihomo'].map(mode => rm(stablePortFile(config.outputDir, mode as 'external' | 'mihomo'), { force: true })));

  await maybeReloadSurge(config, withoutMihomoRule);

  return {
    backupPath,
    removedConfigs: entries.filter((entry) => entry !== MANIFEST_FILE_NAME).length,
  };
};

export const syncSubscriptionToSurge = async (config: CliConfig, { dryRun = false }: { dryRun?: boolean } = {}) => {
  ensureRequiredConfig(config);
  await ensureRuntimePaths(config);
  await ensureWritableDirs(config);

  const sources: QualitySources = new Map();
  const vlessNodes = await collectVlessNodes(config, sources);

  const { outbounds, unnamed } = parseSyncVlessNodes(vlessNodes);

  // Everything is generated and validated in a staging directory first, so a failure part-way through
  // leaves both the Surge profile and the previous node configs untouched.
  const stagingDir = join(config.outputDir, `.staging-${randomUUID()}`);
  await mkdir(stagingDir, { recursive: true, mode: 0o700 });

  try {
    const generated = await generateConfigsFromOutbounds({ outbounds, unnamed, config, stagingDir });
    const qualityPolicies = generated.generated.map(entry => qualityPolicy(entry.nodeName, vlessNodes[entry.index]!, sources));

    // The staging directory already holds validated configs, so a dry run can report exactly what a
    // real sync would produce without having written anything outside it.
    if (dryRun) {
      const preview = await reportDryRun({ config, generated, qualityPolicies });
      return { dryRun: true as const, backupPath: undefined, count: generated.nodeNames.length, preview };
    }

    const surgeProfile = await buildSurgeProfile({
      config,
      proxyLines: generated.proxyLines,
      nodeNames: generated.nodeNames,
      qualityPolicies,
    });
    await validateSurgeProfile(surgeProfile.updated, config.surgeConfigPath);

    const backupPath = await backupSurgeProfile(config);

    await promoteGeneratedConfigs(config, generated.generated);
    await writeTextFile(config.surgeConfigPath, surgeProfile.updated);
    await surgeProfile.commitQuality();

    const removedCount = await removeStaleConfigs(config.outputDir, generated.generated);
    if (removedCount > 0) {
      console.log(`Removed ${removedCount} node config${removedCount === 1 ? '' : 's'} no longer in the subscription.`);
    }

    if (config.subscriptionOutputPath) await writeTextFile(config.subscriptionOutputPath, `${vlessNodes.join('\n')}\n`);
    await generated.commitPorts();
    await maybeReloadSurge(config, surgeProfile.updated);

    return {
      dryRun: false as const,
      backupPath,
      count: generated.nodeNames.length,
    };
  } finally {
    await rm(stagingDir, { recursive: true, force: true });
  }
};

export const rebuildSurgeFromLocalConfigs = async (config: CliConfig) => {
  if (!config.surgeConfigPath) {
    throw new Error(
      'Missing surgeConfigPath. Run `surge-vless-bridge init` and fill the config, or pass --surge-config.',
    );
  }

  const entries = await readManagedConfigEntries(config.outputDir);
  if (entries.length === 0) {
    throw new Error(`No sing-box configs found in ${config.outputDir}`);
  }

  const generated = await Promise.all(
    entries.map(async (entry) => {
      const match = entry.match(/sing-box\[(\d+)\]\.json$/);
      if (!match) {
        return null;
      }

      const port = Number(match[1]);
      const configPath = join(config.outputDir, entry);
      const json = await readJsonFile<SingBoxConfig>(configPath);
      const outbound = json.outbounds?.[0];
      const rawTag = outbound?.tag;
      const nodeName = rawTag
        ?.replace(/[,\n\r=]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

      if (!nodeName || !outbound?.server) {
        console.error(`Skipping unusable config: ${configPath}`);
        return null;
      }

      return {
        nodeName,
        port,
        configPath,
        server: outbound.server,
      } satisfies GeneratedNode;
    }),
  );

  const validEntries = generated.filter((entry): entry is GeneratedNode => Boolean(entry));
  if (validEntries.length === 0) {
    throw new Error(`No usable sing-box configs found in ${config.outputDir}`);
  }

  const proxyLines = await Promise.all(
    validEntries.map((entry) =>
      buildExternalProxyLine({
        ...entry,
        singBoxBinary: config.singBoxBinary,
        addressResolver: config.addressResolver,
        udpRelay: config.udpRelay,
        udpTestEnabled: config.udpTestEnabled,
        udpTestTarget: config.udpTestTarget,
      }),
    ),
  );

  const surgeProfile = await buildSurgeProfile({
    config,
    proxyLines,
    nodeNames: validEntries.map((entry) => entry.nodeName),
  });
  await validateSurgeProfile(surgeProfile.updated, config.surgeConfigPath);
  const backupPath = await backupSurgeProfile(config);
  await writeTextFile(config.surgeConfigPath, surgeProfile.updated);
  await surgeProfile.commitQuality();

  await maybeReloadSurge(config, surgeProfile.updated);

  return {
    backupPath,
    count: validEntries.length,
  };
};

export const restoreSurgeProfileBackup = ({ config, backupPath }: { config: CliConfig; backupPath?: string }) => withBridgeOperation(config, async () => {
  const resolvedBackupPath = backupPath ? resolve(backupPath) : undefined;
  const targetPath = resolvedBackupPath ?? (await findLatestBackup(config.backupDir));

  if (!targetPath) {
    throw new Error(`No backup files found in ${config.backupDir}`);
  }

  const restored = await readJsonCompatibleBinary(targetPath);
  await validateSurgeProfile(restored.toString('utf8'), config.surgeConfigPath);
  await writeBinaryFile(config.surgeConfigPath, restored);
  await maybeReloadSurge(config, await readTextFile(config.surgeConfigPath));
  return targetPath;
});

const readJsonCompatibleBinary = (path: string) => readFile(path);

// Newest first; the timestamp in the filename sorts lexicographically.
const listBackups = async (backupDir: string) => {
  try {
    const entries = await readdir(backupDir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.conf'))
      .map((entry) => join(backupDir, entry.name))
      .sort((left, right) => right.localeCompare(left));
  } catch {
    return [];
  }
};

const findLatestBackup = async (backupDir: string) => (await listBackups(backupDir))[0];

export type DoctorLevel = 'ok' | 'warn' | 'fail';

export type DoctorCheck = {
  label: string;
  level: DoctorLevel;
  detail: string;
};

// Ports are probed by binding them: Surge starts one sing-box per managed node, and a port
// already taken by something else makes that node fail with no obvious cause.
const findPortConflicts = async (ports: number[]) => {
  const conflicts: number[] = [];

  for (const port of ports) {
    const inUse = await new Promise<boolean>((resolvePromise) => {
      const server = createServer();
      server.once('error', (error: NodeJS.ErrnoException) => resolvePromise(error.code === 'EADDRINUSE'));
      server.once('listening', () => server.close(() => resolvePromise(false)));
      server.listen(port, '127.0.0.1');
    });

    if (inUse) {
      conflicts.push(port);
    }
  }

  return conflicts;
};

export const runCommonDoctorChecks = async (config: CliConfig) => {
  const subscriptionUrls = getSubscriptionUrls(config).filter(url => subscriptionOptionsForUrl(config, url).enabled);
  const vlessNodes = getConfiguredVlessNodes(config);
  const checks: DoctorCheck[] = [];

  checks.push({
    label: 'nodeSources',
    level: subscriptionUrls.length + vlessNodes.length > 0 ? 'ok' : 'fail',
    detail: `${subscriptionUrls.length} active subscription URLs, ${vlessNodes.length} direct ${config.runtimeMode === 'surge-native' ? 'proxy' : 'VLESS'} nodes`,
  });

  const surgeConfigExists = Boolean(config.surgeConfigPath) && (await pathExists(config.surgeConfigPath));
  checks.push({
    label: 'surgeConfigPath',
    level: surgeConfigExists ? 'ok' : 'fail',
    detail: config.surgeConfigPath || 'missing',
  });

  const backupDirExists = await pathExists(config.backupDir);
  checks.push({
    label: 'backupDir',
    level: backupDirExists ? 'ok' : 'warn',
    detail: backupDirExists ? config.backupDir : `${config.backupDir} (not created yet; run \`sync\`)`,
  });

  if (surgeConfigExists) {
    const text = await readTextFile(config.surgeConfigPath);
    checks.push({
      label: 'proxy-group-section',
      level: text.includes('[Proxy Group]') ? 'ok' : 'fail',
      detail: '[Proxy Group]',
    });
    checks.push({
      label: 'proxy-section',
      level: text.includes('[Proxy]') ? 'ok' : 'fail',
      detail: '[Proxy]',
    });
    checks.push({
      label: 'rule-section',
      level: text.includes('[Rule]') ? 'ok' : 'fail',
      detail: '[Rule]',
    });

    const httpApi = parseHttpApiSettings(text);
    const surgeCli = await findSurgeCli();
    checks.push({
      label: 'auto-reload',
      level: !config.autoReload || httpApi || surgeCli ? 'ok' : 'warn',
      detail: !config.autoReload
        ? 'disabled by config; Surge profile reload is left to the user'
        : httpApi
          ? `${httpApi.origin} (profile reloads automatically)`
          : surgeCli ? 'surge-cli available (profile reloads automatically)'
            : 'Surge CLI unavailable; enable the HTTP API or install Surge to reload automatically',
    });
  }

  return checks;
};

export const reportDoctorChecks = (checks: DoctorCheck[]) => {
  for (const check of checks) {
    console.log(`${check.level === 'ok' ? 'OK' : check.level === 'warn' ? 'WARN' : 'FAIL'} ${check.label}: ${check.detail}`);
  }

  const failures = checks.filter((check) => check.level === 'fail').length;
  const warnings = checks.filter((check) => check.level === 'warn').length;
  if (failures > 0) {
    console.error(`\n${failures} problem${failures === 1 ? '' : 's'} found.`);
  }

  return { checks, failures, warnings };
};

export const runExternalDoctor = async (config: CliConfig) => {
  const checks = await runCommonDoctorChecks(config);
  const binaryIndex = Math.min(2, checks.length);
  checks.splice(binaryIndex, 0, {
    label: 'singBoxBinary',
    level: Boolean(config.singBoxBinary) && (await pathExists(config.singBoxBinary)) ? 'ok' : 'fail',
    detail: config.singBoxBinary || 'missing',
  });

  const outputDirExists = await pathExists(config.outputDir);
  checks.splice(binaryIndex + 1, 0, {
    label: 'outputDir',
    level: outputDirExists ? 'ok' : 'warn',
    detail: outputDirExists ? config.outputDir : `${config.outputDir} (not created yet; run \`sync\`)`,
  });

  const managedEntries = outputDirExists
    ? await readManagedConfigEntries(config.outputDir).catch(() => [])
    : [];
  if (managedEntries.length > 0) {
    const ports = managedEntries.map(entry => Number(entry.match(/\[(\d+)\]/)?.[1]));
    const conflicts = await findPortConflicts(ports);
    // Surge keeps the managed nodes listening, so their own ports read as busy while it is running.
    checks.push({
      label: 'ports',
      level: 'ok',
      detail: `${ports.join(', ')}${
        conflicts.length > 0 ? `, ${conflicts.length} in use (expected while Surge is running)` : ''
      }`,
    });
  }

  return reportDoctorChecks(checks);
};

export const runNativeDoctor = async (config: CliConfig) => {
  const checks = await runCommonDoctorChecks(config);
  const profileExists = Boolean(config.surgeConfigPath) && (await pathExists(config.surgeConfigPath));
  const profile = profileExists ? await readTextFile(config.surgeConfigPath) : '';
  const managedBlock = profile.match(/# vless start([\s\S]*?)# vless end/);
  const nodeCount = managedBlock?.[1]?.split('\n').filter((line) => /^\s*[^#].*=\s*(?:vless|ss|vmess|trojan|anytls|hysteria2|tuic(?:-v5)?)\s*,/i.test(line)).length ?? 0;
  checks.splice(Math.min(2, checks.length), 0, {
    label: 'surge-native',
    level: profileExists ? 'ok' : 'fail',
    detail: profileExists
      ? `${nodeCount} native proxy policies in ${config.surgeConfigPath}`
      : 'Surge profile not found',
  });
  return reportDoctorChecks(checks);
};

export const runDoctor = runExternalDoctor;
