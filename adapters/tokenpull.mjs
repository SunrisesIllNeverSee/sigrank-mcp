/**
 * tokenpull.mjs — SigRank's in-house local usage reader.
 *
 * Reads token telemetry straight from the platform's local session logs (Claude Code
 * first: ~/.claude/projects/<project>/<session>.jsonl) and slices it into the four
 * windows (7d / 30d / 90d / all) of raw pillars — the WINDOWED_PROFILES payload, pulled
 * with zero paste. No ccusage, no tokscale: our own reader, our own numbers.
 *
 * Token-only: we read usage counts (input/output/cache), message id, and timestamp —
 * never message text. Billing-accurate: messages are deduped by `message.id` so the
 * tally matches what the API actually billed (the one trick token-dashboard gets right
 * and sigrank-agent's line-index keying does not).
 *
 * Adapter-shaped for multi-system: add a Codex / Cursor / Gemini reader by implementing
 * the same { platform, defaultRoot(), messages(root) } contract — Claude is just the first.
 */

import { readdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { join, dirname, delimiter } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { ADAPTERS, walkFiles } from "./index.mjs";
import { claudeRootsFor, claudeVerifierEnv, defaultClaudeRoot, failUnreadable, isRateLimitProbe, notDefaultClaudeAccount } from "./claude-sources.mjs";
import {
  TOKSCALE_CLIENT_MAP,
  TOKSCALE_SCAN_TIMEOUT_MS,
} from "../lib/constants.mjs";
import { ccusageArgs } from "../lib/send-guard.mjs";

const DAY_MS = 86_400_000;

// Resolve the package root for finding bundled binaries (ccusage, tokscale, etc.)
const _pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const _localBin = join(_pkgRoot, "node_modules", ".bin");
// Prepend local node_modules/.bin to PATH so bundled deps are found even when
// not globally installed (e.g., npx sigrank, local dev).
const _envPath = `${_localBin}${process.env.PATH ? delimiter + process.env.PATH : ""}`;

// ASYNC FIX (2026-06-27): execFile wrapped in a Promise — replaces execSync in the
// fresh verifier readers. execSync blocks the entire Node event loop (no key handling,
// no screen repaint for up to 90s during the tokendash scan). execFile is async: the
// event loop keeps running, so the TUI stays responsive while external commands run.
// Returns stdout as a string. Rejects on error or timeout (caller catches → null).
// BIN FIX (2026-06-27): PATH includes local node_modules/.bin so bundled deps
// (ccusage, tokscale) are found even when sigrank isn't globally installed.
function execFileAsync(cmd, args, timeoutMs, extraEnv) {
  return new Promise((resolve, reject) => {
    // NOTE: execFile does not accept a `stdio` option (it always pipes + buffers
    // stdout/stderr against maxBuffer) — a previous `stdio` key here was silently ignored.
    execFile(
      cmd,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 10 * 1024 * 1024,
        env: { ...process.env, ...extraEnv, PATH: _envPath },
      },
      (err, stdout) => {
        if (err) reject(err);
        else resolve(stdout.toString());
      },
    );
  });
}

// Background tooling that runs under your account but is NOT your work — memory plugins,
// observers, summarizers, sub-agent fleets. They pad output/Υ (claude-mem did ~27%).
// Excluded so pillars reflect the operator, not their tools. EXTENSIBLE — add tool
// dir-name patterns here. Strategic note: others' tools inflate the PUBLIC
// token-dashboard / tokscale boards; SigRank filters them, so SigRank stays honest.
// subagents/ are KEPT (real work). Future-robust signal: also drop entrypoint=sdk-cli.
export const EXCLUDE_TOOLING =
  /(^|[/-])(claude-mem|mem0|claude-self-reflect|basic-memory|memento|cipher-mem|memory-keeper)\b|observer-(sessions|archive)/i;

/** The four windows, in days. `all` = unbounded. */
export const WINDOWS = [
  { key: "7d", days: 7 },
  { key: "30d", days: 30 },
  { key: "90d", days: 90 },
  { key: "all", days: Infinity },
];

/** Hard cap: stop walking after this many .jsonl files to prevent OOM on
 *  accidentally huge or circularly-symlinked directory trees.
 *  Override via SIGRANK_MAX_JSONL_FILES env var. */
export const MAX_JSONL_FILES = Number(process.env.SIGRANK_MAX_JSONL_FILES) || 10_000;

