/**
 * [INPUT]: Clash YAML/JSON and runtime-specific subscription options.
 * [OUTPUT]: Protocol counts and selected links, validated only after protocol selection.
 * [POS]: Structured subscription adapter with explicit incompatible-field reporting.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { isAlias, isScalar, parseDocument, Scalar, visit } from 'yaml';
import { SubscriptionError } from './subscription-error';
import { clashNativeProxyToLink } from '../native/clash';
import { parseNativeProxy, proxyProtocolLabel, supportsNativeProtocol, UnsupportedNativeNodeError } from '../native/proxy';
import { clashEchConfig, nativeVlessTlsParameters, normalizeCertificateFingerprint } from '../native/tls';
import { nativePolicyParameters } from '../native/parameters';
import type { SubscriptionProtocol } from '../types/cli-config';
import { acceptsSubscriptionProtocol, subscriptionProtocol } from './subscription-options';

export type SubscriptionParseOptions = {
  skipUnsupported?: boolean;
  onSkipped?: (reason: string) => void;
  native?: boolean;
  onNotice?: (message: string) => void;
  protocols?: SubscriptionProtocol[];
  onProtocol?: (type: string) => void;
};

class UnsupportedNodeError extends SubscriptionError {}

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const string = (value: unknown) => typeof value === 'string' ? value : '';
const enabled = (value: unknown) => value === true || value === 'true' || value === 1;

const clashProxyToVless = (proxy: Record<string, unknown>, index: number, native = false): string => {
  const fail = (reason: string): never => {
    throw new SubscriptionError(`Clash 第 ${index + 1} 个节点：${reason}`);
  };
  const unsupported = (reason: string): never => {
    throw new UnsupportedNodeError(`Clash 第 ${index + 1} 个节点：${reason}`);
  };
  const server = string(proxy.server).trim();
  const uuid = string(proxy.uuid).trim();
  const port = Number(proxy.port);
  if (!server || !uuid || !Number.isInteger(port) || port < 1 || port > 65535) {
    fail('缺少有效的 server、port 或 uuid。');
  }
  let url: URL;
  try {
    url = new URL(`vless://${server.includes(':') && !server.startsWith('[') ? `[${server}]` : server}:${port}`);
    if (url.username || url.password || url.pathname || url.search || url.hash) fail('server 格式无效。');
  } catch {
    return fail('server 格式无效。');
  }
  url.username = encodeURIComponent(uuid);
  url.hash = encodeURIComponent(string(proxy.name));
  const params = url.searchParams;
  params.set('encryption', 'none');

  // These options cannot be represented by the shared sing-box/Mihomo node model.
  for (const key of ['encryption', 'fingerprint', 'certificate', 'private-key', 'name-cert-verify', 'client-cert', 'dialer-proxy']) {
    if (native && ['encryption', 'fingerprint', 'name-cert-verify', 'client-cert'].includes(key)) continue;
    if (proxy[key] && proxy[key] !== 'none') unsupported(`暂不支持 ${key}。`);
  }
  if (native) {
    for (const key of ['encryption', 'name-cert-verify']) {
      if (proxy[key] !== undefined && typeof proxy[key] !== 'string') fail(`${key} 必须为字符串。`);
    }
    for (const [key, value] of Object.entries(nativePolicyParameters(proxy))) params.set(key, value);
    params.set('encryption', string(proxy.encryption) || 'none');
    if (proxy.fingerprint) params.set('pcs', normalizeCertificateFingerprint(proxy.fingerprint));
    if (proxy['name-cert-verify']) params.set('vcn', string(proxy['name-cert-verify']));
    const ech = clashEchConfig(proxy);
    if (ech) params.set('ech-config', ech);
  }
  for (const key of ['shadow-tls-opts', 'restls-opts', 'jls-opts']) {
    if (Object.keys(record(proxy[key])).length) unsupported(`暂不支持 ${key}。`);
  }
  if (!native && (Object.keys(record(proxy['ech-opts'])).length || proxy['ech-config'] !== undefined)) unsupported('暂不支持 ech-opts。');
  if (enabled(record(proxy.smux).enabled)) unsupported('暂不支持 smux。');

  const network = string(proxy.network).toLowerCase() || 'tcp';
  if (!['tcp', 'raw', 'ws', 'grpc', 'httpupgrade', 'xhttp', 'splithttp'].includes(network)) {
    unsupported('暂不支持该 network，仅支持 TCP、WS、gRPC、HTTP Upgrade 和 XHTTP。');
  }
  params.set('type', network === 'splithttp' ? 'xhttp' : network === 'raw' ? 'tcp' : network);
  const ws = record(proxy['ws-opts']);
  const headers = record(ws.headers ?? proxy['ws-headers']);
  if (network === 'ws') {
    if (Object.keys(headers).some((key) => key.toLowerCase() !== 'host')) {
      unsupported('WS 暂不支持 Host 以外的自定义请求头。');
    }
    const host = Object.entries(headers).find(([key]) => key.toLowerCase() === 'host')?.[1];
    if (host !== undefined && typeof host !== 'string') fail('WS Host 必须为字符串。');
    if (host) params.set('host', string(host));
    params.set('path', string(ws.path) || '/');
    if (enabled(ws['v2ray-http-upgrade-fast-open'])) unsupported('暂不支持 HTTP Upgrade fast-open。');
    if (enabled(ws['v2ray-http-upgrade'])) params.set('type', 'httpupgrade');
    const earlyData = Number(ws['max-early-data'] ?? 0);
    if (!Number.isInteger(earlyData) || earlyData < 0) fail('max-early-data 必须为非负整数。');
    if (earlyData > 0) {
      if (params.get('type') !== 'ws') unsupported('HTTP Upgrade 暂不支持 early data。');
      params.set('ed', String(earlyData));
      params.set('eh', string(ws['early-data-header-name']));
    }
  } else if (network === 'grpc') {
    const grpc = record(proxy['grpc-opts']);
    params.set('serviceName', string(grpc['grpc-service-name'] ?? grpc['service-name']));
    if (native && grpc.authority) params.set('authority', string(grpc.authority));
    if (native && grpc.mode) params.set('mode', string(grpc.mode));
  } else if (network === 'httpupgrade') {
    const upgrade = record(proxy['httpupgrade-opts']);
    params.set('path', string(upgrade.path) || '/');
    if (upgrade.host) params.set('host', string(upgrade.host));
  } else if (network === 'xhttp' || network === 'splithttp') {
    const xhttp = record(proxy['xhttp-opts'] ?? proxy['splithttp-opts']);
    params.set('path', string(xhttp.path) || '/');
    if (xhttp.host) params.set('host', string(xhttp.host));
    if (xhttp.mode) params.set('mode', string(xhttp.mode));
    if (xhttp.extra) params.set('extra', typeof xhttp.extra === 'string' ? xhttp.extra : JSON.stringify(xhttp.extra));
  }

  const reality = record(proxy['reality-opts']);
  const pqv = reality['mldsa65-verify'] ?? reality.mldsa65Verify ?? reality.pqv ?? proxy['reality-mldsa65-verify'];
  if (pqv !== undefined) {
    if (!native) unsupported('暂不支持 Reality ML-DSA-65 验证。');
    if (typeof pqv !== 'string' || !pqv) fail('Reality pqv 必须是非空字符串。');
    params.set('pqv', string(pqv));
  }
  const publicKey = string(reality['public-key']);
  if (proxy['reality-opts'] !== undefined && !publicKey) fail('Reality 缺少 public-key。');
  if (publicKey) {
    if (proxy.tls === false) fail('Reality 节点需要启用 TLS。');
    if (reality['short-id'] !== undefined && typeof reality['short-id'] !== 'string') {
      fail('Reality short-id 格式无效，请使用十六进制字符串。');
    }
    params.set('security', 'reality');
    params.set('pbk', publicKey);
    params.set('sid', string(reality['short-id']));
  } else if (enabled(proxy.tls)) {
    params.set('security', 'tls');
  }
  const sni = string(proxy.servername ?? proxy.sni) || params.get('host');
  if (sni) params.set('sni', sni);
  if (enabled(proxy['skip-cert-verify'])) params.set('allowInsecure', '1');
  if (proxy['client-fingerprint']) params.set('fp', string(proxy['client-fingerprint']));
  if (proxy.flow) params.set('flow', string(proxy.flow));
  if (proxy.alpn !== undefined) {
    if (!Array.isArray(proxy.alpn) || proxy.alpn.some((value) => typeof value !== 'string' || !value || value.includes(','))) {
      fail('alpn 必须为协议名称列表。');
    }
    params.set('alpn', (proxy.alpn as string[]).join(','));
  } else if (params.has('security')) {
    params.set('alpn', network === 'grpc' ? 'h2' : network === 'ws' || network === 'httpupgrade' ? 'http/1.1' : '');
  }
  const packetEncoding = string(proxy['packet-encoding']) || (enabled(proxy.xudp) ? 'xudp' : '');
  if (enabled(proxy['packet-addr']) || (packetEncoding && packetEncoding !== 'xudp')) {
    unsupported('暂不支持该 packet-encoding，仅支持 xudp。');
  }
  if (packetEncoding) params.set('packetEncoding', packetEncoding);
  return url.toString();
};

export const parseClashVlessNodes = (raw: string, options: SubscriptionParseOptions = {}): string[] => {
  let document: Record<string, unknown>;
  try {
    // Parser snippets can contain UUIDs or subscription URLs, so never forward its errors.
    const parsed = parseDocument(raw, { merge: true, prettyErrors: false });
    if (parsed.errors.length || parsed.warnings.length) throw new Error('Invalid YAML document.');
    visit(parsed, {
      Pair(_key, pair) {
        if (!isScalar(pair.key) || pair.key.value !== 'short-id') return;
        const value = isAlias(pair.value) ? pair.value.resolve(parsed) : pair.value;
        if (isScalar(value) && typeof value.value === 'number' && value.source && /^[0-9a-f]+$/i.test(value.source)) {
          // Numeric conversion loses leading zeroes and precision; preserve the original identifier.
          const identifier = new Scalar(value.source);
          if (isScalar(pair.value)) identifier.anchor = value.anchor;
          pair.value = identifier;
        }
      },
    });
    document = record(parsed.toJS());
  } catch {
    throw new SubscriptionError('Clash YAML/JSON 语法错误，请检查订阅响应格式。');
  }
  if (!Array.isArray(document.proxies)) {
    if (document['proxy-providers']) {
      throw new SubscriptionError('该 Clash 配置使用 proxy-providers，请填写节点 provider 的订阅地址。');
    }
    throw new SubscriptionError('无法识别订阅格式；支持节点链接、Base64 和包含 proxies 的 Clash YAML/JSON。');
  }
  if (document.proxies.length === 0 && document['proxy-providers']) {
    throw new SubscriptionError('该 Clash 配置的 proxies 为空，请填写节点 provider 的订阅地址。');
  }
  let skipped = 0;
  const nodes = document.proxies.flatMap((entry, index) => {
    const proxy = record(entry);
    try {
      const type = string(proxy.type).toLowerCase();
      const protocol = subscriptionProtocol(`${type}://node`);
      options.onProtocol?.(protocol);
      if (!acceptsSubscriptionProtocol(protocol, options.protocols)) return [];
      if (type !== 'vless') {
        if (!options.native || !supportsNativeProtocol(`${type}://node`)) {
          options.onNotice?.(`Clash 第 ${index + 1} 个节点：当前运行方式尚未映射 ${proxyProtocolLabel(`${type}://node`)}，此节点未导入。`);
          return [];
        }
        const link = clashNativeProxyToLink(proxy, index);
        parseNativeProxy(link, index, options.onNotice);
        return [link];
      }
      const link = clashProxyToVless(proxy, index, options.native);
      if (options.native) nativeVlessTlsParameters(new URL(link).searchParams);
      return [link];
    } catch (error) {
      if (!options.skipUnsupported || !(error instanceof UnsupportedNodeError || error instanceof UnsupportedNativeNodeError)) throw error;
      skipped += 1;
      options.onSkipped?.(error.message);
      return [];
    }
  });
  if (skipped && nodes.length === 0) throw new SubscriptionError(`已跳过 ${skipped} 个不兼容节点，没有可用${options.native ? '' : ' VLESS'}节点，保留原有配置。`);
  return nodes;
};
