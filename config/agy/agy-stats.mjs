#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import {
  computeWeeklyCalibration, contextTierRates, defaultStateDir, estimateRequestCost, exportStateBundle,
  extractQuotaBuckets, loadConversationTitles, loadQuotaSnapshots, loadRemoteBundles, loadUsageConfig,
  localDayKey, mergeUsageState, normalizeRemotes, recordQuotaSnapshot, saveRemoteBundle, scanConversations,
} from './usage-lib.mjs';

const usage = ({ defaultDays, defaultSessionLimit, defaultSessionSort }) => `Usage: agy-stats [summary] [--days 7|14|30|90|all] [--local] [--force] [--json] [--no-color]
       agy-stats sessions [--days 7|14|30|90|all] [--limit N] [--sort cost|tokens|recent] [--local] [--force] [--json] [--no-color]
       agy-stats quota [--local] [--force] [--json] [--no-color]
       agy-stats export [--force] [--no-titles]
       agy-stats sync [name...] [--force] [--json] [--no-color]
       agy-stats sample [--json]
       agy-stats pricing [--json]
       agy-stats --help | -h

summary   Requests, tokens, prompt cache and equivalent API USD (default: ${defaultDays === 'all' ? 'all time' : `last ${defaultDays} days`}).
sessions  Session titles and usage for the same period (default: top ${defaultSessionLimit} by ${defaultSessionSort}).
quota     Compare equivalent API USD with observed weekly quota consumption.
export    Print a local usage bundle as JSON. Use --no-titles to omit session titles.
sync      Fetch bundles from sync.remotes in usage-config.json (all, or the named remotes).
sample    Run agy /usage and record a quota snapshot manually.
pricing   Show list prices and local overrides per 1M tokens.

Reports include synced bundles by default; --local ignores them.
--force rescans SQLite files instead of reusing the stats cache (on the remote for SSH sync).
AGY_STATE_DIR overrides the default state directory (~/.gemini/antigravity-cli).`;

const reportOptions = ['force', 'local', 'json', 'no-color'];
const commandOptions = {
  summary: ['days', ...reportOptions],
  sessions: ['days', 'limit', 'sort', ...reportOptions],
  quota: reportOptions,
  export: ['force', 'no-titles'],
  sync: ['force', 'json', 'no-color'],
  sample: ['json'],
  pricing: ['json'],
};
const sorters = {
  cost: (a, b) => b.usd - a.usd,
  tokens: (a, b) => b.totalTokens - a.totalTokens,
  recent: (a, b) => b.lastTs - a.lastTs,
};

function parseCli({ defaultDays, defaultSessionLimit, defaultSessionSort }) {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      days: { type: 'string' }, limit: { type: 'string' }, sort: { type: 'string' },
      force: { type: 'boolean' }, json: { type: 'boolean' }, local: { type: 'boolean' },
      'no-color': { type: 'boolean' }, 'no-titles': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return { help: true };
  const [command = 'summary', ...names] = positionals;
  if (!Object.hasOwn(commandOptions, command)) throw new Error(`Unknown command: ${command}`);
  if (names.length && command !== 'sync') throw new Error(`Unexpected argument: ${names[0]}`);
  for (const option of Object.keys(values)) {
    if (!commandOptions[command].includes(option)) throw new Error(`--${option} is not supported for ${command}`);
  }
  const { days = defaultDays, sort = defaultSessionSort, limit = String(defaultSessionLimit) } = values;
  if (!['7', '14', '30', '90', 'all'].includes(days)) throw new Error('--days must be 7, 14, 30, 90, or all');
  if (!Object.hasOwn(sorters, sort)) throw new Error('--sort must be cost, tokens, or recent');
  if (!/^\d+$/.test(limit) || !Number.isSafeInteger(+limit) || +limit < 1) throw new Error('--limit must be a positive integer');
  return { ...values, command, names, days, sort, limit: +limit };
}

