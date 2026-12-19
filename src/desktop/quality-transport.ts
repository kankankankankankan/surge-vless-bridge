/**
 * [INPUT]: Local Surge CLI, active profile and generated policy names.
 * [OUTPUT]: Bound HTTP probes and bounded download samples through explicit policies.
 * [POS]: One Surge transport for External, Mihomo and native nodes.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { managedProxyBlock, qualitySampleBytes } from '../node-quality';
import { writeTextFile } from '../utils/fs';
import { findSurgeCli } from '../utils/surge-cli';

const execFileAsync = promisify(execFile);
const connectivityUrl = 'https://www.gstatic.com/generate_204';
const downloadUrl = 'https://speed.cloudflare.com/__down';
const fallbackBytes = 128 * 1024;
const requestSeconds = 9;
const requestFailure = 'Surge 测试命令不可用或没有返回有效结果，请检查 Surge 是否运行。';

export type QualityTransport = {
  checkProfile(): Promise<void>;
  probe(policy: string): Promise<number | undefined>;
  checkDownload(): Promise<boolean>;
  download(policy: string, minimumMbps: number): Promise<number | undefined>;
};

type HttpSample = { status: number; bytes: number; ms: number; error: boolean };

const proxyDefinitions = (block: string) => {
  const definitions = new Map<string, string>();
  for (const line of block.split(/\r?\n/)) {
    const entry = /^\s*([^#;=\s][^=]*?)\s*=\s*(.*)$/.exec(line);
    if (!entry) continue;
    const name = entry[1]!.trim();
    definitions.set(name, definitions.has(name) ? '' : entry[2]!.trim());
  }
  return definitions;
};

const splitProxyArguments = (value: string) => {
  const parts: string[] = [];
  let start = 0;
  let quote = '';
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (character === '\\' && quote) {
      index += 1;
      continue;
    }
    if ((character === '"' || character === "'") && (!quote || quote === character)) {
      quote = quote ? '' : character;
      continue;
    }
    if (character === ',' && !quote) {
      parts.push(value.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(value.slice(start).trim());
  return parts.filter(Boolean);
};

const isRedactedSurgeValue = (value: string, position: number) => {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'masked' || normalized === '<masked>') return true;
  if (position === 2 && normalized === '1234') return true;
  if (/^0{8,}$/.test(normalized) || /^a{16,}$/.test(normalized)
    || /^0+(?:-0+)+$/.test(normalized)) return true;
  // Surge redacts short IDs as `00` in its effective profile output.
  return position > 2 && /^(?:0{2,}|a{2,})$/.test(normalized);
};

const effectiveProxyMatches = (configured: string, effective: string) => {
  const expected = splitProxyArguments(configured);
  const actual = splitProxyArguments(effective);
  if (expected.length < 3 || actual.length < 3) return false;
  if (expected[0] !== actual[0]) return false;
  if (![1, 2].every(index => expected[index] === actual[index] || isRedactedSurgeValue(actual[index]!, index))) {
    return false;
  }
  const actualOptions = new Map<string, string[]>();
  for (const item of actual.slice(3)) {
    const equals = item.indexOf('=');
    const key = equals < 0 ? item : item.slice(0, equals).trim();
    const value = equals < 0 ? '' : item.slice(equals + 1).trim();
    actualOptions.set(key, [...(actualOptions.get(key) ?? []), value]);
  }
  const omittedDefaults = new Set(['encryption', 'tls', 'reuse']);
  const normalizeValue = (value: string) => value.replaceAll(':', '').replaceAll('"', '').toLowerCase();
  return expected.slice(3).every((item, offset) => {
    const equals = item.indexOf('=');
    const key = equals < 0 ? item : item.slice(0, equals).trim();
    const expectedValue = equals < 0 ? '' : item.slice(equals + 1).trim();
    const values = actualOptions.get(key) ?? [];
    if (!values.length && equals >= 0 && omittedDefaults.has(key)) return true;
    return values.some(actualValue => expectedValue === actualValue
      || (equals >= 0 && normalizeValue(expectedValue) === normalizeValue(actualValue))
      || (equals >= 0 && isRedactedSurgeValue(actualValue, offset + 3)));
  });
};

export const withQualityTransport = async <T>(
  profilePath: string, profile: string, signal: AbortSignal | undefined, run: (transport: QualityTransport) => Promise<T>,
  workerOrigin?: string,
) => {
  const cli = await findSurgeCli();
  if (!cli) throw new Error('未找到 surge-cli，无法进行节点优选。');
  const target = await realpath(profilePath);
  const raw = async (args: string[], timeout = 5_000): Promise<unknown> => {
    try {
      const { stdout } = await execFileAsync(cli, ['--raw', ...args], { timeout, signal, maxBuffer: 8 * 1024 * 1024 });
      return JSON.parse(stdout);
    } catch {
      signal?.throwIfAborted();
      throw new Error(requestFailure);
    }
  };
  const checkProfile = async () => {
    const active = await raw(['status']) as { 'profile-path'?: string };
    const path = active?.['profile-path'];
    if (!path || await realpath(path).catch(() => '') !== target) {
      throw new Error('请先在 Surge 中启用 Bridge 当前配置，再运行优选。');
    }
    const dump = await raw(['dump', 'profile', 'effective']) as { profile?: string };
    const effective = typeof dump?.profile === 'string' ? dump.profile.match(/^\[Proxy\][ \t]*\r?\n([\s\S]*?)(?=^\[|$(?![\s\S]))/m)?.[1] ?? '' : '';
    const configured = proxyDefinitions(managedProxyBlock(profile));
    const loaded = proxyDefinitions(effective);
    if (!configured.size || [...configured].some(([name, value]) => !value || !loaded.has(name)
      || !effectiveProxyMatches(value, loaded.get(name)!))) {
      throw new Error('Surge 当前节点与 Bridge 的配置不一致，请重新同步并重载。');
    }
  };
  const directory = await mkdtemp(join(tmpdir(), 'bridge-quality-'));
  let sequence = 0;
  const request = async (policy: string, url: string, method: 'get' | 'head' = 'get') => {
    const file = join(directory, `${sequence++}.js`);
    const options = JSON.stringify({ url, policy, timeout: requestSeconds, 'auto-redirect': false, 'binary-mode': true,
      headers: { 'Cache-Control': 'no-store' } });
    await writeTextFile(file, `const started = Date.now();
$httpClient.${method}(${options}, (error, response, body) => {
  const header = Object.entries(response?.headers ?? {}).find(([key]) => key.toLowerCase() === 'content-length');
  $done({bridgeQuality: {status: response?.status ?? 0, bytes: ${method === 'head' ? 'Number(header?.[1] ?? 0)' : 'body?.byteLength ?? body?.length ?? 0'},
    ms: Date.now() - started, error: Boolean(error)}});
});`);
    try {
      const reply = await raw(['script', 'evaluate', file, 'generic', String(requestSeconds + 2)], (requestSeconds + 4) * 1000) as
        { result?: { bridgeQuality?: HttpSample } };
      const sample = reply?.result?.bridgeQuality;
      if (!sample || typeof sample.error !== 'boolean' || !Number.isFinite(sample.status)
        || !Number.isSafeInteger(sample.bytes) || !Number.isFinite(sample.ms) || sample.ms < 0) throw new Error(requestFailure);
      return sample;
    } finally {
      await rm(file, { force: true });
    }
  };
  const sampleDownload = async (policy: string, bytes: number, origin?: string) => {
    const nonce = `${Date.now()}-${sequence}`;
    const url = origin ? `${origin}/${bytes}?bridge=${nonce}` : `${downloadUrl}?bytes=${bytes}&bridge=${nonce}`;
    if (origin) {
      const head = await request(policy, url, 'head');
      if (head.error || head.status !== 200 || head.bytes !== bytes) return;
    }
    const result = await request(policy, url);
    return !result.error && result.status === 200 && result.bytes === bytes ? result : undefined;
  };
  try {
    return await run({
      checkProfile,
      probe: async (policy) => {
        const probe = await request(policy, connectivityUrl);
        if (!probe.error && probe.status === 204) return probe.ms;
        return (await sampleDownload(policy, 1))?.ms;
      },
      checkDownload: async () => Boolean(await sampleDownload('DIRECT', 32 * 1024, workerOrigin)),
      download: async (policy, minimumMbps) => {
        const bytes = Math.min(qualitySampleBytes - fallbackBytes, Math.max(256 * 1024, Math.ceil(minimumMbps * 250_000)));
        const result = await sampleDownload(policy, bytes, workerOrigin) ?? await sampleDownload(policy, fallbackBytes, workerOrigin);
        return result ? result.bytes * 8 / (Math.max(1, result.ms) * 1000) : undefined;
      },
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};