/** Recursively yield every *.jsonl path under dir (any depth), sorted. Must be
 *  recursive: Claude Code stores sub-agent transcripts in `<project>/subagents/`
 *  (and other nested logs) — a 2-level readdir silently drops them, which badly
 *  under-counts input (sub-agent runs are input-heavy). token-dashboard's rglob.
 *
 *  Hardened: skips symlinked directories (prevents circular traversal) and stops
 *  after MAX_JSONL_FILES files (prevents OOM on pathological trees).
 *
 *  Pass 2: now a thin sorted wrapper over the shared walkFiles() from
 *  adapters/index.mjs so the two walkers can't drift on the symlink-skip +
 *  max-files guards again. The sort (entries within each directory) is preserved
 *  by sorting the yielded paths; walkFiles already recurses in readdir order. */
async function* _walkJsonl(dir, _counter = { n: 0 }) {
  // walkFiles yields in readdir order; we collect + sort to keep the
  // deterministic ordering the previous implementation guaranteed.
  const paths = [];
  for await (const p of walkFiles(
    dir,
    (n) => n.endsWith(".jsonl"),
    _counter,
    MAX_JSONL_FILES,
  )) {
    paths.push(p);
  }
  paths.sort((a, b) => (a < b ? -1 : 1));
  for (const p of paths) yield p;
}

/**
 * typedPrompt — true when a Claude Code transcript record is a REAL user prompt.
 * Owner definition (2026-12-01): a turn = A+B, one user prompt plus Claude's reply;
 * the prompt (A) is what we count. Not prompts: tool results (also type "user"),
 * meta records, compaction summaries, slash-command / local-command / task-notification /
 * system-reminder wrappers, and any sidechain (subagent) record.
 * Same rules as sigrank-otel src/backfill.mjs typed() + turnStats().
 */
const NON_PROMPT_PREFIXES = [
  "<command-",
  "<local-command",
  "<task-notification",
  "<system-reminder",
  "Caveat:",
  "[Request interrupted by user", // Claude Code's synthetic interrupt record, not something the operator typed
];
export function typedPrompt(rec) {
  if (!rec || rec.type !== "user" || rec.isSidechain) return false;
  if (rec.isMeta || rec.isCompactSummary) return false;
  const c = rec.message?.content;
  let t;
  if (typeof c === "string") t = c;
  else if (Array.isArray(c)) {
    if (c.some((b) => b?.type === "tool_result")) return false;
    t = c
      .filter((b) => b?.type === "text")
      .map((b) => b.text || "")
      .join(" ");
  } else return false;
  if (!t.trim()) return false;
  const s = t.trimStart();
  return !NON_PROMPT_PREFIXES.some((p) => s.startsWith(p));
}

/**
 * Claude Code adapter. Yields one record per billed assistant message:
 * { id, sid, ts, input, output, cacheCreate, cacheRead, done, file }. Walks ONE
 * transcripts folder RECURSIVELY (incl. subagents/). An operator can have several
 * (one per Claude account, see claude-sources.mjs); tokenpull() reads each and dedupes
 * across all of them by message id.
 */
export const claudeAdapter = {
  platform: "claude",
  globalMessageIdDedup: true,
  defaultRoot: defaultClaudeRoot,
  rootsFor: claudeRootsFor,
  async *messages(root, stats) {
    for await (const path of _walkJsonl(root, { n: 0, onError: stats?.onError })) {
      let text;
      try {
        text = await readFile(path, "utf8");
      } catch (e) {
        stats?.onError?.(path, e);
        continue;
      }
      const rel = path.startsWith(root) ? path.slice(root.length + 1) : path;
      if (EXCLUDE_TOOLING.test(rel)) continue; // skip claude-mem observer & other background tooling
      const probe = isRateLimitProbe(text); // same policy, recognised by content
      if (probe && stats) stats.probeFiles = (stats.probeFiles || 0) + 1;
      if (probe) continue;
      for (const line of text.split("\n")) {
        const s = line.trim();
        if (!s) continue;
        let ev;
        try {
          ev = JSON.parse(s);
        } catch {
          continue;
        }
        const m = ev && ev.message;
        if (!m || typeof m !== "object") continue;
        const u = m.usage;
        if (!u || typeof u !== "object") continue;
        yield {
          id: m.id || null,
          uuid: ev.uuid || null,
          sid: ev.sessionId || null,
          ts: ev.timestamp || ev.ts || null,
          input: Number(u.input_tokens) || 0,
          output: Number(u.output_tokens) || 0,
          cacheCreate: Number(u.cache_creation_input_tokens) || 0,
          cacheRead: Number(u.cache_read_input_tokens) || 0,
          done: m.stop_reason != null,
          file: rel,
        };
      }
    }
  },
  /**
   * prompts(root) — one { uuid, sid, ts } per real user prompt (see typedPrompt).
   * Deduped by record uuid across files (resumed/forked sessions copy earlier
   * records into new transcripts). Subagent transcripts are skipped. Reads
   * counts only — never message text leaves this function. Unreadable files are
   * counted in stats.unreadable (optional). It re-reads the transcripts rather than
   * sharing messages()'s pass: messages() is the cross-adapter contract and
   * changing what it yields would touch every adapter.
   */
  async *prompts(root, stats) {
    const seen = new Set();
    for await (const path of _walkJsonl(root, { n: 0, onError: stats?.onError })) {
      let text;
      try {
        text = await readFile(path, "utf8");
      } catch (e) {
        stats?.onError?.(path, e);
        if (stats) stats.unreadable = (stats.unreadable || 0) + 1; // counted, surfaced by tokenpull()
        continue;
      }
      const rel = path.startsWith(root) ? path.slice(root.length + 1) : path;
      if (EXCLUDE_TOOLING.test(rel)) continue;
      if (/(^|[/\\])subagents[/\\]/.test(rel)) continue; // subagent transcripts are not prompts
      if (isRateLimitProbe(text)) continue;
      for (const line of text.split("\n")) {
        const s = line.trim();
        if (!s || !s.includes('"user"')) continue;
        let ev;
        try {
          ev = JSON.parse(s);
        } catch {
          continue;
        }
        if (!typedPrompt(ev)) continue;
        if (ev.uuid) {
          if (seen.has(ev.uuid)) continue;
          seen.add(ev.uuid);
        }
        yield {
          uuid: ev.uuid || null,
          sid: ev.sessionId || null,
          ts: ev.timestamp || ev.ts || null,
        };
      }
    }
  },
};

