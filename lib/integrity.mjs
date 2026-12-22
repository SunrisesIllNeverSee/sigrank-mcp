// lib/integrity.mjs — Tokenpull Integrity wrapper for sigrank-mcp (check_integrity,
// submit_verified's optional integrity block, and the TUI status line).
//
// Vendored, not forked: ./vendor/tokenpull-integrity/ holds byte-identical copies of
//   source repo : _7_labs/tokenpull-integrity  (integrity/), commit 69360a7
//   integrity.mjs        sha256 13fbbc5111ceee707f300999c41af17e335993122cca77e7e7dfcae6608ba713
//   humanlike.mjs        sha256 fc86829f1d506d778d1c9a3b5a85da0061783afa95f8cda23a36cd38e5e954c6
//   model/human-v1.json  sha256 cb6492329bb5719e6b746bdf7e3b16795627ae863679a383e3bf6215a5006c0e
// (original filenames and layout kept: humanlike.mjs imports ./integrity.mjs and reads
// model/ next to itself). crossadapter.mjs and model/human-v1.lab.json (lab-only adversary
// results) are not vendored and must not ship. A test pins
// the sha256s. To upgrade, re-copy the files and update the pins here and in the test.
// The logic lives only in the vendored files. This module adds nothing to it: it iterates
// `report.checks` and never lists check names, so checks added later flow through.
//
// Local-only. Nothing here touches the network or writes outside the cache helpers below.

import { readFileSync, existsSync, writeFileSync, mkdirSync, unlinkSync, openSync, readSync, closeSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join, dirname, basename, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  listTranscripts,
  readTranscripts,
  otelFiles,
  readOtel,
  evaluate,
  toolHash,
  WINDOWS,
  T,
  TOOL,
  VERSION,
} from "./vendor/tokenpull-integrity/integrity.mjs";
import { walkFiles } from "../adapters/index.mjs";
import { claudeRootsFor, defaultClaudeRoot, failUnreadable, isRateLimitProbe, PROBE_HEAD } from "../adapters/claude-sources.mjs";
import { MIN_PROMPTS, scoreSessions } from "./vendor/tokenpull-integrity/humanlike.mjs";

export const VENDORED_SHA256 = {
  "integrity.mjs": "13fbbc5111ceee707f300999c41af17e335993122cca77e7e7dfcae6608ba713",
  "humanlike.mjs": "fc86829f1d506d778d1c9a3b5a85da0061783afa95f8cda23a36cd38e5e954c6",
  "model/human-v1.json": "cb6492329bb5719e6b746bdf7e3b16795627ae863679a383e3bf6215a5006c0e",
};
export const VENDORED_COMMIT = "69360a7";
export const INTEGRITY_WINDOWS = Object.keys(WINDOWS); // 7d, 30d, 90d, all
export { TOOL as INTEGRITY_TOOL, VERSION as INTEGRITY_VERSION };

/**
 * The board's snapshot schema is strict (unknown fields are rejected). sigrank-app #521
 * accepts the optional signed `integrity` block, so a real publish with integrity:true
 * is allowed. Set false to refuse client-side again (dry_run always shows the block).
 */
export const INTEGRITY_SERVER_ACCEPTS = true;

const here = dirname(fileURLToPath(import.meta.url));
const VENDOR_DIR = join(here, "vendor", "tokenpull-integrity");
const MODEL_FILE = join(VENDOR_DIR, "model", "human-v1.json");
// Same convention as the tool itself: first 16 hex of the sha256 of the file.
// The vendored toolHash(): sha256[:16] over integrity.mjs + humanlike.mjs + model/human-v1.json.
export const INTEGRITY_HASH = toolHash(VENDOR_DIR);

const SAMPLE_LIMIT = 5;
const MAX_LISTED = 1_000_000;

