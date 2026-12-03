import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  canonicalModelName, computeWeeklyCalibration, estimateRequestCost, loadUsageConfig, matchModelPricing,
  mergeUsageState, normalizeRemotes, readConversationDb, readSingleConversationCost, recordQuotaSnapshot,
} from '../config/agy/usage-lib.mjs';

const cli = fileURLToPath(new URL('../config/agy/agy-stats.mjs', import.meta.url));
const nearly = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} ≈ ${expected}`);

function tempState(t) {
  const state = mkdtempSync(join(tmpdir(), 'agy-stats-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  mkdirSync(join(state, 'conversations'));
  return state;
}

const configure = (state, override) => writeFileSync(join(state, 'usage-config.json'), JSON.stringify(override));

function varint(value) {
  const bytes = [];
  for (; value >= 128; value = Math.floor(value / 128)) bytes.push(128 + value % 128);
  return Buffer.from([...bytes, value]);
}

function pb(...fields) {
  return Buffer.concat(fields.flatMap(([field, value]) => {
    if (typeof value === 'number') return [varint(field * 8), varint(value)];
    const bytes = Buffer.from(value);
    return [varint(field * 8 + 2), varint(bytes.length), bytes];
  }));
}

const ts = (ms) => pb([1, Math.floor(ms / 1000)], [2, (ms % 1000) * 1e6]);
const usage = ({ model = 1532, input = 0, output = 0, cached = 0, cacheCreate = 0, reasoning = 0, visible = 0, id = '' }) => pb(
  [1, model], [2, input], [3, output], [4, cacheCreate], [5, cached], [9, reasoning], [10, visible], [11, id],
);
const gen = (ms, primary, { model = 1532, name = '', retries = [] } = {}) => pb([1, pb(
  [3, model], [4, primary], [9, pb([4, ts(ms)])], [19, name], ...retries.map((r) => [17, pb([2, r])]),
)]);
const step = (ms, primary, { model = 1532, name = '' } = {}) => pb([8, ts(ms)], [9, primary], [24, pb([1, model], [12, name])]);

function writeConversation(state, id, generator = [], steps = []) {
  const path = join(state, 'conversations', `${id}.db`);
  const db = new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);');
    const insertGen = db.prepare('INSERT INTO gen_metadata (data) VALUES (?)');
    const insertStep = db.prepare('INSERT INTO steps (metadata) VALUES (?)');
    for (const row of generator) insertGen.run(row);
    for (const row of steps) insertStep.run(row);
  } finally {
    db.close();
  }
  return path;
}

test('resolves the new Gemini placeholder aliases', () => {
  assert.equal(canonicalModelName('model_placeholder_m526'), 'gemini-4-hydrogen');
  assert.equal(canonicalModelName('model_placeholder_m533'), 'gemini-4-neon');
});

test('decodes requests, deduplicates response IDs and retry mirrors, and prices tiers and history', async (t) => {
  const state = tempState(t);
  const old = Date.parse('2026-11-30T23:59:59.123Z');
  const current = Date.parse('2026-12-01T00:00:00Z');
  const main = { input: 180_000, output: 20, cached: 30_000, cacheCreate: 2000, reasoning: 70, visible: 30 };
  const carbon = { model: 1541, input: 100_000, output: 2000, cached: 10_000 };
  const file = writeConversation(state, 'protobuf', [
    gen(current, usage({ ...main, id: 'neon' }), { retries: [usage(main), usage({ model: 1525, input: 2000, output: 10, id: 'retry' })] }),
    gen(current, usage({ ...carbon, id: 'old-carbon' }), { model: 1541 }),
    gen(current, usage({ ...carbon, id: 'new-carbon' }), { model: 1541, name: 'Gemini 4 Carbon (High)' }),
    Buffer.from([0xff]),
  ], [
    step(current, usage({ ...main, input: 180_100, id: 'neon' })),
    step(old, usage({ ...carbon, id: 'old-carbon' }), { model: 1541, name: 'gemini-4-carbon-high' }),
  ]);
  const rows = await readConversationDb(file);
  assert.deepEqual(rows, [
    [current, 'gemini-4-neon', 180_100, 100, 30_000, 2000],
    [current, 'gemini-4-hydrogen', 2000, 10, 0, 0],
    [old, 'gemini-4-carbon', 100_000, 2000, 10_000, 0],
    [current, 'gemini-4-carbon', 100_000, 2000, 10_000, 0],
  ]);

  configure(state, { pricing: { 'gemini-4-neon': { cacheWrite: 4, inputGt: 6, outputGt: 30 } } });
  const { config } = loadUsageConfig(state);
  const cost = (index) => {
    const [ts, model, input, output, cached, cacheCreate] = rows[index];
    return estimateRequestCost({ ts, model, input, output, cached, cacheCreate }, config);
  };
  nearly(cost(0).usd, 1.1086);
  nearly(cost(0).cacheSavingsUsd, 0.171);
  nearly(cost(1).usd, 0.003075);
  nearly(cost(2).usd, 0.221);
  nearly(cost(3).usd, 0.442);
  nearly(estimateRequestCost({ model: 'gemini-4-neon', input: 200_000 }, config).usd, 0.6);
  const total = await readSingleConversationCost(state, 'protobuf', config);
  assert.equal(total.requests, 4);
  nearly(total.usd, 1.1086 + 0.003075 + 0.221 + 0.442);
});

test('config merges nested rates, replaces matcher and history arrays, and ignores invalid overrides', (t) => {
  const state = tempState(t);
  const base = loadUsageConfig(state);
  assert.equal(base.activeConfigPath, null);
  assert.equal(base.configPath, join(state, 'usage-config.json'));
  configure(state, {
    pricing: { 'gemini-4-neon': { output: 11 } },
    datedPricing: { 'gemini-4-neon': [{ until: '2026-12-01', rates: { input: 1, output: 4 } }] },
    modelMatchers: [{ pattern: '^custom-neon-', target: 'gemini-4-neon' }],
  });
  const { config, activeConfigPath } = loadUsageConfig(state);
  assert.equal(activeConfigPath, base.configPath);
  assert.equal(config.modelMatchers.length, 1);
  assert.deepEqual(matchModelPricing('custom-neon-high', config), { input: 3, output: 11, cached: 0.15 });
  assert.equal(matchModelPricing('custom-neon-high', config, '2026-11-30').input, 1);
  assert.equal(matchModelPricing('custom-neon-high', config, '2026-12-01').input, 3);

  configure(state, { pricing: { 'gemini-4-neon': { input: -1 } } });
  assert.deepEqual(loadUsageConfig(state), base);
  configure(state, { modelMatchers: [{ pattern: '[', target: 'gemini-4-neon' }] });
  assert.deepEqual(loadUsageConfig(state), base);
});

test('validates sync remotes and the maximum calibration gap in local overrides', (t) => {
  const state = tempState(t);
  const base = loadUsageConfig(state);
  const remote = { name: 'win.dev-1', ssh: 'user@win', node: 'C:\\Program Files\\nodejs\\node.exe', script: 'C:\\agy\\agy-stats.mjs' };
  const file = { name: 'shared', path: '/mnt/shared/usage.json' };
  configure(state, { stats: { maxCalibrationGapMinutes: 2.5 }, sync: { remotes: ['pro5000', remote, file] } });
  const { config } = loadUsageConfig(state);
  assert.equal(config.stats.maxCalibrationGapMinutes, 2.5);
  assert.deepEqual(normalizeRemotes(config.sync), [{ name: 'pro5000', ssh: 'pro5000' }, remote, file]);

  for (const override of [
    { stats: { maxCalibrationGapMinutes: -1 } },
    { stats: { maxCalibrationGapMinutes: '10' } },
    ...[['../escape'], [{ name: 'bad/name', path: '/tmp/bundle.json' }], [{ name: 'missing' }],
      [{ name: 'both', ssh: 'test', path: '/tmp/bundle.json' }], [{ name: 'option', ssh: '-V' }],
      [{ name: 'node', ssh: 'test', node: 24 }], 'not an array'].map((remotes) => ({ sync: { remotes } })),
  ]) {
    configure(state, override);
    assert.deepEqual(loadUsageConfig(state), base);
  }
});

test('uses the cached cost when SQLite is busy only if the config still matches', async (t) => {
  const state = tempState(t);
  const path = writeConversation(state, 'busy', [gen(Date.now(), usage({ input: 10_000 }))]);
  const cached = await readSingleConversationCost(state, 'busy');
  assert.deepEqual(cached, { usd: 0.03, requests: 1 });
  using db = new DatabaseSync(path);
  db.exec('BEGIN EXCLUSIVE');
  const later = new Date(Date.now() + 2000);
  utimesSync(path, later, later); // Change the DB signature without making the DB readable.
  await assert.rejects(readConversationDb(path), /locked/);
  assert.deepEqual(await readSingleConversationCost(state, 'busy'), cached);
  configure(state, { pricing: { 'gemini-4-neon': { input: 11 } } });
  assert.equal(await readSingleConversationCost(state, 'busy', loadUsageConfig(state).config), null);
});

const A = 'a@example.test';
const B = 'b@example.test';
const weekly = (ts, email, rem, reset, key = 'gemini-weekly') => ({
  ts, email, plan: email === A ? 'Pro' : 'Ultra', buckets: { [key]: { rem, reset } },
});

test('does not attribute usage across account switches or quota groups', () => {
  const start = Date.parse('2026-12-03T00:00:00Z');
  const reset = '2026-12-07T00:00:00Z';
  const nextReset = '2026-12-14T00:00:00Z';
  const snap = (offset, email, remaining, cycle = reset, key) => weekly(start + offset, email, remaining, cycle, key);
  const snapshots = [
    snap(0, A, 0.9), snap(20, A, 0.8),
    snap(30, B, 0.95, reset, '3p-weekly'), // Even a switch without this bucket breaks the Gemini interval.
    snap(40, A, 0.75),
    snap(50, B, 0.95), snap(70, B, 0.8),
    snap(80, A, 0.7),
    snap(7 * 86_400_000, A, 0.9, nextReset), snap(7 * 86_400_000 + 20, A, 0.8, nextReset),
  ];
  const req = (offset, input, model = 'gemini-4-neon') => [start + offset, model, input, 0, 0, 0];
  const conversations = { one: { records: [
    req(10, 1_000_000), req(15, 1_000_000, 'claude-opus-5.5'), req(35, 10_000_000),
    req(60, 3_000_000), req(75, 10_000_000), req(7 * 86_400_000 + 10, 2_000_000),
  ] } };
  const cycles = computeWeeklyCalibration(snapshots, conversations);
  const a = cycles.find((c) => c.email === A && c.reset.startsWith('2026-12-07'));
  const b = cycles.find((c) => c.email === B && c.group === 'gemini');
  const newest = cycles.find((c) => c.email === A && c.reset.startsWith('2026-12-14'));
  assert.equal(a.intervals, 1);
  assert.equal(b.intervals, 1);
  assert.equal(cycles.find((c) => c.group === '3p').reliable, false);
  nearly(a.observedUsd, 3);
  nearly(a.observedDeltaPct, 10);
  nearly(a.impliedFullWeekUsd, 30);
  nearly(b.observedUsd, 9);
  nearly(b.observedDeltaPct, 15);
  nearly(b.impliedFullWeekUsd, 60);
  nearly(newest.impliedFullWeekUsd, 60);
});

const cycleStart = Date.parse('2026-12-03T00:00:00Z');
const cycleReset = '2026-12-07T00:00:00Z';
const hostedSnapshot = (host, minute, email, rem) => ({ ...weekly(cycleStart + minute * 60_000, email, rem, cycleReset), host });
const request = (minute, millions) => [cycleStart + minute * 60_000, 'gemini-4-neon', millions * 1e6, 0, 0, 0];

test('calibrates concurrent hosts on different accounts independently', () => {
  const snapshots = [hostedSnapshot('one', 0, A, 0.9), hostedSnapshot('two', 1, B, 0.95),
    hostedSnapshot('one', 10, A, 0.8), hostedSnapshot('two', 11, B, 0.75)];
  const cycles = computeWeeklyCalibration(snapshots, {
    one: { host: 'one', records: [request(5, 1)] }, two: { host: 'two', records: [request(5, 2)] },
    uncovered: { host: 'three', records: [request(5, 10)] },
  });
  assert.deepEqual(cycles.map((c) => [c.email, c.observedUsd, c.observedTokens, c.intervals]), [
    [A, 3, 1e6, 1], [B, 6, 2e6, 1],
  ]);
  nearly(cycles[0].observedDeltaPct, 10);
  nearly(cycles[1].observedDeltaPct, 20);
});

test('combines hosts on one account without counting stale quota rebounds', () => {
  const snapshots = [hostedSnapshot('one', 0, A, 0.95), hostedSnapshot('one', 30, A, 0.80), hostedSnapshot('one', 55, A, 0.79),
    hostedSnapshot('two', 10, A, 0.93), hostedSnapshot('two', 35, A, 0.88), hostedSnapshot('two', 45, A, 0.90),
    hostedSnapshot('two', 65, A, 0.75)];
  const [cycle] = computeWeeklyCalibration(snapshots, {
    one: { host: 'one', records: [request(20, 1)] },
    two: { host: 'two', records: [request(40, 2), request(60, 1)] }, // Minute 40 falls inside a rebound on host two.
  });
  assert.equal(cycle.intervals, 5);
  assert.equal(cycle.observedTokens, 4e6);
  nearly(cycle.observedUsd, 12);
  nearly(cycle.observedDeltaPct, 20);
  nearly(cycle.impliedFullWeekUsd, 60);
});

test('splits coverage at a long idle gap and resets the quota baseline', (t) => {
  const snapshots = [hostedSnapshot('one', 0, A, 0.9), hostedSnapshot('one', 5, A, 0.8),
    hostedSnapshot('one', 60, A, 0.6), hostedSnapshot('one', 65, A, 0.55)];
  const conversations = { one: { host: 'one', records: [request(0, 10), request(5, 1), request(30, 10), request(65, 2)] } };
  const { config } = loadUsageConfig(tempState(t));
  const [split] = computeWeeklyCalibration(snapshots, conversations, {
    ...config, stats: { ...config.stats, maxCalibrationGapMinutes: 5 },
  });
  assert.equal(split.intervals, 2);
  nearly(split.observedUsd, 9);
  nearly(split.observedDeltaPct, 15);
  const [unsplit] = computeWeeklyCalibration(snapshots, conversations);
  assert.equal(unsplit.intervals, 3);
  nearly(unsplit.observedUsd, 39);
  nearly(unsplit.observedDeltaPct, 35);
});

test('merges conversations by record count and title, and deduplicates snapshots within each host', () => {
  const snapshot = hostedSnapshot('untrusted-host', 0, A, 0.9);
  const reversed = { ...snapshot, plan: 'Different', buckets: { 'gemini-weekly': { reset: cycleReset, rem: 0.9 } } };
  const records = [request(1, 1)];
  const merged = mergeUsageState({
    localHost: 'mine',
    localConversations: { longer: { records }, titled: { records } },
    localTitles: new Map([['longer', 'Keep this title']]),
    localSnapshots: [snapshot, reversed],
    remoteBundles: [{
      name: 'peer', host: 'peer-machine', exportedAt: cycleStart,
      conversations: { longer: { records: [...records, request(2, 1)] }, titled: { records, title: 'Remote title' } },
      snapshots: [snapshot, reversed],
    }],
  });
  assert.equal(merged.conversations.longer.host, 'peer');
  assert.equal(merged.conversations.longer.records.length, 2);
  assert.equal(merged.titles.get('longer'), 'Keep this title');
  assert.equal(merged.conversations.titled.host, 'peer');
  assert.equal(merged.titles.get('titled'), 'Remote title');
  assert.deepEqual(merged.snapshots.map((snap) => snap.host), ['mine', 'peer']);
  assert.deepEqual(merged.sources, [
    { name: 'mine', local: true }, { name: 'peer', host: 'peer-machine', exportedAt: cycleStart, local: false },
  ]);
});

const cliOptions = (state) => ({ encoding: 'utf8', env: { ...process.env, AGY_STATE_DIR: state } });
const run = (state, ...args) => execFileSync(process.execPath, [cli, ...args], cliOptions(state));
const runStatus = (state, ...args) => spawnSync(process.execPath, [cli, ...args], cliOptions(state));
const json = (state, ...args) => JSON.parse(run(state, ...args, '--json'));

function fixture(t) {
  const state = tempState(t);
  const now = new Date();
  const day = (offset) => +new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, 12);
  const iso = (offset) => new Date(day(offset)).toISOString();
  writeConversation(state, 'neon-session', [gen(day(-1), usage({ input: 100_000, cached: 25_000, cacheCreate: 5000, output: 500 }))]);
  writeConversation(state, 'hydrogen-session', [gen(day(0), usage({ model: 1525, cached: 500_000, output: 1000 }))]);
  writeConversation(state, 'older-session', [gen(day(-10), usage({ input: 20_000 }))]);
  const db = new DatabaseSync(join(state, 'conversation_summaries.db'));
  db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT)');
  db.prepare('INSERT INTO conversation_summaries VALUES (?, ?)').run('neon-session', 'Synthetic session title');
  db.close();
  configure(state, { pricing: {
    'gemini-4-neon': { input: 4, cached: 0.2, output: 12, inputGt: 8, outputGt: 24 },
  } });
  const snapshots = [
    weekly(day(-11), A, 0.9, iso(-5)), weekly(day(-9), A, 0.8, iso(-5)),
    weekly(day(-2), A, 0.9, iso(2)), weekly(day(-1), A, 0.8, iso(2)),
  ];
  writeFileSync(join(state, 'quota-snapshots.jsonl'), snapshots.map((s) => JSON.stringify(s)).join('\n') + '\n{');
  return state;
}

test('CLI exports local usage, syncs file bundles and reports merged or local-only data', (t) => {
  const local = fixture(t);
  const peer = fixture(t);
  const raw = run(peer, 'export', '--force');
  const bundle = JSON.parse(raw);
  assert.equal(bundle.v, 1);
  assert.equal(bundle.host, hostname());
  assert.ok(bundle.exportedAt <= Date.now());
  assert.equal(bundle.snapshots.length, 4);
  assert.deepEqual(Object.keys(bundle.conversations).sort(), ['hydrogen-session', 'neon-session', 'older-session']);
  const neon = bundle.conversations['neon-session'];
  assert.equal(neon.title, 'Synthetic session title');
  assert.deepEqual(neon.records[0].slice(1), ['gemini-4-neon', 100_000, 500, 25_000, 5000]);
  assert.deepEqual(JSON.parse(run(peer, 'export', '--no-titles')).conversations['neon-session'], { records: neon.records });

  const exported = join(peer, 'exported.json');
  const bad = join(peer, 'bad.json');
  const remoteBundle = { ...bundle, host: 'peer-machine', conversations: {
    'peer-session': { ...neon, title: 'Remote session title' },
  }, snapshots: bundle.snapshots.slice(2).map((snap) => ({ ...snap, email: B })) };
  writeFileSync(exported, JSON.stringify(remoteBundle));
  writeFileSync(bad, JSON.stringify({ ...bundle, snapshots: [{ ts: 1, buckets: null }] }));
  configure(local, { sync: { remotes: [{ name: 'broken', path: bad }, { name: 'peer', path: exported }] } });
  assert.match(run(local, 'sync', 'peer', '--force', '--no-color'), /^peer: 1 conversations, 2 snapshots/);
  const result = runStatus(local, 'sync', '--json');
  assert.equal(result.status, 1);
  const [failed, synced] = JSON.parse(result.stdout).remotes;
  assert.equal(failed.name, 'broken');
  assert.match(failed.error, /Invalid usage bundle/);
  assert.deepEqual(synced, { name: 'peer', conversations: 1, snapshots: 2 });
  const cachePath = join(local, 'remotes', 'peer.json');
  if (process.platform !== 'win32') assert.equal(statSync(cachePath).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(cachePath, 'utf8')), remoteBundle);
  writeFileSync(join(local, 'remotes', 'invalid.json'), readFileSync(bad));
  const unknown = runStatus(local, 'sync', 'peer', 'unknown');
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Unknown remote: unknown/);
  const unconfigured = runStatus(peer, 'sync');
  assert.equal(unconfigured.status, 1);
  assert.match(unconfigured.stderr, /No remotes configured/);

  const sources = [
    { name: 'local', local: true },
    { name: 'peer', host: 'peer-machine', exportedAt: bundle.exportedAt, local: false },
  ];
  for (const command of ['summary', 'sessions', 'quota']) {
    assert.deepEqual(json(local, command).sources, sources);
    assert.deepEqual(json(local, command, '--local').sources, sources.slice(0, 1));
    assert.match(run(local, command, '--no-color'), /^Sources: local \+ peer \(exported .+\)/);
    assert.doesNotMatch(run(local, command, '--local', '--no-color'), /Sources:|\bHost\b/);
  }
  assert.equal(json(local, 'summary').totals.requests, 3);
  assert.equal(json(local, 'summary', '--local').totals.requests, 2);
  const sessions = json(local, 'sessions').sessions;
  assert.deepEqual(sessions.filter((s) => s.host === 'peer').map((s) => s.title), ['Remote session title']);
  assert.equal(json(local, 'sessions', '--local').sessions.length, 2);
  assert.match(run(local, 'sessions', '--no-color'), /Host\s+Title \/ ID[\s\S]*peer\s+Remote session title/);
  const quota = json(local, 'quota');
  assert.equal(quota.snapshots, 6);
  nearly(quota.cycles.find((cycle) => cycle.email === B).observedUsd, 0.32625);
  const localQuota = json(local, 'quota', '--local');
  assert.equal(localQuota.snapshots, 4);
  assert.ok(localQuota.cycles.every((cycle) => cycle.email === A));
  assert.equal(JSON.parse(run(local, 'export')).snapshots.length, 4);
});

test('CLI summary and sessions support human tables, time windows, sort, JSON and force-rescan', (t) => {
  const state = fixture(t);
  const summary = json(state);
  assert.equal(summary.command, 'summary');
  assert.equal(summary.days, '7');
  assert.equal(summary.totals.requests, 2);
  assert.equal(summary.totals.totalTokens, 631_500);
  assert.equal(summary.totals.cacheCreate, 5000);
  nearly(summary.totals.cacheHitPct, 525_000 / 630_000 * 100);
  nearly(summary.totals.usd, 0.476);
  nearly(summary.totals.cacheSavingsUsd, 25_000 * 3.8 / 1e6 + 500_000 * 1.425 / 1e6);
  assert.equal(summary.quick.today.requests, 1);
  assert.equal(summary.quick['7d'].requests, 2);
  assert.equal(summary.quick['30d'].requests, 3);
  assert.deepEqual(summary.models.map((m) => m.model), ['gemini-4-neon', 'gemini-4-hydrogen']);
  assert.equal(summary.daily.length, 2);
  assert.equal(summary.calibration.cycles.length, 2);
  assert.deepEqual(summary.scan, { scanned: 3, cached: 0, skipped: 0 });
  const human = run(state, 'summary', '--days', '14', '--no-color');
  assert.match(human, /^Today: 1 request .*7d: 2 requests .*30d: 3 requests/);
  assert.match(human, /Last 14 days.*\n[^\n]*Cache hit[^\n]*\n\s*3\s/);
  assert.match(human, /By model[\s\S]*By day[\s\S]*Weekly quota calibration/);
  assert.doesNotMatch(human, /\x1b/);
  assert.deepEqual(json(state, 'summary', '--days', 'all', '--force').scan, summary.scan);

  const sessions = json(state, 'sessions', '--limit', '1');
  assert.deepEqual(sessions.scan, { scanned: 0, cached: 3, skipped: 0 });
  assert.deepEqual(sessions.sessions.map((s) => [s.title, s.model, s.requests]), [['Synthetic session title', 'gemini-4-neon', 1]]);
  for (const sort of ['tokens', 'recent']) {
    assert.equal(json(state, 'sessions', '--sort', sort, '--limit', '1').sessions[0].id, 'hydrogen-session');
  }
  assert.equal(json(state, 'sessions', '--days', '30').sessions.length, 3);
  assert.match(run(state, 'sessions', '--no-color'), /Primary model.*Cache hit.*Eq\. USD[\s\S]*Synthetic session title/);
});

test('CLI uses local stats defaults, calibration threshold, and model aliases on a warm cache', (t) => {
  const state = fixture(t);
  assert.equal(json(state).scan.scanned, 3);
  configure(state, {
    pricing: { 'gemini-custom': { input: 7, output: 35, cached: 0.5, outputGt: 42 } },
    contextTierThreshold: 100_000,
    modelAliases: { model_placeholder_m532: 'gemini-custom' },
    stats: { defaultDays: '14', defaultSessionLimit: 1, defaultSessionSort: 'tokens', minCalibrationDeltaPct: 11 },
  });
  const summary = json(state);
  assert.equal(summary.days, '14');
  assert.equal(summary.scan.scanned, 3);
  assert.equal(summary.totals.requests, 3);
  assert.equal(summary.models[0].model, 'gemini-custom');
  nearly(summary.models[0].usd, 0.9085);

  const sessions = json(state, 'sessions');
  assert.equal(sessions.days, '14');
  assert.equal(sessions.sort, 'tokens');
  assert.deepEqual(sessions.sessions.map((s) => s.id), ['hydrogen-session']);
  assert.equal(json(state, 'sessions', '--days', '7', '--sort', 'cost', '--limit', '2').sessions.length, 2);

  const quota = json(state, 'quota');
  assert.ok(quota.cycles.every((cycle) => cycle.observedUsd > 0 && !cycle.reliable));
  assert.deepEqual(quota.comparisons, []);
  assert.match(run(state, 'quota'), /at least 11 percentage points/);
  assert.match(run(state, 'pricing'), /gemini-custom \(>100K prompt\)/);
});

test('CLI quota, pricing, and help render reliably without contacting agy', (t) => {
  const state = fixture(t);
  const quota = json(state, 'quota', '--force');
  assert.equal(quota.snapshots, 4);
  assert.equal(quota.cycles.length, 2);
  assert.equal(quota.comparisons.length, 1);
  nearly(quota.comparisons[0].latestUsd, 4.31);
  nearly(quota.comparisons[0].previousUsd, 0.8);
  const table = run(state, 'quota', '--no-color');
  assert.match(table, /Account\s+Plan\s+Group\s+Cycle \(start\.\.reset\).*ΔUSD.*100%≈\$USD/);
  assert.match(table, /Week-over-week[\s\S]*\$0\.800\s+\$4\.310/);
  const empty = tempState(t);
  assert.match(run(empty, 'quota'), /No quota snapshots yet.*statusline\.mjs.*agy-stats sample/);
  assert.deepEqual(json(empty, 'quota').cycles, []);

  const pricing = json(state, 'pricing');
  assert.equal(pricing.configPath, join(state, 'usage-config.json'));
  assert.equal(pricing.contextTierThreshold, 200_000);
  assert.equal(pricing.activeConfigPath, pricing.configPath);
  assert.deepEqual(pricing.pricing['gemini-4-neon'].above200k, { input: 8, output: 24, cached: 0.4, cacheWrite: 8 });
  assert.equal(pricing.history['gemini-4-carbon'][0].input, 2);
  assert.match(run(state, 'pricing'), /USD per 1M tokens[\s\S]*usage-config\.json \(active\)[\s\S]*\(>200K prompt\)/);
  assert.match(run(empty, '-h'), /^Usage: agy-stats/);
  assert.match(run(empty, '--help'), /AGY_STATE_DIR/);
  const invalid = spawnSync(process.execPath, [cli, 'sessions', '--sort', 'invalid'], { encoding: 'utf8', env: { ...process.env, AGY_STATE_DIR: empty } });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /--sort must be cost, tokens, or recent/);

  const epochState = tempState(t);
  recordQuotaSnapshot(epochState, {
    email: 'a@example.com', plan_tier: 'Google AI Pro',
    quota: { '3p-weekly': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' } },
  }, Date.now());
  const epochOut = run(epochState, 'quota', '--no-color');
  assert.doesNotMatch(epochOut, /1969|1970/);
  assert.match(epochOut, /a@example\.com\s+Google AI Pro\s+3p\s+—\s+0\.0%/);

  // Verify node -e dynamic import (used by SSH sync) parses process.argv.slice(2) cleanly.
  const viaEval = execFileSync(process.execPath, [
    '-e',
    `const u=require('url');process.argv=['node','agy-stats','export'];import(u.pathToFileURL(${JSON.stringify(cli)}).href)`,
  ], { encoding: 'utf8', env: { ...process.env, AGY_STATE_DIR: epochState } });
  const evalBundle = JSON.parse(viaEval);
  assert.equal(evalBundle.v, 1);
  assert.equal(evalBundle.snapshots.length, 1);
});
