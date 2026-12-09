/**
 * lib/status.mjs — `sigrank status [--quiet]`.
 *
 * Reads the most recent local session through analytics/session-health.mjs and
 * reports it. Token counts only: no prompt text, response text or file paths.
 * `--quiet` prints nothing unless the session's latest turn is in the critical
 * state (thrash) and always exits 0, so it is safe in a hook or statusline.
 */

import { turnSeries } from "../analytics/turn-series.mjs";
import * as SH from "../analytics/session-health.mjs";

async function latestSession() {
  let series = await turnSeries({ platform: "claude" });
  if (!series.sessions.length) series = await turnSeries({ platform: "gemini" });
  const recent = series.sessions
    .filter((x) => x.turns.length)
    .sort((a, b) => b.turns[b.turns.length - 1].ts - a.turns[a.turns.length - 1].ts);
  return recent.length ? { session: recent[0], proxy: series.proxy } : null;
}

const pct = (n) => (n === null || n === undefined ? "n/a" : `${(n * 100).toFixed(1)}%`);
const num = (n, d = 2) => (Number.isFinite(n) ? n.toFixed(d) : "n/a");

/** Pure: build the output lines for a session (or null) and mode. */
export function statusLines(found, { quiet = false } = {}) {
  if (!found) return quiet ? [] : ["SigRank status: no local session logs found."];
  const { session, proxy } = found;
  const turns = session.turns;
  const h = SH.sessionHealth(session);
  const lastState = SH.classifyTurn(turns[turns.length - 1], { isFirst: turns.length === 1 });
  if (quiet) {
    return lastState === "stuck"
      ? ["SigRank: session is thrashing (heavy context, almost no output). Consider /compact or a fresh session."]
      : [];
  }
  const s = h.states;
  const lines = [
    `SigRank status: latest session, ${h.turns} turn${h.turns === 1 ? "" : "s"}${proxy ? " (proxy counts)" : ""}`,
    `  state now: ${SH.STATES[lastState]}`,
    `  turns: ${s.steady} ${SH.STATES.steady}, ${s.wandering} ${SH.STATES.wandering}, ${s.stuck} ${SH.STATES.stuck}`,
    `  cache-hit rate: ${pct(h.cacheHitRate)}`,
    `  yield delta: ${h.yield ? `${num(h.yield.first)} -> ${num(h.yield.last)} (${h.yield.delta >= 0 ? "+" : ""}${num(h.yield.delta)})` : "n/a (too few turns)"}`,
  ];
  return lines;
}

export async function runStatus(args, out = process.stdout) {
  const quiet = args.includes("--quiet");
  const hook = quiet && args.includes("--hook");
  try {
    const lines = statusLines(await latestSession(), { quiet });
    if (lines.length) {
      // --hook: Claude Code shows a Stop hook's systemMessage; plain stdout is not shown.
      out.write(hook ? `${JSON.stringify({ systemMessage: lines.join(" ") })}\n` : `${lines.join("\n")}\n`);
    }
  } catch (err) {
    if (!quiet) out.write(`SigRank status: could not read session logs (${err?.code || "error"}).\n`);
  }
  process.exitCode = 0;
}
