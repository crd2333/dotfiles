// Local SQLite usage decoder, pricing estimator, quota parser, and snapshot logger for agy.
// Protobuf field mappings and default list pricing adapted from wassim-azi/agy-powerline (MIT).

import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join } from 'node:path';

const BASE_CONFIG = JSON.parse(readFileSync(new URL('./usage-config.json', import.meta.url), 'utf8'));
const MAX_MODEL_KEY_LEN = 64;
const MAX_BLOB_BYTES = 64 * 1024 * 1024;
const MAX_DEPTH = 8;
const DAY_MS = 86_400_000;
const SEVEN_DAYS_MS = 7 * DAY_MS;
const CACHE_VERSION = 3;
const STATUSLINE_CACHE_MAX = 32;
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

const VARIANT_SUFFIX = /(?:-(?:tiered|trial|minimal|low|medium|high|xhigh|max))+$/;

export function defaultStateDir(home = homedir()) {
  return join(home, '.gemini', 'antigravity-cli');
}

function stripControl(text) {
  return typeof text === 'string' ? text.replace(/[\p{Cc}\u2028\u2029]/gu, ' ') : '';
}

function nonNeg(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function mergeConfig(base, override) {
  // Arrays replace entire tables; only objects are merged by key.
  return {
    ...base,
    ...Object.fromEntries(Object.entries(override).map(([key, value]) => [
      key, isRecord(value) && Object.hasOwn(base, key) && isRecord(base[key])
        ? mergeConfig(base[key], value) : value,
    ])),
  };
}

const validRate = (value) => Number.isFinite(value) && value >= 0 && value <= 1e6;
const optionalRates = ['cached', 'cacheWrite', 'inputGt', 'outputGt', 'cachedGt', 'cacheWriteGt'];
const validRates = (rates) => isRecord(rates) && validRate(rates.input) && validRate(rates.output)
  && optionalRates.every((key) => rates[key] === undefined || validRate(rates[key]));
const validPct = (value) => Number.isFinite(value) && value >= 0 && value <= 100;
const validName = (value) => typeof value === 'string' && /^[A-Za-z0-9._-]+$/.test(value);
const validText = (value) => typeof value === 'string' && stripControl(value) === value;
const nonEmptyText = (value) => validText(value) && value.trim().length > 0;

function validRemote(remote) {
  if (typeof remote === 'string') return validName(remote) && !remote.startsWith('-');
  if (!isRecord(remote) || !validName(remote.name)) return false;
  const { ssh, path, node, script } = remote;
  if (path !== undefined) return nonEmptyText(path) && ssh === undefined && node === undefined && script === undefined;
  return nonEmptyText(ssh) && !ssh.startsWith('-') && !/\s/.test(ssh)
    // The executable is double-quoted on both POSIX shells and Windows cmd.
    && (node === undefined || (nonEmptyText(node) && !/["$`%!]/.test(node) && !node.endsWith('\\')))
    && (script === undefined || nonEmptyText(script));
}

export function normalizeRemotes(syncConfig) {
  return (syncConfig?.remotes ?? []).map((remote) => typeof remote === 'string'
    ? { name: remote, ssh: remote } : { ...remote });
}

function validUsageConfig({ contextTierThreshold, pricing, datedPricing, modelAliases, modelMatchers, statusline, stats, sync }) {
  return Number.isSafeInteger(contextTierThreshold) && contextTierThreshold > 0
    && isRecord(pricing) && Object.values(pricing).every(validRates)
    && isRecord(datedPricing) && Object.values(datedPricing).every((entries) => Array.isArray(entries)
      && entries.every((entry) => typeof entry?.until === 'string' && DATE_KEY.test(entry.until)
        && Number.isFinite(Date.parse(entry.until)) && validRates(entry.rates)))
    && isRecord(modelAliases) && Object.values(modelAliases).every((target) => typeof target === 'string' && target)
    && Array.isArray(modelMatchers) && modelMatchers.every((entry) => typeof entry?.pattern === 'string'
      && typeof entry.target === 'string' && entry.target && new RegExp(entry.pattern))
    && isRecord(statusline) && ['remaining', 'used'].includes(statusline.quotaMode)
    && validPct(statusline.warnRemainingPct) && validPct(statusline.criticalRemainingPct)
    && statusline.criticalRemainingPct <= statusline.warnRemainingPct && typeof statusline.recordSnapshots === 'boolean'
    && isRecord(stats) && ['7', '14', '30', '90', 'all'].includes(stats.defaultDays)
    && Number.isSafeInteger(stats.defaultSessionLimit) && stats.defaultSessionLimit > 0
    && ['cost', 'tokens', 'recent'].includes(stats.defaultSessionSort) && validPct(stats.minCalibrationDeltaPct)
    && Number.isFinite(stats.maxCalibrationGapMinutes) && stats.maxCalibrationGapMinutes >= 0
    && Array.isArray(sync?.remotes) && sync.remotes.every(validRemote);
}

export function loadUsageConfig(stateDir = defaultStateDir()) {
  const configPath = join(stateDir, 'usage-config.json');
  try {
    const live = JSON.parse(readFileSync(configPath, 'utf8'));
    if (isRecord(live)) {
      const config = mergeConfig(BASE_CONFIG, live);
      if (validUsageConfig(config)) return { config, configPath, activeConfigPath: configPath };
    }
  } catch {
    // A missing or invalid live config leaves the tracked defaults in effect.
  }
  return { config: BASE_CONFIG, configPath, activeConfigPath: null };
}

function sanitizeModelKey(raw) {
  return stripControl(raw).replace(/\s+/g, ' ').trim().slice(0, MAX_MODEL_KEY_LEN);
}

export function normalizeModelName(raw, config = BASE_CONFIG) {
  const cleaned = sanitizeModelKey(raw);
  if (!cleaned) return '';
  const { modelAliases } = config;
  const lower = cleaned.toLowerCase();
  const paren = lower.indexOf('(');
  const base = (paren >= 0 ? lower.slice(0, paren) : lower).trim();
  if (Object.hasOwn(modelAliases, base)) return modelAliases[base];
  const dashed = base.replace(/\s+/g, '-');
  if (Object.hasOwn(modelAliases, dashed)) return modelAliases[dashed];
  return dashed.startsWith('gemini-') || dashed.startsWith('claude-') ? dashed : lower;
}

export function canonicalModelName(raw, config = BASE_CONFIG) {
  const norm = normalizeModelName(raw, config);
  if (!norm) return 'unknown';
  const { pricing, datedPricing, modelMatchers } = config;
  const hasRates = (key) => Object.hasOwn(pricing, key) || Object.hasOwn(datedPricing, key);
  if (hasRates(norm)) return norm;
  const dotted = norm.replace(/-(\d+)-(\d+)(?=$|-)/g, '-$1.$2');
  if (hasRates(dotted)) return dotted;
  for (const { pattern, target } of modelMatchers) {
    const matcher = new RegExp(pattern);
    if (matcher.test(norm) || matcher.test(dotted)) return target;
  }
  if (dotted.startsWith('gemini-') || dotted.startsWith('claude-')) {
    return dotted.replace(VARIANT_SUFFIX, '') || dotted;
  }
  return norm;
}

export function modelGroupOf(modelName) {
  const text = String(modelName ?? '').toLowerCase();
  return /gemini|orchestrator|hydrogen|neon|carbon/.test(text) ? 'gemini' : '3p';
}

function modelFromId(id, config) {
  if (!Number.isInteger(id) || id < 1000 || id > 100_000) return '';
  return normalizeModelName(`model_placeholder_m${id - 1000}`, config);
}

function isResolvedModel(name) {
  return Boolean(name && name !== 'unknown' && !name.startsWith('model_placeholder_m'));
}

function resolveEntryModel(usageModelId, rowModelId, rowModelName, config) {
  const fromUsageId = modelFromId(usageModelId, config);
  const fromRowId = modelFromId(rowModelId, config);
  const fromRowName = normalizeModelName(rowModelName, config);
  const sameId = !usageModelId || !rowModelId || usageModelId === rowModelId;
  if (isResolvedModel(fromUsageId)) return fromUsageId;
  if (sameId && isResolvedModel(fromRowName)) return fromRowName;
  if (isResolvedModel(fromRowId)) return fromRowId;
  return fromUsageId || fromRowName || fromRowId || 'unknown';
}

function scaledRateGt(rate, input, inputGt) {
  return input > 0 ? (rate * inputGt) / input : rate;
}

export function matchModelPricing(modelName, config = BASE_CONFIG, dateKey = '') {
  const key = canonicalModelName(modelName, config);
  const { pricing, datedPricing } = config;
  if (DATE_KEY.test(dateKey) && Object.hasOwn(datedPricing, key)) {
    const dated = datedPricing[key].find((entry) => dateKey < entry.until);
    if (dated) return dated.rates;
  }
  return Object.hasOwn(pricing, key) ? pricing[key] : pricing.default_fallback;
}

export function contextTierRates(rates) {
  if ([rates.inputGt, rates.outputGt, rates.cachedGt, rates.cacheWriteGt].every((rate) => rate === undefined)) return null;
  const input = rates.inputGt ?? rates.input;
  return {
    input,
    output: rates.outputGt ?? rates.output,
    cached: rates.cachedGt ?? scaledRateGt(rates.cached ?? 0, rates.input, input),
    cacheWrite: rates.cacheWriteGt ?? (rates.cacheWrite === undefined
      ? input : scaledRateGt(rates.cacheWrite, rates.input, input)),
  };
}

export function estimateRequestCost(req, config = BASE_CONFIG) {
  const input = nonNeg(req.input);
  const output = nonNeg(req.output);
  const cached = nonNeg(req.cached);
  const cacheCreate = nonNeg(req.cacheCreate);
  const date = new Date(req.ts);
  const dateKey = Number.isFinite(req.ts) && Number.isFinite(+date) ? date.toISOString().slice(0, 10) : '';
  const rates = matchModelPricing(req.model, config, dateKey);
  const longCtx = input + cached + cacheCreate > config.contextTierThreshold;
  const { input: pIn, output: pOut, cached: pCache = 0, cacheWrite: pWrite = pIn } =
    (longCtx ? contextTierRates(rates) : null) ?? rates;

  const usd = (input * pIn + cacheCreate * pWrite + cached * pCache + output * pOut) / 1e6;
  const cacheSavingsUsd = (cached * Math.max(0, pIn - pCache)) / 1e6;
  return {
    usd: Number.isFinite(usd) && usd > 0 ? usd : 0,
    cacheSavingsUsd: Number.isFinite(cacheSavingsUsd) && cacheSavingsUsd > 0 ? cacheSavingsUsd : 0,
  };
}

export function estimateTranscriptCost(steps, fallbackModelName, config = BASE_CONFIG) {
  let usd = 0;
  let requests = 0;
  for (const step of steps) {
    if (step?.source !== 'MODEL') continue;
    const input = nonNeg(step.input_tokens);
    const output = nonNeg(step.output_tokens);
    const cached = nonNeg(step.cache_read_tokens);
    const cacheCreate = nonNeg(step.cache_creation_input_tokens);
    if (input + output + cached + cacheCreate === 0) continue;
    const model = isResolvedModel(normalizeModelName(step.model, config)) ? step.model : fallbackModelName || step.model;
    usd += estimateRequestCost({ ts: Date.parse(step.created_at), model, input, output, cached, cacheCreate }, config).usd;
    requests += 1;
  }
  return { usd, requests };
}

// --- Minimal protobuf reader ---

function readVarint(buf, pos) {
  let value = 0;
  for (let shift = 0; shift < 64; shift += 7) {
    if (pos >= buf.length) throw new Error('truncated varint');
    const byte = buf[pos++];
    value += (byte & 0x7f) * 2 ** shift;
    if (byte < 0x80) return [value, pos];
  }
  throw new Error('varint too long');
}

function decodeMessage(buf, depth = 0) {
  if (depth > MAX_DEPTH) throw new Error('message nested too deep');
  if (!(buf instanceof Uint8Array) || buf.length > MAX_BLOB_BYTES) throw new Error('not a protobuf message');
  const fields = new Map();
  let pos = 0;
  while (pos < buf.length) {
    let key;
    [key, pos] = readVarint(buf, pos);
    const field = Math.floor(key / 8);
    const wire = key % 8;
    let value;
    if (wire === 0) {
      [value, pos] = readVarint(buf, pos);
    } else if (wire === 2) {
      let length;
      [length, pos] = readVarint(buf, pos);
      if (pos + length > buf.length) throw new Error('truncated field');
      value = buf.subarray(pos, pos + length);
      pos += length;
    } else if (wire === 1 || wire === 5) {
      pos += wire === 1 ? 8 : 4;
      if (pos > buf.length) throw new Error('truncated field');
      continue;
    } else {
      throw new Error('unsupported wire type');
    }
    if (field < 1) throw new Error('bad field number');
    if (!fields.has(field)) fields.set(field, []);
    fields.get(field).push(value);
  }
  return { fields, depth };
}

function nested(msg, field) {
  return (msg?.fields.get(field) ?? [])
    .filter((v) => v instanceof Uint8Array)
    .map((v) => decodeMessage(v, msg.depth + 1));
}

function child(msg, field) {
  return nested(msg, field)[0] ?? null;
}

function pbNumber(msg, field) {
  const v = msg?.fields.get(field)?.[0];
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function pbText(msg, field) {
  const v = msg?.fields.get(field)?.[0];
  return v instanceof Uint8Array ? Buffer.from(v).toString('utf8') : '';
}

function pbTimestamp(msg) {
  const seconds = pbNumber(msg, 1);
  const ms = seconds * 1000 + Math.floor(pbNumber(msg, 2) / 1e6);
  return seconds > 0 && ms <= 8.64e15 ? ms : null;
}

function usageEntry(msg, ts, rowModelId, rowModelName, config) {
  if (!msg) return null;
  const input = pbNumber(msg, 2);
  const rawOutput = pbNumber(msg, 3);
  const cacheCreate = pbNumber(msg, 4);
  const cached = pbNumber(msg, 5);
  const reasoning = pbNumber(msg, 9);
  const visibleOutput = pbNumber(msg, 10);
  const output = Math.max(rawOutput, visibleOutput + reasoning);
  return {
    input,
    output,
    cached,
    cacheCreate,
    model: resolveEntryModel(pbNumber(msg, 1), rowModelId, rowModelName, config),
    id: pbText(msg, 11) || pbText(msg, 12) || pbText(msg, 7),
    ts,
  };
}

function dropPrimaryMirror(primary, retries, config) {
  if (!primary) return retries;
  const idx = retries.findIndex(
    (r) =>
      r &&
      r.input === primary.input &&
      r.output === primary.output &&
      r.cached === primary.cached &&
      r.cacheCreate === primary.cacheCreate &&
      (!r.id || r.id === primary.id) &&
      (!isResolvedModel(r.model) || !isResolvedModel(primary.model) || canonicalModelName(r.model, config) === canonicalModelName(primary.model, config)),
  );
  return idx >= 0 ? [...retries.slice(0, idx), ...retries.slice(idx + 1)] : retries;
}

function generatorEntries(data, config) {
  const chat = child(decodeMessage(data), 1);
  const ts = pbTimestamp(child(child(chat, 9), 4));
  const rowModelId = pbNumber(chat, 3);
  const rowModelName = pbText(chat, 19) || pbText(chat, 21);
  const primary = usageEntry(child(chat, 4), ts, rowModelId, rowModelName, config);
  const retries = dropPrimaryMirror(
    primary,
    nested(chat, 17).map((r) => usageEntry(child(r, 2), ts, rowModelId, rowModelName, config)),
    config,
  );
  return [primary, ...retries];
}

function stepEntries(data, config) {
  const step = decodeMessage(data);
  const ts = pbTimestamp(child(step, 8)) ?? pbTimestamp(child(step, 1));
  const modelInfo = child(step, 24);
  const rowModelId = pbNumber(modelInfo, 1);
  const rowModelName = pbText(modelInfo, 12) || pbText(modelInfo, 8);
  const primary = usageEntry(child(step, 9), ts, rowModelId, rowModelName, config);
  const retries = dropPrimaryMirror(
    primary,
    nested(step, 28).map((r) => usageEntry(child(r, 2), ts, rowModelId, rowModelName, config)),
    config,
  );
  return [primary, ...retries];
}

let sqliteMod;
async function loadSqlite() {
  if (sqliteMod !== undefined) return sqliteMod;
  try {
    sqliteMod = await import('node:sqlite');
  } catch {
    sqliteMod = null;
  }
  return sqliteMod;
}

export function dbSignature(file) {
  try {
    const st = statSync(file, { bigint: true });
    if (!st.isFile()) return null;
    const wal = statSync(`${file}-wal`, { bigint: true, throwIfNoEntry: false });
    const key = [st, wal].map((s) => s ? `${s.ino}:${s.size}:${s.mtimeNs}` : '').join('/');
    return { key, mtimeMs: Number(wal && wal.mtimeMs > st.mtimeMs ? wal.mtimeMs : st.mtimeMs) };
  } catch {
    return null;
  }
}

export async function readConversationCompactPending(stateDir, conversationId) {
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(conversationId)) return null;
  const file = join(stateDir, 'conversations', `${conversationId}.db`);
  const mod = await loadSqlite();
  if (!mod?.DatabaseSync) return null;
  try {
    const db = new mod.DatabaseSync(file, { readOnly: true, timeout: 0 });
    try {
      // agy stores CHECKPOINT=23, PLANNER_RESPONSE=15, and DONE=3 in steps.
      const checkpoint = db.prepare('SELECT idx FROM steps WHERE step_type = 23 AND status = 3 ORDER BY idx DESC LIMIT 1').get();
      if (!checkpoint) return null;
      const replies = db.prepare('SELECT metadata FROM steps WHERE idx > ? AND step_type = 15 AND status = 3 ORDER BY idx DESC');
      for (const { metadata } of replies.iterate(checkpoint.idx)) {
        try {
          const usage = child(decodeMessage(metadata), 9);
          if ([2, 4, 5].some(field => pbNumber(usage, field) > 0)) return false;
        } catch {
          // A reply without readable usage does not refresh the context estimate.
        }
      }
      return true;
    } finally {
      db.close();
    }
  } catch {
    return undefined; // Transient read failure: fall back to the transcript without caching.
  }
}

export async function readConversationDb(file, fallbackMs = Date.now(), config = BASE_CONFIG) {
  const mod = await loadSqlite();
  if (!mod?.DatabaseSync) return null;
  const db = new mod.DatabaseSync(file, { readOnly: true, timeout: 100 });
  try {
    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name),
    );
    let conversationTs = null;
    if (tables.has('trajectory_metadata_blob')) {
      for (const row of db.prepare('SELECT data FROM trajectory_metadata_blob').all()) {
        if (row.data instanceof Uint8Array) {
          try {
            conversationTs = pbTimestamp(child(decodeMessage(row.data), 2)) ?? conversationTs;
          } catch {
            // Ignore malformed blob.
          }
        }
      }
    }

    const entries = [];
    const readRows = (sql, col, parse) => {
      for (const row of db.prepare(sql).all()) {
        if (!(row[col] instanceof Uint8Array)) continue;
        try {
          entries.push(...parse(row[col], config));
        } catch {
          // Skip unreadable row.
        }
      }
    };
    if (tables.has('gen_metadata')) {
      readRows('SELECT idx, data FROM gen_metadata ORDER BY idx ASC', 'data', generatorEntries);
    }
    if (tables.has('steps')) {
      readRows('SELECT idx, metadata FROM steps ORDER BY idx ASC', 'metadata', stepEntries);
    }

    const byId = new Map();
    const records = [];
    for (const entry of entries) {
      if (!entry || entry.input + entry.output + entry.cached + entry.cacheCreate <= 0) continue;
      if (entry.id && byId.has(entry.id)) {
        const prev = byId.get(entry.id);
        prev.input = Math.max(prev.input, entry.input);
        prev.output = Math.max(prev.output, entry.output);
        prev.cached = Math.max(prev.cached, entry.cached);
        prev.cacheCreate = Math.max(prev.cacheCreate, entry.cacheCreate);
        if (!isResolvedModel(prev.model) && isResolvedModel(entry.model)) prev.model = entry.model;
        if (entry.ts !== null && (prev.ts === null || entry.ts < prev.ts)) prev.ts = entry.ts;
        continue;
      }
      const rec = { ...entry };
      records.push(rec);
      if (entry.id) byId.set(entry.id, rec);
    }

    return records.map((rec) => [
      Math.floor(rec.ts ?? conversationTs ?? fallbackMs),
      canonicalModelName(rec.model, config),
      rec.input,
      rec.output,
      rec.cached,
      rec.cacheCreate,
    ]);
  } finally {
    db.close();
  }
}

function writeAtomic(file, content) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, file);
}

