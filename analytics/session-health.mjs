/**
 * analytics/session-health.mjs — per-session health from the per-turn token series.
 *
 * Internal module: no MCP tool, no CLI verb, no grades, no percentiles.
 * Input is the `sessions` array from analytics/turn-series.mjs. Token counts and
 * timings only; nothing here reads or returns text, paths or tool arguments.
 *
 * Turns from turn-series are prompt-level (one user prompt plus the assistant
 * messages that answer it), so each turn aggregates several API calls.
 *
 * The state labels (flow / wander / thrash) are approved names. They live in
 * STATES below and nowhere else, so a rename is a one-line change; the internal
 * keys (steady / wandering / stuck) stay stable.
 *
 * Yield is never recomputed here: it comes from cascade() in analytics/cascade.mjs.
 */

import { cascade } from "./cascade.mjs";

/** Approved display labels. Keys are stable internal keys. */
export const STATES = Object.freeze({ steady: "flow", wandering: "wander", stuck: "thrash" });

// ── Thresholds ────────────────────────────────────────────────────────────────
// calibrated on local Claude Code logs, 2026-12-09: ~5% stuck, ~12% wandering; Gemini uncalibrated (no local logs)
/** A turn is "stuck" when output <= this many tokens ... */
export const STUCK_MAX_OUTPUT = 300;
/** ... while the context it carried (input + cacheRead + cacheCreate) is >= this. */
export const STUCK_MIN_CONTEXT = 50000;
/** A turn is "wandering" when fresh context (input + cacheCreate) per output token exceeds this. */
export const WANDER_MIN_FRESH_PER_OUTPUT = 30;
/** A turn (after the first) is "wandering" when its cache-hit rate is below this. */
export const WANDER_MAX_CACHE_HIT = 0.9;
/** Yield delta compares turns[1..N] (turn 0 skipped: cold cache) with the last N turns; needs at least 2N+1 turns, else null. */
export const YIELD_WINDOW_TURNS = 3;

const num = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
const norm = (t) => (t = t || {}, {
  input: num(t.input),
  output: num(t.output),
  cacheRead: num(t.cacheRead),
  cacheCreate: num(t.cacheCreate),
});

/** Context a turn carried: input + cacheRead + cacheCreate. */
export const contextOf = (t) => {
  const n = norm(t);
  return n.input + n.cacheRead + n.cacheCreate;
};

/**
 * cache-hit rate = cacheRead / (cacheRead + input). Null when cacheRead + input is 0.
 * cacheCreate is left out of the denominator: it is tokens being written to the cache
 * this turn (neither a hit nor uncached input), so counting it would hide reuse on
 * turns that grow the cache.
 */
export function cacheHitRate(t) {
  const n = norm(t);
  const d = n.cacheRead + n.input;
  return d > 0 ? n.cacheRead / d : null;
}

/**
 * Bloat ratio: mean fractional context growth per turn across a session,
 *   (ctx_last - ctx_first) / (ctx_first * (turns - 1)),
 * where ctx = input + cacheRead + cacheCreate for that turn. 0.1 means the context
 * grew by 10% of its first-turn size on each turn, on average. Null for fewer than
 * 2 turns or a zero first-turn context. Can be negative (context shrank, e.g. after /compact).
 */
export function bloatRatio(turns) {
  if (!Array.isArray(turns) || turns.length < 2) return null;
  const first = contextOf(turns[0]);
  if (first <= 0) return null;
  return (contextOf(turns[turns.length - 1]) - first) / (first * (turns.length - 1));
}

/** Classify one turn into a STATES key: "steady" | "wandering" | "stuck". */
export function classifyTurn(turn, { isFirst = false } = {}) {
  const n = norm(turn);
  if (n.output <= STUCK_MAX_OUTPUT && contextOf(n) >= STUCK_MIN_CONTEXT) return "stuck";
  if ((n.input + n.cacheCreate) / Math.max(n.output, 1) > WANDER_MIN_FRESH_PER_OUTPUT) return "wandering";
  const hit = cacheHitRate(n);
  // The first turn of a session is a cold cache by nature, so the cache rule skips it.
  if (!isFirst && hit !== null && hit < WANDER_MAX_CACHE_HIT) return "wandering";
  return "steady";
}

const sumWindow = (turns) => {
  const s = { input: 0, output: 0, cacheCreate: 0, cacheRead: 0 };
  for (const t of turns) {
    const n = norm(t);
    s.input += n.input; s.output += n.output; s.cacheCreate += n.cacheCreate; s.cacheRead += n.cacheRead;
  }
  return s;
};

/**
 * Yield delta = Yield(last window) - Yield(first window), both from cascade().
 * The first window is turns[1..N], skipping the cold-cache first turn, which would
 * bias the delta. Null when the session has fewer than 2N+1 turns (windows would
 * overlap) or either window's Yield is not a finite number (e.g. input = 0).
 */
export function yieldDelta(turns, windowSize = YIELD_WINDOW_TURNS) {
  const w = windowSize;
  if (!Number.isInteger(w) || w < 1) return null;
  if (!Array.isArray(turns) || turns.length < 2 * w + 1) return null;
  const first = cascade(sumWindow(turns.slice(1, 1 + w))).yield;
  const last = cascade(sumWindow(turns.slice(-w))).yield;
  if (!Number.isFinite(first) || !Number.isFinite(last)) return null;
  return { first, last, delta: last - first };
}

/**
 * sessionHealth(session) → { session, turns, states: {steady, wandering, stuck},
 *   cacheHitRate, bloatRatio, yield: {first, last, delta} | null }
 * `states` counts turns per STATES key. cacheHitRate is session-wide (null if no input).
 */
export function sessionHealth(session, { windowSize = YIELD_WINDOW_TURNS } = {}) {
  const turns = session && Array.isArray(session.turns) ? session.turns : [];
  const states = { steady: 0, wandering: 0, stuck: 0 };
  turns.forEach((t, i) => { states[classifyTurn(t, { isFirst: i === 0 })]++; });
  const all = sumWindow(turns);
  return {
    session: session ? session.session : undefined,
    turns: turns.length,
    states,
    cacheHitRate: cacheHitRate(all),
    bloatRatio: bloatRatio(turns),
    yield: yieldDelta(turns, windowSize),
  };
}

/** sessionsHealth(sessions) → array of sessionHealth results (same order). */
export const sessionsHealth = (sessions, opts) => (sessions || []).map((s) => sessionHealth(s, opts));
