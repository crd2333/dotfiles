import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../config/agy/statusline.mjs', import.meta.url));
const id = '12345678-1234-1234-1234-123456789abc';
const usage = { input_tokens: 2135, output_tokens: 6, cache_read_input_tokens: 12270, cache_creation_input_tokens: 0 };

const emptyHome = mkdtempSync(join(tmpdir(), 'agy-statusline-'));
after(() => rmSync(emptyHome, { recursive: true, force: true }));

function tempHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'agy-statusline-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

const stateDir = (home) => join(home, '.gemini', 'antigravity-cli');

function render(current_usage, terminal_width = 80, { home = emptyHome, ansi = false, env = {}, ...fields } = {}) {
  const input = JSON.stringify({
    terminal_width,
    conversation_id: id,
    context_window: { context_window_size: 1048576, total_input_tokens: 9600, used_percentage: 1.875, current_usage },
    cycle_mode: 'accept-edits',
    model: { display_name: 'Gemini 4 Neon (High)', effort: 'high' },
    ...fields,
  });
  const environment = { ...process.env, HOME: home, USERPROFILE: home };
  delete environment.AGY_STATUSLINE_QUOTA_MODE;
  delete environment.AGY_STATUSLINE_NO_SNAPSHOT;
  const result = execFileSync(process.execPath, [script], {
    input, encoding: 'utf8', env: { ...environment, ...env },
  }).trimEnd();
  return ansi ? result : result.replace(/\x1b\[[0-9;]*m/g, '');
}

test('shows the latest prompt cache hit rate and counts cache writes as input', () => {
  const line = render(usage);
  assert.match(line, /CH85\.2% · [\da-f-]{36}\s+Gemini 4 Neon · high$/);
  assert.equal(line.length, 80);
  assert.match(render({ input_tokens: 25, cache_read_input_tokens: 50, cache_creation_input_tokens: 25 }), /CH50\.0%/);
  assert.match(render({ input_tokens: 100, cache_read_input_tokens: 0 }), /CH0\.0%/);
  assert.doesNotMatch(render(null), /CH/);
});

test('derives the live ceiling from total input, not billed usage or raw capacity', () => {
  const context_window = {
    context_window_size: 1048576, total_input_tokens: 81989, used_percentage: 16.0134765625,
    current_usage: { input_tokens: 2658, cache_read_input_tokens: 74068, output_tokens: 792 },
  };
  assert.match(render(null, 100, { context_window }), /^16\.0%\/512K/);
  context_window.total_input_tokens = 7042;
  context_window.used_percentage = 2.7507812499999997;
  assert.match(render(null, 100, { context_window }), /^2\.8%\/256K/);
  context_window.total_input_tokens = 160000;
  context_window.used_percentage = 25;
  assert.match(render(null, 100, { model: { display_name: 'Other' }, context_window }), /^25\.0%\/640K/);
  context_window.total_input_tokens = 0;
  context_window.used_percentage = 0;
  assert.match(render(null, 100, { context_window }), /^0\.0%\/\?/);
});

test('keeps context and the full session ID ahead of optional stats', () => {
  const essentials = `1.9%/512K · ${id}`;
  const fields = { cost: { total_usd: 0.031 }, quota: { 'gemini-weekly': { remaining_fraction: 0.2 } }, env: { AGY_STATUSLINE_NO_SNAPSHOT: '1' } };
  assert.equal(render(usage, essentials.length, fields), essentials);
});

test('weights cache usage from one native log and displays fields in the requested order', (t) => {
  const home = tempHome(t);
  const logs = join(stateDir(home), 'brain', id, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  const step = (input_tokens, cache_read_tokens, extra = {}) => JSON.stringify({ source: 'MODEL', input_tokens, cache_read_tokens, ...extra });
  const full = join(logs, 'transcript_full.jsonl');
  writeFileSync(full, step(100, 0));
  const fields = { home, cwd: join(home, 'project'), conversation_title: 'Cache audit' };
  assert.match(render(usage, 150, fields), /CH85\.2%\/Σ0\.0%/);

  writeFileSync(join(logs, 'transcript.jsonl'), [step(9000, 0), step(100, 1900, { cache_creation_input_tokens: 1000 }), '{"source":'].join('\n'));
  const rendered = render(usage, 150, { ...fields, transcript_path: full, cost: { total_usd: 0.031, estimated: true } });
  assert.ok(rendered.startsWith(`~${sep}project · Cache audit · 1.9%/512K · CH85.2%/Σ15.8% · ~$0.031 · ${id}`), rendered);
  assert.match(rendered, /Gemini 4 Neon · high$/);
  assert.match(render(usage, 150, fields), /CH85\.2%\/Σ15\.8% · ~\$0\.031/);
});

test('shows an unknown percentage until a model reports usage after compaction', (t) => {
  const home = tempHome(t);
  const transcript = join(home, 'transcript.jsonl');
  const before = { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 15000, cache_read_tokens: 450000 };
  const checkpoint = { source: 'SYSTEM', type: 'CHECKPOINT', input_tokens: 465000, cache_read_tokens: 0, output_tokens: 3772 };
  const fields = { home, transcript_path: transcript, context_window: { context_window_size: 1048576, total_input_tokens: 466944, used_percentage: 91.2 } };
  const write = (...steps) => writeFileSync(transcript, steps.map(step => JSON.stringify(step)).join('\n'));

  write(before, { ...checkpoint, status: 'RUNNING' });
  assert.match(render(null, 120, fields), /^91\.2%\/512K/);

  const done = { ...checkpoint, status: 'DONE' };
  write(before, done, { source: 'USER_EXPLICIT', type: 'USER_INPUT' }, { source: 'MODEL', type: 'GENERIC' });
  assert.match(render(null, 120, fields), /^~\/512K · CHΣ96\.8%/);

  write(before, done, { ...before, input_tokens: 20000, cache_read_tokens: 0 });
  const updated = { ...fields, context_window: { ...fields.context_window, total_input_tokens: 20480, used_percentage: 4.0 } };
  assert.match(render(null, 120, updated), /^4\.0%\/512K · CHΣ92\.8%/);
});

test('detects a completed SQLite checkpoint without a transcript and waits for fresh usage', (t) => {
  const home = tempHome(t);
  const conversations = join(stateDir(home), 'conversations');
  mkdirSync(conversations, { recursive: true });
  using db = new DatabaseSync(join(conversations, `${id}.db`));
  db.exec('PRAGMA journal_mode = WAL; CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);');
  const insert = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)');
  const setStatus = db.prepare('UPDATE steps SET status = ? WHERE idx = ?');
  // Metadata field 9 contains prompt usage, including cache-read tokens (field 5).
  const modelUsage = Buffer.from('4a0328b960', 'hex');
  const fields = {
    home, cost: { total_usd: 10.527 },
    context_window: { context_window_size: 1048576, total_input_tokens: 204288, used_percentage: 39.9, current_usage: usage },
  };
  const line = () => render(usage, 120, fields);
  insert.run(305, 15, 3, modelUsage);
  insert.run(306, 23, 1, modelUsage);
  assert.match(line(), /^39\.9%\/512K/);

  setStatus.run(3, 306);
  assert.match(line(), /^~\/512K · CH85\.2% · \$10\.527/);
  insert.run(307, 132, 3, modelUsage);
  insert.run(308, 15, 3, null);
  insert.run(309, 15, 1, modelUsage);
  assert.match(line(), /^~\/512K/);

  setStatus.run(3, 309);
  delete fields.context_window.used_percentage;
  assert.match(line(), /^~\/\?/);
  fields.context_window.total_input_tokens = 20480;
  fields.context_window.used_percentage = 4.0;
  assert.match(line(), /^4\.0%\/512K/);

  insert.run(310, 23, 3, null);
  assert.match(line(), /^~\/512K/);
});

test('prefers native USD or the DB over the transcript and refreshes on WAL and config changes', (t) => {
  const home = tempHome(t);
  const state = stateDir(home);
  const conversations = join(state, 'conversations');
  mkdirSync(conversations, { recursive: true });
  using db = new DatabaseSync(join(conversations, `${id}.db`));
  db.exec('PRAGMA journal_mode = WAL; CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);');
  // Step field 9: Neon model ID 1532, 10,000 input tokens, 64 output tokens.
  const step = Buffer.from('4a0808fc0b10904e1840', 'hex');
  const insert = db.prepare('INSERT INTO steps (metadata) VALUES (?)');
  insert.run(step);

  const transcript = join(home, 'transcript.jsonl');
  writeFileSync(transcript, JSON.stringify({ source: 'MODEL', input_tokens: 100_000, cache_read_tokens: 0 }));
  const fields = { home, transcript_path: transcript };
  assert.match(render(usage, 150, { ...fields, cost: { total_usd: 0.55 } }), / · \$0\.550 · /);
  const cache = join(state, '.agy-statusline-cost-cache.json');
  assert.throws(() => statSync(cache), { code: 'ENOENT' });
  assert.match(render(usage, 150, { ...fields, cost: { total_usd: 0 } }), / · ~\$0\.031 · /);

  const override = join(state, 'usage-config.json');
  const pricing = { 'gemini-4-neon': { input: 6, output: 30, inputGt: 12 } };
  const configure = (extra) => writeFileSync(override, JSON.stringify({ pricing, ...extra }));
  configure();
  assert.match(render(usage, 150, fields), / · ~\$0\.062 · /);
  const cached = statSync(cache, { bigint: true });
  assert.match(render(usage, 150, fields), / · ~\$0\.062 · /);
  assert.equal(statSync(cache, { bigint: true }).ino, cached.ino);

  configure({ contextTierThreshold: 9999 });
  assert.match(render(usage, 150, fields), / · ~\$0\.122 · /);
  configure({ contextTierThreshold: 9999, modelAliases: { model_placeholder_m532: 'gemini-4-hydrogen' } });
  assert.match(render(usage, 150, fields), / · ~\$0\.015 · /);

  insert.run(step);
  writeFileSync(transcript, JSON.stringify({ source: 'SYSTEM', type: 'CHECKPOINT', status: 'DONE' }));
  assert.match(render(null, 150, fields), /^~\/512K · ~\$0\.031 · /);

  rmSync(override);
  assert.match(render(usage, 150, fields), / · ~\$0\.062 · /);
});

test('shows the closest model-group quota next to cost and colors by remaining fraction', () => {
  const quota = {
    'gemini-5h': { remaining_fraction: 0.371 },
    'gemini-weekly': { remaining_fraction: 0.6 },
    '3p-weekly': { remaining_fraction: 0.001 },
  };
  const fields = { quota, cost: { total_usd: 0.031, estimated: true }, env: { AGY_STATUSLINE_NO_SNAPSHOT: '1' } };
  assert.match(render(usage, 130, fields), / · ~\$0\.031 · 5h\/37\.1% · /);
  const ansi = () => render(usage, 130, { ...fields, ansi: true });
  assert.ok(ansi().includes('\x1b[90m5h/37.1%\x1b[0m'));
  assert.match(render(usage, 130, { ...fields, env: { ...fields.env, AGY_STATUSLINE_QUOTA_MODE: 'used' } }), /5h\/62\.9%/);
  quota['gemini-weekly'].remaining_fraction = 0.2;
  assert.ok(ansi().includes('\x1b[33m7d/20.0%\x1b[0m'));
  quota['gemini-weekly'].remaining_fraction = 0.05;
  assert.ok(ansi().includes('\x1b[91m7d/5.0%\x1b[0m'));
  quota['gemini-weekly'].remaining_fraction = 0.011;
  assert.match(render(usage, 130, fields), /7d\/1\.1%/);
  assert.ok(render(usage, 130, { ...fields, ansi: true, env: {
    ...fields.env, AGY_STATUSLINE_QUOTA_MODE: 'used',
  } }).includes('\x1b[91m7d/98.9%\x1b[0m'));
});

test('uses the AGY quota bucket over model guesses and local tie-breaking without narrowing snapshots', (t) => {
  const home = tempHome(t);
  const quota = {
    'gemini-5h': { remaining_fraction: 0.25 },
    'gemini-weekly': { remaining_fraction: 0.25 },
    '3p-weekly': { remaining_fraction: 0.01 },
  };
  const model = { display_name: 'Gemini 4 Neon', quota_bucket: 'gemini-5h' };
  assert.match(render(usage, 150, { home, model, quota }), /5h\/25\.0%/);
  model.quota_bucket = '3p-weekly';
  const line = render(usage, 150, { home, model, quota, ansi: true, env: { AGY_STATUSLINE_QUOTA_MODE: 'used' } });
  assert.ok(line.includes('\x1b[91m7d/99.0%\x1b[0m'));
  const snapshot = JSON.parse(readFileSync(join(stateDir(home), 'quota-snapshots.jsonl'), 'utf8'));
  assert.deepEqual(Object.keys(snapshot.buckets).sort(), Object.keys(quota).sort());
});

test('falls back when the AGY quota bucket is absent, stale, disabled, or missing a fraction', () => {
  const quota = {
    'gemini-5h': { remaining_fraction: 0.25 },
    'gemini-weekly': { remaining_fraction: 0.25 },
    '3p-5h': { disabled: true, remaining_fraction: 0 },
    '3p-weekly': { remaining_amount: 5 },
  };
  for (const quota_bucket of [undefined, 'stale', '3p-5h', '3p-weekly']) {
    const model = { id: 'gemini-4-neon', quota_bucket };
    assert.match(render(usage, 150, { model, quota, env: { AGY_STATUSLINE_NO_SNAPSHOT: '1' } }), /7d\/25\.0%/);
  }
});

test('uses local quota mode, thresholds, model aliases, and snapshot policy unless the environment overrides them', (t) => {
  const home = tempHome(t);
  const state = stateDir(home);
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, 'usage-config.json'), JSON.stringify({
    modelAliases: { 'fixture model': 'gemini-4-neon' },
    pricing: { 'gemini-4-neon': { input: 10 } },
    statusline: { quotaMode: 'used', warnRemainingPct: 40, criticalRemainingPct: 15, recordSnapshots: false },
  }));
  const transcript = join(home, 'transcript.jsonl');
  writeFileSync(transcript, JSON.stringify({ source: 'MODEL', input_tokens: 100_000, cache_read_tokens: 0 }));
  const short = { remaining_fraction: 0.35 };
  const fields = {
    home, ansi: true, model: { display_name: 'Fixture Model' }, transcript_path: transcript,
    quota: { 'gemini-5h': short, '3p-weekly': { remaining_fraction: 0.01 } },
  };
  const line = render(usage, 150, fields);
  assert.match(line, /~\$1\.000/);
  assert.ok(line.includes('\x1b[33m5h/65.0%\x1b[0m'));
  const snapshots = join(state, 'quota-snapshots.jsonl');
  assert.throws(() => statSync(snapshots), { code: 'ENOENT' });

  short.remaining_fraction = 0.12;
  const env = { AGY_STATUSLINE_QUOTA_MODE: 'remaining', AGY_STATUSLINE_NO_SNAPSHOT: '0' };
  assert.ok(render(usage, 150, { ...fields, env }).includes('\x1b[91m5h/12.0%\x1b[0m'));
  assert.equal(JSON.parse(readFileSync(snapshots, 'utf8')).model, 'gemini-4-neon');
});

