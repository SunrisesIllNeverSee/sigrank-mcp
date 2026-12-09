/**
 * analytics/session-health.mjs — per-session health from the per-turn token series.
 *
 * Internal module: no MCP tool, no CLI verb, no grades, no percentiles.
 * Input is the `sessions` array from analytics/turn-series.mjs. Token counts and
 * timings only; nothing here reads or returns text, paths or tool arguments.
 *
 * NAMING IS PENDING CANON APPROVAL (owner decision D-3). The three state labels
 * live in STATES below and nowhere else. "Drift" also collides with canon E.02
 * "Drift Ratio". A canon rename is a one-line change to STATES; the internal keys
 * (steady / wandering / stuck) stay stable.
 *
 * THRESHOLDS ARE PLACEHOLDERS. The numbers below come from the thread draft
 * (THREAD-db0a287168, file 03) and are NOT calibrated. A separate calibrator runs
 * scripts/calibrate-session-health.mjs on local logs, then these are replaced.
 *
 * Yield is never recomputed here: it comes from cascade() in analytics/cascade.mjs.
 */

import { cascade } from "./cascade.mjs";

/** Pending canon approval (D-3). Keys are stable; values are the display labels. */
export const STATES = Object.freeze({ steady: "flow", wandering: "drift", stuck: "thrash" });

// ── Placeholder thresholds (uncalibrated; see header) ──────────────────────────
/** A turn is "stuck" when output <= this many tokens ... */
export const STUCK_MAX_OUTPUT = 150;
/** ... while the context it carried (input + cacheRead + cacheCreate) is >= this. */
export const STUCK_MIN_CONTEXT = 20000;
/** A turn is "wandering" when fresh context (input + cacheCreate) per output token exceeds this. */
export const WANDER_MIN_FRESH_PER_OUTPUT = 15;
/** A turn (after the first) is "wandering" when its cache-hit rate is below this. */
export const WANDER_MAX_CACHE_HIT = 0.6;
/** Yield delta compares the first and last N turns; needs at least 2N turns, else null. */
export const YIELD_WINDOW_TURNS = 3;

const num = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
const norm = (t = {}) => ({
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

/** cache-hit rate = cacheRead / (cacheRead + fresh input); null when both are zero. */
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
 * Null when the session has fewer than 2 * YIELD_WINDOW_TURNS turns (windows would
 * overlap) or either window's Yield is undefined (input = 0).
 */
export function yieldDelta(turns) {
  const w = YIELD_WINDOW_TURNS;
  if (!Array.isArray(turns) || turns.length < 2 * w) return null;
  const first = cascade(sumWindow(turns.slice(0, w))).yield;
  const last = cascade(sumWindow(turns.slice(-w))).yield;
  if (first == null || last == null) return null;
  return { first, last, delta: last - first };
}

/**
 * sessionHealth(session) → { session, turns, states: {steady, wandering, stuck},
 *   cacheHitRate, bloatRatio, yield: {first, last, delta} | null }
 * `states` counts turns per STATES key. cacheHitRate is session-wide (null if no input).
 */
export function sessionHealth(session) {
  const turns = (session && session.turns) || [];
  const states = { steady: 0, wandering: 0, stuck: 0 };
  turns.forEach((t, i) => { states[classifyTurn(t, { isFirst: i === 0 })]++; });
  const all = sumWindow(turns);
  return {
    session: session ? session.session : undefined,
    turns: turns.length,
    states,
    cacheHitRate: cacheHitRate(all),
    bloatRatio: bloatRatio(turns),
    yield: yieldDelta(turns),
  };
}

/** sessionsHealth(sessions) → array of sessionHealth results (same order). */
export const sessionsHealth = (sessions) => (sessions || []).map(sessionHealth);
