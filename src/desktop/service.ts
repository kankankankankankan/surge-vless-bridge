/**
 * [INPUT]: Renderer commands, bridge configuration and runtime-specific conversion services.
 * [OUTPUT]: Validated actions, combined diagnostics, node locks and scheduler data.
 * [POS]: Desktop IPC service; routes native multi-protocol and VLESS backend operations.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { Resolver } from 'node:dns/promises';
import { isIPv4 } from 'node:net';

import {
  HOME_CONFIG_FILE_PATH,
  listSurgeProfiles,
  loadCliConfig,
  persistMihomoControllerSecret,
} from '../configuration';
import {
  backupSurgeProfile,
  inspectPolicyGroups,
  restoreSurgeProfileBackup,
} from '../surge';
import { cleanBridge, doctorBridge, rebuildBridge, syncBridge } from '../engines';
import type { CliConfig, CliConfigInput, RuntimeMode, SubscriptionOptions } from '../types/cli-config';
import { assertRuntimeModeConfirmed } from '../runtime-mode';
import { parseNativeProxy, supportsNativeProtocol } from '../native/proxy';
import { anyTlsEndpointKey, normalizeAnyTlsSniOverrides } from '../native/anytls-sni';
import { pathExists, readJsonFile, readTextFile, writeTextFile } from '../utils/fs';
import {
  compareVersions,
  findHomebrew,
  inspectSingBoxVersion,
  installOfficialSingBox,
  installSingBoxWithHomebrew,
  rollbackOfficialSingBox,
} from './dependencies';
import {
  inspectMihomoVersion,
  rollbackOfficialMihomo,
} from '../mihomo/dependencies';
import { installAndVerifyMihomo, recoverMihomoUpdate } from '../mihomo/update';
import {
  getMihomoServiceStatus,
  installMihomoLaunchAgent,
  restartMihomoLaunchAgent,
  stopMihomoLaunchAgent,
} from '../mihomo/launch-agent';
import { readMihomoNodes } from '../mihomo/sync';
import { diagnoseMihomoNode } from '../mihomo/probe';
import { findSurgeCli } from '../utils/surge-cli';
import { diagnoseNativeNode } from './native-probe';
import { pruneSubscriptionCache, readSubscriptionCache, readSubscriptionStatuses } from '../utils/subscription-cache';
import { filterSubscriptionNodes, normalizeSubscriptionOptions, subscriptionCacheCoversProtocols, subscriptionOptionsForUrl, subscriptionProtocolCounts } from '../utils/subscription-options';
import { withBridgeOperation, withDirectoryLock } from '../utils/operation-lock';
import type { InstallProgressEvent, InstallProgressReporter } from '../install-progress';
import { DEFAULT_SCHEDULE, LAUNCH_AGENT_LABEL, LaunchAgentScheduler, QUALITY_AGENT_LABEL } from './scheduler';
import { clearHistory, readHistory, readLogTail, recordActivity } from './storage';
import { getQualityView, measureNodeDownload, runQualityRound, setQualityApproval, setQualityLock, type QualityCommand, type QualityProgress } from './quality-run';
import type {
  ActionResult,
  ActivityEntry,
  DesktopAction,
  DesktopConfigView,
  DesktopState,
  RepairableCheck,
  ScheduleSettings,
  SingBoxInstallMethod,
  MihomoInstallMethod,
  MihomoServiceAction,
} from './types';

const ACTION_LABELS: Record<DesktopAction, string> = {
  doctor: '环境检查',
  preview: '预览更新',
  sync: '同步到 Surge',
  rebuild: '本地重建',
  restore: '恢复最新备份',
  clean: '清理托管配置',
};

type DesktopServiceDependencies = {
  switchSync: typeof syncBridge;
  readMihomoServiceStatus: typeof getMihomoServiceStatus;
  installMihomoService: typeof installMihomoLaunchAgent;
  stopMihomoService: typeof stopMihomoLaunchAgent;
  writeConfigFile: typeof writeTextFile;
};

const defaultDependencies: DesktopServiceDependencies = {
  switchSync: syncBridge,
  readMihomoServiceStatus: getMihomoServiceStatus,
  installMihomoService: installMihomoLaunchAgent,
  stopMihomoService: stopMihomoLaunchAgent,
  writeConfigFile: writeTextFile,
};

const uniqueLines = (values: string[]) => [...new Set(values.map((value) => value.trim()).filter(Boolean))];

const validateSources = (subscriptionUrls: string[], vlessNodes: string[], runtimeMode: RuntimeMode) => {
  for (const value of subscriptionUrls) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new Error(`无效的订阅地址：${value}`);
    }

    if (url.protocol !== 'http:' && url.protocol !== 'https:' && url.protocol !== 'data:') {
      throw new Error(`订阅地址仅支持 HTTP 或 HTTPS：${url.origin}`);
    }
  }

  vlessNodes.forEach((value, index) => {
    if (/^vless:\/\//i.test(value)) return;
    if (runtimeMode !== 'surge-native') throw new Error('当前外部内核模式仅支持直接 VLESS 节点。');
    if (!supportsNativeProtocol(value)) throw new Error('该直接节点协议尚未支持 Surge 原生转换。');
    parseNativeProxy(value, index);
  });
};

const captureConsole = async <T>(run: () => Promise<T>) => {
  const lines: string[] = [];
  const original = {
    log: console.log,
    warn: console.warn,
    error: console.error,
  };
  const collect = (...args: unknown[]) => lines.push(args.map(String).join(' '));

  console.log = collect;
  console.warn = collect;
  console.error = collect;
  try {
    return { result: await run(), output: lines.join('\n').trim() };
  } finally {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
  }
};

export class DesktopService {
  readonly configPath: string;
  readonly stateDir: string;
  readonly historyPath: string;
  readonly schedulerLogPath: string;
  readonly scheduler: LaunchAgentScheduler;
  private readonly qualityScheduler: LaunchAgentScheduler;
  private qualityAbort?: AbortController;
  private readonly dependencies: DesktopServiceDependencies;
  private operationRunning = false;
  private latestSingBoxCache?: { version: string; expiresAt: number };
  private readonly reportInstallProgress?: InstallProgressReporter;

  constructor({
    configPath = join(homedir(), HOME_CONFIG_FILE_PATH),
    executablePath,
    scheduledEntryPath,
    dependencies,
    onInstallProgress,
  }: {
    configPath?: string;
    executablePath: string;
    scheduledEntryPath: string;
    dependencies?: Partial<DesktopServiceDependencies>;
    onInstallProgress?: InstallProgressReporter;
  }) {
    this.configPath = configPath;
    this.stateDir = join(dirname(configPath), 'desktop');
    this.historyPath = join(this.stateDir, 'history.json');
    this.schedulerLogPath = join(this.stateDir, 'scheduler.log');
    this.scheduler = new LaunchAgentScheduler({
      metadataPath: join(this.stateDir, 'schedule.json'),
      launchAgentPath: join(homedir(), 'Library', 'LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`),
      logPath: this.schedulerLogPath,
      configPath,
      executablePath,
      scheduledEntryPath,
    });
    this.qualityScheduler = new LaunchAgentScheduler({
      metadataPath: join(this.stateDir, 'quality-schedule.json'),
      launchAgentPath: join(homedir(), 'Library', 'LaunchAgents', `${QUALITY_AGENT_LABEL}.plist`),
      logPath: join(this.stateDir, 'quality.log'),
      configPath, executablePath, scheduledEntryPath, task: 'quality',
    });
    this.dependencies = { ...defaultDependencies, ...dependencies };
    this.reportInstallProgress = onInstallProgress;
  }

  private emitInstallProgress(event: InstallProgressEvent) {
    this.reportInstallProgress?.(event);
  }

  private async loadConfig() {
    return loadCliConfig({ cwd: homedir(), configPath: this.configPath });
  }

  private async updateConfig(patch: CliConfigInput) {
    const raw = (await pathExists(this.configPath)) ? await readJsonFile<CliConfigInput>(this.configPath) : {};
    await this.dependencies.writeConfigFile(this.configPath, `${JSON.stringify({ ...raw, ...patch }, null, 2)}\n`);
  }

  private async restoreMihomoServiceState(
    config: CliConfig,
    status: Awaited<ReturnType<typeof getMihomoServiceStatus>>,
  ) {
    if (status.loaded) {
      await this.dependencies.installMihomoService(config);
      return;
    }
    if (status.installed) {
      await this.dependencies.installMihomoService(config);
      await this.dependencies.stopMihomoService();
      return;
    }
    await this.dependencies.stopMihomoService({ uninstall: true });
  }

  async saveSources(input: { subscriptionUrls: string[]; subscriptionNames?: string[]; subscriptionOptions?: SubscriptionOptions[]; vlessNodes: string[] }) {
    const loaded = await this.loadConfig();
    const seenSubscriptions = new Set<string>();
    const subscriptions = input.subscriptionUrls
      .map((value, index) => ({
        url: value.trim(),
        name: input.subscriptionNames?.[index]?.trim() ?? '',
        options: normalizeSubscriptionOptions(input.subscriptionOptions?.[index] ?? subscriptionOptionsForUrl(loaded.config, value)),
      }))
      .filter((entry) => {
        if (!entry.url || seenSubscriptions.has(entry.url)) return false;
        seenSubscriptions.add(entry.url);
        return true;
      });
    const subscriptionUrls = subscriptions.map((entry) => entry.url);
    const subscriptionNames = subscriptions.map((entry) => entry.name);
    const subscriptionOptions = subscriptions.map(entry => entry.options);
    const vlessNodes = uniqueLines(input.vlessNodes);
    validateSources(subscriptionUrls, vlessNodes, loaded.config.runtimeMode);
    await withDirectoryLock(join(loaded.config.outputDir, '.subscription-operation.lock'), async () => {
      await this.updateConfig({ subscriptionUrl: '', subscriptionUrls, subscriptionNames, subscriptionOptions, vlessNodes });
      await pruneSubscriptionCache(loaded.config, subscriptionUrls);
    });
    return this.getState();
  }

  async previewSourceFilters(input: { subscriptionUrl: string; options: SubscriptionOptions }) {
    const { config } = await this.loadConfig();
    const cache = await readSubscriptionCache(config, input.subscriptionUrl.trim());
    if (!cache?.lastSuccessAt) return { available: false, total: 0, matched: 0, skipped: 0, protocolCounts: {}, requiresRefresh: false };
    const savedOptions = normalizeSubscriptionOptions(input.options);
    const options = config.runtimeMode === 'surge-native' ? savedOptions : { ...savedOptions, protocols: undefined };
    const protocolCounts = cache.protocolCounts ?? subscriptionProtocolCounts(cache.nodes);
    return {
      available: true,
      total: cache.protocolCounts ? Object.values(protocolCounts).reduce((sum, count) => sum + count, 0) : cache.sourceCount ?? cache.nodes.length,
      matched: !options.skipUnsupported && cache.skippedCount ? 0 : filterSubscriptionNodes(cache.nodes, options).length,
      skipped: cache.skippedCount ?? 0,
      protocolCounts,
      requiresRefresh: !subscriptionCacheCoversProtocols(cache.protocols, options, config.runtimeMode),
    };
  }

  async saveSettings(input: DesktopConfigView) {
    const anytlsSniOverrides = input.anytlsSniOverrides === undefined ? undefined : normalizeAnyTlsSniOverrides(input.anytlsSniOverrides);
    const portStart = Number(input.portStart);
    const backupKeep = Number(input.backupKeep);
    const connectTimeoutSeconds = Number(input.connectTimeoutSeconds);
    const mihomoControllerPort = Number(input.mihomoControllerPort);
    const subscriptionProxyUrl = input.subscriptionProxyUrl.trim();
    if (!Number.isInteger(portStart) || portStart < 1024 || portStart > 65535) {
      throw new Error('起始端口必须在 1024 到 65535 之间。');
    }
    if (!Number.isInteger(backupKeep) || backupKeep < 1 || backupKeep > 200) {
      throw new Error('备份数量必须在 1 到 200 之间。');
    }
    if (!Number.isInteger(connectTimeoutSeconds) || connectTimeoutSeconds < 1 || connectTimeoutSeconds > 300) {
      throw new Error('连接超时必须在 1 到 300 秒之间。');
    }
    if (!Number.isInteger(mihomoControllerPort) || mihomoControllerPort < 1024 || mihomoControllerPort > 65535) {
      throw new Error('Mihomo controller 端口必须在 1024 到 65535 之间。');
    }
    if (!['silent', 'error', 'warning', 'info', 'debug'].includes(input.mihomoLogLevel)) {
      throw new Error('Mihomo 日志级别无效。');
    }
    if (!['inherit', 'dns', 'doh', 'dot', 'system'].includes(input.mihomoDnsMode)) {
      throw new Error('Mihomo 节点 DNS 模式无效。');
    }
    if (subscriptionProxyUrl) {
      let proxy: URL;
      try {
        proxy = new URL(subscriptionProxyUrl);
      } catch {
        throw new Error('订阅代理地址格式无效，请使用 http:// 或 https:// 地址。');
      }
      if (!['http:', 'https:'].includes(proxy.protocol) || proxy.toString().includes('@')) {
        throw new Error('订阅代理仅支持不带认证信息的 HTTP 或 HTTPS 地址。');
      }
    }

    const policyGroupName = input.policyGroupName.trim() || 'VLESS';
    const policyGroupTargets = uniqueLines(input.policyGroupTargets).filter((name) => name !== policyGroupName);
    const policyGroupExclusions = uniqueLines(input.policyGroupExclusions ?? []).filter(
      (name) => name !== policyGroupName && !policyGroupTargets.includes(name),
    );
    const validPolicyGroupTargetModes = new Set(['auto', 'merge', 'reference']);
    const policyGroupTargetModes = Object.fromEntries(
      policyGroupTargets.map((name) => {
        const mode = input.policyGroupTargetModes?.[name] ?? 'auto';
        if (!validPolicyGroupTargetModes.has(mode)) {
          throw new Error(`策略组接入方式无效：${name}`);
        }
        return [name, mode];
      }),
    );
    const invalidPolicyGroupName = [policyGroupName, ...policyGroupTargets, ...policyGroupExclusions].find((name) =>
      /[=,\r\n]/.test(name),
    );
    if (invalidPolicyGroupName) {
      throw new Error(`策略组名称不能包含逗号、等号或换行：${invalidPolicyGroupName}`);
    }

    const dohEndpoint = input.addressResolverDohEndpoint.trim();
    const dnsServers = uniqueLines(input.addressResolverDnsServers);
    const mihomoDohEndpoint = input.mihomoDohEndpoint.trim();
    const mihomoDnsServers = uniqueLines(input.mihomoDnsServers);
    if (input.addressResolverStrategy === 'doh' || input.addressResolverStrategy === 'dot') {
      let url: URL;
      try {
        url = new URL(dohEndpoint);
      } catch {
        throw new Error('加密 DNS 地址格式无效。');
      }
      const expectedProtocol = input.addressResolverStrategy === 'dot' ? 'tls:' : 'https:';
      if (url.protocol !== expectedProtocol) {
        throw new Error(input.addressResolverStrategy === 'dot' ? 'DoT 地址必须使用 tls://。' : 'DoH 地址必须使用 HTTPS。');
      }
    }
    if (input.addressResolverStrategy === 'dns') {
      if (dnsServers.length === 0) {
        throw new Error('请至少填写一个 DNS 服务器。');
      }
      try {
        new Resolver().setServers(dnsServers);
      } catch {
        throw new Error('指定 DNS 中包含无效地址。');
      }
    }
    if (input.mihomoDnsMode === 'doh' || input.mihomoDnsMode === 'dot') {
      let url: URL;
      try {
        url = new URL(mihomoDohEndpoint);
      } catch {
        throw new Error('Mihomo 加密 DNS 地址格式无效。');
      }
      const expectedProtocol = input.mihomoDnsMode === 'dot' ? 'tls:' : 'https:';
      if (url.protocol !== expectedProtocol) {
        throw new Error(input.mihomoDnsMode === 'dot' ? 'Mihomo DoT 地址必须使用 tls://。' : 'Mihomo DoH 地址必须使用 HTTPS。');
      }
    }
    if (input.mihomoDnsMode === 'dns') {
      if (mihomoDnsServers.length === 0) {
        throw new Error('请至少填写一个 Mihomo DNS 服务器。');
      }
      try {
        new Resolver().setServers(mihomoDnsServers);
      } catch {
        throw new Error('Mihomo 指定 DNS 中包含无效地址。');
      }
    }
    const udpTestTarget = input.udpTestTarget.trim() || 'apple.com@8.8.8.8';
    if (input.udpRelay && input.udpTestEnabled) {
      const parts = udpTestTarget.split('@');
      if (parts.length !== 2 || !parts[0] || /\s/.test(parts[0]) || !isIPv4(parts[1] ?? '')) {
        throw new Error('UDP 测试目标格式应为域名@IPv4，例如 apple.com@8.8.8.8。');
      }
    }

    const loaded = await this.loadConfig();
    await this.updateConfig({
      surgeConfigPath: input.surgeConfigPath.trim(),
      anytlsSniOverrides: anytlsSniOverrides ?? loaded.config.anytlsSniOverrides,
      singBoxBinary: input.singBoxBinary.trim(),
      mihomo: {
        ...loaded.config.mihomo,
        binary: input.mihomoBinary.trim(),
        dataDir: input.mihomoDataDir.trim(),
        controllerPort: mihomoControllerPort,
        autoStart: Boolean(input.mihomoAutoStart),
        logLevel: input.mihomoLogLevel,
        dnsMode: input.mihomoDnsMode,
        dnsServers: mihomoDnsServers,
        dohEndpoint: mihomoDohEndpoint,
        dnsIpv6: Boolean(input.mihomoDnsIpv6),
        tcpConcurrent: Boolean(input.mihomoTcpConcurrent),
      },
      policyGroupName,
      policyGroupTargets,
      policyGroupExclusions,
      policyGroupTargetModes,
      portStart,
      backupKeep,
      autoReload: Boolean(input.autoReload),
      udpRelay: Boolean(input.udpRelay),
      udpTestEnabled: Boolean(input.udpRelay && input.udpTestEnabled),
      udpTestTarget,
      tcpFastOpen: Boolean(input.tcpFastOpen),
      connectTimeoutEnabled: Boolean(input.connectTimeoutEnabled),
      connectTimeoutSeconds,
      subscriptionProxyUrl,
      addressResolver: {
        strategy: input.addressResolverStrategy,
        dohEndpoint,
        dnsServers,
        filterSurgeFakeIp: Boolean(input.addressResolverFilterSurgeFakeIp),
      },
    });
    return this.getState();
  }

  private async listBackups(backupDir: string) {
    try {
      const entries = await readdir(backupDir, { withFileTypes: true });
      const backups = await Promise.all(
        entries
          .filter((entry) => entry.isFile() && entry.name.endsWith('.conf'))
          .map(async (entry) => {
            const path = join(backupDir, entry.name);
            const info = await stat(path);
            return {
              path,
              name: entry.name,
              modifiedAt: info.mtime.toISOString(),
              size: info.size,
            };
          }),
      );
      return backups.sort((left, right) => right.name.localeCompare(left.name));
    } catch {
      return [];
    }
  }

  private async countNodes(outputDir: string) {
    try {
      const entries = await readdir(outputDir);
      return entries.filter((entry) => /^sing-box\[\d+\]\.json$/.test(entry)).length;
    } catch {
      return 0;
    }
  }

  private async countNativeNodes(config: CliConfig) {
    if (!config.surgeConfigPath) return 0;
    const profile = await readTextFile(config.surgeConfigPath).catch(() => '');
    const block = profile.match(/# vless start([\s\S]*?)# vless end/);
    return block?.[1]?.split('\n').filter((line) => /^\s*[^#].*=\s*(?:vless|ss|vmess|trojan|anytls|hysteria2|tuic(?:-v5)?)\s*,/i.test(line)).length ?? 0;
  }

  private async countMihomoNodes(config: CliConfig) {
    return (await readMihomoNodes(config).catch(() => [])).length;
  }

  private async listDiagnosticNodes(config: CliConfig): Promise<Array<{ name: string; port: number; policy?: string }>> {
    if (config.runtimeMode === 'mihomo') {
      return readMihomoNodes(config).then(nodes => nodes.map(({ name, port }) => ({ name, port }))).catch(() => []);
    }
    if (config.runtimeMode === 'external') {
      const entries = await readdir(config.outputDir).catch(() => []);
      const nodes: Array<{ name: string; port: number }> = [];
      for (const entry of entries.filter(value => /^sing-box\[\d+\]\.json$/.test(value))) {
        try {
          const document = JSON.parse(await readTextFile(join(config.outputDir, entry))) as { outbounds?: Array<{ tag?: string }>; inbounds?: Array<{ listen_port?: number }> };
          const name = document.outbounds?.[0]?.tag;
          const port = document.inbounds?.[0]?.listen_port;
          if (name && typeof port === 'number' && Number.isInteger(port)) nodes.push({ name, port });
        } catch { /* Ignore incomplete staging files. */ }
      }
      return nodes;
    }
    const profile = await readTextFile(config.surgeConfigPath).catch(() => '');
    const block = profile.match(/# vless start([\s\S]*?)# vless end/)?.[1] ?? '';
    return block.split('\n').flatMap((line, index) => {
      const match = line.match(/^\s*(.*?)\s*=\s*(?:vless|ss|vmess|trojan|anytls|hysteria2|tuic(?:-v5)?)\s*,/i);
      return match?.[1]?.trim() ? [{ name: match[1].trim(), port: -(index + 1), policy: match[1].trim() }] : [];
    });
  }

  private async singBoxStatus(binaryPath: string, includeLatest = false) {
    const homebrewPath = await findHomebrew();
    const managedSingBoxPath = join(dirname(this.configPath), 'bin', 'sing-box');
    const localStatus = await inspectSingBoxVersion({
      binaryPath,
      managedPath: managedSingBoxPath,
      brewPath: homebrewPath,
    });
    if (!includeLatest) return { homebrewPath, managedSingBoxPath, status: localStatus };

    if (this.latestSingBoxCache && this.latestSingBoxCache.expiresAt > Date.now()) {
      const latestVersion = this.latestSingBoxCache.version;
      return {
        homebrewPath,
        managedSingBoxPath,
        status: {
          ...localStatus,
          latestVersion,
          updateAvailable: localStatus.currentVersion
            ? compareVersions(localStatus.currentVersion, latestVersion) < 0
            : undefined,
        },
      };
    }

    const status = await inspectSingBoxVersion({
      binaryPath,
      managedPath: managedSingBoxPath,
      brewPath: homebrewPath,
      includeLatest: true,
    });
    if (status.latestVersion) {
      this.latestSingBoxCache = { version: status.latestVersion, expiresAt: Date.now() + 6 * 60 * 60 * 1000 };
    }
    return { homebrewPath, managedSingBoxPath, status };
  }

  private async mihomoStatus(binaryPath: string, includeLatest = false) {
    const homebrewPath = await findHomebrew();
    const managedMihomoPath = join(dirname(this.configPath), 'bin', 'mihomo');
    return {
      homebrewPath,
      managedMihomoPath,
      status: await inspectMihomoVersion({
        binaryPath,
        managedPath: managedMihomoPath,
        brewPath: homebrewPath,
        includeLatest,
      }),
    };
  }

  private async listAnyTlsNodes(config: CliConfig) {
    if (config.runtimeMode !== 'surge-native') return [];
    const urls = [config.subscriptionUrl, ...(config.subscriptionUrls ?? [])].filter((value): value is string => Boolean(value));
    const cached = await Promise.all(urls.map(async url => {
      const options = subscriptionOptionsForUrl(config, url);
      const cache = options.enabled ? await readSubscriptionCache(config, url) : undefined;
      return cache ? filterSubscriptionNodes(cache.nodes, options) : [];
    }));
    const nodes = new Map<string, DesktopState['anytlsNodes'][number]>();
    for (const link of [...cached.flat(), ...(config.vlessNodes ?? [])]) {
      if (!/^anytls:\/\//i.test(link)) continue;
      try {
        const node = parseNativeProxy(link, 0);
        nodes.set(anyTlsEndpointKey(node.server, node.server_port), {
          name: node.tag, server: node.server, port: node.server_port, sourceSni: node.parameters.sni ?? '',
          sourceCertificateVerifyName: node.parameters['server-cert-verify-name'] ?? '',
          sourceReuse: node.parameters.reuse !== 'false',
        });
      } catch { /* Invalid source nodes are reported by preview and sync. */ }
    }
    return [...nodes.values()];
  }

  async getState(): Promise<DesktopState> {
    const loaded = await this.loadConfig();
    const [
      dependency,
      mihomoDependency,
      mihomoService,
      doctorCapture,
      profiles,
      surgeText,
      nodeCount,
      backups,
      history,
      schedule,
      schedulerLog,
      mihomoLogs,
      subscriptionStatuses,
      diagnosticNodes,
      anytlsNodes,
      quality,
    ] = await Promise.all([
      this.singBoxStatus(loaded.config.singBoxBinary),
      this.mihomoStatus(loaded.config.mihomo.binary),
      getMihomoServiceStatus(loaded.config),
      captureConsole(() => doctorBridge(loaded.config)),
      listSurgeProfiles(),
      loaded.config.surgeConfigPath ? readTextFile(loaded.config.surgeConfigPath).catch(() => '') : Promise.resolve(''),
      loaded.config.runtimeMode === 'mihomo'
        ? this.countMihomoNodes(loaded.config)
        : loaded.config.runtimeMode === 'surge-native'
          ? this.countNativeNodes(loaded.config)
          : this.countNodes(loaded.config.outputDir),
      this.listBackups(loaded.config.backupDir),
      readHistory(this.historyPath),
      this.scheduler.getSettings(),
      readLogTail(this.schedulerLogPath),
      Promise.all([
        readLogTail(join(loaded.config.mihomo.dataDir, 'logs', 'mihomo.log'), 32 * 1024),
        readLogTail(join(loaded.config.mihomo.dataDir, 'logs', 'mihomo-error.log'), 32 * 1024),
      ]),
      readSubscriptionStatuses(loaded.config, [loaded.config.subscriptionUrl, ...(loaded.config.subscriptionUrls ?? [])].filter((value): value is string => Boolean(value))),
      this.listDiagnosticNodes(loaded.config),
      this.listAnyTlsNodes(loaded.config),
      getQualityView(loaded.config),
    ]);

    return {
      configPath: loaded.configPath,
      configExists: loaded.exists,
      runtimeModeConfirmed: loaded.config.runtimeModeConfirmed,
      config: {
        runtimeMode: loaded.config.runtimeMode,
        subscriptionUrls: [loaded.config.subscriptionUrl, ...(loaded.config.subscriptionUrls ?? [])].filter(
          (value): value is string => Boolean(value),
        ),
        subscriptionNames: [
          ...(loaded.config.subscriptionUrl ? [''] : []),
          ...(loaded.config.subscriptionUrls ?? []).map(
            (_, index) => loaded.config.subscriptionNames?.[index]?.trim() ?? '',
          ),
        ],
        subscriptionOptions: [
          ...(loaded.config.subscriptionUrl ? [subscriptionOptionsForUrl(loaded.config, loaded.config.subscriptionUrl)] : []),
          ...(loaded.config.subscriptionUrls ?? []).map((_, index) => normalizeSubscriptionOptions(loaded.config.subscriptionOptions?.[index])),
        ],
        vlessNodes: loaded.config.vlessNodes ?? [],
        anytlsSniOverrides: loaded.config.anytlsSniOverrides,
        surgeConfigPath: loaded.config.surgeConfigPath,
        singBoxBinary: loaded.config.singBoxBinary,
        mihomoBinary: loaded.config.mihomo.binary,
        mihomoDataDir: loaded.config.mihomo.dataDir,
        mihomoControllerPort: loaded.config.mihomo.controllerPort,
        mihomoAutoStart: loaded.config.mihomo.autoStart,
        mihomoLogLevel: loaded.config.mihomo.logLevel,
        mihomoDnsMode: loaded.config.mihomo.dnsMode,
        mihomoDnsServers: loaded.config.mihomo.dnsServers,
        mihomoDohEndpoint: loaded.config.mihomo.dohEndpoint,
        mihomoDnsIpv6: loaded.config.mihomo.dnsIpv6,
        mihomoTcpConcurrent: loaded.config.mihomo.tcpConcurrent,
        policyGroupName: loaded.config.policyGroupName,
        policyGroupTargets: loaded.config.policyGroupTargets,
        policyGroupExclusions: loaded.config.policyGroupExclusions,
        policyGroupTargetModes: loaded.config.policyGroupTargetModes,
        portStart: loaded.config.portStart,
        backupKeep: loaded.config.backupKeep,
        autoReload: loaded.config.autoReload,
        udpRelay: loaded.config.udpRelay,
        udpTestEnabled: loaded.config.udpTestEnabled,
        udpTestTarget: loaded.config.udpTestTarget,
        tcpFastOpen: loaded.config.tcpFastOpen,
        connectTimeoutEnabled: loaded.config.connectTimeoutEnabled,
        connectTimeoutSeconds: loaded.config.connectTimeoutSeconds,
        subscriptionProxyUrl: loaded.config.subscriptionProxyUrl,
        addressResolverStrategy: loaded.config.addressResolver.strategy,
        addressResolverDohEndpoint: loaded.config.addressResolver.dohEndpoint,
        addressResolverDnsServers: loaded.config.addressResolver.dnsServers,
        addressResolverFilterSurgeFakeIp: loaded.config.addressResolver.filterSurgeFakeIp,
      },
      doctor: doctorCapture.result,
      nodeCount,
      subscriptionStatuses,
      diagnosticNodes,
      anytlsNodes,
      quality,
      backups: backups.slice(0, 20),
      history,
      schedule,
      schedulerLog,
      mihomoLogs: { output: mihomoLogs[0], error: mihomoLogs[1] },
      profiles: profiles.map((profile) => ({ path: profile.path, modifiedAt: new Date(profile.mtimeMs).toISOString() })),
      policyGroups: inspectPolicyGroups({ surgeText, policyGroupName: loaded.config.policyGroupName }),
      environment: {
        homebrewPath: dependency.homebrewPath,
        managedSingBoxPath: dependency.managedSingBoxPath,
        managedMihomoPath: mihomoDependency.managedMihomoPath,
        singBox: dependency.status,
        mihomo: mihomoDependency.status,
        mihomoService,
        controllerSecretConfigured: Boolean(loaded.config.mihomo.controllerSecret),
      },
    };
  }

  async checkSingBoxUpdate() {
    const loaded = await this.loadConfig();
    return (await this.singBoxStatus(loaded.config.singBoxBinary, true)).status;
  }

  async inspectPolicyGroups(input: { surgeConfigPath: string; policyGroupName: string }) {
    const surgeConfigPath = input.surgeConfigPath.trim();
    if (!surgeConfigPath) {
      throw new Error('请先选择 Surge 配置文件。');
    }
    const surgeText = await readTextFile(surgeConfigPath);
    return inspectPolicyGroups({ surgeText, policyGroupName: input.policyGroupName.trim() || 'VLESS' });
  }

  async repairCheck(check: RepairableCheck): Promise<ActionResult> {
    if (this.operationRunning) {
      return { success: false, message: '已有一个任务正在执行。', output: '' };
    }

    this.operationRunning = true;
    try {
      const loaded = await this.loadConfig();
      let message = '';
      let output = '';

      if (check === 'surgeConfigPath') {
        const profile = (await listSurgeProfiles())[0];
        if (!profile) {
          throw new Error('没有自动找到 Surge 配置，请在设置中手动选择。');
        }
        await this.updateConfig({ surgeConfigPath: profile.path });
        message = '已选择最近使用的 Surge 配置。';
        output = profile.path;
      } else if (check === 'outputDir' || check === 'backupDir' || check === 'mihomo-data-dir') {
        const path =
          check === 'outputDir'
            ? loaded.config.outputDir
            : check === 'mihomo-data-dir'
              ? loaded.config.mihomo.dataDir
              : loaded.config.backupDir;
        await mkdir(path, { recursive: true, mode: 0o700 });
        message =
          check === 'outputDir'
            ? '节点目录已创建。'
            : check === 'mihomo-data-dir'
              ? 'Mihomo 数据目录已创建。'
              : '备份目录已创建。';
        output = path;
      } else if (
        check === 'mihomo-launch-agent' ||
        check === 'mihomo-controller' ||
        check === 'mihomo-listeners'
      ) {
        if (!(await pathExists(join(loaded.config.mihomo.dataDir, 'config.yaml')))) {
          throw new Error('请先执行一次 Mihomo 同步，生成并校验 config.yaml。');
        }
        if (check === 'mihomo-launch-agent') {
          await installMihomoLaunchAgent(loaded.config);
          message = 'Mihomo LaunchAgent 已安装并启动。';
        } else {
          await restartMihomoLaunchAgent(loaded.config);
          message = check === 'mihomo-controller' ? 'Mihomo 已重启，正在重新连接 Controller。' : 'Mihomo 已重启，listener 已重建。';
        }
        output = message;
      } else if (check === 'mihomo-update-lock') {
        const installDir = join(dirname(this.configPath), 'bin');
        const status = await getMihomoServiceStatus(loaded.config);
        if (status.loaded || status.controllerReady) {
          throw new Error('Mihomo 服务仍在运行，请先停止服务后再恢复更新事务。');
        }
        const result = await recoverMihomoUpdate({ installDir });
        message = '已恢复中断的 Mihomo 更新事务。';
        output = `${result.path}\n来源：${result.source}`;
      } else {
        if (!loaded.config.surgeConfigPath || !(await pathExists(loaded.config.surgeConfigPath))) {
          throw new Error('请先选择有效的 Surge 配置文件。');
        }
        const section =
          check === 'proxy-section' ? '[Proxy]' : check === 'rule-section' ? '[Rule]' : '[Proxy Group]';
        const source = await readTextFile(loaded.config.surgeConfigPath);
        if (source.includes(section)) {
          message = `${section} 已存在。`;
          output = loaded.config.surgeConfigPath;
        } else {
          const backupPath = await backupSurgeProfile(loaded.config);
          const updated = `${source.replace(/\s*$/, '')}\n\n${section}\n`;
          await writeTextFile(loaded.config.surgeConfigPath, updated);
          message = `已补齐 ${section}。`;
          output = `备份：${backupPath}\n配置：${loaded.config.surgeConfigPath}`;
        }
      }

      await recordActivity(this.historyPath, {
        action: 'repair-environment',
        success: true,
        message,
        output,
      });
      return { success: true, message, output };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await recordActivity(this.historyPath, {
        action: 'repair-environment',
        success: false,
        message,
        output: message,
      });
      return { success: false, message, output: message };
    } finally {
      this.operationRunning = false;
    }
  }

  async installSingBox(method: SingBoxInstallMethod): Promise<ActionResult> {
    if (this.operationRunning) {
      return { success: false, message: '已有一个任务正在执行。', output: '' };
    }

    this.operationRunning = true;
    let activityAction: 'install-sing-box' | 'update-sing-box' = 'install-sing-box';
    try {
      const loaded = await this.loadConfig();
      const before = await this.singBoxStatus(loaded.config.singBoxBinary);
      const result =
        method === 'direct'
          ? await installOfficialSingBox(
              join(dirname(this.configPath), 'bin'),
              loaded.config.outputDir,
              (event) => this.emitInstallProgress(event),
            )
          : await installSingBoxWithHomebrew((event) => this.emitInstallProgress(event));
      await this.updateConfig({ singBoxBinary: result.path });
      this.latestSingBoxCache = undefined;
      activityAction = before.status.installed ? 'update-sing-box' : 'install-sing-box';
      const message = before.status.installed ? `sing-box 已更新到 ${result.version}。` : `sing-box ${result.version} 已安装。`;
      await recordActivity(this.historyPath, {
        action: activityAction,
        success: true,
        message,
        output: result.output,
      });
      this.emitInstallProgress({
        target: 'sing-box',
        method,
        phase: 'complete',
        message,
        detail: result.path,
        percent: 100,
      });
      return { success: true, message, output: result.output };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.emitInstallProgress({ target: 'sing-box', method, phase: 'failed', message, detail: message });
      await recordActivity(this.historyPath, {
        action: activityAction,
        success: false,
        message,
        output: message,
      });
      return { success: false, message, output: message };
    } finally {
      this.operationRunning = false;
    }
  }

  async rollbackSingBox(): Promise<ActionResult> {
    if (this.operationRunning) {
      return { success: false, message: '已有一个任务正在执行。', output: '' };
    }

    this.operationRunning = true;
    try {
      const loaded = await this.loadConfig();
      const result = await rollbackOfficialSingBox(join(dirname(this.configPath), 'bin'), loaded.config.outputDir);
      await this.updateConfig({ singBoxBinary: result.path });
      this.latestSingBoxCache = undefined;
      const message = `sing-box 已回退到 ${result.version}。`;
      await recordActivity(this.historyPath, {
        action: 'rollback-sing-box',
        success: true,
        message,
        output: result.output,
      });
      return { success: true, message, output: result.output };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await recordActivity(this.historyPath, {
        action: 'rollback-sing-box',
        success: false,
        message,
        output: message,
      });
      return { success: false, message, output: message };
    } finally {
      this.operationRunning = false;
    }
  }

  async checkMihomoUpdate() {
    const loaded = await this.loadConfig();
    return (await this.mihomoStatus(loaded.config.mihomo.binary, true)).status;
  }

  async diagnoseNode(input: { port: number; name: string; policy?: string }) {
    if (this.operationRunning) throw new Error('已有一个任务正在执行。');
    this.operationRunning = true;
    try {
      const { config } = await this.loadConfig();
      assertRuntimeModeConfirmed(config);
      return await withBridgeOperation(config, async () => {
        if (!input || !Number.isInteger(input.port) || typeof input.name !== 'string') throw new Error('节点已变化，请刷新后重试。');
        const nodes = await this.listDiagnosticNodes(config);
        const node = nodes.find(entry => entry.port === input.port && entry.name === input.name);
        if (!input || !node) throw new Error('节点已变化，请刷新后重试。');
        const policy = node.policy || node.name;
        // An External listener can be cold until Surge sends its first request.
        const externalDownload = config.runtimeMode === 'external' ? await measureNodeDownload(config, policy) : undefined;
        const result = config.runtimeMode !== 'surge-native'
          ? await diagnoseMihomoNode({ port: node.port, udpEnabled: config.udpRelay, udpTarget: config.udpTestTarget })
          : await this.diagnoseNativePolicy(config, policy);
        const download = externalDownload ?? await measureNodeDownload(config, policy);
        return { ...result, download };
      });
    } finally { this.operationRunning = false; }
  }

  private async diagnoseNativePolicy(config: CliConfig, policy: string) {
    const cli = await findSurgeCli();
    if (!cli) throw new Error('未找到 Surge CLI，无法测试原生策略。');
    return diagnoseNativeNode({ cli, policy, cwd: dirname(config.surgeConfigPath) });
  }

  async runQuality(input: QualityCommand, progress: (event: QualityProgress) => void) {
    if (this.operationRunning) throw new Error('已有一个任务正在执行。');
    this.operationRunning = true;
    try {
      const { config } = await this.loadConfig();
      assertRuntimeModeConfirmed(config);
      if (input?.action === 'preview') {
        this.qualityAbort = new AbortController();
        return await runQualityRound(config, { settings: input.settings, signal: this.qualityAbort.signal, progress });
      }
      if (input?.action !== 'enable' && input?.action !== 'pause') throw new Error('无效的节点优选操作。');
      return await setQualityApproval(config, input.action === 'enable', enabled => enabled
        ? this.qualityScheduler.save({ ...DEFAULT_SCHEDULE, enabled: true, intervalHours: 1 })
        : this.qualityScheduler.disable());
    } finally {
      this.qualityAbort = undefined;
      this.operationRunning = false;
    }
  }

  async setQualityLock(input: { id: string; locked: boolean }) {
    if (this.operationRunning) throw new Error('已有一个任务正在执行。');
    this.operationRunning = true;
    try {
      const { config } = await this.loadConfig();
      assertRuntimeModeConfirmed(config);
      return await setQualityLock(config, input?.id, input?.locked);
    } finally {
      this.operationRunning = false;
    }
  }

  stopQuality() {
    this.qualityAbort?.abort();
  }

  async installMihomo(method: MihomoInstallMethod): Promise<ActionResult> {
    if (this.operationRunning) return { success: false, message: '已有一个任务正在执行。', output: '' };
    this.operationRunning = true;
    let activityAction: 'install-mihomo' | 'update-mihomo' = 'install-mihomo';
    try {
      const loaded = await this.loadConfig();
      const before = await this.mihomoStatus(loaded.config.mihomo.binary);
      const result = await withBridgeOperation(loaded.config, () => installAndVerifyMihomo({
        config: loaded.config,
        installDir: join(dirname(this.configPath), 'bin'),
        method,
        reportProgress: event => this.emitInstallProgress(event),
        saveBinaryPath: binary => this.updateConfig({ mihomo: { ...loaded.config.mihomo, binary } }),
      }));
      activityAction = before.status.installed ? 'update-mihomo' : 'install-mihomo';
      const message = `${before.status.installed ? 'Mihomo 已更新到' : 'Mihomo 已安装'} ${result.version}。${result.runtimeVerified
        ? '运行版本已验证。' : '服务未启动，运行状态尚未验证。'}`;
      await recordActivity(this.historyPath, { action: activityAction, success: true, message, output: result.output });
      this.emitInstallProgress({
        target: 'mihomo',
        method,
        phase: 'complete',
        message,
        detail: result.path,
        percent: 100,
      });
      return { success: true, message, output: result.output };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.emitInstallProgress({ target: 'mihomo', method, phase: 'failed', message, detail: message });
      await recordActivity(this.historyPath, { action: activityAction, success: false, message, output: message });
      return { success: false, message, output: message };
    } finally {
      this.operationRunning = false;
    }
  }

  async rollbackMihomo(): Promise<ActionResult> {
    if (this.operationRunning) return { success: false, message: '已有一个任务正在执行。', output: '' };
    this.operationRunning = true;
    try {
      const result = await rollbackOfficialMihomo(join(dirname(this.configPath), 'bin'));
      const loaded = await this.loadConfig();
      await this.updateConfig({ mihomo: { ...loaded.config.mihomo, binary: result.path } });
      if (loaded.config.runtimeMode === 'mihomo') await restartMihomoLaunchAgent({ ...loaded.config, mihomo: { ...loaded.config.mihomo, binary: result.path } });
      const message = `Mihomo 已回退到 ${result.version}。`;
      await recordActivity(this.historyPath, { action: 'rollback-mihomo', success: true, message, output: result.output });
      return { success: true, message, output: result.output };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await recordActivity(this.historyPath, { action: 'rollback-mihomo', success: false, message, output: message });
      return { success: false, message, output: message };
    } finally {
      this.operationRunning = false;
    }
  }

  async controlMihomo(action: MihomoServiceAction): Promise<ActionResult> {
    if (this.operationRunning) return { success: false, message: '已有一个任务正在执行。', output: '' };
    this.operationRunning = true;
    try {
      const loaded = await this.loadConfig();
      if (action === 'stop') await stopMihomoLaunchAgent();
      else if (action === 'restart') await restartMihomoLaunchAgent(loaded.config);
      else await installMihomoLaunchAgent(loaded.config);
      const message = action === 'stop' ? 'Mihomo 后台服务已停止。' : action === 'restart' ? 'Mihomo 后台服务已重启。' : 'Mihomo 后台服务已启动。';
      await recordActivity(this.historyPath, {
        action: action === 'stop' ? 'stop-mihomo' : 'start-mihomo',
        success: true,
        message,
        output: message,
      });
      return { success: true, message, output: message };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { success: false, message, output: message };
    } finally {
      this.operationRunning = false;
    }
  }

  async switchEngine(targetMode: RuntimeMode): Promise<ActionResult> {
    if (this.operationRunning) return { success: false, message: '已有一个任务正在执行。', output: '' };
    this.operationRunning = true;
    const loaded = await this.loadConfig();

    if (!loaded.config.runtimeModeConfirmed) {
      try {
        if (targetMode !== 'surge-native') {
          const dependency =
            targetMode === 'mihomo'
              ? (await this.mihomoStatus(loaded.config.mihomo.binary)).status
              : (await this.singBoxStatus(loaded.config.singBoxBinary)).status;
          const engineLabel = targetMode === 'mihomo' ? 'Mihomo' : 'sing-box';
          if (!dependency.installed) {
            throw new Error(`请先安装或选择 ${engineLabel} 可执行文件。`);
          }
          if (!dependency.currentVersion) {
            throw new Error(`无法识别 ${engineLabel} 版本，请重新安装或选择正确的可执行文件。`);
          }
        }

        const confirmedConfig =
          targetMode === 'mihomo'
            ? await persistMihomoControllerSecret({ config: loaded.config, configPath: loaded.configPath })
            : loaded.config;
        await this.updateConfig({
          runtimeMode: targetMode,
          runtimeModeConfirmed: true,
          mihomo: confirmedConfig.mihomo,
        });
        const message = `已选择 ${targetMode === 'mihomo' ? 'Mihomo 网关' : targetMode === 'surge-native' ? 'Surge 原生' : 'sing-box External'}。`;
        await recordActivity(this.historyPath, { action: 'switch-engine', success: true, message, output: message });
        return { success: true, message, output: message };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await recordActivity(this.historyPath, { action: 'switch-engine', success: false, message, output: message });
        return { success: false, message, output: message };
      } finally {
        this.operationRunning = false;
      }
    }

    if (loaded.config.runtimeMode === targetMode && loaded.config.runtimeModeConfirmed) {
      this.operationRunning = false;
      return { success: true, message: '当前已经使用该运行引擎。', output: '' };
    }
    const originalConfigExists = await pathExists(loaded.configPath);
    const originalConfigText = originalConfigExists ? await readTextFile(loaded.configPath) : undefined;
    const originalSurgeText = await readTextFile(loaded.config.surgeConfigPath);
    const originalMihomoStatus = await this.dependencies.readMihomoServiceStatus(loaded.config);
    try {
      const baseConfig =
        targetMode === 'mihomo'
          ? await persistMihomoControllerSecret({ config: loaded.config, configPath: loaded.configPath })
          : loaded.config;
      const targetConfig: CliConfig = { ...baseConfig, runtimeMode: targetMode, runtimeModeConfirmed: false };
      if (targetMode === 'mihomo' && originalMihomoStatus.loaded && originalMihomoStatus.serviceMatchesConfig) {
        // Switching engines must create a fresh Mihomo process so stale DNS and connection
        // state cannot make the result depend on a previous engine switch.
        await this.dependencies.stopMihomoService();
      }
      await this.dependencies.switchSync(targetConfig, { dryRun: true });
      if (targetMode === 'external' || targetMode === 'surge-native') {
        await this.dependencies.stopMihomoService();
      }
      const result = await this.dependencies.switchSync(targetConfig);
      await this.updateConfig({ runtimeMode: targetMode, runtimeModeConfirmed: true, mihomo: targetConfig.mihomo });
      if (targetMode === 'external' || targetMode === 'surge-native') await this.dependencies.stopMihomoService({ uninstall: true });
      const message = `运行引擎已切换为 ${targetMode === 'mihomo' ? 'Mihomo 网关' : targetMode === 'surge-native' ? 'Surge 原生' : 'sing-box External'}。`;
      await recordActivity(this.historyPath, { action: 'switch-engine', success: true, message, output: message, count: result.count });
      return { success: true, message, output: message, count: result.count };
    } catch (error) {
      const rollbackErrors: string[] = [];
      await writeTextFile(loaded.config.surgeConfigPath, originalSurgeText).catch((rollbackError) => {
        rollbackErrors.push(`Surge: ${rollbackError instanceof Error ? rollbackError.message : rollbackError}`);
      });
      if (originalConfigText === undefined) {
        await rm(loaded.configPath, { force: true }).catch((rollbackError) => {
          rollbackErrors.push(`配置: ${rollbackError instanceof Error ? rollbackError.message : rollbackError}`);
        });
      } else {
        await this.dependencies.writeConfigFile(loaded.configPath, originalConfigText).catch((rollbackError) => {
          rollbackErrors.push(`配置: ${rollbackError instanceof Error ? rollbackError.message : rollbackError}`);
        });
      }
      await this.restoreMihomoServiceState(loaded.config, originalMihomoStatus).catch((rollbackError) => {
        rollbackErrors.push(`Mihomo 服务: ${rollbackError instanceof Error ? rollbackError.message : rollbackError}`);
      });
      const cause = error instanceof Error ? error.message : String(error);
      const message = rollbackErrors.length > 0 ? `${cause}；回滚未完整完成：${rollbackErrors.join('；')}` : cause;
      await recordActivity(this.historyPath, { action: 'switch-engine', success: false, message, output: message });
      return { success: false, message, output: message };
    } finally {
      this.operationRunning = false;
    }
  }

  async runAction(action: DesktopAction): Promise<ActionResult> {
    if (this.operationRunning) {
      return { success: false, message: '已有一个任务正在执行。', output: '' };
    }

    this.operationRunning = true;
    const label = ACTION_LABELS[action];
    try {
      const loaded = await this.loadConfig();
      if (action !== 'doctor' && !loaded.config.runtimeModeConfirmed) {
        assertRuntimeModeConfirmed(loaded.config);
      }
      const captured = await captureConsole(async () => {
        switch (action) {
          case 'doctor':
            return doctorBridge(loaded.config);
          case 'preview':
            return syncBridge(loaded.config, { dryRun: true });
          case 'sync':
            return syncBridge(loaded.config);
          case 'rebuild':
            return rebuildBridge(loaded.config);
          case 'restore':
            return restoreSurgeProfileBackup({ config: loaded.config });
          case 'clean':
            return cleanBridge(loaded.config);
        }
      });
      const result = captured.result as { count?: number; preview?: ActionResult['preview'] } | string;
      const count = typeof result === 'object' && result && 'count' in result ? result.count : undefined;
      const preview = typeof result === 'object' && result && 'preview' in result ? result.preview : undefined;
      const doctorFailures =
        action === 'doctor' && typeof result === 'object' && result && 'failures' in result
          ? Number(result.failures)
          : 0;
      const success = doctorFailures === 0;
      const message =
        doctorFailures > 0
          ? `${label}发现 ${doctorFailures} 项问题。`
          : count === undefined
            ? `${label}已完成。`
            : `${label}已完成，共 ${count} 个节点。`;
      await recordActivity(this.historyPath, {
        action,
        success,
        message,
        output: captured.output,
        count,
      });
      return { success, message, output: captured.output, count, preview };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await recordActivity(this.historyPath, {
        action,
        success: false,
        message,
        output: message,
      });
      return { success: false, message, output: message };
    } finally {
      this.operationRunning = false;
    }
  }

  async saveSchedule(input: ScheduleSettings) {
    if (input.enabled) {
      const loaded = await this.loadConfig();
      assertRuntimeModeConfirmed(loaded.config);
      const doctor = await captureConsole(() => doctorBridge(loaded.config));
      if (doctor.result.failures > 0) {
        throw new Error(`请先处理环境检查中的 ${doctor.result.failures} 项问题，再启用定时任务。`);
      }
    }
    return this.scheduler.save(input);
  }

  async disableSchedule() {
    return this.scheduler.disable();
  }

  async clearHistory() {
    return clearHistory(this.historyPath);
  }

  async cleanOldBackups() {
    const loaded = await this.loadConfig();
    const backups = await this.listBackups(loaded.config.backupDir);
    const stale = backups.slice(1);
    await Promise.all(stale.map((backup) => rm(backup.path, { force: true })));
    return {
      deletedCount: stale.length,
      backups: backups.slice(0, 1),
    };
  }
}
