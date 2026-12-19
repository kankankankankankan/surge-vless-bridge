/**
 * [INPUT]: Generated policy names, source membership and observed probe results.
 * [OUTPUT]: Private policy manifests, node locks and candidate decisions.
 * [POS]: Shared by all sync engines and the desktop quality task.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { CliConfig } from './types/cli-config';
import { readJsonFile, resolveWriteTarget, writeTextFile } from './utils/fs';

export const qualityDigest = (value: string) => createHash('sha256').update(value).digest('hex');
export const directSource = 'direct';
export const qualitySourceId = qualityDigest;
export const qualitySampleBytes = 4 * 1024 * 1024;
export const managedProxyBlock = (text: string) => text.match(/^[ \t]*# vless start[ \t]*\r?\n([\s\S]*?)^[ \t]*# vless end[ \t]*\r?$/m)?.[1]?.trim() ?? '';

export type QualitySettings = { probeHours: number; speedHours: number; minimumMbps: number; sources: string[]; workerOrigin?: string };
export const defaultQualitySettings: QualitySettings = { probeHours: 6, speedHours: 24, minimumMbps: 5, sources: [] };
export type QualityPolicy = { id: string; name: string; sources: string[] };
export type QualitySources = Map<string, Set<string>>;
type QualityManifest = { version: 1; scope: string; block: string; policies: QualityPolicy[] };
export type QualitySample = { reachable: boolean; latencyMs?: number; mbps?: number };
export type QualityRecord = QualitySample & {
  offline: number;
  slow: number;
  excluded?: 'offline' | 'slow';
  recovered?: boolean;
  speedTestedAt?: number;
  speedAttemptAt?: number;
};
export type QualityState = {
  version: 1;
  scope: string;
  approved: boolean;
  settings: QualitySettings;
  testedAt: number;
  attemptAt?: number;
  issue?: string;
  lockedIds?: string[];
  records: Record<string, QualityRecord>;
};

export const qualityScope = async (config: CliConfig) => qualityDigest(JSON.stringify([
  await resolveWriteTarget(config.surgeConfigPath), config.runtimeMode, config.policyGroupName,
]));

const manifestPath = (config: CliConfig) => join(config.outputDir, '.quality-policies.json');
const statePath = (config: CliConfig) => join(config.outputDir, '.quality-state.json');

export const qualityPolicy = (name: string, link: string, sources: QualitySources, variant = ''): QualityPolicy => {
  const url = new URL(link);
  url.hash = '';
  url.searchParams.sort();
  return { name, id: qualityDigest(JSON.stringify([url.href, variant])), sources: [...(sources.get(link) ?? [])] };
};

export const writeQualityManifest = async (config: CliConfig, profile: string, policies: QualityPolicy[]) => {
  const manifest: QualityManifest = {
    version: 1, scope: await qualityScope(config), block: qualityDigest(managedProxyBlock(profile)), policies,
  };
  await writeTextFile(manifestPath(config), JSON.stringify(manifest));
};

export const readQualityPolicies = async (config: CliConfig, profile: string) => {
  if (!config.surgeConfigPath || !managedProxyBlock(profile)) return [];
  const manifest = await readJsonFile<QualityManifest>(manifestPath(config)).catch(() => undefined);
  if (manifest?.version !== 1 || manifest.scope !== await qualityScope(config)
    || manifest.block !== qualityDigest(managedProxyBlock(profile)) || !Array.isArray(manifest.policies)
    || !manifest.policies.every(policy => policy && typeof policy.name === 'string' && /^[a-f0-9]{64}$/.test(policy.id)
      && Array.isArray(policy.sources) && policy.sources.every(source => typeof source === 'string'))) return [];
  return manifest.policies;
};

export const readQualityState = async (config: CliConfig) => {
  if (!config.surgeConfigPath) return;
  const state = await readJsonFile<QualityState>(statePath(config)).catch(() => undefined);
  if (state?.version !== 1 || state.scope !== await qualityScope(config) || typeof state.approved !== 'boolean'
    || !state.records || typeof state.records !== 'object' || Array.isArray(state.records)
    || !Number.isFinite(state.testedAt) || !Array.isArray(state.settings?.sources)) return;
  return { ...state, lockedIds: Array.isArray(state.lockedIds)
    ? state.lockedIds.filter(id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)) : [] };
};

export const writeQualityState = (config: CliConfig, state: QualityState) =>
  writeTextFile(statePath(config), JSON.stringify(state));

// A shared node remains eligible when any configured source was left outside quality filtering.
export const participatesInQuality = (policy: QualityPolicy, settings: QualitySettings) =>
  policy.sources.length > 0 && policy.sources.every(source => settings.sources.includes(source));

export const qualityExclusions = (policies: QualityPolicy[], state?: QualityState) => {
  const locked = new Set(state?.lockedIds);
  return new Set(policies.filter(policy => state && participatesInQuality(policy, state.settings)
    && state.records[policy.id]?.excluded && !locked.has(policy.id)).map(policy => policy.name));
};

export const advanceQualityRecord = (
  previous: QualityRecord | undefined, sample: QualitySample, minimumMbps: number, testedAt: number,
): QualityRecord => {
  const offline = sample.reachable ? 0 : Math.min(2, (previous?.offline ?? 0) + 1);
  const mbps = sample.mbps ?? previous?.mbps;
  const slow = sample.mbps === undefined ? previous?.slow ?? 0
    : sample.mbps < minimumMbps ? Math.min(2, (previous?.slow ?? 0) + 1) : 0;
  const speedTestedAt = sample.mbps === undefined ? previous?.speedTestedAt : testedAt;
  let excluded = previous?.excluded;
  if (offline >= 2) excluded = 'offline';
  else if (sample.reachable && slow >= 2) excluded = 'slow';
  else if (sample.reachable && (excluded === 'slow' ? slow === 0 : excluded === 'offline')) excluded = undefined;
  return { ...sample, mbps, speedTestedAt, speedAttemptAt: previous?.speedAttemptAt, offline, slow, excluded,
    recovered: Boolean(previous?.excluded && !excluded) };
};
