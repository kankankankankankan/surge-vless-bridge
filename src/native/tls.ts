/**
 * [INPUT]: TLS fields from share links, Clash records, and the target Surge version.
 * [OUTPUT]: Validated native TLS parameters and version-aware compatibility messages.
 * [POS]: Shared TLS boundary for native VLESS and other proxy converters.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { SubscriptionError } from '../utils/subscription-error';

export const validateTlsName = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || !value || /[\\/@?#,%\s=*"';\0]/.test(value)) {
    throw new SubscriptionError(`${label} 必须是有效服务器名称，不能包含转义符、协议或路径。`);
  }
  return value;
};

export const normalizeCertificateFingerprint = (value: unknown): string => {
  if (typeof value !== 'string' || !/^(?:[0-9a-f]{64}|(?:[0-9a-f]{2}:){31}[0-9a-f]{2})$/i.test(value)) {
    throw new SubscriptionError('证书 fingerprint 必须是 SHA-256（64 位十六进制），不能使用客户端指纹或 Reality 公钥。');
  }
  return value.replace(/:/g, '').toLowerCase();
};

const decodeTlsBase64 = (value: unknown, label: string) => {
  const fail = () => new SubscriptionError(`${label} 必须是有效的 Base64 或 Base64URL。`);
  if (typeof value !== 'string' || !/^(?:[\w+/-])+={0,2}$/.test(value)) throw fail();
  const unpadded = value.replace(/=+$/, '');
  const decoded = Buffer.from(unpadded, 'base64url');
  if (decoded.toString('base64url') !== unpadded.replace(/\+/g, '-').replace(/\//g, '_') ||
      (value.includes('=') && value.length % 4 !== 0)) throw fail();
  return decoded;
};

const normalizeEchConfig = (value: unknown): string => {
  const pem = typeof value === 'string' && value.trim().match(/^-----BEGIN ECH CONFIGS-----\s+([\s\S]+?)\s+-----END ECH CONFIGS-----$/);
  const decoded = decodeTlsBase64(pem ? pem[1]!.replace(/\s/g, '') : value, 'ech-config');
  const invalid = () => new SubscriptionError('ech-config 必须包含有效的 ECHConfigList。');
  if (decoded.length < 6 || decoded.readUInt16BE(0) !== decoded.length - 2) throw invalid();
  for (let offset = 2; offset < decoded.length;) {
    if (offset + 4 > decoded.length) throw invalid();
    const length = decoded.readUInt16BE(offset + 2);
    offset += 4 + length;
    if (length === 0 || offset > decoded.length) throw invalid();
  }
  return decoded.toString('base64');
};

export const clashEchConfig = (proxy: Record<string, unknown>): string | undefined => {
  const options = proxy['ech-opts'];
  const direct = proxy['ech-config'];
  if (options === undefined) return direct === undefined ? undefined : normalizeEchConfig(direct);
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new SubscriptionError('ech-opts 必须是对象。');
  const { enable, config, 'query-server-name': query } = options as Record<string, unknown>;
  if (Object.keys(options).some(key => !['enable', 'config', 'query-server-name'].includes(key)) ||
      (enable !== undefined && typeof enable !== 'boolean')) throw new SubscriptionError('ech-opts 参数格式无效。');
  if (direct !== undefined) throw new SubscriptionError('ech-config 与 ech-opts 请只设置一项。');
  if (enable !== true) return;
  if (!config || query) throw new SubscriptionError('Surge 原生 ECH 需要显式 ech-config，不支持 DNS 查询来源。');
  return normalizeEchConfig(config);
};

const clientFingerprint = (input: unknown): string => {
  if (typeof input !== 'string') throw new SubscriptionError('TLS 客户端指纹必须为字符串。');
  const value = input.toLowerCase().replace(/^hello_?/, '').split('_')[0]!;
  if (['auto', 'none', 'apple-26', 'chromium-155'].includes(value)) return value;
  if (['chrome', 'edge', 'android', '360', 'qq'].includes(value)) return 'chromium-155';
  if (['safari', 'ios'].includes(value)) return 'apple-26';
  if (['firefox', 'golang', 'random', 'randomized', 'randomizedalpn', 'randomizednoalpn'].includes(value)) return 'auto';
  throw new SubscriptionError('不支持该 TLS 客户端指纹，请选择 Surge 支持的指纹。');
};

export const nativeTlsParameters = (source: URLSearchParams | Record<string, unknown>,
  { tls, reality = false, quic = false }: { tls: boolean; reality?: boolean; quic?: boolean },
) => {
  const read = (key: string) => source instanceof URLSearchParams ? source.get(key) ?? undefined : source[key];
  const ech = read('ech-config') ?? read('ech');
  const pqv = read('pqv') ?? read('reality-mldsa65-verify');
  const fingerprint = read('client-fingerprint') ?? read('fp');
  const parameters: Record<string, string> = {};
  if (ech !== undefined) {
    if (!tls || reality) throw new SubscriptionError('ECH 需要 TLS 或 QUIC，且不能与 Reality 同用。');
    parameters['ech-config'] = normalizeEchConfig(ech);
  }
  if (pqv !== undefined) {
    if (!reality) throw new SubscriptionError('pqv 需要启用 Reality 并提供公钥。');
    const key = decodeTlsBase64(pqv, 'Reality pqv');
    if (key.length !== 1952) throw new SubscriptionError('Reality pqv 必须是 1952 字节的 ML-DSA-65 公钥。');
    parameters['reality-mldsa65-verify'] = key.toString('base64url');
  }
  if (fingerprint !== undefined && fingerprint !== '' && tls && !quic) {
    parameters['client-fingerprint'] = clientFingerprint(fingerprint);
  }
  return parameters;
};

export const compatibleNativeTlsParameters = (parameters: Record<string, string>, supportsSurge613: boolean,
  onNotice?: (message: string) => void,
) => {
  if (supportsSurge613) return parameters;
  if (parameters['ech-config'] || parameters['reality-mldsa65-verify']) {
    const field = parameters['ech-config'] ? 'ech-config' : 'reality-mldsa65-verify';
    throw new SubscriptionError(`${field} 需要 Surge Mac 6.13.0 或更高版本，请更新 Surge 后重试。`);
  }
  const { 'client-fingerprint': fingerprint, ...compatible } = parameters;
  if (fingerprint) onNotice?.('当前 Surge 未确认支持客户端指纹，使用 Surge 默认 TLS 指纹。显式指定需要 Surge Mac 6.13.0 或更高版本。');
  return compatible;
};

export const nativeVlessTlsParameters = (source: URLSearchParams) => {
  const security = source.get('security');
  const reality = security === 'reality' && Boolean(source.get('pbk'));
  const quic = ['xhttp', 'splithttp'].includes(source.get('type') ?? '') && source.get('alpn') === 'h3' && !reality;
  return nativeTlsParameters(source, { tls: security === 'tls' || reality, reality, quic });
};