const configHash = (...fields) => createHash('sha256').update(JSON.stringify(fields)).digest('hex');

export function readStatusCache(cacheFile) {
  const cache = Object.create(null);
  try {
    const parsed = JSON.parse(readFileSync(cacheFile, 'utf8'));
    if (parsed?.v === CACHE_VERSION) Object.assign(cache, parsed.items);
  } catch {
    // Missing or invalid cache.
  }
  return cache;
}

export function saveStatusCache(cacheFile, cache) {
  const keys = Object.keys(cache);
  if (keys.length > STATUSLINE_CACHE_MAX) {
    keys.sort((a, b) => (cache[a]?.at ?? 0) - (cache[b]?.at ?? 0));
    for (const oldKey of keys.slice(0, keys.length - STATUSLINE_CACHE_MAX)) delete cache[oldKey];
  }
  try {
    writeAtomic(cacheFile, JSON.stringify({ v: CACHE_VERSION, items: cache }));
  } catch {
    // Non-fatal cache write error.
  }
}

// Cached by DB + WAL signature and all config fields that affect equivalent USD.
export async function readSingleConversationCost(stateDir, conversationId, config = BASE_CONFIG) {
  if (!conversationId || !/^[A-Za-z0-9._-]+$/.test(conversationId)) return null;
  const dbPath = join(stateDir, 'conversations', `${conversationId}.db`);
  const sig = dbSignature(dbPath);
  if (!sig) return null;

  const cacheFile = join(stateDir, '.agy-statusline-cost-cache.json');
  const cache = readStatusCache(cacheFile);

  const { pricing, datedPricing, contextTierThreshold, modelAliases, modelMatchers } = config;
  const hash = configHash(pricing, datedPricing, contextTierThreshold, modelAliases, modelMatchers);
  const cached = cache[conversationId];
  const fallback = cached?.pricing === hash ? { usd: cached.usd, requests: cached.requests } : null;
  if (fallback && cached.key === sig.key) return fallback;

  const rows = await readConversationDb(dbPath, sig.mtimeMs, config).catch(() => null);
  if (!rows) return fallback; // Use the previous cost if SQLite is busy and the config still matches.

  let usd = 0;
  for (const [ts, model, input, output, cached, cacheCreate] of rows) {
    usd += estimateRequestCost({ ts, model, input, output, cached, cacheCreate }, config).usd;
  }

  cache[conversationId] = { key: sig.key, pricing: hash, usd, requests: rows.length, at: Date.now() };
  saveStatusCache(cacheFile, cache);
  return { usd, requests: rows.length };
}

