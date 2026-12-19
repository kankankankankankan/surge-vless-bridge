/**
 * [INPUT]: Installed policy manifest, quality settings, Surge transport and operation lock.
 * [OUTPUT]: Quality rounds, bounded downloads and validated lock updates.
 * [POS]: Shared desktop and LaunchAgent workflow for node quality.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { advanceQualityRecord, defaultQualitySettings, directSource, participatesInQuality, qualityExclusions,
  managedProxyBlock, qualityScope, qualitySourceId, readQualityPolicies, readQualityState, writeQualityState,
  type QualityPolicy, type QualitySample, type QualitySettings, type QualityState } from '../node-quality';
import { applyQualityCandidates, backupSurgeProfile, getConfiguredVlessNodes, getSubscriptionUrls } from '../surge';
import type { CliConfig } from '../types/cli-config';
import { readTextFile, writeTextFile } from '../utils/fs';
import { withBridgeOperation } from '../utils/operation-lock';
import { validateSurgeProfile } from '../utils/surge-cli';
import { reloadSurgeProfile } from '../utils/surge-reload';
import { subscriptionOptionsForUrl } from '../utils/subscription-options';
import { withQualityTransport, type QualityTransport } from './quality-transport';

const hour = 60 * 60 * 1000;
const sourceProblem = '测速源或本机网络异常，本轮保留上次候选名单。';
const noSamples = '本轮未取得有效下载样本，已保留上次候选名单。';
export type QualityProgress = { phase: 'probe' | 'download'; complete: number; total: number };
export type QualityCommand = { action: 'preview'; settings?: QualitySettings } | { action: 'enable' | 'pause' };

export type DiagnosticDownload = {
  mbps?: number;
  status: 'passed' | 'failed' | 'skipped';
  detail: string;
};

const configuredSources = (config: CliConfig) => {
  const subscriptions = config.subscriptionUrls ?? [];
  const sources = getSubscriptionUrls(config).flatMap((url, index) => subscriptionOptionsForUrl(config, url).enabled
    ? [{ id: qualitySourceId(url), name: config.subscriptionNames?.[subscriptions.indexOf(url)]?.trim() || `订阅 ${index + 1}` }]
    : []);
  if (getConfiguredVlessNodes(config).length) sources.push({ id: directSource, name: '直接添加的节点' });
  return sources;
};

const validateSettings = (config: CliConfig, settings: QualitySettings, verifySources = true) => {
  const { probeHours, speedHours, minimumMbps, sources, workerOrigin } = settings;
  if (!Number.isInteger(probeHours) || probeHours < 1 || probeHours > 168
    || !Number.isInteger(speedHours) || speedHours < probeHours || speedHours > 720
    || !Number.isFinite(minimumMbps) || minimumMbps < 0.1 || minimumMbps > 500
    || !Array.isArray(sources) || !sources.length || sources.length > 1000) {
    throw new Error('请检查时间间隔、最低下载速度，并选择参与优选的来源。');
  }
  const available = new Set(configuredSources(config).map(source => source.id));
  if (verifySources && sources.some(source => !available.has(source))) throw new Error('参与来源已变化，请刷新后重新选择。');
  let origin: string | undefined;
  if (workerOrigin) {
    const value = typeof workerOrigin === 'string' ? workerOrigin.trim() : '';
    const url = URL.canParse(value) ? new URL(value) : undefined;
    if (!url || url.protocol !== 'https:' || url.href !== `${url.origin}/`) {
      throw new Error('测速源请填写 HTTPS Worker 根地址，例如 https://speed.example.com。');
    }
    origin = url.origin;
  }
  return { probeHours, speedHours, minimumMbps, sources: [...new Set(sources)].sort(), workerOrigin: origin };
};

const lookup = async (config: CliConfig) => {
  const profile = config.surgeConfigPath ? await readTextFile(config.surgeConfigPath).catch(() => '') : '';
  const [policies, state] = await Promise.all([readQualityPolicies(config, profile), readQualityState(config)]);
  return { profile, policies, state };
};

export const getQualityView = async (config: CliConfig) => {
  const { profile, policies, state } = await lookup(config);
  const sources = configuredSources(config);
  const settings = state?.settings ?? { ...defaultQualitySettings, sources: sources.map(source => source.id) };
  const exclusions = qualityExclusions(policies, state);
  const plan = applyQualityCandidates(config, profile, policies.map(policy => policy.name), exclusions);
  const kept = new Set(plan.candidates);
  const protectedBy = new Map<string, string[]>();
  const locks = new Set(state?.lockedIds);
  for (const [group, policy] of plan.protectedGroups) {
    protectedBy.set(policy, [...(protectedBy.get(policy) ?? []), group]);
  }
  return {
    runnable: policies.length > 0, enabled: Boolean(state?.approved), sources, settings,
    testedAt: state?.testedAt || undefined,
    nextCheckAt: state?.approved ? (state.attemptAt ?? state.testedAt) + state.settings.probeHours * hour : undefined,
    issue: state?.issue || (plan.unsupported ? '存在无法安全计算的策略组筛选表达式，已保留候选名单。' : undefined),
    canEnable: Boolean(state?.testedAt && !state.issue && state.settings.sources.every(id => sources.some(source => source.id === id))
      && policies.some(policy => participatesInQuality(policy, state.settings))
      && policies.filter(policy => participatesInQuality(policy, state.settings)).every(policy => state.records[policy.id])),
    lockableNodes: policies.map(policy => ({ name: policy.name, id: policy.id, locked: locks.has(policy.id) })),
    nodes: policies.filter(policy => participatesInQuality(policy, settings)).map(policy => ({
      name: policy.name, record: state?.records[policy.id], excluded: !kept.has(policy.name),
      protectedBy: protectedBy.get(policy.name) ?? [],
    })),
  };
};

const defaultOperations = { transport: withQualityTransport, validate: validateSurgeProfile, reload: reloadSurgeProfile, now: Date.now };
type Operations = typeof defaultOperations;

const saveDecision = async (
  config: CliConfig, profile: string, policies: QualityPolicy[], next: QualityState, operations: Operations, reload: boolean,
) => {
  if (await readTextFile(config.surgeConfigPath) !== profile) throw new Error('Surge 配置在检测期间发生变化，本轮未应用。');
  const plan = applyQualityCandidates(config, profile, policies.map(policy => policy.name),
    next.approved ? qualityExclusions(policies, next) : new Set());
  if (!policies.length || profile === plan.updated) {
    await writeQualityState(config, next);
    return;
  }
  const validation = await operations.validate(plan.updated, config.surgeConfigPath);
  if (!validation.checked) throw new Error('无法校验 Surge 配置，已保留候选名单。');
  await backupSurgeProfile(config);
  if (await readTextFile(config.surgeConfigPath) !== profile) throw new Error('Surge 配置已变化，本轮未应用。');
  await writeTextFile(config.surgeConfigPath, plan.updated);
  try {
    if (reload && !(await operations.reload(plan.updated)).reloaded) throw new Error('Surge 未能重载，已恢复候选名单。');
    if (await readTextFile(config.surgeConfigPath) !== plan.updated) throw new Error('Surge 配置在重载期间发生变化，已保留这次修改。');
    await writeQualityState(config, next);
  } catch (error) {
    if (await readTextFile(config.surgeConfigPath).catch(() => '') === plan.updated) {
      await writeTextFile(config.surgeConfigPath, profile);
      if (reload) await operations.reload(profile);
    }
    throw error;
  }
};

const samplePolicies = async ({
  policies, state, now, transport, signal, progress,
}: {
  policies: QualityPolicy[]; state: QualityState; now: number; transport: QualityTransport;
  signal?: AbortSignal; progress?: (event: QualityProgress) => void;
}) => {
  const samples = new Map<string, QualitySample>();
  let cursor = 0;
  let complete = 0;
  progress?.({ phase: 'probe', complete, total: policies.length });
  const workers = Array.from({ length: Math.min(policies.length, 4) }, async () => {
    while (cursor < policies.length) {
      signal?.throwIfAborted();
      const policy = policies[cursor++]!;
      const latencyMs = await transport.probe(policy.name);
      samples.set(policy.id, { reachable: latencyMs !== undefined, latencyMs });
      progress?.({ phase: 'probe', complete: ++complete, total: policies.length });
    }
  });
  const settled = await Promise.allSettled(workers);
  const failure = settled.find((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (failure) throw failure.reason;

  const reachable = policies.filter(policy => samples.get(policy.id)?.reachable);
  if (reachable.length < policies.length && await transport.probe('DIRECT') === undefined) throw new Error(sourceProblem);
  if (!reachable.length && policies.length > 1) throw new Error('参与节点全部不可达，本轮保留上次候选名单。');
  const downloading = reachable.filter(policy => now - (state.records[policy.id]?.speedAttemptAt ?? 0) >= state.settings.speedHours * hour);
  const attempted = new Set(downloading.map(policy => policy.id));
  if (downloading.length && !(await transport.checkDownload())) throw new Error(sourceProblem);

  complete = 0;
  if (downloading.length) progress?.({ phase: 'download', complete, total: downloading.length });
  let speedSamples = 0;
  for (const policy of downloading) {
    signal?.throwIfAborted();
    const mbps = await transport.download(policy.name, state.settings.minimumMbps);
    if (mbps !== undefined) {
      samples.get(policy.id)!.mbps = mbps;
      speedSamples += 1;
    }
    progress?.({ phase: 'download', complete: ++complete, total: downloading.length });
  }
  if (downloading.length && !speedSamples) throw new Error(noSamples);
  if (downloading.length && !(await transport.checkDownload())) throw new Error(sourceProblem);

  const records: QualityState['records'] = Object.create(null);
  for (const policy of policies) {
    const record = advanceQualityRecord(state.records[policy.id], samples.get(policy.id)!, state.settings.minimumMbps, now);
    if (attempted.has(policy.id)) record.speedAttemptAt = now;
    records[policy.id] = record;
  }
  return records;
};

export const runQualityRound = async (config: CliConfig, {
  settings, background = false, signal, progress, operations = defaultOperations,
}: {
  settings?: QualitySettings; background?: boolean; signal?: AbortSignal; progress?: (event: QualityProgress) => void; operations?: Operations;
} = {}) => {
  if (background && !(await readQualityState(config))?.approved) return;
  return withBridgeOperation(config, async () => {
    const { profile, policies, state } = await lookup(config);
    const now = operations.now();
    if (background && (!state?.approved || now - (state.attemptAt ?? state.testedAt) < state.settings.probeHours * hour)) return;
    if (state?.approved && (!config.autoReload || /^#!MANAGED-CONFIG\b/m.test(profile))) {
      const issue = '自动优选需要可编辑的 Surge 配置，并开启 Surge 自动重载。';
      await writeQualityState(config, { ...state, issue, attemptAt: now });
      throw new Error(issue);
    }
    const options = validateSettings(config, settings ?? state?.settings ?? {
      ...defaultQualitySettings, sources: configuredSources(config).map(source => source.id),
    }, settings !== undefined);
    if (state?.approved && JSON.stringify(options) !== JSON.stringify(state.settings)) throw new Error('请先暂停自动优选，再修改设置。');
    if (!policies.length) throw new Error('请先同步当前配置，在 Surge 中启用后再运行优选。');
    const available = new Set(configuredSources(config).map(source => source.id));
    const eligible = { ...options, sources: options.sources.filter(id => available.has(id)) };
    const selected = [...new Map(policies.filter(policy => participatesInQuality(policy, eligible)).map(policy => [policy.id, policy])).values()];
    if (!selected.length) throw new Error('所选来源没有可测试的节点，请重新同步或调整参与来源。');
    const previous: QualityState = state && JSON.stringify(options) === JSON.stringify(state.settings)
      ? state : { version: 1, scope: await qualityScope(config), approved: false, settings: options, testedAt: 0,
        lockedIds: state?.lockedIds, records: {} };
    try {
      await operations.transport(config.surgeConfigPath, profile, signal, async transport => {
        await transport.checkProfile();
        const records = await samplePolicies({ policies: selected, state: previous, now, transport, signal, progress });
        signal?.throwIfAborted();
        await transport.checkProfile();
        const next = { ...previous, testedAt: now, attemptAt: now, issue: undefined, records };
        if (next.approved) await saveDecision(config, profile, policies, next, operations, true);
        else await writeQualityState(config, next);
      }, options.workerOrigin);
    } catch (error) {
      if (signal?.aborted) throw new Error('已停止检测，本轮结果未保存。');
      const issue = error instanceof Error ? error.message : sourceProblem;
      await writeQualityState(config, { ...previous, attemptAt: now, issue });
      throw error;
    }
    return getQualityView(config);
  });
};

// The caller already holds the Bridge lock and verified the node against its runtime.
export const measureNodeDownload = async (config: CliConfig, name: string): Promise<DiagnosticDownload> => {
  try {
    const profile = await readTextFile(config.surgeConfigPath);
    const managed = managedProxyBlock(profile).split('\n').some(line => {
      const equals = line.indexOf('=');
      return equals > 0 && line.slice(0, equals).trim() === name;
    });
    if (!managed) return { status: 'skipped', detail: '当前 Bridge 配置中没有该节点，请重新同步。' };
    const settings = (await readQualityState(config))?.settings ?? defaultQualitySettings;
    return await withQualityTransport(config.surgeConfigPath, profile, undefined, async transport => {
      await transport.checkProfile();
      const mbps = await transport.download(name, 20);
      return mbps === undefined
        ? { status: 'failed', detail: '未取得有效下载样本，请检查节点和测速源。' }
        : { status: 'passed', mbps, detail: `${mbps.toFixed(1)} Mbps` };
    }, settings.workerOrigin);
  } catch (error) {
    return { status: 'skipped', detail: error instanceof Error ? error.message : '下载测速不可用。' };
  }
};

export const setQualityApproval = (
  config: CliConfig, approved: boolean, configureJob: (enabled: boolean) => Promise<unknown>, operations = defaultOperations,
) => withBridgeOperation(config, async () => {
  const { profile, policies, state } = await lookup(config);
  if (!approved && !state?.approved) return getQualityView(config);
  if (!state) throw new Error('请先完成一次优选预览。');
  if (approved) {
    const view = await getQualityView(config);
    if (!view.canEnable) throw new Error('请先完成当前节点的优选预览。');
    if (!config.autoReload) throw new Error('请先在设置中开启 Surge 自动重载。');
    if (/^#!MANAGED-CONFIG\b/m.test(profile)) throw new Error('请使用可编辑的 Surge 配置启用自动优选。');
  }
  let active = false;
  if (policies.length) {
    try {
      await operations.transport(config.surgeConfigPath, profile, undefined, transport => transport.checkProfile());
      active = true;
    } catch (error) {
      if (approved) throw error;
    }
  }
  if (approved) await configureJob(true);
  // The profile can outlive a missing index. Pausing should still restore its managed names.
  const restorePolicies = approved || policies.length ? policies : managedProxyBlock(profile).split('\n').flatMap(line => {
    const name = /^\s*([^#;][^=]*?)\s*=/.exec(line)?.[1]?.trim();
    return name ? [{ name, id: '', sources: [] }] : [];
  });
  try {
    await saveDecision(config, profile, restorePolicies, { ...state, approved }, operations, active);
  } catch (error) {
    if (approved && !state.approved) await configureJob(false).catch(() => undefined);
    throw error;
  }
  if (!approved) await configureJob(false);
  return getQualityView(config);
});

export const setQualityLock = (config: CliConfig, id: string, locked: boolean, operations = defaultOperations) =>
  withBridgeOperation(config, async () => {
  const { profile, policies, state } = await lookup(config);
  if (typeof locked !== 'boolean' || !policies.some(policy => policy.id === id)) {
    throw new Error('节点已变化，请刷新后重试。');
  }
  const previous: QualityState = state ?? {
    version: 1, scope: await qualityScope(config), approved: false, testedAt: 0, records: {},
    settings: { ...defaultQualitySettings, sources: configuredSources(config).map(source => source.id).sort() },
  };
  const ids = new Set(previous.lockedIds);
  if (locked) ids.add(id);
  else ids.delete(id);
  const next = { ...previous, lockedIds: [...ids] };
  const exclusions = qualityExclusions(policies, next);
  if (next.approved && applyQualityCandidates(config, profile, policies.map(policy => policy.name), exclusions).updated !== profile) {
    if (!config.autoReload) throw new Error('更新候选名单前，请开启 Surge 自动重载。');
    await operations.transport(config.surgeConfigPath, profile, undefined, transport => transport.checkProfile());
    await saveDecision(config, profile, policies, next, operations, true);
  } else {
    await writeQualityState(config, next);
  }
  return getQualityView(config);
});