test('records quota changes even when clipped, deduplicates, and supports opting out', (t) => {
  const home = tempHome(t);
  const file = join(stateDir(home), 'quota-snapshots.jsonl');
  const snapshots = () => readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const short = { remaining_fraction: 0.371, reset_time: '2026-12-03T05:00:00Z' };
  const weekly = { remaining_fraction: 0.6, reset_time: '2026-12-07T00:00:00Z' };
  const fields = { home, email: 'fixture@example.test', plan_tier: 'Pro', quota: { 'gemini-5h': short, 'gemini-weekly': weekly } };
  render(usage, 12, fields);
  render(usage, 80, { ...fields, quota: { 'gemini-weekly': weekly, 'gemini-5h': short } });
  assert.equal(snapshots().length, 1);
  assert.equal(snapshots()[0].email, fields.email);
  assert.equal(snapshots()[0].plan, fields.plan_tier);
  assert.equal(snapshots()[0].conversation_id, id);
  assert.equal(snapshots()[0].buckets['gemini-5h'].reset, short.reset_time);
  assert.ok(readFileSync(join(stateDir(home), '.agy-quota-last.json'), 'utf8'));

  weekly.remaining_fraction = 0.011;
  render(usage, 80, { ...fields, env: { AGY_STATUSLINE_NO_SNAPSHOT: '1' } });
  assert.equal(snapshots().length, 1);
  render(usage, 80, fields);
  assert.deepEqual(snapshots().map((s) => s.buckets['gemini-weekly'].rem), [0.6, 0.011]);
});