// Scan all conversations with incremental on-disk caching for agy-stats CLI.
export async function scanConversations(stateDir = defaultStateDir(), { force = false, config = BASE_CONFIG } = {}) {
  const convDir = join(stateDir, 'conversations');
  const cacheFile = join(stateDir, '.agy-stats-cache.json');
  // Decoded rows depend on model resolution, but don't store prices.
  const { pricing, datedPricing, modelAliases, modelMatchers } = config;
  const models = configHash(Object.keys(pricing), Object.keys(datedPricing), modelAliases, modelMatchers);
  let prevFiles = {};
  if (!force) {
    try {
      const parsed = JSON.parse(readFileSync(cacheFile, 'utf8'));
      if (parsed?.v === CACHE_VERSION && parsed.models === models && isRecord(parsed.files)) {
        prevFiles = parsed.files;
      }
    } catch {
      // Cold cache.
    }
  }

  let names = [];
  try {
    names = readdirSync(convDir).filter((name) => name.endsWith('.db'));
  } catch {
    return { conversations: {}, scanned: 0, cached: 0, skipped: 0 };
  }

  const nextFiles = Object.create(null);
  let scanned = 0;
  let cached = 0;
  let skipped = 0;
  let dirty = false;

  for (const name of names) {
    const id = name.slice(0, -3);
    const file = join(convDir, name);
    const sig = dbSignature(file);
    if (!sig) continue;
    const old = Object.hasOwn(prevFiles, id) ? prevFiles[id] : null;
    if (old?.key === sig.key && Array.isArray(old.records)) {
      nextFiles[id] = old;
      cached += 1;
      continue;
    }
    try {
      const records = await readConversationDb(file, sig.mtimeMs, config);
      if (records) {
        nextFiles[id] = { key: sig.key, records };
        scanned += 1;
        dirty = true;
      } else {
        skipped += 1;
      }
    } catch {
      skipped += 1;
      if (old) nextFiles[id] = old;
    }
  }

  if (dirty || Object.keys(nextFiles).length !== Object.keys(prevFiles).length) {
    try {
      writeAtomic(cacheFile, JSON.stringify({ v: CACHE_VERSION, models, files: nextFiles }));
    } catch {
      // Non-fatal.
    }
  }

  return { conversations: nextFiles, scanned, cached, skipped };
}