const tokensIn = (m) => m.input + m.output + m.cacheCreate + m.cacheRead;

/** Which of two copies of one billed Claude message to keep. Real numbers beat an all-zero copy
 *  and a finished reply beats a partial one. Then, within a file, the later record is the final
 *  snapshot; across files (resumed, forked or copied transcripts, or the same session in two
 *  accounts) order means nothing, so the numbers decide (output first), and between equal
 *  copies the earlier timestamp. The total never depends on file or account order. */
function betterCopy(a, b) {
  if (!tokensIn(a) !== !tokensIn(b)) return tokensIn(a) ? a : b;
  if (!!a.done !== !!b.done) return a.done ? a : b;
  if (a.src === b.src) return b;
  for (const k of ["output", "input", "cacheCreate", "cacheRead"])
    if (a[k] !== b[k]) return a[k] > b[k] ? a : b;
  return (Date.parse(b.ts) || Infinity) < (Date.parse(a.ts) || Infinity) ? b : a;
}

/** Identity of a Claude record that has no message id; null when nothing identifies it. */
const copyKey = (m) =>
  m.uuid ? `uuid|${m.uuid}` : m.sid && m.ts ? `rec|${m.sid}|${m.ts}|${m.input}|${m.output}|${m.cacheCreate}|${m.cacheRead}` : null;

/**
 * readMessages(adapter, roots) → { msgs, files, stats }. One record per billed message.
 *
 * Dedup by message ID for adapters whose logs can copy one API message into forked
 * sessions; otherwise use (session_id, message_id) to preserve the adapter's native
 * session semantics, keeping the final snapshot. A Claude record without a message id is
 * recognised by its record uuid, else by session, time and numbers, so a copied transcript
 * is still counted once; for other adapters no-id records each get a unique key.
 * Each kept message carries `accounts`: the indexes of every root it was found in.
 */
export async function readMessages(adapter, roots, { onError } = {}) {
  const seen = new Map();
  const files = new Set();
  const stats = { probeFiles: 0, onError };
  let noId = 0;
  for (const [i, r] of roots.entries()) {
    for await (const raw of adapter.messages(r, stats)) {
      const msg = { ...raw, src: `${i}|${raw.file ?? ""}`, accounts: [i] };
      if (msg.file) files.add(msg.src);
      const global = adapter.globalMessageIdDedup;
      const key = global
        ? msg.id || copyKey(msg) || `__noid_${noId++}`
        : msg.sid && msg.id
          ? `${msg.sid}|${msg.id}`
          : msg.id || `__noid_${noId++}`;
      const old = seen.get(key);
      if (!old || !global) {
        seen.set(key, msg);
        continue;
      }
      const best = betterCopy(old, msg);
      best.accounts = [...new Set([...old.accounts, i])];
      seen.set(key, best);
    }
  }
  return { msgs: [...seen.values()], files, stats };
}

/** One record per real user prompt across every root (the same prompt copied into another account counts once). */
export async function readPrompts(adapter, roots, stats) {
  const byKey = new Map();
  let n = 0;
  for (const [i, r] of roots.entries())
    for await (const p of adapter.prompts(r, stats)) {
      const key = p.uuid || (p.sid && p.ts ? `${p.sid}|${p.ts}` : `__noid_${n++}`);
      const old = byKey.get(key);
      if (!old) byKey.set(key, { ...p, accounts: [i] });
      else if (!old.accounts.includes(i)) old.accounts.push(i);
    }
  return [...byKey.values()];
}