function defaultDataDir() {
  try {
    const c = JSON.parse(
      readFileSync(join(homedir(), ".config", "sigrank-otel", "config.json"), "utf8"),
    );
    if (c && typeof c.dataDir === "string" && c.dataDir) {
      return c.dataDir.replace(/^~(?=\/|$)/, homedir());
    }
  } catch {
    /* no collector config */
  }
  return join(homedir(), ".local", "share", "sigrank-otel");
}

/** Transcripts the usage reader skips by content (rate-limit probes) are left out here too. */
function isProbeFile(path) {
  try {
    const fd = openSync(path, "r");
    try {
      const head = Buffer.alloc(PROBE_HEAD);
      const n = readSync(fd, head, 0, PROBE_HEAD, 0);
      if (!head.toString("utf8", 0, n).includes('"agentSetting":"probe"')) return false;
    } finally {
      closeSync(fd);
    }
    return isRateLimitProbe(readFileSync(path, "utf8"));
  } catch {
    return false;
  }
}

/**
 * How much of what a window contains was also seen live by the local collector, per Claude
 * account. Older sessions, and an account whose telemetry started later, have transcripts
 * only: real usage, but not independently confirmed. `complete` follows the tool's own
 * limit for unverified requests. A request present in two accounts is listed as "shared".
 * Local output only (labels never leave the machine).
 */
function coverageFor({ tx, otel, roots, storedOnly, accountOf, labels, windowName, now }) {
  const days = WINDOWS[windowName];
  const since = days ? now - days * 864e5 : 0;
  const rows = new Map();
  const pillars = { input: 0, output: 0, cacheCreate: 0, cacheRead: 0 };
  const ids = new Set();
  const used = new Set();
  for (const [id, q] of tx.reqs) {
    if (!q.ms || q.ms < since || q.ms > now) continue;
    if (q.in + q.out + q.cr + q.cc) ids.add(q.mid);
    pillars.input += q.in;
    pillars.output += q.out;
    pillars.cacheCreate += q.cc;
    pillars.cacheRead += q.cr;
    const a = accountOf(q.f);
    if (a === accountOf(q.lastF) && q.in + q.out + q.cr + q.cc) used.add(roots[a]);
    const label = a === accountOf(q.lastF) ? labels[a] : "shared"; // files are sorted, so first and last file straddle accounts
    const r = rows.get(label) || rows.set(label, { requests: 0, live: 0, first: null, firstLive: null }).get(label);
    r.requests++;
    if (!r.first || q.ms < r.first) r.first = q.ms;
    if (otel?.rows.get(id)?.liveCopies) {
      r.live++;
      if (!r.firstLive || q.ms < r.firstLive) r.firstLive = q.ms;
    }
  }
  const day = (ms) => (ms ? new Date(ms).toISOString().slice(0, 10) : null);
  const share = (n, d) => (d ? +(n / d).toFixed(4) : null);
  const accounts = [...rows].map(([label, r]) => ({
    label,
    requests: r.requests,
    confirmed_live: r.live,
    share: share(r.live, r.requests),
    first_request: day(r.first),
    first_confirmed: day(r.firstLive),
  }));
  const requests = accounts.reduce((n, a) => n + a.requests, 0);
  const live = accounts.reduce((n, a) => n + a.confirmed_live, 0);
  const complete = requests > 0 && accounts.every((a) => 1 - (a.share ?? 0) <= T.unverifiedShare);
  const result = {
    complete,
    requests,
    confirmed_live: live,
    share: share(live, requests),
    recorded_without_transcript: storedOnly, // seen by the collector, no transcript left: not in the snapshot
    accounts,
    transcript_pillars: pillars,
    ...(complete || !requests
      ? {}
      : { note: `Incomplete history: ${Math.floor((100 * live) / requests)}% of these requests were also recorded live by the collector. The rest come from transcripts only and are not independently confirmed.` }),
  };
  Object.defineProperties(result, { messageIds: { value: ids }, readFrom: { value: roots }, usedFrom: { value: [...used] } }); // for populationMatch only, never output
  return result;
}

/** Share of messages or tokens that may differ: a reply still being written between the two reads. */
const POPULATION_TOL = 0.005;

