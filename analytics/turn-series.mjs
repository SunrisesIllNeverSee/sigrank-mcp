/**
 * analytics/turn-series.mjs — ordered per-turn token series for Claude Code and
 * Gemini CLI sessions, with an integer-only JSON cache keyed by file mtime.
 *
 * Internal module (no MCP tool, no CLI verb). It reuses the existing adapters
 * rather than parsing logs a second time:
 *   - claude: claudeAdapter.messages() for billed usage and claudeAdapter.prompts()
 *     (typedPrompt) for real user prompts.
 *   - gemini: geminiAdapter.messages().
 *
 * Turn = A+B (owner definition 2026-12-01): one real user prompt plus the
 * assistant messages that answer it. Tool-loop messages stay in the same turn.
 * The Gemini adapter exposes no prompt records, so each billed Gemini record is
 * one turn (a proxy, flagged by `proxy: true` on the result).
 *
 * Billing accuracy: messages are deduped exactly as tokenpull() does (message id,
 * globally for claude, per (sid, id) otherwise; the final snapshot wins).
 *
 * Privacy: the series and the cache hold integers only (token counts, timestamps,
 * counts). No prompt text, command text or file paths. Sessions are identified by
 * a 32-bit FNV-1a hash of the session id so consumers can group without ids being
 * stored. The session id is a 32-bit hash and is NOT guaranteed unique (two ids
 * can collide); use it for grouping only. The cache file is named by a 48-bit hash
 * of (platform, effective roots); a 48-bit `stamp` hashes every source file's
 * relative path, mtime and size, so any changed, added or removed file invalidates
 * it. The stamp walks exactly the files the adapter reads (same effective roots,
 * same tooling exclusion, same file cap).
 */

import { readFile, stat, mkdir, writeFile, rename } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { homedir } from "node:os";
import { claudeAdapter, EXCLUDE_TOOLING, MAX_JSONL_FILES, readMessages, readPrompts } from "../adapters/tokenpull.mjs";
import { failUnreadable } from "../adapters/claude-sources.mjs";
import { geminiAdapter, walkFiles, roots as adapterRoots } from "../adapters/index.mjs";

export const TURN_SERIES_CACHE_VERSION = 2;

const SUPPORTED = {
  claude: {
    adapter: claudeAdapter,
    pred: (n) => n.endsWith(".jsonl"),
    max: MAX_JSONL_FILES,
    // Every configured Claude account (or the caller's root); EXCLUDE_TOOLING is applied to the relative path.
    roots: (root) => claudeAdapter.rootsFor(root).map((s) => s.root),
    strict: (root) => claudeAdapter.rootsFor(root).some((s) => s.strict),
    skip: (rel) => EXCLUDE_TOOLING.test(rel),
  },
  gemini: {
    adapter: geminiAdapter,
    pred: (n) => n.endsWith(".json") || n.endsWith(".jsonl"),
    max: 10_000, // walkFiles default, as used by geminiAdapter
    // geminiAdapter: GEMINI_DATA_DIR (comma list) overrides the root.
    roots: (root) => adapterRoots("GEMINI_DATA_DIR", root || geminiAdapter.defaultRoot()),
    skip: () => false,
  },
};

