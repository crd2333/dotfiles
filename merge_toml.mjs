#!/usr/bin/env node
/**
 * Generate TOML configs from tracked sources and machine-local overrides.
 *
 * Mirrors merge_json.mjs for tools (like Codex CLI) that keep rewriting their
 * TOML config with machine-local tables (`[projects.*]`, `[hooks.state.*]`,
 * `[tui.model_availability_nux]`, etc.). Preserves live tables and keys not
 * overridden by the tracked source or sibling `*.local.toml`.
 *
 * Usage: node merge_toml.mjs [--dry-run] [--only=config/codex/config.toml]
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

const DOTFILES = dirname(fileURLToPath(import.meta.url));
const HOME = homedir();
const HOME_POSIX = HOME.replace(/\\/g, "/");

const PAIRS = `
${DOTFILES}/config/codex/config.toml|${HOME}/.codex/config.toml|codex;~/.codex|merge
`;

const DRY_RUN = process.argv.slice(2).includes("--dry-run") || process.argv.slice(2).includes("-n");

function expandTemplates(text) {
  return text.replaceAll("${HOME_POSIX}", HOME_POSIX);
}

function localPathFor(source) {
  return source.endsWith(".toml")
    ? `${source.slice(0, -".toml".length)}.local.toml`
    : `${source}.local`;
}

function isSymlink(path) {
  try { return lstatSync(path).isSymbolicLink(); } catch { return false; }
}

function readlinkSafe(path) {
  try { return readlinkSync(path); } catch { return "?"; }
}

function isExecutableFile(path) {
  try {
    if (!statSync(path).isFile()) return false;
    return process.platform === "win32" || (statSync(path).mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function singleToolInstalled(candidate) {
  if (!candidate) return true;
  if (/^[A-Za-z]:[\\/]/.test(candidate) || candidate.includes("/") || candidate.includes("\\")) {
    const expanded = candidate.startsWith("~") ? join(HOME, candidate.slice(1)) : candidate;
    return existsSync(expanded);
  }
  const extensions = process.platform === "win32"
    ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
    : [""];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const extension of extensions) {
      if (isExecutableFile(join(dir, candidate + extension))) return true;
    }
  }
  return false;
}

function toolInstalled(spec) {
  if (!spec) return true;
  const candidates = spec.split(";").map((item) => item.trim()).filter(Boolean);
  return candidates.length === 0 || candidates.some(singleToolInstalled);
}

// Parse a TOML document into an ordered Map<tableHeader, Map<key, rawAssignment>>.
function parseTomlTables(text) {
  const tables = new Map([["", new Map()]]);
  let current = tables.get("");
  const lines = text.replace(/\r\n/g, "\n").split("\n");

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    // Table header: [foo.bar."baz"] (ignore array-of-tables [[...]]? treat as its own header if present)
    if (trimmed.startsWith("[")) {
      let headerEnd = -1;
      let quote = null;
      for (let j = 1; j < trimmed.length; j++) {
        const ch = trimmed[j];
        if (quote) {
          if (quote === '"' && ch === "\\") { j++; continue; }
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === "]") {
          headerEnd = j;
          if (trimmed[j + 1] === "]") headerEnd = j + 1;
          break;
        }
      }
      if (headerEnd > 0) {
        const header = trimmed.slice(0, headerEnd + 1);
        if (!tables.has(header)) tables.set(header, new Map());
        current = tables.get(header);
        continue;
      }
    }

    // Key = value assignment (quote-aware scan for '=')
    let eq = -1;
    let quote = null;
    for (let j = 0; j < lines[i].length; j++) {
      const ch = lines[i][j];
      if (quote) {
        if (quote === '"' && ch === "\\") { j++; continue; }
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "#") {
        break;
      } else if (ch === "=") {
        eq = j;
        break;
      }
    }
    if (eq < 0) continue;

    const key = lines[i].slice(0, eq).trim();
    let chunk = lines[i];

    // Track multiline bracket/brace/triple-quote balance on the value portion.
    let brackets = 0;
    let braces = 0;
    let triple = null;
    const scanValue = (segment) => {
      let q = null;
      for (let j = 0; j < segment.length; j++) {
        const ch = segment[j];
        if (triple) {
          if (segment.startsWith(triple, j)) { triple = null; j += 2; continue; }
          if (triple === '"""' && ch === "\\") { j++; continue; }
          continue;
        }
        if (q) {
          if (q === '"' && ch === "\\") { j++; continue; }
          if (ch === q) q = null;
          continue;
        }
        if (segment.startsWith('"""', j) || segment.startsWith("'''", j)) {
          triple = segment.slice(j, j + 3);
          j += 2;
          continue;
        }
        if (ch === '"' || ch === "'") { q = ch; continue; }
        if (ch === "#") break;
        if (ch === "[") brackets++;
        else if (ch === "]") brackets--;
        else if (ch === "{") braces++;
        else if (ch === "}") braces--;
      }
    };

    scanValue(lines[i].slice(eq + 1));
    while ((brackets > 0 || braces > 0 || triple !== null) && i + 1 < lines.length) {
      i++;
      chunk += "\n" + lines[i];
      scanValue(lines[i]);
    }
    current.set(key, chunk);
  }
  return tables;
}

function mergeTables(base, overlay) {
  const out = new Map();
  for (const [header, entries] of base) out.set(header, new Map(entries));
  for (const [header, entries] of overlay) {
    if (!out.has(header)) out.set(header, new Map());
    const target = out.get(header);
    for (const [key, value] of entries) target.set(key, value);
  }
  return out;
}

function serializeTables(tables) {
  const blocks = [];
  const root = tables.get("");
  if (root && root.size > 0) blocks.push([...root.values()].join("\n"));
  for (const [header, entries] of tables) {
    if (header === "") continue;
    const body = entries.size > 0 ? "\n" + [...entries.values()].join("\n") : "";
    blocks.push(`${header}${body}`);
  }
  return blocks.join("\n\n");
}

function mergeEntry(source, target, tool, mode) {
  if (!toolInstalled(tool)) {
    console.log(`[merge-toml] skipped (${tool} not installed): ${target}`);
    return true;
  }
  if (!existsSync(source)) {
    console.warn(`[merge-toml] warning: source does not exist: ${source}`);
    return true;
  }

  const localSource = localPathFor(source);
  const hasLocal = existsSync(localSource);
  const targetIsSymlink = isSymlink(target);

  const live = mode === "merge" && existsSync(target)
    ? parseTomlTables(readFileSync(target, "utf8"))
    : new Map([["", new Map()]]);
  const overlay = parseTomlTables(expandTemplates(readFileSync(source, "utf8")));
  const local = hasLocal ? parseTomlTables(expandTemplates(readFileSync(localSource, "utf8"))) : new Map([["", new Map()]]);

  const next = mergeTables(mergeTables(live, overlay), local);
  const serialized = serializeTables(next);
  const current = existsSync(target) ? readFileSync(target, "utf8") : undefined;

  if (!targetIsSymlink && current !== undefined && current.trimEnd() === serialized) {
    console.log(`[merge-toml] unchanged: ${target}`);
    return true;
  }

  const replaced = targetIsSymlink ? ` (replaced symlink -> ${readlinkSafe(target)})` : "";
  if (DRY_RUN) {
    console.log(`[merge-toml] would apply: ${target} <- ${source}${hasLocal ? ` + ${localSource}` : ""}${replaced}`);
    return true;
  }

  mkdirSync(dirname(target), { recursive: true });
  if (targetIsSymlink) unlinkSync(target);
  writeFileSync(target, serialized + "\n", { encoding: "utf8", mode: 0o600 });
  console.log(`[merge-toml] applied: ${target} <- ${source}${hasLocal ? ` + ${localSource}` : ""}${replaced}`);
  return true;
}

function main() {
  const only = process.argv.slice(2).find((arg) => arg.startsWith("--only="))?.slice(7);
  let matched = false;
  let ok = true;
  for (const rawLine of PAIRS.split("\n")) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const [source, target, tool = "", mode = "merge"] = line.split("|").map((part) => part.trim());
    if (!source || !target || !["merge", "replace"].includes(mode)) {
      console.error(`[merge-toml] error: malformed entry: ${line}`);
      ok = false;
      continue;
    }
    if (only !== undefined && source !== `${DOTFILES}/${only}`) continue;
    matched = true;
    if (!mergeEntry(source, target, tool, mode)) ok = false;
  }
  if (!matched) console.error("[merge-toml] unknown --only source");
  return ok && matched ? 0 : 1;
}

process.exit(main());