test('reuses unchanged totals, handles appends, partial records and rewrites without caching text', (t) => {
  const home = tempHome(t);
  const transcript = join(home, 'transcript.jsonl');
  const cache = join(stateDir(home), '.agy-statusline-usage-cache.json');
  const line = () => render(null, 150, { home, transcript_path: transcript });
  const row = (input_tokens, cache_read_tokens) => JSON.stringify({
    source: 'MODEL', status: 'DONE', content: 'private transcript text', input_tokens, cache_read_tokens,
  }) + '\n';
  writeFileSync(transcript, row(100000, 0));
  const first = line();
  assert.match(first, /CHΣ0\.0% · ~\$0\.300/);
  const before = statSync(cache, { bigint: true });
  assert.equal(line(), first);
  assert.equal(statSync(cache, { bigint: true }).ino, before.ino);
  assert.doesNotMatch(readFileSync(cache, 'utf8'), /private transcript text/);
  appendFileSync(transcript, row(100000, 0));
  assert.match(line(), /CHΣ0\.0% · ~\$0\.600/);
  appendFileSync(transcript, '{"source":"SYSTEM","type":"CHECKPOINT","status":');
  assert.match(line(), /^1\.9%\/512K/);
  appendFileSync(transcript, '"DONE"}\n');
  assert.match(line(), /^~\/512K/);
  appendFileSync(transcript, row(0, 200000));
  assert.match(line(), /^1\.9%\/512K · CHΣ50\.0%/);
  writeFileSync(transcript, row(0, 100000).repeat(6)); // Longer, but not an append.
  assert.match(line(), /CHΣ100\.0%/);
  writeFileSync(cache, '{');
  assert.match(line(), /CHΣ100\.0%/);
  writeFileSync(transcript, row(100000, 0));
  assert.equal(line(), first);
});

test('recalculates fallback prices after native cost disappears or pricing changes', (t) => {
  const home = tempHome(t);
  const transcript = join(home, 'transcript.jsonl');
  const row = JSON.stringify({ source: 'MODEL', input_tokens: 100000, cache_read_tokens: 0 }) + '\n';
  const line = (cost) => render(null, 150, { home, transcript_path: transcript, cost });
  writeFileSync(transcript, row);
  assert.match(line({ total_usd: 2 }), / · \$2\.000/);
  assert.match(line(), /~\$0\.300/);
  appendFileSync(transcript, row);
  assert.match(line({ total_usd: 3 }), / · \$3\.000/);
  assert.match(line(), /~\$0\.600/);
  writeFileSync(join(stateDir(home), 'usage-config.json'), JSON.stringify({ pricing: { 'gemini-4-neon': { input: 10 } } }));
  assert.match(line(), /~\$2\.000/);
});