const sumPillars = (list) =>
  list.reduce(
    (a, m) => ({
      input: a.input + m.input,
      output: a.output + m.output,
      cacheCreate: a.cacheCreate + m.cacheCreate,
      cacheRead: a.cacheRead + m.cacheRead,
    }),
    { input: 0, output: 0, cacheCreate: 0, cacheRead: 0 },
  );

/** Split a window by account. A message found in more than one account is listed as "shared":
 *  the logs do not say which account paid for it, so it is not assigned. Local display only. */
function byAccount(labels, msgs, prompts) {
  const pick = (list, i) => list.filter((x) => x.accounts.length === 1 && x.accounts[0] === i);
  const row = (label, m, p) => ({ label, messages: m.length, turns: p.length, pillars: sumPillars(m) });
  const rows = labels.map((label, i) => row(label, pick(msgs, i), pick(prompts, i)));
  const sm = msgs.filter((x) => x.accounts.length > 1);
  const sp = prompts.filter((x) => x.accounts.length > 1);
  if (sm.length || sp.length) rows.push(row("shared", sm, sp));
  return rows;
}

/**
 * Pull local usage and slice it into the four windows of raw pillars.
 * Deterministic given (adapter output, now). Inject `now`/`root`/`adapter` for tests.
 * `root` may be a list of folders. Without one, Claude reads every configured account.
 * Returns { platform, root, generatedAt, files, totalMessages, windows:[{window,pillars,messages}] };
 * with two or more accounts also `accounts` (labels) and a per-window `accounts` split.
 */
export async function tokenpull({ adapter = claudeAdapter, root, now } = {}) {
  const sources = adapter.rootsFor
    ? adapter.rootsFor(root)
    : [{ label: "default", root: root || adapter.defaultRoot() }];
  const roots = sources.map((s) => s.root);
  const labels = sources.map((s) => s.label);
  const several = roots.length > 1;
  const nowMs =
    now == null ? Date.now() : typeof now === "number" ? now : Date.parse(now);

  const onError = sources.some((x) => x.strict) ? failUnreadable : undefined;
  const { msgs, files, stats } = await readMessages(adapter, roots, { onError });

  // Real turns + sessions (owner 2026-12-01: turn = A+B = one user prompt + the reply).
  // Only adapters that expose prompts() carry them; others keep the message-count proxy.
  const hasPrompts = typeof adapter.prompts === "function";
  const promptStats = { unreadable: 0, onError };
  const prompts = hasPrompts ? await readPrompts(adapter, roots, promptStats) : [];

  const windows = WINDOWS.map((w) => {
    const cutoff = w.days === Infinity ? -Infinity : nowMs - w.days * DAY_MS;
    // NULL-TIMESTAMP WINDOW ASYMMETRY: the `all` window returns true unconditionally,
    // so records whose adapter cannot supply a timestamp (ts: null or unparseable)
    // appear in all-time but disappear from 7d/30d/90d. This is intentional — we do
    // not fabricate timestamps. Session-granularity adapters (goose/droid/hermes)
    // typically have created_at/updated_at, but if those columns are absent the row
    // is all-time-only. A file-mtime fallback was considered but rejected: mtime
    // reflects the log file, not the session, and would misattribute old sessions
    // to recent file-touch times.
    const inWin = msgs.filter((m) => {
      if (w.days === Infinity) return true;
      const t = m.ts ? Date.parse(m.ts) : NaN;
      return Number.isFinite(t) && t >= cutoff && t <= nowMs;
    });
    const win = { window: w.key, pillars: sumPillars(inWin), messages: inWin.length };
    let inP = [];
    if (hasPrompts) {
      inP = prompts.filter((p) => {
        if (w.days === Infinity) return true;
        const t = p.ts ? Date.parse(p.ts) : NaN;
        return Number.isFinite(t) && t >= cutoff && t <= nowMs;
      });
      win.turns = inP.length;
      win.sessions = new Set(inP.map((p) => p.sid).filter(Boolean)).size;
    }
    if (several) win.accounts = byAccount(labels, inWin, inP);
    // For the integrity population check. Not enumerable: ids are never printed, returned or sent.
    if (adapter.globalMessageIdDedup)
      Object.defineProperties(win, {
        messageIds: { value: new Set(inWin.filter((m) => m.id && tokensIn(m)).map((m) => m.id)) },
        readFrom: { value: roots },
        // Folders with at least one message found nowhere else.
        usedFrom: { value: roots.filter((_, i) => inWin.some((m) => m.id && tokensIn(m) && m.accounts.length === 1 && m.accounts[0] === i)) },
      });
    return win;
  });

  // Auto-detect background tooling we excluded → report it (the MCP "asks" by telling).
  const excludedTooling = [];
  for (const r of roots) {
    try {
      for (const d of await readdir(r, { withFileTypes: true }))
        if (d.isDirectory() && EXCLUDE_TOOLING.test(d.name)) excludedTooling.push(d.name);
    } catch {
      /* ignore */
    }
  }
  if (stats.probeFiles) excludedTooling.push(`rate-limit probes (${stats.probeFiles} sessions)`);

  return {
    platform: adapter.platform,
    root: roots[0],
    ...(several ? { roots, accounts: labels } : {}),
    generatedAt: new Date(nowMs).toISOString(),
    files: files.size,
    totalMessages: msgs.length,
    ...(hasPrompts ? { promptFilesUnreadable: promptStats.unreadable } : {}),
    excludedTooling,
    windows,
  };
}