/** 32-bit FNV-1a of a string, as a non-negative integer. */
export function fnv1a(str, seed = 0x811c9dc5) {
  let h = seed >>> 0;
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** 48-bit hash (two seeded FNV-1a halves), a safe integer. Used for stamp and cache name. */
export function hash48(str) {
  return (fnv1a(str, 0x9e3779b1) & 0xffff) * 2 ** 32 + fnv1a(str);
}

const toMs = (ts) => {
  const n = typeof ts === "number" ? ts : Date.parse(ts);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
};

/** Default cache directory (~/.sigrank-mcp). Tests pass their own. */
export const defaultCacheDir = () => join(homedir(), ".sigrank-mcp");

/** Integer fingerprint of the source files the adapter reads: path, mtime and size of each. */
async function sourceStamp(spec, rootList) {
  const parts = [];
  for (let i = 0; i < rootList.length; i++) {
    const root = rootList[i];
    const counter = { n: 0 };
    for await (const p of walkFiles(root, spec.pred, counter, spec.max)) {
      const rel = p.startsWith(root) ? p.slice(root.length + 1) : p;
      if (spec.skip(rel)) continue;
      try {
        const s = await stat(p);
        parts.push(`${i}|${rel}|${Math.trunc(s.mtimeMs)}|${s.size}`);
      } catch {
        /* vanished mid-walk: leave it out; the next stamp will differ */
      }
    }
  }
  parts.sort();
  return { stamp: hash48(parts.join("\n")), files: parts.length };
}

const newTurn = (ts) => ({
  index: 0,
  ts,
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheCreate: 0,
  messages: 0,
});

function addMessage(turn, m) {
  turn.input += m.input;
  turn.output += m.output;
  turn.cacheRead += m.cacheRead;
  turn.cacheCreate += m.cacheCreate;
  turn.messages += 1;
  if (!turn.ts) turn.ts = toMs(m.ts);
}

async function buildSessions(platform, root, rootList) {
  const { adapter, strict } = SUPPORTED[platform];
  const onError = strict?.(root) ? failUnreadable : undefined;
  // Same reader and dedup rule as tokenpull(). geminiAdapter expands its own folder list.
  const { msgs } = await readMessages(adapter, platform === "claude" ? rootList : [root || adapter.defaultRoot()], { onError });
  const bySession = new Map(); // key -> events
  const push = (key, ev) => {
    if (!bySession.has(key)) bySession.set(key, []);
    bySession.get(key).push(ev);
  };

  if (platform === "claude") {
    // A missing or invalid ts keeps its place: it takes the previous record's time
    // (adapter order) instead of 0, so it joins the nearest earlier turn.
    const lastMsg = new Map();
    for (const m of msgs) {
      const sid = m.sid || "";
      let ts = toMs(m.ts);
      if (!ts) ts = lastMsg.get(sid) || 0;
      else lastMsg.set(sid, ts);
      push(sid, { kind: 1, ts, m });
    }
    const lastPrompt = new Map();
    for (const p of await readPrompts(adapter, rootList, { onError })) {
      const sid = p.sid || "";
      let ts = toMs(p.ts);
      if (!ts) ts = lastPrompt.get(sid) || 0;
      else lastPrompt.set(sid, ts);
      push(sid, { kind: 0, ts });
    }
  } else {
    // No prompt records: one turn per billed record, one session per source file.
    for (const m of msgs) push(m.sid || m.file || "", { kind: 0, ts: toMs(m.ts), m });
  }

  const sessions = [];
  for (const [key, events] of bySession) {
    // Stable sort by time; a prompt sorts before the reply carrying the same stamp.
    events.sort((a, b) => a.ts - b.ts || a.kind - b.kind);
    const turns = [];
    let cur = null;
    for (const ev of events) {
      if (platform === "claude" && ev.kind === 0) {
        cur = newTurn(ev.ts);
        turns.push(cur);
      } else if (platform === "claude") {
        if (!cur) {
          cur = newTurn(ev.ts); // reply with no recorded prompt (e.g. truncated log)
          turns.push(cur);
        }
        addMessage(cur, ev.m);
      } else {
        cur = newTurn(ev.ts);
        turns.push(cur);
        addMessage(cur, ev.m);
      }
    }
    turns.forEach((t, i) => {
      t.index = i;
    });
    if (turns.length) sessions.push({ session: fnv1a(key), turns });
  }
  sessions.sort((a, b) => (a.turns[0].ts - b.turns[0].ts) || a.session - b.session);
  return sessions;
}

const cacheFile = (dir, platform, rootList) =>
  join(dir, `turn-series-${platform}-${hash48(rootList.join("\n")).toString(16)}.json`);

const TURN_FIELDS = ["index", "ts", "input", "output", "cacheRead", "cacheCreate", "messages"];
const isInt = (v) => Number.isSafeInteger(v);
const validSessions = (ss) =>
  Array.isArray(ss) &&
  ss.every(
    (s) =>
      s && isInt(s.session) && Array.isArray(s.turns) &&
      s.turns.every((t) => t && TURN_FIELDS.every((k) => isInt(t[k]))),
  );

async function readCache(file) {
  try {
    const c = JSON.parse(await readFile(file, "utf8"));
    return c && c.v === TURN_SERIES_CACHE_VERSION && isInt(c.stamp) && validSessions(c.sessions) ? c : null;
  } catch {
    return null;
  }
}

async function writeCache(dir, file, data) {
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    await writeFile(tmp, JSON.stringify(data), { mode: 0o600 });
    await rename(tmp, file);
  } catch {
    /* cache is best-effort; the series is still returned */
  }
}

/**
 * turnSeries({ platform, root, cacheDir, cache }) → {
 *   platform, proxy, cached, files, sessions: [{ session, turns: [
 *     { index, ts, input, output, cacheRead, cacheCreate, messages } ] }]
 * }
 * Everything numeric. `cached` is true when served from the mtime-keyed cache.
 * Pass cache:false to skip reading and writing the cache.
 */
export async function turnSeries({ platform = "claude", root, cacheDir, cache = true } = {}) {
  const spec = SUPPORTED[platform];
  if (!spec) throw new Error(`turnSeries: unsupported platform "${platform}" (claude, gemini)`);
  const proxy = platform !== "claude";
  const rootList = spec.roots(root);
  const { stamp, files } = await sourceStamp(spec, rootList);

  const dir = cacheDir || defaultCacheDir();
  const file = cacheFile(dir, platform, rootList);
  if (cache) {
    const hit = await readCache(file);
    if (hit && hit.stamp === stamp) {
      return { platform, proxy, cached: true, files, sessions: hit.sessions };
    }
  }

  const sessions = await buildSessions(platform, root, rootList);
  if (cache) {
    await writeCache(dir, file, { v: TURN_SERIES_CACHE_VERSION, stamp, sessions });
  }
  return { platform, proxy, cached: false, files, sessions };
}
