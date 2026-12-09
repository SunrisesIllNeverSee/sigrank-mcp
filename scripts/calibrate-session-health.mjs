#!/usr/bin/env node
/**
 * scripts/calibrate-session-health.mjs — read-only threshold calibration helper.
 * Not shipped (not in package.json "files"). Runs analytics/session-health.mjs over
 * the local logs via turn-series and prints ONLY aggregate distributions: counts and
 * percentiles. No session ids, paths, text or tool arguments are printed.
 *
 * Usage: node scripts/calibrate-session-health.mjs [claude|gemini]
 * Uses cache:false so it writes nothing to disk.
 */
import { turnSeries } from "../analytics/turn-series.mjs";
import * as H from "../analytics/session-health.mjs";

const platform = process.argv[2] || "claude";
const pct = (arr, p) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const v = s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
  return Math.round(v * 10000) / 10000;
};
const dist = (arr) => ({ n: arr.length, p10: pct(arr, 10), p25: pct(arr, 25), p50: pct(arr, 50), p75: pct(arr, 75), p90: pct(arr, 90), p99: pct(arr, 99) });

let ts;
try {
  ts = await turnSeries({ platform, cache: false });
} catch (e) {
  console.error(`calibrate-session-health: could not read ${platform} logs (${e && e.message ? e.message : "error"}).`);
  process.exit(1);
}
if (!ts || !Array.isArray(ts.sessions) || ts.sessions.length === 0) {
  console.error(`calibrate-session-health: no ${platform} sessions found; nothing to report.`);
  process.exit(1);
}
const health = H.sessionsHealth(ts.sessions);
const finite = (xs) => xs.filter((x) => Number.isFinite(x));
const stateTotals = { steady: 0, wandering: 0, stuck: 0 };
for (const h of health) for (const k of Object.keys(stateTotals)) stateTotals[k] += h.states[k];
const stateCounts = Object.fromEntries(Object.entries(stateTotals).map(([k, v]) => [H.STATES[k], v]));

console.log(JSON.stringify({
  platform, proxy: ts.proxy, sessions: health.length,
  turnsTotal: health.reduce((a, h) => a + h.turns, 0),
  turnsPerSession: dist(health.map((h) => h.turns)),
  cacheHitRate: dist(finite(health.map((h) => h.cacheHitRate))),
  bloatRatio: dist(finite(health.map((h) => h.bloatRatio))),
  yieldDelta: dist(finite(health.map((h) => h.yield && h.yield.delta))),
  sessionsWithYieldDelta: health.filter((h) => h.yield).length,
  stateCountsTurns: stateCounts,
  sessionsWithAnyStuckTurn: health.filter((h) => h.states.stuck > 0).length,
  thresholds: {
    STUCK_MAX_OUTPUT: H.STUCK_MAX_OUTPUT, STUCK_MIN_CONTEXT: H.STUCK_MIN_CONTEXT,
    WANDER_MIN_FRESH_PER_OUTPUT: H.WANDER_MIN_FRESH_PER_OUTPUT,
    WANDER_MAX_CACHE_HIT: H.WANDER_MAX_CACHE_HIT, YIELD_WINDOW_TURNS: H.YIELD_WINDOW_TURNS,
  },
}, null, 2));