// ── Codex .zst support ─────────────────────────────────────────────────────
// Codex compresses older rollouts to `rollout-*.jsonl.zst`. Node has no zstd in
// its stable API for the engines we support (>=20), so we shell out to the
// `zstd` binary (execFile, args array, no shell). If it is missing, .zst files
// are skipped and the result carries a note so the undercount is visible.
const ZSTD_TIMEOUT_MS = 120_000;
const ZSTD_MAX_BYTES = 1024 * 1024 * 1024;

/** Decompress a .zst file to a UTF-8 string. Returns { text } or { error }
 *  where error is "missing" (zstd not installed) or "failed". */
export function readZstText(path, { bin = process.env.SIGRANK_ZSTD_BIN || "zstd" } = {}) {
  return new Promise((resolve) => {
    execFile(
      bin,
      ["-dcq", "--", path],
      { encoding: "utf8", timeout: ZSTD_TIMEOUT_MS, maxBuffer: ZSTD_MAX_BYTES },
      (err, stdout) => {
        if (err) return resolve({ error: err.code === "ENOENT" ? "missing" : "failed" });
        resolve({ text: stdout });
      },
    );
  });
}

/** Rollout identity: basename without .jsonl / .jsonl.zst. A rollout present
 *  both plain and compressed is counted once (plain wins). */
export const rolloutStem = (path) =>
  path.replace(/^.*[\\/]/, "").replace(/\.jsonl(\.zst)?$/, "");

async function* _walkRollouts(dir) {
  const paths = [];
  for await (const p of walkFiles(
    dir,
    (n) => n.endsWith(".jsonl") || n.endsWith(".jsonl.zst"),
    { n: 0 },
    MAX_JSONL_FILES,
  ))
    paths.push(p);
  paths.sort((a, b) => (a < b ? -1 : 1));
  for (const p of paths) yield p;
}

// ── Codex ──────────────────────────────────────────────────────────────────
// Logs at ~/.codex/sessions/**/rollout-*.jsonl (+ archived_sessions). Token usage is
// on `payload.type=='token_count'` lines; `payload.info.last_token_usage` is the
// per-turn delta. Codex `input_tokens` is INCLUSIVE of cached, so the combined input to
// split = input_tokens − cached_input_tokens (= ccusage's inputTokens, verified ~1%).
// The input/cacheCreate split is WINDOW-level (estInput = output × io_ratio), so Codex
// has its own pull (tokenpullCodex) instead of the per-message claude pipeline.
export const codexAdapter = {
  platform: "codex",
  defaultRoot: () => join(homedir(), ".codex"),
  async *records(root, ctx = {}) {
    const notes = ctx.notes || [];
    const seen = new Set(); // rollout stems already read (plain .jsonl is read first)
    const zstFiles = [];
    for (const sub of ["sessions", "archived_sessions"]) {
      for await (const path of _walkRollouts(join(root, sub))) {
        if (path.endsWith(".zst")) {
          zstFiles.push(path);
          continue;
        }
        const stem = rolloutStem(path);
        if (seen.has(stem)) continue; // same rollout already read (first one wins)
        seen.add(stem);
        let text;
        try {
          text = await readFile(path, "utf8");
        } catch {
          continue;
        }
        yield* codexRecords(text, path, root);
      }
    }
    let zstMissing = false;
    let zstSkipped = 0; // .zst files actually not read (no plain copy, zstd missing)
    let zstFailed = 0;
    for (const path of zstFiles) {
      const stem = rolloutStem(path);
      if (seen.has(stem)) continue; // plain copy already counted
      if (zstMissing) {
        zstSkipped++;
        continue;
      }
      const r = await readZstText(path);
      if (r.error === "missing") {
        zstMissing = true;
        zstSkipped++;
        continue;
      }
      if (r.error) {
        zstFailed++;
        continue;
      }
      seen.add(stem);
      yield* codexRecords(r.text, path, root);
    }
    if (zstMissing)
      notes.push(
        `${zstSkipped} compressed Codex log(s) (.jsonl.zst) were skipped because the zstd binary is not installed; Codex totals are undercounted. Install zstd (e.g. brew install zstd) and re-run.`,
      );
    if (zstFailed)
      notes.push(`${zstFailed} compressed Codex log(s) could not be decompressed and were skipped.`);
  },
};