const count = new Intl.NumberFormat('en-US');
const usd = (value) => `$${value.toFixed(3)}`;
const pct = (value) => value === null ? '—' : `${value.toFixed(1)}%`;
let color = false;
const heading = (text) => color ? `\x1b[1;36m${text}\x1b[0m` : text;

function table(headers, rows, numericFrom = headers.length, numericTo = headers.length) {
  const widths = headers.map((header, i) => rows.reduce((width, row) => Math.max(width, row[i].length), header.length));
  const line = (row) => row.map((value, i) => i >= numericFrom && i < numericTo
    ? value.padStart(widths[i]) : value.padEnd(widths[i])).join('  ').trimEnd();
  console.log(heading(line(headers)));
  for (const row of rows) console.log(line(row));
}

const newTotals = () => ({ requests: 0, input: 0, cached: 0, cacheCreate: 0, output: 0, usd: 0, cacheSavingsUsd: 0 });

function add(totals, req) {
  totals.requests += 1;
  for (const key of ['input', 'cached', 'cacheCreate', 'output', 'usd', 'cacheSavingsUsd']) totals[key] += req[key];
  return totals;
}

function finish(totals) {
  const prompt = totals.input + totals.cached + totals.cacheCreate;
  return { ...totals, totalTokens: prompt + totals.output, cacheHitPct: prompt > 0 ? 100 * totals.cached / prompt : null };
}

function addTo(map, key, req) {
  if (!map.has(key)) map.set(key, newTotals());
  add(map.get(key), req);
}

function* usageRows(conversation, config, start, end) {
  for (const [ts, model, input, output, cached, cacheCreate] of conversation.records) {
    if (ts < start || ts >= end) continue;
    const req = { ts, model, input, output, cached, cacheCreate };
    yield { ...req, ...estimateRequestCost(req, config) };
  }
}

function dayStart(now, offset) {
  return +new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
}

function summarize(conversations, config, days, now) {
  const windows = [['today', dayStart(now, 0)], ['7d', dayStart(now, -6)], ['30d', dayStart(now, -29)]];
  const quick = Object.fromEntries(windows.map(([key]) => [key, newTotals()]));
  const start = days === 'all' ? -Infinity : dayStart(now, 1 - Number(days));
  const end = dayStart(now, 1);
  const earliest = Math.min(start, windows[2][1]);
  const totals = newTotals();
  const models = new Map();
  const daily = new Map();
  for (const conversation of Object.values(conversations)) {
    for (const req of usageRows(conversation, config, earliest, end)) {
      for (const [key, since] of windows) if (req.ts >= since) add(quick[key], req);
      if (req.ts < start) continue;
      add(totals, req);
      addTo(models, req.model, req);
      addTo(daily, localDayKey(req.ts), req);
    }
  }
  return {
    totals: finish(totals),
    quick: Object.fromEntries(Object.entries(quick).map(([key, value]) => [key, finish(value)])),
    models: [...models].map(([model, value]) => ({ model, ...finish(value) })).sort(sorters.cost),
    daily: [...daily].sort(([a], [b]) => b.localeCompare(a)).map(([date, value]) => ({ date, ...finish(value) })),
  };
}

function summarizeSessions(conversations, titles, config, { days, sort, limit }, now) {
  const start = days === 'all' ? -Infinity : dayStart(now, 1 - Number(days));
  const end = dayStart(now, 1);
  const sessions = [];
  for (const [id, conversation] of Object.entries(conversations)) {
    const totals = newTotals();
    const models = new Map();
    let lastTs = -Infinity;
    for (const req of usageRows(conversation, config, start, end)) {
      add(totals, req);
      addTo(models, req.model, req);
      lastTs = Math.max(lastTs, req.ts);
    }
    if (!totals.requests) continue;
    const [[model]] = [...models].sort(([, a], [, b]) => b.requests - a.requests || b.usd - a.usd);
    sessions.push({ id, host: conversation.host, title: titles.get(id) || '', date: localDayKey(lastTs), lastTs, model, ...finish(totals) });
  }
  return sessions.sort((a, b) => sorters[sort](a, b) || b.lastTs - a.lastTs).slice(0, limit);
}