/**
 * Do a snapshot window and an integrity run describe the same usage? Compares the actual
 * folders and message ids both read (one message, or 0.5%, may differ), then each pillar.
 * (For a reply still unfinished in the logs the pinned checker judges ratios on the collector's
 * finished figure; it is the same request, and the logs' own numbers are what is compared here.)
 * A window without ids (collector-backed pull) is compared by pillars only, within the 2%
 * that the publication rule already allows.
 */
export function populationMatch(win, coverage) {
  const differs = [];
  const sent = win?.messageIds;
  const checked = coverage.messageIds;
  const list = (r) => [...r].sort().join("\n");
  if (win?.readFrom && list(win.readFrom) !== list(coverage.readFrom)) differs.push("accounts");
  else if (win?.usedFrom && list(win.usedFrom) !== list(coverage.usedFrom)) differs.push("accounts"); // same folders, but one came up empty
  if (sent) {
    const missing = [...sent].filter((x) => !checked.has(x)).length;
    const extra = [...checked].filter((x) => !sent.has(x)).length;
    if (missing + extra > Math.max(1, POPULATION_TOL * Math.max(sent.size, checked.size))) differs.push("messages");
  }
  for (const [k, c] of Object.entries(coverage.transcript_pillars)) {
    const s = win?.pillars?.[k] || 0;
    if (Math.abs(s - c) > (sent ? POPULATION_TOL : 0.02) * Math.max(s, c)) differs.push(k);
  }
  return { match: differs.length === 0, differs };
}

/**
 * Run the checks. Reads transcripts + stored OTel rows once, evaluates each requested
 * window. opts: { windows?: string[], roots?: string[], dataDir?: string, now?: number }.
 * Without roots, every configured Claude account is read, exactly as the usage reader does.
 * Returns { tool, version, hash, coverage: { <window>: … }, reports: { <window>: report } } with the vendored
 * report objects untouched (the vendored evaluate() sets `hash` from toolHash()).
 */
export async function runIntegrity(opts = {}) {
  const windows = (opts.windows && opts.windows.length ? opts.windows : INTEGRITY_WINDOWS).filter(
    (w) => w in WINDOWS,
  );
  const sources = claudeRootsFor(opts.roots);
  const roots = sources.map((s) => s.root);
  const now = opts.now ?? Date.now();
  // The vendored tool skips what it cannot open; a configured account must not go missing here either.
  if (sources.some((s) => s.strict))
    for (const r of roots)
      for await (const p of walkFiles(r, () => false, { n: 0, onError: failUnreadable }, MAX_LISTED)) void p;
  const listed = listTranscripts(roots);
  const skip = new Set(listed.filter(([p]) => isProbeFile(p)).map(([p]) => p));
  const files = listed.filter(([p]) => !skip.has(p));
  const tx = await readTranscripts(files, { now });
  const op = otelFiles(opts.dataDir || defaultDataDir());
  const otel = op.length ? await readOtel(op) : null;
  // The collector also records the background tooling the snapshot leaves out. Those sessions
  // are not part of what is being checked, so their stored rows go too (a transcript's file
  // name is its session id).
  const lost = [];
  if (otel) {
    const counted = new Set(files.map(([p]) => p));
    const left = new Set();
    for (const r of roots)
      for await (const p of walkFiles(r, (n) => n.endsWith(".jsonl"), { n: 0 }, MAX_LISTED))
        if (!counted.has(p)) left.add(basename(p, ".jsonl"));
    // Requests the collector saw but no transcript shows (a deleted log) are not in the snapshot
    // either: count them for the coverage note, and check only what the snapshot contains.
    for (const [id, o] of otel.rows)
      if (!tx.reqs.has(id)) {
        otel.rows.delete(id);
        if (!left.has(o.sid) && o.src !== "harness") lost.push(o.ms);
      }
  }
  // Check 3 (human likelihood), mirroring integrity.mjs main(): session scores carry the
  // transcript ordinal; the path is dropped.
  let human = null;
  if (existsSync(MODEL_FILE)) {
    const model = JSON.parse(readFileSync(MODEL_FILE, "utf8"));
    const ord = new Map(files.map(([p], i) => [p, i]));
    const sessions = (await scoreSessions(roots, model)).filter((x) => !skip.has(x.path)).map((x) => ({ ...x, ordinal: ord.get(x.path) ?? null, path: undefined, name: basename(x.path) }));
    human = { model, minPrompts: MIN_PROMPTS, sessions };
  }
  const accountOf = (f) => sources.findIndex((s) => files[f]?.[0].startsWith(s.root.replace(/[/\\]+$/, "") + sep));
  // The same session copied into another account is one session: score its longest copy.
  if (human) {
    const longest = new Map();
    for (const x of human.sessions) if (!(longest.get(x.name)?.prompts >= x.prompts)) longest.set(x.name, x);
    human.sessions = [...longest.values()].map(({ name, ...x }) => x);
  }
  const reports = {};
  const coverage = {};
  for (const w of windows) {
    const rep = evaluate({ tx, otel, windowName: w, now, human });
    reports[w] = rep;
    coverage[w] = coverageFor({ tx, otel, roots, storedOnly: lost.filter((ms) => ms <= now && (!WINDOWS[w] || ms >= now - WINDOWS[w] * 864e5)).length, accountOf, labels: sources.map((s) => s.label), windowName: w, now });
  }
  return { tool: TOOL, version: VERSION, hash: INTEGRITY_HASH, reports, coverage };
}

