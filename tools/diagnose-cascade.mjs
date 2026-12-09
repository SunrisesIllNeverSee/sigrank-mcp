/**
 * tools/diagnose-cascade.mjs — diagnose_cascade tool.
 */

import { cascade, parsePillars } from "../analytics/cascade.mjs";
import { turnSeries } from "../analytics/turn-series.mjs";
import * as SH from "../analytics/session-health.mjs";
import { DIAGNOSE_OUTPUT, ANNOTATIONS } from "./_schemas.mjs";
import { MAX_INPUT, withParseWarnings } from "./_helpers.mjs";

export const TOOL_DEF = {
  name: "diagnose_cascade",
  description:
    "Analyzes your token cascade and diagnoses where you're leaking efficiency. Takes your 4 pillars (input/output/cacheCreate/cacheRead) and produces a ranked list of efficiency leaks with severity (critical/warning/info), findings, and recommendations. Checks: cache leverage (are you rereading what you wrote?), velocity (are you generating enough output per input?), SNR (is your signal drowning in noise?), cache creation ratio (are you over-committing?), input bloat (is fresh input too high?), and 10xDEV (is the full cascade compounding?). Each finding includes an estimated Υ impact. Pure local math — no network, no submission. Use this BEFORE simulate_change to understand what's wrong, then use simulate_change to test fixes. Accepts the same input formats as rank_paste (JSON or 4 whitespace numbers). Optional: pass `session` (\"latest\" or a 1-based index of recent local sessions) to add a `session_health` block built from local logs: turn counts in each state (flow, wander, thrash), the session's cache-hit rate, bloat ratio and Yield delta, the thresholds used, and one plain line per state. `window_size` (2-10, default 3) sets the turns per Yield-delta window. Without `session`, `text` is required and nothing changes. With both, `text` supplies the pillars and a warning notes any difference from the session totals. Gemini sessions are flagged `proxy: true`. Token counts and timings only; no prompt text or paths.",
  annotations: {
    title: "Diagnose cascade breakdown",
    ...ANNOTATIONS.readOnlyHint,
    ...ANNOTATIONS.idempotentHint,
    ...ANNOTATIONS.openWorldHint,
  },
  inputSchema: {
    type: "object",
    properties: {
      text: {
        type: "string",
        description:
          'Token pillars — ccusage JSON or "input output cacheCreate cacheRead" (same format as rank_paste).',
      },
      session: {
        description:
          'Optional. "latest" or a 1-based index of recent local sessions (1 = latest). Adds a `session_health` block to the output.',
        anyOf: [
          { type: "string", enum: ["latest"] },
          { type: "integer", minimum: 1 },
        ],
      },
      window_size: {
        type: "integer",
        minimum: 2,
        maximum: 10,
        default: 3,
        description:
          "Optional, with `session`. Turns per window for the Yield delta (2-10, default 3).",
      },
    },
  },
  outputSchema: DIAGNOSE_OUTPUT,
};

const hasSession = (a) => a?.session !== undefined && a?.session !== null;

function parseSessionArgs(args) {
  let rank = 1;
  let s = args.session;
  // A numeric string such as "2" is coerced; anything else non-integer is rejected below.
  if (typeof s === "string" && /^[1-9]\d*$/.test(s)) s = Number(s);
  if (s === "latest") rank = 1;
  else if (Number.isInteger(s) && s >= 1) rank = s;
  else
    throw new Error(
      'diagnose_cascade `session` must be "latest" or an integer >= 1.',
    );
  let windowSize = SH.YIELD_WINDOW_TURNS;
  if (args.window_size !== undefined && args.window_size !== null) {
    const w = args.window_size;
    if (!Number.isInteger(w) || w < 2 || w > 10)
      throw new Error(
        "diagnose_cascade `window_size` must be an integer from 2 to 10.",
      );
    windowSize = w;
  }
  return { rank, windowSize };
}

const STATE_EXPLANATIONS = {
  flow: "Output is flowing: the turn read from cache and produced real output for the context it carried.",
  wander:
    "The turn carried a lot of fresh context for little output, or its cache-hit rate fell (first turn excepted).",
  thrash:
    "Very little output on a heavy context: the turn re-read a large context and moved almost nothing forward.",
};

const round = (n, d = 4) => (n === null || n === undefined ? null : Number(n.toFixed(d)));