export async function loadConversationTitles(stateDir = defaultStateDir()) {
  const map = new Map();
  const mod = await loadSqlite();
  if (!mod?.DatabaseSync) return map;
  const dbPath = join(stateDir, 'conversation_summaries.db');
  if (!existsSync(dbPath)) return map;
  try {
    const db = new mod.DatabaseSync(dbPath, { readOnly: true, timeout: 100 });
    try {
      for (const row of db.prepare('SELECT conversation_id, title FROM conversation_summaries').all()) {
        if (row.conversation_id && row.title) map.set(row.conversation_id, stripControl(row.title).trim());
      }
    } finally {
      db.close();
    }
  } catch {
    // Ignore unreadable summaries DB.
  }
  return map;
}

// --- Quota parsing & passive snapshot recording ---

const QUOTA_BUCKET_META = {
  'gemini-5h': { group: 'gemini', window: '5h' },
  'gemini-weekly': { group: 'gemini', window: '7d' },
  '3p-5h': { group: '3p', window: '5h' },
  '3p-weekly': { group: '3p', window: '7d' },
};

function finiteNum(value) {
  if (typeof value === 'number') return value;
  return typeof value === 'string' && value.trim() ? Number(value) : NaN;
}

function quotaResetMs(reset) {
  const ms = typeof reset === 'string' ? Date.parse(reset) : NaN;
  return ms > DAY_MS ? ms : NaN; // agy can supply the Unix epoch when there is no reset.
}