/** Total flags across every check in a report (checks without a flag count add 0). */
export function flagCount(report) {
  let n = 0;
  for (const c of Object.values(report?.checks || {})) {
    if (c && Number.isFinite(c.flags)) n += c.flags;
  }
  return n;
}

/** One-line overall summary for a window. */
export function overallLine(report) {
  const checks = Object.entries(report?.checks || {});
  const ran = checks.filter(([, c]) => c && Number.isFinite(c.flags));
  const skipped = checks.length - ran.length;
  const n = flagCount(report);
  return (
    `${report.window}: ${n} flag${n === 1 ? "" : "s"} across ${ran.length} check${ran.length === 1 ? "" : "s"}` +
    (skipped ? ` (${skipped} not run)` : "") +
    ` · ${report.tool} v${report.version} (${report.hash}) · a flag means worth a look, not cheating · local only, nothing sent`
  );
}

/** Per-check view for check_integrity: flags, score, codes, a few samples (ordinal + line). */
export function checkView(check) {
  const c = check || {};
  if (!Number.isFinite(c.flags)) {
    return { status: c.status || "not_run", ...(c.reason ? { reason: c.reason } : {}) };
  }
  return {
    flags: c.flags,
    score: c.score ?? null,
    codes: { ...(c.codes || {}) },
    // e.g. human_likelihood: "calibrated on one operator ..." so a flag is not read as an accusation
    ...(typeof c.calibration?.note === "string" ? { note: c.calibration.note } : {}),
    sample: (c.sample || []).slice(0, SAMPLE_LIMIT).map((s) => ({
      code: s.code,
      file: s.file, // ordinal in the sorted transcript list, not a path
      line: s.line,
    })),
  };
}

/** check_integrity result for one window. */
export function windowView(report, coverage) {
  const checks = {};
  for (const [name, c] of Object.entries(report.checks || {})) checks[name] = checkView(c);
  return {
    window: report.window,
    from: report.from,
    to: report.to,
    population: report.population,
    flags: flagCount(report),
    checks,
    ...(coverage ? { live_coverage: coverage } : {}),
    overall: overallLine(report) + (coverage?.note ? ` · ${coverage.note}` : ""),
  };
}

/**
 * The block added to a signed snapshot when integrity is on. Scores and counts only:
 * no samples, file ordinals, line numbers, text, paths or session ids. Check names and
 * code names are the vendored tool's own fixed vocabulary; a check that did not run
 * carries flags: null.
 */