const breakdownHeaders = ['Requests', 'Input', 'Cached', 'Cache write', 'Output', 'Cache hit', 'Eq. USD', 'Saved USD'];
const breakdownRow = (r) => [r.requests, r.input, r.cached, r.cacheCreate, r.output].map((n) => count.format(n))
  .concat(pct(r.cacheHitPct), usd(r.usd), usd(r.cacheSavingsUsd));
const period = (days) => days === 'all' ? 'All time' : `Last ${days} days`;

function showSummary({ days, totals, quick, models, daily, calibration }, minCalibrationDeltaPct) {
  console.log(Object.entries(quick).map(([key, r]) => {
    const title = heading(key === 'today' ? 'Today' : key);
    return `${title}: ${count.format(r.requests)} ${r.requests === 1 ? 'request' : 'requests'} · ${usd(r.usd)}`;
  }).join('  |  '));
  console.log(`\n${heading(`${period(days)} · usage summary`)}`);
  table(breakdownHeaders, [breakdownRow(totals)], 0);
  if (totals.requests === 0) console.log('No requests in this period.');
  else {
    console.log(`\n${heading('By model')}`);
    table(['Model', ...breakdownHeaders], models.map((r) => [r.model, ...breakdownRow(r)]), 1);
    console.log(`\n${heading('By day')}`);
    table(['Date', ...breakdownHeaders], daily.map((r) => [r.date, ...breakdownRow(r)]), 1);
  }
  console.log('\nUSD figures are equivalent API estimates; Saved USD estimates the prompt cache discount.');
  if (calibration.snapshots) {
    console.log(`\n${heading('Weekly quota calibration')} (${count.format(calibration.snapshots)} snapshots)`);
    showQuota(calibration, minCalibrationDeltaPct, { compact: true });
  }
}

function shortTitle(title) {
  const chars = [...title];
  return chars.length > 48 ? chars.slice(0, 47).join('') + '…' : title;
}