function* codexRecords(text, path, root) {
  const rel = path.startsWith(root) ? path.slice(root.length + 1) : path;
  // Apply the same background-tooling exclusion as the Claude adapter — skips
  // memory plugins / observers running under the Codex account.
  if (EXCLUDE_TOOLING.test(rel)) return;
  for (const line of text.split("\n")) {
    if (!line.includes('"token_count"')) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    const p = ev && ev.payload;
    if (!p || p.type !== "token_count") continue;
    const u = (p.info || {}).last_token_usage || {};
    const inputIncl = Number(u.input_tokens) || 0;
    const cached = Number(u.cached_input_tokens) || 0;
    yield {
      ts: ev.timestamp || null,
      output:
        (Number(u.output_tokens) || 0) + (Number(u.reasoning_output_tokens) || 0),
      cacheRead: cached,
      uncached: Math.max(0, inputIncl - cached), // (true input + cache-write), split window-level
      file: rel,
    };
  }
}

/**
 * Pull local Codex usage → the 4 windows of CANONICAL pillars (always estimated).
 * Window-level conversion: input = floor(output × ioRatio) (Beta = operator's Claude
 * input/output ratio; Alpha = 2.0 default), cacheCreate = max(0, uncached − input).
 * Inject ioRatio/root/now/adapter for tests.
 */
export async function tokenpullCodex({
  adapter = codexAdapter,
  root,
  now,
  ioRatio = 2.0,
} = {}) {
  const r = root || adapter.defaultRoot();
  const nowMs =
    now == null ? Date.now() : typeof now === "number" ? now : Date.parse(now);
  const recs = [];
  const files = new Set();
  const notes = [];
  for await (const m of adapter.records(r, { notes })) {
    recs.push(m);
    if (m.file) files.add(m.file);
  }

  const windows = WINDOWS.map((w) => {
    const cutoff = w.days === Infinity ? -Infinity : nowMs - w.days * DAY_MS;
    // NULL-TIMESTAMP WINDOW ASYMMETRY: see tokenpull() above — same behavior.
    // Records without a parseable ts appear in `all` only, not in 7d/30d/90d.
    const inWin = recs.filter((m) => {
      if (w.days === Infinity) return true;
      const t = m.ts ? Date.parse(m.ts) : NaN;
      return Number.isFinite(t) && t >= cutoff && t <= nowMs;
    });
    const sum = inWin.reduce(
      (a, m) => ({
        output: a.output + m.output,
        cacheRead: a.cacheRead + m.cacheRead,
        uncached: a.uncached + m.uncached,
      }),
      { output: 0, cacheRead: 0, uncached: 0 },
    );
    const input = Math.floor(sum.output * ioRatio); // estimated true input
    const cacheCreate = Math.max(0, sum.uncached - input); // split cache-write out of the combined input
    return {
      window: w.key,
      messages: inWin.length,
      pillars: {
        input,
        output: sum.output,
        cacheCreate,
        cacheRead: sum.cacheRead,
      },
    };
  });

  return {
    platform: adapter.platform || "codex",
    root: r,
    generatedAt: new Date(nowMs).toISOString(),
    files: files.size,
    totalMessages: recs.length,
    estimated: true,
    ioRatio,
    ...(notes.length ? { notes } : {}),
    windows,
  };
}

/**
 * Unified pull for ANY platform by name. Routes to the right adapter:
 *   - 'claude' → tokenpull()
 *   - 'codex'  → tokenpullCodex()  (requires ioRatio via opts; auto-derives from Claude if available)
 *   - other    → tokenpull() with the adapter from ADAPTERS registry
 *
 * Returns the same shape as tokenpull() with an added `estimated` flag when the
 * adapter cannot provide full cacheCreate data, and a `dataGap` string when the
 * source's log format doesn't expose token counts at all.
 */