async function buildSessionHealth({ rank, windowSize }) {
  let series = await turnSeries({ platform: "claude" });
  if (!series.sessions.length) series = await turnSeries({ platform: "gemini" });
  const recent = [...series.sessions]
    .filter((x) => x.turns.length)
    .sort((a, b) => b.turns[b.turns.length - 1].ts - a.turns[a.turns.length - 1].ts);
  if (!recent.length) throw new Error("diagnose_cascade: no_sessions. No local sessions found.");
  if (rank > recent.length)
    throw new Error(
      `diagnose_cascade: session_out_of_range. Only ${recent.length} recent session${recent.length > 1 ? "s" : ""} found.`,
    );
  const picked = recent[rank - 1];
  const h = SH.sessionHealth(picked, { windowSize });
  const block = {
    platform: series.platform,
    proxy: series.proxy,
    session: picked.session,
    recent_rank: rank,
    sessions_available: recent.length,
    turns: h.turns,
    states: {
      [SH.STATES.steady]: h.states.steady,
      [SH.STATES.wandering]: h.states.wandering,
      [SH.STATES.stuck]: h.states.stuck,
    },
    cache_hit_rate: round(h.cacheHitRate),
    bloat_ratio: round(h.bloatRatio),
    yield_delta: h.yield
      ? {
          first: round(h.yield.first),
          last: round(h.yield.last),
          delta: round(h.yield.delta),
          window_size: windowSize,
        }
      : null,
    thresholds: {
      thrash_max_output_tokens: SH.STUCK_MAX_OUTPUT,
      thrash_min_context_tokens: SH.STUCK_MIN_CONTEXT,
      wander_min_fresh_per_output: SH.WANDER_MIN_FRESH_PER_OUTPUT,
      wander_max_cache_hit_rate: SH.WANDER_MAX_CACHE_HIT,
      window_size: windowSize,
    },
    explanations: { ...STATE_EXPLANATIONS },
  };
  const totals = { input: 0, output: 0, cacheCreate: 0, cacheRead: 0 };
  for (const t of picked.turns) {
    totals.input += t.input;
    totals.output += t.output;
    totals.cacheCreate += t.cacheCreate;
    totals.cacheRead += t.cacheRead;
  }
  return { block, totals };
}

const PILLAR_KEYS = ["input", "output", "cacheCreate", "cacheRead"];