export function integrityBlock(report) {
  const checks = {};
  for (const [name, c] of Object.entries(report.checks || {})) {
    const ran = c && Number.isFinite(c.flags);
    const codes = {};
    if (ran) {
      for (const [k, v] of Object.entries(c.codes || {})) {
        if (Number.isFinite(v)) codes[k] = v;
      }
    }
    checks[name] = {
      flags: ran ? c.flags : null,
      score: ran && Number.isFinite(c.score) ? c.score : null,
      codes,
    };
  }
  return {
    tool: report.tool,
    version: report.version,
    hash: report.hash,
    window: report.window,
    checks,
    flagCount: flagCount(report),
  };
}

// ── TUI cache: last result per window, written by a background worker ───────────
export const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
export const integrityCachePath = (dir = process.env.SIGRANK_INTEGRITY_DIR || join(homedir(), ".sigrank-mcp")) =>
  join(dir, "integrity-last.json");

/** Compact cache shape: counts only. */
export function cacheEntry(report, coverage) {
  // checks: name -> flag count, or null when that check did not run (generic: no name list).
  const checks = {};
  for (const [name, c] of Object.entries(report.checks || {})) checks[name] = c && Number.isFinite(c.flags) ? c.flags : null;
  return { flags: flagCount(report), version: report.version, hash: report.hash, checks, ...(coverage?.requests ? { live: { complete: coverage.complete, share: coverage.share } } : {}) };
}

/** Fingerprint of the folders a cached result covers; a changed account list makes the cache stale. */
export function sourcesKey(roots) {
  try {
    return createHash("sha256").update(claudeRootsFor(roots).map((s) => s.root).join("\n")).digest("hex").slice(0, 16);
  } catch {
    return "unreadable";
  }
}

/** Caches written before several accounts were supported carry no key: they cover the default folder. */
const cacheCoversSources = (cache) =>
  cache.sources ? cache.sources === sourcesKey() : sourcesKey() === sourcesKey(defaultClaudeRoot());

/** Read the cache synchronously. Returns { at, windows: { <w>: {flags,version,hash} } } or null. */
export function readIntegrityCache(dir) {
  try {
    const c = JSON.parse(readFileSync(integrityCachePath(dir), "utf8"));
    // A result for another list of accounts is not a result for this one: show "not checked".
    if (c && typeof c.at === "number" && c.windows && typeof c.windows === "object" && cacheCoversSources(c)) return c;
  } catch {
    /* none yet */
  }
  return null;
}

const livePct = (share) => `${Math.floor(100 * (share || 0))}%`;

/** One status line for a window; "not checked" until a cached result exists. */
export function statusLine(cache, window) {
  const e = cache?.windows?.[window];
  if (!e || !Number.isFinite(e.flags)) return `integrity: not checked · ${window}`;
  return `integrity: ${e.flags} flag${e.flags === 1 ? "" : "s"} · checked ${window} · v${e.version}${e.live && !e.live.complete ? ` · incomplete history, ${livePct(e.live.share)} confirmed live` : ""}`;
}

// ── Single-worker lock: integrity-worker.lock = { pid, at }. A lock is live while its pid
// runs and it is younger than LOCK_MAX_AGE_MS; otherwise it is stale and is taken over.
export const LOCK_MAX_AGE_MS = 15 * 60 * 1000;
export const integrityLockPath = (dir) => join(dir || process.env.SIGRANK_INTEGRITY_DIR || join(homedir(), ".sigrank-mcp"), "integrity-worker.lock");
const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};
/** True when another worker holds a live lock. */
export function integrityLockHeld(dir, { now = Date.now(), alive = pidAlive } = {}) {
  try {
    const l = JSON.parse(readFileSync(integrityLockPath(dir), "utf8"));
    return Number.isInteger(l.pid) && now - l.at < LOCK_MAX_AGE_MS && alive(l.pid);
  } catch {
    return false;
  }
}
/** Take the lock; false if a live one exists. Atomic create. A stale lock is removed only
 * if its content is still what we read (two takeovers cannot both succeed: whoever loses the
 * re-check, or the following exclusive create, backs off). */
