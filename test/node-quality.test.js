/**
 * [INPUT]: Isolated Surge profiles, subscription fixtures and deterministic probe samples.
 * [OUTPUT]: Quality workflow, persistent node locks and scheduler regressions.
 * [POS]: Tests production synchronization and candidate changes without a live reload.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
const assert = require('node:assert/strict');
const { readFile, realpath, rm, stat, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const test = require('node:test');
const { makeConfig, policyGroupLine, readProfile, subscriptionUrl, vlessLink } = require('./helpers.js');
const { syncBridge } = require('../dist/engines/index.js');
const { getQualityView, runQualityRound, setQualityApproval, setQualityLock } = require('../dist/desktop/quality-run.js');
const { renderLaunchAgentPlist, DEFAULT_SCHEDULE, QUALITY_AGENT_LABEL } = require('../dist/desktop/scheduler.js');
const { managedProxyBlock, qualityPolicy, qualityScope, qualitySourceId, readQualityPolicies, readQualityState, writeQualityState } = require('../dist/node-quality.js');
const { withQualityTransport } = require('../dist/desktop/quality-transport.js');
const { withBridgeOperation } = require('../dist/utils/operation-lock.js');

const HOUR = 3_600_000;

test('preview, automatic filtering, recovery, source outage and refresh use the same candidate decision', async t => {
  const { root, config } = await makeConfig('quality');
  t.after(() => rm(root, { recursive: true, force: true }));
  t.mock.method(require('../dist/utils/surge-cli.js'), 'validateSurgeProfile', async () => ({ checked: true }));
  const link = vlessLink(4, 'Offline');
  const url = subscriptionUrl([vlessLink(1, 'Fast'), vlessLink(2, 'Slow'), vlessLink(3, 'JP-Best'), link]);
  config.subscriptionUrls = [url];
  config.vlessNodes = [vlessLink(5, 'Outside')];
  await writeFile(config.surgeConfigPath, (await readProfile(config)).replace('[Rule]', [
    'HUB = select, include-other-group=VLESS',
    'Japan = smart, include-other-group=HUB, policy-regex-filter=(?i)JP',
    '[Rule]',
  ].join('\n')));
  await syncBridge(config);
  const fullBlock = managedProxyBlock(await readProfile(config));
  const path = join(config.outputDir, '.quality-policies.json');
  const manifest = await readFile(path, 'utf8');
  assert.doesNotMatch(manifest, /vless:\/\/|data:text|example\.com/);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await readQualityPolicies({ ...config, runtimeMode: 'mihomo' }, await readProfile(config))).length, 0);

  const settings = { probeHours: 1, speedHours: 2, minimumMbps: 5, sources: [qualitySourceId(url)],
    workerOrigin: 'https://speed.example.com/' };
  let now = 2_000_000_000_000;
  let healthy = false;
  let sourceOk = true;
  let active = true;
  let reloadOk = true;
  const downloads = [];
  const jobs = [];
  const progress = [];
  const operations = {
    now: () => now,
    transport: async (_path, _profile, _signal, run, origin) => {
      if (origin) assert.equal(origin, 'https://speed.example.com');
      return run({
        checkProfile: async () => { if (!active) throw new Error('inactive profile'); },
        probe: async policy => policy === 'Offline' && !healthy ? undefined : 18,
        checkDownload: async () => sourceOk,
        download: async policy => { downloads.push(policy); return !healthy && (policy === 'Slow' || policy === 'JP-Best') ? 2 : 15; },
      });
    },
    validate: async () => ({ checked: true }),
    reload: async () => ({ reloaded: reloadOk }),
  };
  const configureJob = async enabled => { jobs.push(enabled); };
  const slowId = (await getQualityView(config)).lockableNodes.find(node => node.name === 'Slow').id;
  assert.equal((await setQualityLock(config, slowId, true, operations)).lockableNodes.find(node => node.id === slowId).locked, true);
  config.autoReload = true;
  const initial = await runQualityRound(config, { settings, operations, progress: event => progress.push(event) });
  assert.equal(initial.lockableNodes.find(node => node.id === slowId).locked, true);
  assert.deepEqual(new Set(downloads), new Set(['Fast', 'Slow', 'JP-Best']));
  assert.equal(initial.canEnable, true);
  assert.equal(initial.nodes.filter(node => node.excluded).length, 0);
  assert.match(await policyGroupLine(config), /Offline/);
  assert.ok(progress.some(event => event.phase === 'download' && event.complete === event.total));
  active = false;
  await assert.rejects(setQualityApproval(config, true, configureJob, operations), /inactive profile/);
  assert.deepEqual(jobs, []);
  active = true;
  await setQualityApproval(config, true, configureJob, operations);
  assert.equal(await runQualityRound(config, { background: true, operations }), undefined);
  now += HOUR;
  const second = await runQualityRound(config, { background: true, operations });
  assert.equal(second.nodes.find(node => node.name === 'Offline').excluded, true);
  assert.equal(second.nodes.find(node => node.name === 'Slow').excluded, false);
  assert.equal(downloads.length, 3);
  assert.doesNotMatch(await policyGroupLine(config), /Offline/);

  now += HOUR;
  const third = await runQualityRound(config, { background: true, operations });
  assert.deepEqual(third.nodes.find(node => node.name === 'JP-Best').protectedBy, ['Japan']);
  assert.equal(third.lockableNodes.find(node => node.id === slowId).locked, true);
  assert.match(await policyGroupLine(config), /Slow/);
  assert.equal((await setQualityLock(config, slowId, false, operations)).nodes.find(node => node.name === 'Slow').excluded, true);
  assert.doesNotMatch(await policyGroupLine(config), /Offline|Slow/);
  await setQualityLock(config, slowId, true, operations);
  assert.match(await policyGroupLine(config), /Slow/);
  reloadOk = false;
  await assert.rejects(setQualityLock(config, slowId, false, operations), /未能重载/);
  assert.match(await policyGroupLine(config), /Slow/);
  assert.equal((await getQualityView(config)).lockableNodes.find(node => node.id === slowId).locked, true);
  reloadOk = true;
  await setQualityLock(config, slowId, false, operations);
  assert.match(await policyGroupLine(config), /JP-Best.*Outside/);
  assert.equal(managedProxyBlock(await readProfile(config)), fullBlock);
  assert.ok((await getQualityView(config)).nextCheckAt > now);

  // Refresh through the same active scope without reusing a friendly name as an identity.
  config.autoReload = false;
  const profileBeforeRefresh = await policyGroupLine(config);
  await syncBridge(config, { dryRun: true });
  await syncBridge(config);
  assert.equal(await policyGroupLine(config), profileBeforeRefresh);
  config.autoReload = true;

  const savedProfile = await readProfile(config);
  now += 2 * HOUR;
  sourceOk = false;
  await assert.rejects(runQualityRound(config, { background: true, operations }), /测速源或本机网络异常/);
  assert.equal(await readProfile(config), savedProfile);
  assert.equal((await getQualityView(config)).nodes.find(node => node.name === 'Slow').record.slow, 2);
  sourceOk = true;
  healthy = true;
  now += HOUR;
  reloadOk = false;
  await assert.rejects(runQualityRound(config, { background: true, operations }), /未能重载/);
  assert.equal(await readProfile(config), savedProfile);
  reloadOk = true;
  now += HOUR;
  const recovered = await runQualityRound(config, { background: true, operations });
  assert.ok(recovered.nodes.find(node => node.name === 'Slow').record.recovered);
  assert.match(await policyGroupLine(config), /Slow.*Offline/);
  await withBridgeOperation(config, () => assert.rejects(runQualityRound(config, { operations }), /正在运行/));
  await setQualityApproval(config, false, configureJob, operations);
  assert.deepEqual(jobs, [true, false]);
  assert.equal((await getQualityView(config)).enabled, false);
});

test('quality LaunchAgent uses its own label and dispatch flag', () => {
  const plist = renderLaunchAgentPlist({
    schedule: { ...DEFAULT_SCHEDULE, enabled: true, intervalHours: 1 },
    executablePath: '/tmp/node', scheduledEntryPath: '/tmp/scheduled-run.js', configPath: '/tmp/config.json',
    logPath: '/tmp/quality.log', task: 'quality',
  });
  assert.ok(plist.includes(QUALITY_AGENT_LABEL));
  assert.match(plist, /<string>--quality<\/string>/);
  assert.match(plist, /<key>StartInterval<\/key>\s*<integer>3600<\/integer>/);
});

test('successful sync clears a stale quality issue after the active profile is refreshed', async t => {
  const { root, config } = await makeConfig('quality-refresh');
  t.after(() => rm(root, { recursive: true, force: true }));
  config.subscriptionUrls = [subscriptionUrl([vlessLink(1, 'Node')])];
  await syncBridge(config);
  await writeQualityState(config, {
    version: 1,
    scope: await qualityScope(config),
    approved: false,
    settings: { probeHours: 6, speedHours: 24, minimumMbps: 5, sources: [qualitySourceId(config.subscriptionUrls[0])] },
    testedAt: 0,
    attemptAt: Date.now(),
    issue: 'Surge 当前节点与 Bridge 的配置不一致，请重新同步并重载。',
    records: {},
  });
  await syncBridge(config);
  assert.equal((await readQualityState(config)).issue, undefined);
});

test('a renamed policy keeps its identity, while a replaced endpoint starts fresh', () => {
  const emptySources = new Map();
  const original = qualityPolicy('Known', vlessLink(1, 'Known'), emptySources);
  assert.equal(qualityPolicy('Renamed', vlessLink(1, 'Renamed'), emptySources).id, original.id);
  assert.notEqual(qualityPolicy('Known', vlessLink(1, 'Known', 'new.example'), emptySources).id, original.id);
});

test('quality transport rejects a mismatched active file or a mismatched effective strategy', async t => {
  const { root, config } = await makeConfig('quality-active');
  t.after(() => rm(root, { recursive: true, force: true }));
  const profile = '[Proxy]\n# vless start\nTest = socks5, 127.0.0.1, 2080\n# vless end\n[Proxy Group]\n';
  const replyFile = join(root, 'reply.json');
  const fixture = join(root, 'surge-cli');
  await writeFile(fixture, `#!${process.execPath}
const reply = require(${JSON.stringify(replyFile)});
console.log(JSON.stringify(process.argv[3] === 'status' ? { 'profile-path': reply.path } : { profile: reply.profile }));
`, { mode: 0o700 });
  t.mock.method(require('../dist/utils/surge-cli.js'), 'findSurgeCli', async () => fixture);
  const path = await realpath(config.surgeConfigPath);
  const check = () => withQualityTransport(path, profile, undefined, transport => transport.checkProfile());
  await writeFile(replyFile, JSON.stringify({ path, profile: profile.replace('2080', '2081') }));
  await assert.rejects(check(), /配置不一致/);
  await writeFile(replyFile, JSON.stringify({ path: root, profile }));
  await assert.rejects(check(), /请先在 Surge 中启用/);
  await writeFile(replyFile, JSON.stringify({ path, profile: profile.replace('Test =', 'Test=') }));
  await check();
});

test('quality transport accepts Surge privacy-redacted endpoint values', async t => {
  const { root, config } = await makeConfig('quality-redacted');
  t.after(() => rm(root, { recursive: true, force: true }));
  const profile = '[Proxy]\n# vless start\nNode = vless, example.test, 443, username=11111111-1111-1111-1111-111111111111, reality-public-key=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb, reality-short-id=1234, sni=cdn.example.test\n# vless end\n[Proxy Group]\n';
  const replyFile = join(root, 'reply.json');
  const fixture = join(root, 'surge-cli');
  await writeFile(fixture, `#!${process.execPath}\nconst reply = require(${JSON.stringify(replyFile)});\nconsole.log(JSON.stringify(process.argv[3] === 'status' ? { 'profile-path': reply.path } : { profile: reply.profile }));\n`, { mode: 0o700 });
  t.mock.method(require('../dist/utils/surge-cli.js'), 'findSurgeCli', async () => fixture);
  const path = await realpath(config.surgeConfigPath);
  await writeFile(replyFile, JSON.stringify({
    path,
    profile: profile.replace(
      'example.test, 443, username=11111111-1111-1111-1111-111111111111, reality-public-key=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb, reality-short-id=1234',
      'masked, 1234, username=00000000-0000-0000-0000-000000000000, reality-public-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA, reality-short-id=00',
    ),
  }));
  await withQualityTransport(path, profile, undefined, transport => transport.checkProfile());
});
