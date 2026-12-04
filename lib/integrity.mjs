// lib/integrity.mjs — Tokenpull Integrity wrapper for sigrank-mcp (check_integrity,
// submit_verified's optional integrity block, and the TUI status line).
//
// Vendored, not forked: ./vendor/tokenpull-integrity.mjs is a byte-identical copy of
//   source repo : _7_labs/tokenpull-integrity  (integrity/integrity.mjs)
//   commit      : 9f27e49  "Phase 1: integrity checks 1, 2, 4, 6 ..."
//   sha256      : 27c7b09ce90c8757bac29ba4a93f960af4de023f8f3e7c503a8895a3ae29b0fb
// A test pins that sha256. To upgrade, re-copy the file, update the sha256 here and in
// the test. The logic lives only in the vendored file. This module adds nothing to it:
// it iterates `report.checks` and never lists check names, so checks added later
// (human_likelihood, cross_adapter, ...) flow through unchanged.
//
// Local-only. Nothing here touches the network or writes outside the cache helpers below.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  listTranscripts,
  readTranscripts,
  otelFiles,
  readOtel,
  evaluate,
  WINDOWS,
  TOOL,
  VERSION,
} from "./vendor/tokenpull-integrity.mjs";

export const VENDORED_SHA256 =
  "27c7b09ce90c8757bac29ba4a93f960af4de023f8f3e7c503a8895a3ae29b0fb";
export const VENDORED_COMMIT = "9f27e49";
export const INTEGRITY_WINDOWS = Object.keys(WINDOWS); // 7d, 30d, 90d, all
export { TOOL as INTEGRITY_TOOL, VERSION as INTEGRITY_VERSION };

/**
 * The server's snapshot schema is strict (unknown fields are rejected). Until the
 * server accepts an optional `integrity` block, a real publish with integrity:true is
 * refused client-side; dry_run still shows the block. Flip when the server ships it.
 */
export const INTEGRITY_SERVER_ACCEPTS = false;

const here = dirname(fileURLToPath(import.meta.url));
// Same convention as the tool itself: first 16 hex of the sha256 of the file.
export const INTEGRITY_HASH = createHash("sha256")
  .update(readFileSync(join(here, "vendor", "tokenpull-integrity.mjs")))
  .digest("hex")
  .slice(0, 16);

const SAMPLE_LIMIT = 5;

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

/**
 * Run the checks. Reads transcripts + stored OTel rows once, evaluates each requested
 * window. opts: { windows?: string[], roots?: string[], dataDir?: string, now?: number }.
 * Returns { tool, version, hash, reports: { <window>: report } } with the vendored
 * report objects untouched except `hash`, which the vendored module only sets when run
 * as a script.
 */
export async function runIntegrity(opts = {}) {
  const windows = (opts.windows && opts.windows.length ? opts.windows : INTEGRITY_WINDOWS).filter(
    (w) => w in WINDOWS,
  );
  const roots = opts.roots || [join(homedir(), ".claude", "projects")];
  const now = opts.now ?? Date.now();
  const files = listTranscripts(roots);
  const tx = await readTranscripts(files);
  const op = otelFiles(opts.dataDir || defaultDataDir());
  const otel = op.length ? await readOtel(op) : null;
  const reports = {};
  for (const w of windows) {
    const rep = evaluate({ tx, otel, windowName: w, now });
    rep.hash = INTEGRITY_HASH;
    reports[w] = rep;
  }
  return { tool: TOOL, version: VERSION, hash: INTEGRITY_HASH, reports };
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
    sample: (c.sample || []).slice(0, SAMPLE_LIMIT).map((s) => ({
      code: s.code,
      file: s.file, // ordinal in the sorted transcript list, not a path
      line: s.line,
    })),
  };
}

/** check_integrity result for one window. */
export function windowView(report) {
  const checks = {};
  for (const [name, c] of Object.entries(report.checks || {})) checks[name] = checkView(c);
  return {
    window: report.window,
    from: report.from,
    to: report.to,
    population: report.population,
    flags: flagCount(report),
    checks,
    overall: overallLine(report),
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
export function cacheEntry(report) {
  return { flags: flagCount(report), version: report.version, hash: report.hash };
}

/** Read the cache synchronously. Returns { at, windows: { <w>: {flags,version,hash} } } or null. */
export function readIntegrityCache(dir) {
  try {
    const c = JSON.parse(readFileSync(integrityCachePath(dir), "utf8"));
    if (c && typeof c.at === "number" && c.windows && typeof c.windows === "object") return c;
  } catch {
    /* none yet */
  }
  return null;
}

/** One status line for a window; "not checked" until a cached result exists. */
export function statusLine(cache, window) {
  const e = cache?.windows?.[window];
  if (!e || !Number.isFinite(e.flags)) return `integrity: not checked · ${window}`;
  return `integrity: ${e.flags} flag${e.flags === 1 ? "" : "s"} · checked ${window} · v${e.version}`;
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
    const child = (opts.spawnFn || spawn)(
      process.execPath,
      [join(here, "integrity-worker.mjs")],
      { stdio: "ignore", windowsHide: true, env: { ...process.env, ...(opts.dir ? { SIGRANK_INTEGRITY_DIR: opts.dir } : {}) } },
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