export async function tokenpullAny(platform, opts = {}) {
  if (!platform || platform === "claude")
    return tokenpull({ adapter: claudeAdapter, ...opts });
  // Codex + Devin: both combine input + cache write in input_tokens, so both go
  // through tokenpullCodex() which splits via ioRatio (Beta from Claude, Alpha 2.0).
  if (platform === "codex" || platform === "devin") {
    let ioRatio = opts.ioRatio || 2.0;
    if (!opts.ioRatio) {
      try {
        const c = await tokenpull({
          adapter: claudeAdapter,
          root: opts.root,
          now: opts.now,
        });
        const all = c.windows.find((w) => w.window === "all");
        if (all && all.pillars.output > 0)
          ioRatio = all.pillars.input / all.pillars.output;
      } catch (e) {
        // A configured account that cannot be read must not quietly change the estimate.
        if (e?.code === "SIGRANK_READ_FAILED") throw e;
        /* no Claude data → Alpha 2.0 */
      }
    }
    const adapter = platform === "codex" ? codexAdapter : ADAPTERS.devin;
    return tokenpullCodex({ adapter, ioRatio, ...opts });
  }
  const adapter = ADAPTERS[platform];
  if (!adapter)
    throw new Error(
      `Unknown platform "${platform}". Valid platforms: claude, codex, ${Object.keys(ADAPTERS).join(", ")}`,
    );
  const result = await tokenpull({ adapter, ...opts });
  // Surface adapter-level flags
  if (adapter.estimated) result.estimated = true;
  if (adapter.dataGap) result.dataGap = adapter.dataGap;
  if (adapter.setupNote) result.setupNote = adapter.setupNote;
  return result;
}

// ── Fresh verifier pull (#9 / C1) ─────────────────────────────────────────────
// The owner-requested FRESH pull of the three external verifier sources. Unlike the
// stale snapshot readers (a 3-day-old token-dashboard.db, a static tokscale_report.json),
// these RUN the source tool on every call so the numbers are live. Token-only: each tool
// reports usage counts, never transcript content. Every external call is wrapped so a
// missing binary / parse error / timeout returns null and NEVER throws — a verifier the
// machine doesn't have simply doesn't appear.
//
// Returns { ccusage, tokscale, tokendash } where each value is either null or an object
// keyed by window: { '7d':{...}, '30d':{...}, '90d':{...}, all:{...} } (windows that can't
// be derived from a source are omitted; 'all' is present whenever the source has data).

// ccusage: run `ccusage <platform> daily --json` and bucket the daily rows into the four
// windows by date. Logic copied from tools.mjs `_ccusagePillars` (do NOT import private fns).
//
// ASYNC FIX (2026-06-27): was execSync (blocked the entire event loop for up to 15s,
// freezing the TUI locked frame + key handling). Now uses execFile (async) so the
// event loop keeps running — the TUI stays responsive while the external command runs.
async function _freshCcusage(platform = "claude") {
  try {
    const raw = await execFileAsync(
      "ccusage",
      ccusageArgs([platform, "daily", "--json"]),
      15000,
      claudeVerifierEnv(platform),
    );
    const rows = JSON.parse(raw)?.daily ?? JSON.parse(raw);
    if (!Array.isArray(rows)) return null;
    const now = Date.now();
    const result = {};
    for (const [win, days] of Object.entries({
      "7d": 7,
      "30d": 30,
      "90d": 90,
    })) {
      const since = new Date(now - days * DAY_MS);
      let i = 0,
        o = 0,
        cw = 0,
        cr = 0;
      for (const r of rows) {
        if (new Date(r.date ?? r.day ?? "1970") >= since) {
          i += r.inputTokens ?? r.input_tokens ?? 0;
          o += r.outputTokens ?? r.output_tokens ?? 0;
          cw += r.cacheCreationTokens ?? r.cache_create_tokens ?? 0;
          cr += r.cacheReadTokens ?? r.cache_read_tokens ?? 0;
        }
      }
      result[win] = { input: i, output: o, cacheCreate: cw, cacheRead: cr };
    }
    let i = 0,
      o = 0,
      cw = 0,
      cr = 0;
    for (const r of rows) {
      i += r.inputTokens ?? r.input_tokens ?? 0;
      o += r.outputTokens ?? r.output_tokens ?? 0;
      cw += r.cacheCreationTokens ?? r.cache_create_tokens ?? 0;
      cr += r.cacheReadTokens ?? r.cache_read_tokens ?? 0;
    }
    result["all"] = { input: i, output: o, cacheCreate: cw, cacheRead: cr };
    return result;
  } catch {
    return null;
  }
}