export function acquireIntegrityLock(dir, { now = Date.now(), pid = process.pid, alive = pidAlive } = {}) {
  const file = integrityLockPath(dir);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  for (let i = 0; i < 3; i++) {
    try {
      writeFileSync(file, JSON.stringify({ pid, at: now }), { flag: "wx", mode: 0o600 });
      return true;
    } catch (e) {
      if (e.code !== "EEXIST") return false;
      let seen;
      try { seen = readFileSync(file, "utf8"); } catch { continue; } // vanished: retry the create
      if (integrityLockHeld(dir, { now, alive })) return false;
      try {
        if (readFileSync(file, "utf8") === seen) unlinkSync(file); // still the stale one we judged
      } catch { /* someone else took it over */ }
    }
  }
  return false;
}
export function releaseIntegrityLock(dir, pid = process.pid) {
  try {
    const l = JSON.parse(readFileSync(integrityLockPath(dir), "utf8"));
    if (l.pid === pid) unlinkSync(integrityLockPath(dir));
  } catch { /* gone */ }
}

// ── Attempt marker: integrity-attempt.json = { at, ok }. A failed or unfinished attempt blocks
// respawning for RETRY_MS, so a broken worker cannot be restarted on every TUI launch.
export const RETRY_MS = 30 * 60 * 1000;
export const integrityAttemptPath = (dir) => join(dir || process.env.SIGRANK_INTEGRITY_DIR || join(homedir(), ".sigrank-mcp"), "integrity-attempt.json");
export function writeIntegrityAttempt(dir, ok, now = Date.now()) {
  try {
    const f = integrityAttemptPath(dir);
    mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
    writeFileSync(f, JSON.stringify({ at: now, ok }), { mode: 0o600 });
  } catch { /* best effort */ }
}
export function readIntegrityAttempt(dir) {
  try {
    const a = JSON.parse(readFileSync(integrityAttemptPath(dir), "utf8"));
    return a && typeof a.at === "number" ? a : null;
  } catch { return null; }
}
/** Minutes until a retry is allowed after a failed/unfinished attempt, else 0. */
export function retryInMinutes(dir, now = Date.now()) {
  const a = readIntegrityAttempt(dir);
  if (!a || a.ok === true) return 0;
  const left = RETRY_MS - (now - a.at);
  return left > 0 ? Math.ceil(left / 60000) : 0;
}

const truthy = (v) => v != null && v !== "" && v !== "0" && v !== "false";

/** Opt out of the TUI's background check: SIGRANK_NO_INTEGRITY=1 (also set in CI). */
export function integrityBackgroundDisabled(env = process.env) {
  return truthy(env.SIGRANK_NO_INTEGRITY) || truthy(env.CI);
}

/**
 * Refresh the cache in a separate process when it is missing or older than CACHE_TTL_MS.
 * Never blocks and never throws: returns null when nothing was started, else the child
 * (unref'd, stdio ignored). onDone fires when the worker exits, so the caller can re-read
 * the cache and redraw. opts: { dir, env, now, spawnFn }.
 */
export function refreshIntegrityInBackground(onDone, opts = {}) {
  try {
    if (integrityBackgroundDisabled(opts.env)) return null;
    const cache = readIntegrityCache(opts.dir);
    const now = opts.now ?? Date.now();
    if (cache && now - cache.at < CACHE_TTL_MS) return null;
    if (retryInMinutes(opts.dir, now) > 0) return null; // backing off after a failed attempt
    if (integrityLockHeld(opts.dir, { now, ...(opts.alive ? { alive: opts.alive } : {}) })) return null; // one worker at a time
    writeIntegrityAttempt(opts.dir, null, now); // unfinished until the worker reports ok
    const child = (opts.spawnFn || spawn)(
      process.execPath,
      [join(here, "integrity-worker.mjs")],
      { stdio: "ignore", detached: true, windowsHide: true, env: { ...process.env, ...(opts.dir ? { SIGRANK_INTEGRITY_DIR: opts.dir } : {}) } },
    );
    child.on?.("exit", () => {
      try {
        onDone?.();
      } catch {
        /* ignore */
      }
    });
    child.on?.("error", () => {});
    child.unref?.();
    return child;
  } catch {
    return null;
  }
}