export function extractQuotaBuckets(quota) {
  if (!quota || typeof quota !== 'object' || Array.isArray(quota)) return [];
  const out = [];
  for (const [key, raw] of Object.entries(quota)) {
    if (!raw || typeof raw !== 'object' || raw.disabled === true) continue;
    const fraction = finiteNum(raw.remaining_fraction);
    if (!Number.isFinite(fraction)) continue;
    const rem = Math.min(1, Math.max(0, fraction));
    const meta = Object.hasOwn(QUOTA_BUCKET_META, key) ? QUOTA_BUCKET_META[key] : null;
    const window = meta?.window ?? (/5h/i.test(key) ? '5h' : /week|7d/i.test(key) ? '7d' : key.slice(0, 10));
    const group = meta?.group ?? (key.startsWith('gemini-') ? 'gemini' : key.startsWith('3p-') ? '3p' : 'other');
    const rawReset = typeof raw.reset_time === 'string' ? raw.reset_time.trim() : '';
    const reset = Number.isFinite(quotaResetMs(rawReset)) ? rawReset : '';
    out.push({ key, group, window, rem, reset });
  }
  return out;
}

function inferQuotaBucket(usable, model, config) {
  const modelText = [model?.display_name, model?.id].filter((name) => typeof name === 'string' && name)
    .map((name) => canonicalModelName(name, config)).join(' ');
  const desiredGroup = modelText ? modelGroupOf(modelText) : null;
  const matching = usable.filter((b) => b.group === desiredGroup);
  const pool = matching.length ? matching : usable;
  return pool.reduce((best, item) => {
    if (Math.abs(item.rem - best.rem) > 1e-6) return item.rem < best.rem ? item : best;
    // On ties prefer the longer recovery window, or 5h for untouched quotas.
    const preferred = item.rem < 0.9999 ? '7d' : '5h';
    return item.window === preferred && best.window !== preferred ? item : best;
  });
}

