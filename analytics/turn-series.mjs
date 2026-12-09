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
 * stored. The cache file is named by a hash of (platform, root); a `stamp` integer
 * hashes every source file's relative path, mtime and size, so any changed, added
 * or removed file invalidates it.
 */

import { readFile, stat, mkdir, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { claudeAdapter } from "../adapters/tokenpull.mjs";
import { geminiAdapter, walkFiles } from "../adapters/index.mjs";

export const TURN_SERIES_CACHE_VERSION = 1;

const SUPPORTED = {
  claude: { adapter: claudeAdapter, pred: (n) => n.endsWith(".jsonl") },
  gemini: {
    adapter: geminiAdapter,
    pred: (n) => n.endsWith(".json") || n.endsWith(".jsonl"),
  },
};

/** 32-bit FNV-1a of a string, as a non-negative integer. */
export function fnv1a(str) {
  let h = 0x811c9dc5;
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

const toMs = (ts) => {
  const n = typeof ts === "number" ? ts : Date.parse(ts);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
};

/** Default cache directory (~/.sigrank-mcp). Tests pass their own. */
export const defaultCacheDir = () => join(homedir(), ".sigrank-mcp");

/** Integer fingerprint of the source files: relative path, mtime and size of each. */
async function sourceStamp(root, pred) {
  const parts = [];
  for await (const p of walkFiles(root, pred)) {
    try {
      const s = await stat(p);
      parts.push(`${p.slice(root.length)}|${Math.trunc(s.mtimeMs)}|${s.size}`);
    } catch {
      /* vanished mid-walk: leave it out; the next stamp will differ */
    }
  }
  parts.sort();
  return { stamp: fnv1a(parts.join("\n")), files: parts.length };
}

// Same dedup rule as tokenpull(): final snapshot wins; no-id records stay distinct.
async function dedupedMessages(adapter, root) {
  const seen = new Map();
  let noId = 0;
  for await (const msg of adapter.messages(root)) {
    const key =
      msg.id && adapter.globalMessageIdDedup
        ? msg.id
        : msg.sid && msg.id
          ? `${msg.sid}|${msg.id}`
          : msg.id || `__noid_${noId++}`;
    seen.set(key, msg);
  }
  return [...seen.values()];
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

async function buildSessions(platform, root) {
  const { adapter } = SUPPORTED[platform];
  const msgs = await dedupedMessages(adapter, root);
  const bySession = new Map(); // key -> events
  const push = (key, ev) => {
    if (!bySession.has(key)) bySession.set(key, []);
    bySession.get(key).push(ev);
  };

  if (platform === "claude") {
    for (const m of msgs) push(m.sid || "", { kind: 1, ts: toMs(m.ts), m });
    for await (const p of adapter.prompts(root)) {
      push(p.sid || "", { kind: 0, ts: toMs(p.ts) });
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

const cacheFile = (dir, platform, root) =>
  join(dir, `turn-series-${platform}-${fnv1a(root).toString(16)}.json`);

async function readCache(file) {
  try {
    const c = JSON.parse(await readFile(file, "utf8"));
    return c && c.v === TURN_SERIES_CACHE_VERSION && Array.isArray(c.sessions) ? c : null;
  } catch {
    return null;
  }
}

async function writeCache(dir, file, data) {
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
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
  const r = root || spec.adapter.defaultRoot();
  const proxy = platform !== "claude";
  const { stamp, files } = await sourceStamp(r, spec.pred);

  const dir = cacheDir || defaultCacheDir();
  const file = cacheFile(dir, platform, r);
  if (cache) {
    const hit = await readCache(file);
    if (hit && hit.stamp === stamp) {
      return { platform, proxy, cached: true, files, sessions: hit.sessions };
    }
  }

  const sessions = await buildSessions(platform, r);
  if (cache) {
    await writeCache(dir, file, { v: TURN_SERIES_CACHE_VERSION, stamp, sessions });
  }
  return { platform, proxy, cached: false, files, sessions };
}