// ── TUI block: checks × windows matrix (same design as the site's matrix) ──────────
// ✓ clean (green) · N flags (amber, never red: a flag is "worth a look") · – not run (dim).
const SHORT = {
  record_integrity: "records",
  source_agreement: "sources",
  cache_pumping: "cache",
  human_likelihood: "human",
  double_counting: "double",
  cross_adapter: "adapters",
};
/** Short row label; an unknown check falls back to its key, shortened. */
export const checkLabel = (name) => SHORT[name] || String(name).replace(/_/g, " ").slice(0, 8);

export function ageLabel(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "just now";
  const m = Math.floor(ms / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
}

const PLAIN = { ok: (s) => s, flag: (s) => s, off: (s) => s, head: (s) => s };
const MATRIX_MIN_WIDTH = 44;

/**
 * Lines for the Dashboard (no leading indent). opts: { width, rows (spare lines),
 * color: {ok, flag, off, head} painters or null for plain, now }.
 * Matrix when it fits; else one line (statusLine for 7d); "not checked" until a cache exists.
 */
export function renderIntegrityBlock(cache, { width = 80, rows = 99, color = null, now = Date.now(), retryIn = 0 } = {}) {
  const P = color || PLAIN;
  if (!cache || !cache.windows) {
    if (rows < 1) return [];
    return [`${P.head("INTEGRITY")}  ${P.off(retryIn > 0 ? `integrity: check failed · retry in ${retryIn}m` : "not checked")}`];
  }
  const wins = INTEGRITY_WINDOWS.filter((w) => cache.windows[w]);
  const names = [];
  for (const w of wins) for (const n of Object.keys(cache.windows[w].checks || {})) if (!names.includes(n)) names.push(n);
  const first = cache.windows[wins[0]] || {};
  const hasLive = wins.some((w) => cache.windows[w].live);
  const need = 2 + names.length + (hasLive ? 1 : 0);
  if (!names.length || rows < need || width < MATRIX_MIN_WIDTH) {
    return rows >= 1 ? [P.off(statusLine(cache, "7d"))] : [];
  }
  const LW = Math.max(7, ...names.map((n) => checkLabel(n).length)) + 2, CW = 6;
  const cell = (v) => {
    if (v == null) return P.off("–".padStart(Math.ceil((CW + 1) / 2)).padEnd(CW));
    if (v === 0) return P.ok("✓".padStart(Math.ceil((CW + 1) / 2)).padEnd(CW));
    const t = v > 99 ? "99+" : String(v);
    return P.flag(t.padStart(Math.ceil((CW + t.length) / 2)).padEnd(CW));
  };
  const out = [`${P.head("INTEGRITY")}  ${P.off(`v${first.version} · ${String(first.hash || "").slice(0, 8)} · checked ${ageLabel(now - cache.at)}`)}`];
  out.push(" ".repeat(LW) + wins.map((w) => P.off(w.padStart(Math.ceil((CW + w.length) / 2)).padEnd(CW))).join(""));
  for (const n of names) {
    out.push(checkLabel(n).padEnd(LW) + wins.map((w) => cell(cache.windows[w].checks?.[n])).join(""));
  }
  // How much of each window the collector also recorded; amber where the history is incomplete.
  if (hasLive)
    out.push("live".padEnd(LW) + wins.map((w) => {
      const l = cache.windows[w].live;
      const t = l ? livePct(l.share) : "–";
      return (!l ? P.off : l.complete ? P.ok : P.flag)(t.padStart(Math.ceil((CW + t.length) / 2)).padEnd(CW));
    }).join(""));
  return out;
}