export async function handleDiagnoseCascade(args) {
  let sessionOut = null;
  if (hasSession(args)) {
    sessionOut = await buildSessionHealth(parseSessionArgs(args));
  } else if (args?.window_size !== undefined && args?.window_size !== null) {
    throw new Error("diagnose_cascade `window_size` needs `session`.");
  }
  if (!sessionOut && !args?.text)
    throw new Error(
      "diagnose_cascade requires a non-empty `text` argument (token pillars).",
    );
  if (typeof args?.text === "string" && args.text.length > MAX_INPUT)
    throw new Error(
      `diagnose_cascade: input_too_large. text exceeds ${MAX_INPUT} chars.`,
    );

  // When both are given, `text` wins for the cascade math; session_health still
  // describes the session, and a warning flags any difference between the two.
  let p;
  let extraWarnings = [];
  if (args?.text) {
    p = parsePillars(args.text);
    if (sessionOut && PILLAR_KEYS.some((k) => p[k] !== sessionOut.totals[k]))
      extraWarnings = ["session_totals_differ_from_text: pillars come from `text`; session_health describes the session"];
  } else {
    p = { ...sessionOut.totals };
  }
  const result = withParseWarnings(p, cascade(p));
  if (extraWarnings.length)
    result.warnings = [...(result.warnings || []), ...extraWarnings];
  const { input: i, output: o, cacheCreate: cw, cacheRead: cr } = p;
  const diagnosis = [];

  // Cache leverage check — the #1 cascade efficiency signal
  const leverage = result.leverage;
  if (leverage !== null) {
    if (leverage < 10) {
      diagnosis.push({
        metric: "cache_leverage",
        severity: "critical",
        finding: `Cache leverage is ${leverage}× — you're reading only ${leverage}× your fresh input from cache. Top-tier operators hit 200×+.`,
        recommendation:
          "Increase context reuse: load prior session context, use longer conversation threads, reference earlier outputs.",
        estimated_yield_impact: `+${Math.round((1 - leverage / 50) * 100)}% Υ potential`,
      });
    } else if (leverage < 50) {
      diagnosis.push({
        metric: "cache_leverage",
        severity: "warning",
        finding: `Cache leverage is ${leverage}× — decent but below the ARCH+ threshold (~100×+).`,
        recommendation:
          "Push cache reads higher by reusing prior context more aggressively.",
        estimated_yield_impact: `+${Math.round((1 - leverage / 100) * 50)}% Υ potential`,
      });
    }
  }

  // Velocity check — output per input
  const velocity = result.velocity;
  if (velocity !== null) {
    if (velocity < 0.5) {
      diagnosis.push({
        metric: "velocity",
        severity: "critical",
        finding: `Velocity is ${velocity} — generating only ${velocity}× your input as output. You're reading more than you produce.`,
        recommendation:
          "Increase output: ask the agent to generate more code/text per turn, reduce over-reading.",
        estimated_yield_impact: `+${Math.round((0.5 - velocity) * 100)}% Υ per 0.1 velocity gain`,
      });
    } else if (velocity < 1.0) {
      diagnosis.push({
        metric: "velocity",
        severity: "warning",
        finding: `Velocity is ${velocity} — below 1.0 (output < input). Healthy operators hit 1.5×+.`,
        recommendation:
          "Generate more output per input token — larger edits, more complete responses.",
        estimated_yield_impact: `+${Math.round((1 - velocity) * 30)}% Υ potential`,
      });
    }
  }

  // SNR check — signal-to-noise
  const snr = result.snr;
  if (snr !== null && snr < 0.3) {
    diagnosis.push({
      metric: "snr",
      severity: "warning",
      finding: `SNR is ${snr} — less than 30% of your token flow is output. Input is dominating.`,
      recommendation:
        "Reduce fresh input (reuse context) or increase output generation.",
      estimated_yield_impact:
        "Indirect — improves both velocity and leverage",
    });
  }

  // Cache creation ratio — are you over-committing?
  if (cw > 0 && o > 0) {
    const commitRatio = cw / o;
    if (commitRatio > 20) {
      diagnosis.push({
        metric: "cache_creation",
        severity: "info",
        finding: `Cache creation is ${commitRatio.toFixed(1)}× your output — high commitment. This is fine if you're rereading it (check leverage), but wasteful if not.`,
        recommendation:
          "Ensure you're rereading committed context. If leverage is low, you're writing cache you never read.",
        estimated_yield_impact: "Cost reduction, not Υ directly",
      });
    }
  }

  // Input bloat — is fresh input too high relative to total?
  const total = i + o + cw + cr;
  if (total > 0) {
    const inputPct = (i / total) * 100;
    if (inputPct > 10) {
      diagnosis.push({
        metric: "input_bloat",
        severity: "warning",
        finding: `Fresh input is ${inputPct.toFixed(1)}% of your total token flow — high. Efficient operators keep input under 1% by leaning on cache.`,
        recommendation:
          "Reduce fresh input by reusing prior context instead of re-pasting it.",
        estimated_yield_impact: `+${Math.round((inputPct - 1) * 5)}% Υ potential`,
      });
    }
  }

  // 10xDEV check — is the full cascade compounding?
  if (result.dev10x === null && cw === 0) {
    diagnosis.push({
      metric: "10xdev",
      severity: "critical",
      finding:
        "No cache creation — the cascade cannot compound. You're operating in a non-compounding mode (like ChatGPT without prompt caching).",
      recommendation:
        "Switch to a platform with prompt caching (Claude Code) or enable caching if available.",
      estimated_yield_impact: "Enables the full cascade — potentially 10×+ Υ",
    });
  } else if (result.dev10x !== null && result.dev10x < 1.0) {
    diagnosis.push({
      metric: "10xdev",
      severity: "info",
      finding: `10xDEV is ${result.dev10x} — below 1.0 (BASE threshold). The cascade is compounding but not strongly.`,
      recommendation:
        "Improve both leverage AND velocity — 10xDEV = log10(transmission × commitment × reuse).",
      estimated_yield_impact: "Class tier improvement",
    });
  }

  // Sort by severity (critical > warning > info)
  const sevOrder = { critical: 0, warning: 1, info: 2 };
  diagnosis.sort((a, b) => sevOrder[a.severity] - sevOrder[b.severity]);

  const healthScore = diagnosis.filter(
    (d) => d.severity === "critical",
  ).length;
  const summary =
    healthScore === 0
      ? `Cascade is healthy — Υ ${result.yield}, class ${result.class}. ${diagnosis.length} minor optimizations available.`
      : `Cascade has ${healthScore} critical leak${healthScore > 1 ? "s" : ""} — Υ ${result.yield}, class ${result.class}. Fix the critical items first.`;

  const out = {
    pillars: p,
    cascade: {
      yield_: result.yield,
      snr: result.snr,
      leverage: result.leverage,
      velocity: result.velocity,
      tenx_dev: result.dev10x,
      class: result.class,
      warnings: result.warnings,
    },
    diagnosis,
    summary,
  };
  if (sessionOut) out.session_health = sessionOut.block;
  return out;
}