export function selectTightestQuota(quota, model, config = BASE_CONFIG, { mode = config.statusline.quotaMode } = {}) {
  const usable = extractQuotaBuckets(quota).filter((b) => b.window === '5h' || b.window === '7d');
  if (!usable.length) return null;
  // AGY 1.6.5+ resolves the active model (including Orchestrator's planner) and reset-time ties.
  const chosen = usable.find((b) => b.key === model?.quota_bucket) ?? inferQuotaBucket(usable, model, config);
  const { criticalRemainingPct, warnRemainingPct } = config.statusline;
  const pct = mode === 'used' ? (1 - chosen.rem) * 100 : chosen.rem * 100;
  const color = chosen.rem <= criticalRemainingPct / 100 ? '91' : chosen.rem <= warnRemainingPct / 100 ? '33' : '90';
  return {
    ...chosen,
    pct,
    text: `${chosen.window}/${pct.toFixed(1)}%`,
    color,
  };
}

export function recordQuotaSnapshot(stateDir, payload, nowMs = Date.now(), config = BASE_CONFIG) {
  const buckets = extractQuotaBuckets(payload?.quota);
  if (buckets.length === 0) return false;
  const email = stripControl(payload?.email).trim();
  const plan = stripControl(payload?.plan_tier).trim();
  const conversationId = stripControl(payload?.conversation_id).trim();
  const model = canonicalModelName(payload?.model?.display_name || payload?.model?.id, config);

  const normalized = Object.fromEntries(buckets.sort((a, b) => a.key.localeCompare(b.key)).map((b) => [b.key, {
    rem: Math.round(b.rem * 10_000) / 10_000,
    reset: b.reset,
  }]));

  const fingerprint = JSON.stringify({ email, plan, buckets: normalized });
  const lastFile = join(stateDir, '.agy-quota-last.json');
  let prev = null;
  try {
    prev = JSON.parse(readFileSync(lastFile, 'utf8'));
  } catch {
    // First snapshot.
  }

  if (prev?.fingerprint === fingerprint) return false;

  const record = {
    ts: nowMs,
    email: email || 'unknown',
    plan: plan || '',
    conversation_id: conversationId,
    model: model || '',
    buckets: normalized,
  };

  try {
    mkdirSync(stateDir, { recursive: true });
    appendFileSync(join(stateDir, 'quota-snapshots.jsonl'), `${JSON.stringify(record)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    writeAtomic(lastFile, JSON.stringify({ fingerprint }));
    return true;
  } catch {
    return false;
  }
}

export function loadQuotaSnapshots(stateDir = defaultStateDir()) {
  const file = join(stateDir, 'quota-snapshots.jsonl');
  let content;
  try {
    content = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const snapshots = [];
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (Number.isFinite(parsed?.ts) && parsed.buckets && typeof parsed.buckets === 'object' && !Array.isArray(parsed.buckets)) {
        snapshots.push({ ...parsed, email: stripControl(parsed.email).trim(), plan: stripControl(parsed.plan).trim() });
      }
    } catch {
      // Skip malformed line.
    }
  }
  snapshots.sort((a, b) => a.ts - b.ts);
  return snapshots;
}

export async function exportStateBundle(stateDir = defaultStateDir(), { host, force, includeTitles = true } = {}) {
  const { config } = loadUsageConfig(stateDir);
  const { conversations } = await scanConversations(stateDir, { force, config });
  const titles = includeTitles ? await loadConversationTitles(stateDir) : new Map();
  return {
    v: 1,
    host: host || hostname(),
    exportedAt: Date.now(),
    conversations: Object.fromEntries(Object.entries(conversations).map(([id, { records }]) => {
      const title = titles.get(id);
      return [id, { records, ...(title && { title }) }];
    })),
    snapshots: loadQuotaSnapshots(stateDir),
  };
}

const validTimestamp = (value) => Number.isFinite(value) && Math.abs(value) <= 8.64e15;

function validBundle(bundle) {
  const validRow = (row) => Array.isArray(row) && row.length === 6 && validTimestamp(row[0])
    && nonEmptyText(row[1]) && row.slice(2).every((n) => Number.isFinite(n) && n >= 0);
  const validSnapshot = (snap) => isRecord(snap) && validTimestamp(snap.ts)
    && (snap.email === undefined || validText(snap.email)) && (snap.plan === undefined || validText(snap.plan))
    && isRecord(snap.buckets) && Object.values(snap.buckets).every((b) => isRecord(b)
      && Number.isFinite(b.rem) && b.rem >= 0 && b.rem <= 1 && (b.reset === undefined || typeof b.reset === 'string'));
  return bundle?.v === 1 && nonEmptyText(bundle.host) && validTimestamp(bundle.exportedAt)
    && isRecord(bundle.conversations) && Object.entries(bundle.conversations).every(([id, entry]) => nonEmptyText(id)
      && isRecord(entry) && (entry.title === undefined || validText(entry.title))
      && Array.isArray(entry.records) && entry.records.every(validRow))
    && Array.isArray(bundle.snapshots) && bundle.snapshots.every(validSnapshot);
}

export function saveRemoteBundle(stateDir, name, bundle) {
  if (!validName(name)) throw new Error('Invalid remote name.');
  if (!validBundle(bundle)) throw new Error('Invalid usage bundle (expected version 1).');
  writeAtomic(join(stateDir, 'remotes', `${name}.json`), JSON.stringify(bundle));
}

export function loadRemoteBundles(stateDir) {
  const dir = join(stateDir, 'remotes');
  let files;
  try {
    files = readdirSync(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const bundles = [];
  for (const file of files.sort()) {
    const name = file.slice(0, -5);
    if (!file.endsWith('.json') || !validName(name)) continue;
    try {
      const bundle = JSON.parse(readFileSync(join(dir, file), 'utf8'));
      if (!validBundle(bundle)) continue;
      const { host, exportedAt, conversations, snapshots } = bundle;
      bundles.push({ name, host, exportedAt, conversations, snapshots });
    } catch {
      // Skip unreadable or invalid bundles.
    }
  }
  return bundles;
}

export function mergeUsageState({ localConversations, localTitles, localSnapshots, localHost = 'local', remoteBundles = [] }) {
  const conversations = Object.create(null);
  const titles = new Map();
  const snapshots = [];
  const seen = new Set();
  const sources = [{ name: localHost, local: true }];

  function addSource(host, entries, hostSnapshots, localTitleMap) {
    for (const [id, entry] of Object.entries(entries)) {
      const title = (localTitleMap ? localTitleMap.get(id) : entry.title)?.trim();
      const previous = conversations[id];
      const preferred = !previous || entry.records.length > previous.records.length
        || (entry.records.length === previous.records.length && title && !titles.has(id));
      if (preferred) conversations[id] = { ...entry, host };
      if (title && (preferred || !titles.has(id))) titles.set(id, title);
    }
    for (const snap of hostSnapshots) {
      const key = JSON.stringify([host, snap.ts, snap.email, snap.buckets], (_, value) => isRecord(value)
        ? Object.fromEntries(Object.keys(value).sort().map((k) => [k, value[k]])) : value);
      if (seen.has(key)) continue;
      seen.add(key);
      snapshots.push({ ...snap, host });
    }
  }

  addSource(localHost, localConversations, localSnapshots, localTitles);
  for (const { name, host, exportedAt, conversations, snapshots } of remoteBundles) {
    addSource(name, conversations, snapshots);
    sources.push({ name, host, exportedAt, local: false });
  }
  snapshots.sort((a, b) => a.ts - b.ts);
  return { conversations, titles, snapshots, sources };
}

const weeklyKeys = ['gemini-weekly', '3p-weekly'];

function quotaDelta(readings, coverage) {
  const spans = [];
  for (const [start, end] of coverage.sort(([a], [b]) => a - b)) {
    const last = spans.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else spans.push([start, end]);
  }

  let index = 0;
  let prevTs = -Infinity;
  let lowWaterRem;
  let delta = 0;
  for (const [ts, rem] of readings) {
    while (index < spans.length && spans[index][1] < ts) index += 1;
    const span = spans[index];
    if (span && prevTs >= span[0]) {
      delta += Math.max(0, lowWaterRem - rem);
      lowWaterRem = Math.min(lowWaterRem, rem);
    } else {
      lowWaterRem = rem;
    }
    prevTs = ts;
  }
  return delta * 100;
}

export function computeWeeklyCalibration(snapshots, conversations, config = BASE_CONFIG) {
  if (!Array.isArray(snapshots) || snapshots.length === 0) return [];

  const maxGapMs = (config.stats?.maxCalibrationGapMinutes ?? 0) * 60_000;
  const entriesByHost = Map.groupBy(Object.values(conversations ?? {}), (entry) => entry.host || 'local');
  const hosts = new Map();
  const cycles = new Map();

  // Attribute each host's requests only inside its own same-account, same-cycle intervals.
  // Visiting snapshots chronologically also keeps each cycle's global readings in order.
  for (const snap of snapshots.toSorted((a, b) => a.ts - b.ts)) {
    const hostName = snap.host || 'local';
    if (!hosts.has(hostName)) {
      const records = (entriesByHost.get(hostName) ?? []).flatMap((entry) => entry.records ?? []);
      const requests = Map.groupBy(records, ([, model]) => modelGroupOf(canonicalModelName(model, config)));
      for (const rows of requests.values()) rows.sort(([a], [b]) => a - b);
      hosts.set(hostName, { requests, offsets: new Map(), prevByBucket: new Map() });
    }
    const host = hosts.get(hostName);
    const email = snap.email || 'unknown';
    if (host.activeEmail !== email) host.prevByBucket.clear();
    host.activeEmail = email;
    for (const key of weeklyKeys) {
      const b = snap.buckets?.[key];
      if (!b || !Number.isFinite(b.rem)) continue;
      const { group } = QUOTA_BUCKET_META[key];
      const resetMs = quotaResetMs(b.reset);
      // Round to 10 minutes so minor backend clock jitter stays in the same weekly cycle.
      const cycleBucket = Number.isFinite(resetMs) ? Math.round(resetMs / 600_000) : null;
      const cycleKey = JSON.stringify([email, group, cycleBucket]);
      if (!cycles.has(cycleKey)) {
        cycles.set(cycleKey, {
          email,
          plan: '',
          group,
          reset: cycleBucket === null ? '' : new Date(resetMs).toISOString(),
          cycleStart: cycleBucket === null ? '' : new Date(resetMs - SEVEN_DAYS_MS).toISOString(),
          firstTs: snap.ts,
          observedUsd: 0,
          observedCacheSavingsUsd: 0,
          observedTokens: 0,
          intervals: 0,
          readings: [],
          coverage: [],
        });
      }
      const cycle = cycles.get(cycleKey);
      if (snap.plan) cycle.plan = snap.plan;
      cycle.readings.push([snap.ts, b.rem]);

      const prev = host.prevByBucket.get(key);
      host.prevByBucket.set(key, { cycleKey, ts: snap.ts });
      if (cycleBucket === null || prev?.cycleKey !== cycleKey) continue;
      const gap = snap.ts - prev.ts;
      if (gap <= 0 || (maxGapMs > 0 && gap > maxGapMs)) continue;

      cycle.intervals += 1;
      cycle.coverage.push([prev.ts, snap.ts]);
      const rows = host.requests.get(group);
      if (!rows) continue;
      let index = host.offsets.get(group) ?? 0;
      for (; index < rows.length && rows[index][0] <= snap.ts; index += 1) {
        const [ts, model, input, output, cached, cacheCreate] = rows[index];
        if (ts <= prev.ts) continue;
        const { usd, cacheSavingsUsd } = estimateRequestCost({ ts, model, input, output, cached, cacheCreate }, config);
        cycle.observedUsd += usd;
        cycle.observedCacheSavingsUsd += cacheSavingsUsd;
        cycle.observedTokens += input + output + cached + cacheCreate;
      }
      host.offsets.set(group, index);
    }
  }

  // Measure quota once across all hosts; stale rebounds cannot raise a span's low-water mark.
  return [...cycles.values()]
    .map(({ readings, coverage, ...cycle }) => {
      const [lastTs, latestRem] = readings.at(-1);
      const c = { ...cycle, lastTs, latestRem, snapshots: readings.length, observedDeltaPct: quotaDelta(readings, coverage) };
      const reliable = c.observedDeltaPct >= config.stats.minCalibrationDeltaPct && c.observedUsd > 0;
      const usdPer1Pct = reliable ? c.observedUsd / c.observedDeltaPct : null;
      const impliedFullWeekUsd = reliable ? usdPer1Pct * 100 : null;
      return {
        ...c,
        usedPct: (1 - c.latestRem) * 100,
        remainingPct: c.latestRem * 100,
        reliable,
        usdPer1Pct,
        impliedFullWeekUsd,
      };
    })
    .sort((a, b) => (b.reset || '').localeCompare(a.reset || '') || a.email.localeCompare(b.email));
}

export function localDayKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