// tokendash: REFRESH ~/.claude/token-dashboard.db by running the dashboard's scan, then read
// the live db via sqlite3. Claude only (the db only holds Claude Code sessions). The scan is
// best-effort: if it fails (tool missing, slow), we still read whatever the db currently has.
//
// ASYNC FIX (2026-06-27): was execSync with a 90s timeout — that blocked the ENTIRE event
// loop for up to 90 seconds, freezing the TUI completely (no key handling, no frame repaint).
// Now uses execFile (async) so the TUI stays responsive during the scan.
async function _freshTokendash(platform = "claude") {
  if (notDefaultClaudeAccount()) return null; // the database holds one account only
  if (platform !== "claude") return null;
  const dbPath = join(homedir(), ".claude", "token-dashboard.db");
  // Read the token-dashboard DB directly with sqlite3 (no external python scan
  // needed — the DB is created by Nate's token-dashboard, github.com/nateherkai/token-dashboard).
  // all-time only; the db doesn't expose windowing here.
  if (!existsSync(dbPath)) return null;
  try {
    const raw = await execFileAsync(
      "sqlite3",
      [
        dbPath,
        "SELECT SUM(input_tokens),SUM(output_tokens),SUM(cache_create_5m_tokens)+SUM(cache_create_1h_tokens),SUM(cache_read_tokens) FROM messages",
      ],
      5000,
    );
    const [i, o, cw, cr] = raw.trim().split("|").map(Number);
    if (![i, o, cw, cr].some((n) => Number.isFinite(n) && n > 0)) return null;
    return {
      all: {
        input: i || 0,
        output: o || 0,
        cacheCreate: cw || 0,
        cacheRead: cr || 0,
      },
    };
  } catch {
    return null;
  }
}

// tokscale: run `tokscale models --json` (bundled as npm dep — no bunx needed)
// and sum the per-(client,model) rows for the requested platform. The JSON shape
// (verified live) is:
//   { entries: [ { client, model, input, output, cacheRead, cacheWrite, ... }, ... ], ... }
// `client` maps directly to our platform name. Synthetic/unknown model rows are dropped (they
// carry no real usage). all-time only — tokscale's models view is not windowed. If no row
// matches the platform, return null gracefully.
//
// ASYNC FIX (2026-06-27): was execSync with a 60s timeout — blocked the event loop entirely.
// Now uses execFile (async) so the TUI stays responsive.
async function _freshTokscale(platform = "claude") {
  if (notDefaultClaudeAccount(platform)) return null; // reads one account only
  try {
    const raw = await execFileAsync(
      "tokscale",
      ["models", "--json"],
      TOKSCALE_SCAN_TIMEOUT_MS,
    );
    const data = JSON.parse(raw);
    const entries = Array.isArray(data?.entries)
      ? data.entries
      : Array.isArray(data)
        ? data
        : [];
    const rows = entries.filter((e) => {
      if (!e || e.model === "<synthetic>" || e.model === "unknown") return false;
      const mapped = Object.prototype.hasOwnProperty.call(
        TOKSCALE_CLIENT_MAP,
        e.client,
      )
        ? TOKSCALE_CLIENT_MAP[e.client]
        : e.client;
      if (mapped !== platform) return false;
      return (Number(e.input) || 0) > 0 || (Number(e.output) || 0) > 0;
    });
    if (!rows.length) return null;
    const acc = rows.reduce(
      (a, e) => ({
        input: a.input + (Number(e.input) || 0),
        output: a.output + (Number(e.output) || 0),
        cacheCreate: a.cacheCreate + (Number(e.cacheWrite) || 0),
        cacheRead: a.cacheRead + (Number(e.cacheRead) || 0),
      }),
      { input: 0, output: 0, cacheCreate: 0, cacheRead: 0 },
    );
    return { all: acc };
  } catch {
    return null;
  }
}

/**
 * Fresh-pull all three external verifier sources for a platform. Each is run live (no stale
 * snapshot) and returned as { window → {input,output,cacheCreate,cacheRead} } or null when the
 * source is unavailable / has no data for the platform. Never throws — a failing source is null.
 *
 *   - ccusage  : `ccusage <platform> daily --json`              → 7d/30d/90d/all
 *   - tokendash: refresh + read ~/.claude/token-dashboard.db    → all (claude only)
 *   - tokscale : `tokscale models --json` (bundled, pinned)     → all
 */
export async function freshVerifierPillars(platform = "claude") {
  const p = platform || "claude";
  // Each call is internally try/catch → null; await Promise.all of resolved values keeps the
  // helper async (per the contract) without any individual failure rejecting the batch.
  const [ccusage, tokendash, tokscale] = await Promise.all([
    Promise.resolve()
      .then(() => _freshCcusage(p))
      .catch(() => null),
    Promise.resolve()
      .then(() => _freshTokendash(p))
      .catch(() => null),
    Promise.resolve()
      .then(() => _freshTokscale(p))
      .catch(() => null),
  ]);
  return { ccusage, tokscale, tokendash };
}