function sourceAge(exportedAt) {
  const minutes = Math.floor((Date.now() - exportedAt) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / 1440)}d ago`;
}

function showSources(sources) {
  if (sources.length < 2) return;
  console.log(`${heading('Sources:')} ${sources.map(({ name, local, exportedAt }) => local
    ? name : `${name} (exported ${sourceAge(exportedAt)})`).join(' + ')}`);
}

function showSessions({ days, sort, sessions, sources }) {
  console.log(heading(`${period(days)} · sessions by ${sort}`));
  if (!sessions.length) return console.log('No sessions in this period.');
  const host = sources.length > 1;
  table(['Date', 'Primary model', 'Requests', 'Tokens', 'Cache hit', 'Eq. USD', ...(host ? ['Host'] : []), 'Title / ID'], sessions.map((r) => [
    r.date, r.model, count.format(r.requests), count.format(r.totalTokens), pct(r.cacheHitPct), usd(r.usd),
    ...(host ? [r.host] : []), shortTitle(r.title || r.id),
  ]), 2, 6);
}

function calibrate(snapshots, conversations, config) {
  const cycles = computeWeeklyCalibration(snapshots, conversations, config);
  const latest = new Map();
  const comparisons = [];
  const compared = new Set();
  for (const cycle of cycles) {
    if (!cycle.reliable) continue;
    const key = JSON.stringify([cycle.email, cycle.group]);
    if (compared.has(key)) continue;
    const newer = latest.get(key);
    if (!newer) latest.set(key, cycle);
    else {
      comparisons.push({
        email: cycle.email, group: cycle.group, previousReset: cycle.reset, latestReset: newer.reset,
        previousUsd: cycle.impliedFullWeekUsd, latestUsd: newer.impliedFullWeekUsd,
        changePct: (newer.impliedFullWeekUsd / cycle.impliedFullWeekUsd - 1) * 100,
      });
      compared.add(key);
    }
  }
  return { snapshots: snapshots.length, cycles, comparisons };
}

const noSnapshots = 'No quota snapshots yet. statusline.mjs records them automatically during agy use; agy-stats sample can capture one manually.';
const datePart = (iso) => iso ? iso.slice(0, 10) : '—';

function showQuota({ snapshots, cycles, comparisons }, minCalibrationDeltaPct, { compact = false } = {}) {
  if (!snapshots) return console.log(noSnapshots);
  if (!cycles.length) return console.log('Snapshots exist, but none contain weekly quota buckets.');
  const shown = compact ? cycles.slice(0, 4) : cycles;
  const cycleRange = (c) => c.cycleStart || c.reset ? `${datePart(c.cycleStart)}..${datePart(c.reset)}` : '—';
  table(['Account', 'Plan', 'Group', 'Cycle (start..reset)', 'Δ%', 'ΔUSD', '$/1%', '100%≈$USD', 'Left%'], shown.map((c) => [
    c.email, c.plan || '—', c.group, cycleRange(c), pct(c.observedDeltaPct), usd(c.observedUsd),
    c.reliable ? usd(c.usdPer1Pct) : '—', c.reliable ? usd(c.impliedFullWeekUsd) : '—', pct(c.remainingPct),
  ]), 4);
  if (shown.length < cycles.length) console.log('See agy-stats quota for all cycles.');
  if (!cycles.some((c) => c.reliable)) {
    console.log(`Waiting for a quota drop of at least ${minCalibrationDeltaPct} percentage points matched to usage.`);
  }
  if (!compact && comparisons.length) {
    console.log(`\n${heading('Week-over-week · estimated full-cycle USD')}`);
    table(['Account', 'Group', 'Previous reset', 'Latest reset', 'Previous', 'Latest', 'Change'], comparisons.map((c) => [
      c.email, c.group, datePart(c.previousReset), datePart(c.latestReset), usd(c.previousUsd), usd(c.latestUsd),
      `${c.changePct >= 0 ? '+' : ''}${pct(c.changePct)}`,
    ]), 4);
  }
}

function formatRates(rates) {
  const { input, cached = 0, cacheWrite = input, output } = rates;
  const longTier = contextTierRates(rates);
  // Keep the existing JSON field name; contextTierThreshold gives the actual cutoff.
  return { input, cached, cacheWrite, output, ...(longTier && { above200k: longTier }) };
}

function pricingTable({ config, configPath, activeConfigPath }) {
  const { pricing, datedPricing, contextTierThreshold } = config;
  return {
    configPath,
    activeConfigPath,
    contextTierThreshold,
    pricing: Object.fromEntries(Object.entries(pricing).map(([model, rates]) => [model, formatRates(rates)])),
    history: Object.fromEntries(Object.entries(datedPricing).map(([model, entries]) => [
      model, entries.map(({ until, rates }) => ({ until, ...formatRates(rates) })),
    ])),
  };
}

function showPricing({ configPath, activeConfigPath, contextTierThreshold, pricing, history }) {
  console.log('Equivalent API list prices (USD per 1M tokens)');
  console.log(`Config file: ${configPath}${activeConfigPath ? ' (active)' : ''}`);
  const cutoff = contextTierThreshold % 1000 === 0 ? `${contextTierThreshold / 1000}K` : count.format(contextTierThreshold);
  const row = (model, rates) => [model, ...[rates.input, rates.cached, rates.cacheWrite, rates.output].map(String)];
  const rows = [];
  const addRates = (label, rates) => {
    rows.push(row(label, rates));
    if (rates.above200k) rows.push(row(`${label} (>${cutoff} prompt)`, rates.above200k));
  };
  for (const model of new Set([...Object.keys(pricing), ...Object.keys(history)])) {
    if (Object.hasOwn(pricing, model)) addRates(model, pricing[model]);
    if (Object.hasOwn(history, model)) {
      for (const dated of history[model]) addRates(`${model} (before ${dated.until})`, dated);
    }
  }
  table(['Model', 'Input', 'Cache read', 'Cache write', 'Output'], rows, 1);
}

function runJson(command, args) {
  return JSON.parse(execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 }));
}

function emailFromLog(stateDir) {
  try {
    const fd = openSync(join(stateDir, 'cli.log'), 'r');
    try {
      const size = fstatSync(fd).size;
      const buffer = Buffer.alloc(Math.min(size, 1024 * 1024));
      const length = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
      const matches = buffer.toString('utf8', 0, length).matchAll(/applyAuthResult:\s+email=([^\s@]+@[^\s@]+)/g);
      return [...matches].at(-1)?.[1];
    } finally {
      closeSync(fd);
    }
  } catch {
    // Sampling still works when the account is unknown.
    return undefined;
  }
}

function sample(stateDir, config) {
  let report;
  try {
    const result = runJson('agy', ['-p', '/usage', '--output-format', 'json']);
    report = result?.command?.data ?? result;
  } catch {
    throw new Error('Could not read JSON from agy /usage. Check that agy is installed and signed in.');
  }
  const groups = report?.quota?.groups ?? report?.groups;
  const quota = Object.fromEntries((Array.isArray(groups) ? groups : []).flatMap((group) => (
    Array.isArray(group?.buckets) ? group.buckets : []
  ))
    .filter((b) => ['gemini-5h', 'gemini-weekly', '3p-5h', '3p-weekly'].includes(b?.id))
    .map((b) => [b.id, b]));
  const buckets = extractQuotaBuckets(quota);
  if (!buckets.length) throw new Error('agy /usage returned no supported quota buckets.');
  let account;
  try {
    const current = runJson('agy-auth', ['current', '--json']);
    const data = current?.data ?? current;
    account = data?.account ?? data;
  } catch {
    // agy-auth is optional.
  }
  const email = report.email || account?.email || emailFromLog(stateDir) || 'unknown';
  const plan = [report.plan_tier, report.credits?.plan_name, account?.plan, account?.currentTier]
    .find((value) => typeof value === 'string' && value.trim()) ?? '';
  const recorded = recordQuotaSnapshot(stateDir, { email, plan_tier: plan, quota }, Date.now(), config);
  return { recorded, email, plan, buckets };
}

async function fetchRemote(remote, force) {
  if (remote.path) return readFileSync(remote.path, 'utf8');

  // Keep shell-sensitive path text out of the code passed through POSIX or Windows SSH.
  const script = remote.script
    ? `Buffer.from('${Buffer.from(remote.script).toString('base64')}','base64').toString()`
    : "p.join('.gemini','antigravity-cli','agy-stats.mjs')";
  const code = "const p=require('path'),o=require('os'),u=require('url');"
    + `process.argv=['node','agy-stats','export'${force ? ",'--force'" : ''}];`
    + `import(u.pathToFileURL(p.resolve(o.homedir(),${script})).href)`;
  const node = remote.node ? `"${remote.node}"` : 'node';
  const args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', remote.ssh, `${node} -e "${code}"`];
  for (let attempt = 0; ; attempt += 1) {
    try {
      return execFileSync('ssh', args, {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000, maxBuffer: 64 * 1024 * 1024,
      });
    } catch (error) {
      const detail = error.stderr?.trim();
      if (attempt === 0 && /kex_exchange_identification|Connection reset|Connection closed/i.test(detail ?? '')) {
        await delay(1000);
        continue;
      }
      throw new Error(detail?.split(/\r?\n/)[0] || error.code || `SSH exited with status ${error.status}`);
    }
  }
}

async function syncRemotes(stateDir, syncConfig, { names, force }) {
  const configured = normalizeRemotes(syncConfig);
  for (const name of names) {
    if (!configured.some((remote) => remote.name === name)) throw new Error(`Unknown remote: ${name}`);
  }
  if (!configured.length) throw new Error('No remotes configured. Set sync.remotes in dotfiles/config/agy/usage-config.local.json and run merge_json.mjs.');
  const remotes = [];
  for (const remote of configured) {
    const { name } = remote;
    if (names.length && !names.includes(name)) continue;
    try {
      const bundle = JSON.parse(await fetchRemote(remote, force));
      saveRemoteBundle(stateDir, name, bundle);
      remotes.push({ name, conversations: Object.keys(bundle.conversations).length, snapshots: bundle.snapshots.length });
    } catch (error) {
      process.exitCode = 1;
      remotes.push({ name, error: error.message });
    }
  }
  return { remotes };
}

function showSync({ remotes }) {
  for (const { name, conversations, snapshots, error } of remotes) {
    console.log(`${heading(name)}: ${error ? `error: ${error}` : `${count.format(conversations)} conversations, ${count.format(snapshots)} snapshots`}`);
  }
}

async function main() {
  const stateDir = process.env.AGY_STATE_DIR || defaultStateDir();
  const { config, configPath, activeConfigPath } = loadUsageConfig(stateDir);
  const { stats } = config;
  const options = parseCli(stats);
  if (options.help) return console.log(usage(stats));
  const { command, days, sort, force, json, local, 'no-color': noColor, 'no-titles': noTitles } = options;
  color = process.stdout.isTTY && !noColor && !Object.hasOwn(process.env, 'NO_COLOR');
  const print = (result, show) => json ? console.log(JSON.stringify({ command, ...result }, null, 2)) : show(result);
  if (command === 'sample') {
    return print(sample(stateDir, config), ({ recorded, buckets }) => console.log(recorded
      ? `Recorded a quota snapshot (${buckets.length} buckets).` : 'No new snapshot recorded.'));
  }
  if (command === 'pricing') return print(pricingTable({ config, configPath, activeConfigPath }), showPricing);
  if (command === 'export') return console.log(JSON.stringify(await exportStateBundle(stateDir, { force, includeTitles: !noTitles })));
  if (command === 'sync') return print(await syncRemotes(stateDir, config.sync, options), showSync);

  const remoteBundles = local ? [] : loadRemoteBundles(stateDir);
  const remoteNames = new Set(remoteBundles.map((bundle) => bundle.name));
  let localHost = 'local';
  while (remoteNames.has(localHost)) localHost += '_';
  const localSnapshots = command === 'sessions' ? [] : loadQuotaSnapshots(stateDir);
  const emptyQuota = command === 'quota' && !localSnapshots.length && !remoteBundles.some((bundle) => bundle.snapshots.length);
  const { conversations: localConversations, ...scan } = emptyQuota
    ? { conversations: {} } : await scanConversations(stateDir, { force, config });
  const localTitles = command === 'sessions' ? await loadConversationTitles(stateDir) : undefined;
  const { conversations, titles, snapshots, sources } = mergeUsageState({
    localConversations, localTitles, localSnapshots, localHost, remoteBundles,
  });
  const printReport = (result, show) => print({ ...result, sources }, (report) => {
    showSources(sources);
    show(report);
  });
  const now = new Date();
  if (command === 'sessions') {
    return printReport({ days, sort, scan, sessions: summarizeSessions(conversations, titles, config, options, now) }, showSessions);
  }
  const calibration = calibrate(snapshots, conversations, config);
  if (command === 'quota') {
    const details = emptyQuota ? { note: noSnapshots } : { scan };
    return printReport({ ...details, ...calibration }, (result) => showQuota(result, stats.minCalibrationDeltaPct));
  }
  const summary = summarize(conversations, config, days, now);
  return printReport({ days, scan, ...summary, calibration }, (result) => showSummary(result, stats.minCalibrationDeltaPct));
}

try {
  await main();
} catch (error) {
  console.error(`agy-stats: ${error.message}`);
  process.exitCode = 1;
}
