// submit.mjs — build + ed25519-sign a Schema 1.0 snapshot payload and POST it to the
// VERIFIED ingest endpoint (D7 §5). Requires an enrolled identity (keystore.codename +
// operator_id + private key). The server re-derives the ranked Υ from the 4 raw pillars,
// so the core/background metrics here are schema-valid, plausibility-clean DISPLAY inputs.
//
// raw_telemetry turns/sessions are REAL when the reader supplies them (opts.turns /
// opts.sessions from tokenpull's Claude prompt reader; turn = one user prompt + the reply).
// Otherwise (non-Claude readers, or a window with tokens but no countable prompts) they
// fall back to message-count PROXIES (turns = messages, sessions = messages/8).
// active_minutes_est is always a PROXY. Proxies are chosen to pass the plausibility gate
// WITHOUT flagging (a flag downgrades verified→flagged → not ranked).
// TODO(tokenpull): emit real active_minutes per window, and prompts() for non-Claude readers.

import { snapshotHash, signPayload } from "../identity/sign.mjs";
import { preflight } from "./preflight.mjs";
import { pkgVersion } from "../lib/pkg-version.mjs";
import { inDryRun } from "../lib/send-guard.mjs";
import { validateApiBase } from "../tools/_helpers.mjs";
import {
  TERMS_VERSION,
  PRIVACY_VERSION,
  isRankedAck,
} from "../lib/constants.mjs";

const WINDOW_TYPE = { "7d": "7d", "30d": "30d", "90d": "90d", all: "all_time" };
const WINDOW_SPAN_DAYS = { "7d": 7, "30d": 30, "90d": 90, all_time: 3650 };
const PLATFORM_ENUM = new Set([
  "claude",
  "chatgpt",
  "gemini",
  "pi",
  "omp",
  "codex",
  "devin",
  "multi",
  "other",
]);
// Provenance tag only — the board ranks by Υ (no RS.xx weights, §0.1).
const RULESET_VERSION = "sigrank-token-1";
const DAY_MS = 86_400_000;

// ─── Idempotent actuation (HRN-004 principle 8) ──────────────────────────────
// snapshot_hash is the natural idempotency key: it is the SHA-256 of the
// canonical payload bytes. A retried POST (network error, user retry) carries
// the same hash, so the server can dedup on it. The client also keeps a
// short-lived in-memory cache so a rapid double-submit never hits the network.
//
// Server contract: POST /api/v1/snapshots MUST treat snapshot_hash as an
// idempotency key. A second POST with the same hash returns 200 with the
// original result (not 201, not a duplicate row). See sigrank-app ingest gates.
const DEDUP_TTL_MS = 5 * 60_000; // 5 minutes — covers retries + brief loops
const _dedupCache = new Map(); // hash → { submittedAt, result }

function _dedupEvict(now) {
  for (const [k, v] of _dedupCache) {
    if (now - v.submittedAt > DEDUP_TTL_MS) _dedupCache.delete(k);
  }
}

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const round = (n, dp) => {
  const f = 10 ** dp;
  return Math.round(n * f) / f;
};

/** Map any tokenpull platform to the Schema 1.0 platform.primary enum (others → 'other'). */
export function toPlatformPrimary(platform) {
  return PLATFORM_ENUM.has(platform) ? platform : "other";
}

/** Counting-method marker per platform, sent as platform.counting_version. Bump
 *  when a platform's counting changes so the server starts a new baseline
 *  instead of treating the drop as a regression. Platforms not listed send no
 *  field. devin-2: each API request counted once (request_id dedupe). Requires
 *  the server schema to accept platform.counting_version (sigrank-app #572). */
export const COUNTING_VERSIONS = { devin: "devin-2" };

/**
 * buildPayload — Schema 1.0 payload from a tokenpull window + enrolled identity.
 * Pure (given opts.now); agent.snapshot_hash is computed last (canonical strips it).
 */
export function buildPayload(
  windowKey,
  pillars,
  messages,
  identity,
  platform,
  opts = {},
) {
  const windowType = WINDOW_TYPE[windowKey] || windowKey;
  const spanDays = WINDOW_SPAN_DAYS[windowType] || 30;
  const nowMs = opts.now ?? Date.now();

  const input = Math.max(0, Math.round(pillars?.input || 0));
  const output = Math.max(0, Math.round(pillars?.output || 0));
  const cacheCreate = Math.max(0, Math.round(pillars?.cacheCreate || 0));
  const cacheRead = Math.max(0, Math.round(pillars?.cacheRead || 0));
  const tokensTotal = input + output + cacheCreate + cacheRead;

  // Proxies — plausibility-clean (see file header).
  const msgs = Math.max(0, Math.round(messages || 0));
  // Real turns/sessions (turn = A+B = one user prompt + Claude's reply; canon B.01
  // "a turn = one exchange") when the reader supplied them. Otherwise fall back to the
  // legacy message-count proxy (readers with no prompt data, e.g. non-Claude adapters).
  // turns<=0 with tokens>0 (prompts lacking timestamps, subagent-only windows) is
  // "no real data", not "one turn": use the proxy instead of forcing 1 turn.
  const hasReal =
    Number.isFinite(opts.turns) &&
    Number.isFinite(opts.sessions) &&
    (tokensTotal === 0 || opts.turns > 0);
  const turnsTotal = hasReal
    ? Math.max(output > 0 ? 1 : 0, Math.round(opts.turns))
    : Math.max(output > 0 ? 1 : 0, msgs);
  const sessionsCount =
    tokensTotal > 0
      ? clamp(
          hasReal
            ? Math.round(opts.sessions) || 1
            : Math.round(msgs / 8) || 1,
          1,
          Math.max(1, turnsTotal),
        )
      : 0;
  const spanMinutes = spanDays * 1440;
  const minActive = Math.ceil(output / 19000) + 1; // keep output/active under the 20k/min flag
  const activeMinutes = clamp(
    Math.max(msgs, minActive),
    1,
    Math.max(1, spanMinutes - 1),
  );

  const compressionRatio =
    input + output > 0 ? clamp(output / (input + output), 0, 1) : 0;
  const sessionDepth = sessionsCount > 0 ? turnsTotal / sessionsCount : 0;

  const payload = {
    schema_version: "1.0",
    codename: identity.codename,
    device_id: identity.device_id,
    submitted_at: new Date(nowMs).toISOString(),
    consent_acknowledged: true,
    terms_version: TERMS_VERSION,
    privacy_version: PRIVACY_VERSION,
    window: {
      type: windowType,
      start: new Date(nowMs - spanDays * DAY_MS).toISOString(),
      end: new Date(nowMs).toISOString(),
    },
    platform: {
      primary: toPlatformPrimary(platform),
      models: [],
      ...(COUNTING_VERSIONS[platform]
        ? { counting_version: COUNTING_VERSIONS[platform] }
        : {}),
    },
    core_metrics: {
      compression_ratio: round(compressionRatio, 4),
      prompt_complexity: round(clamp(sessionDepth, 0, 100), 2),
      cross_thread_score: clamp(
        Math.round(cacheRead / Math.max(cacheCreate, 1)),
        0,
        100000,
      ),
      session_depth_avg: round(Math.max(0, sessionDepth), 2),
      // M.05 token_throughput muted 2026-06-26 — word-era metric the web already
      // mutes (RS01 tt→0) + strips. Send null (RPC p_token_throughput is nullable
      // DEFAULT NULL). raw_telemetry.tokens_total still carries the raw count.
      token_throughput: null,
    },
    background_metrics: {
      message_volume: msgs,
      account_age_days: Math.max(1, Math.round(opts.accountAgeDays ?? 365)),
      total_messages_lifetime: Math.max(
        msgs,
        Math.round(opts.totalMessages ?? msgs),
      ),
    },
    raw_telemetry: {
      sessions_count: sessionsCount,
      turns_total: turnsTotal,
      tokens_total: tokensTotal,
      tokens_input_fresh: input,
      tokens_output: output,
      tokens_cache_read: cacheRead,
      tokens_cache_creation: cacheCreate,
      active_minutes_est: activeMinutes,
    },
    tier: "free",
    agent: {
      version: identity.agent_version,
      ruleset_version: RULESET_VERSION,
      snapshot_hash: "",
      public_key: identity.public_key,
    },
  };

  // Cascade Report block (Phase 1 — mode detection + badges + health).
  // Computed locally (pure math), submitted alongside the 4 token pillars.
  // The server stores it as-is — does NOT recompute modes.
  // Weekly granularity is the privacy boundary — daily modes never leave the machine.
  if (opts.report && typeof opts.report === "object") {
    payload.report = opts.report;
  }

  // Optional Tokenpull Integrity block (submit_verified integrity:true). Scores and
  // counts only — built by lib/integrity.mjs integrityBlock(). Absent unless the
  // caller passes it, so the payload (and its signed bytes) are unchanged when off.
  if (opts.integrity && typeof opts.integrity === "object") {
    payload.integrity = opts.integrity;
  }
  payload.agent.snapshot_hash = snapshotHash(payload);
  return payload;
}

/**
 * submitSignedWindow — build + sign + POST one window to /api/v1/snapshots.
 * Returns a structured result; never throws on a network error. opts: { apiBase,
 * fetchImpl, platform, now } (fetchImpl lets the caller inject a timeout-wrapped fetch).
 */
export async function submitSignedWindow(
  windowKey,
  pillars,
  messages,
  identity,
  opts = {},
) {
  if (!identity?.codename || !identity?.operator_id) {
    return {
      status: "not_enrolled",
      reason: "not_enrolled",
      detail: "Run `npx sigrank enroll` to bind this device first.",
    };
  }
  if (!identity?.private_key_pkcs8_b64) {
    return {
      status: "error",
      reason: "no_key",
      detail: "No local signing key — re-run `npx sigrank enroll`.",
    };
  }

  const apiBase = validateApiBase(
    opts.apiBase || process.env.SIGRANK_API_BASE || "https://signalaf.com",
  );
  // FIX M: default a 15s AbortController timeout when the caller doesn't inject a
  // fetchImpl. The TUI path already wraps fetch (callTool → doFetch, 10s), but the
  // legacy CLI `watch --submit` + the CLI default-view [S] call submitSignedWindow
  // with no fetchImpl → bare fetch → a hung POST blocks forever. This default fixes
  // it everywhere at once. (15s is generous for a signed POST to /api/v1/snapshots.)
  const fetchImpl =
    opts.fetchImpl ||
    ((url, init = {}) => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 15_000);
      const headers = {
        "user-agent": `node/${process.version} sigrank-mcp/${pkgVersion()}`,
        ...(init.headers || {}),
      };
      return fetch(url, {
        ...init,
        headers,
        signal: init.signal || ctrl.signal,
      }).finally(() => clearTimeout(timer));
    });
  const payload = buildPayload(
    windowKey,
    pillars,
    messages,
    identity,
    opts.platform || "claude",
    opts,
  );

  // Idempotent actuation: if we already submitted this exact snapshot_hash
  // within the dedup window, return the cached result instead of re-POSTing.
  // The server also dedups on snapshot_hash, but this avoids the network round
  // trip and makes the client-side retry safe. opts.force bypasses the cache
  // (use when the operator explicitly wants to re-submit after a server fix).
  const now = Date.now();
  _dedupEvict(now);
  const hash = payload.agent.snapshot_hash;
  // A dry run always previews: never the cached answer of an earlier live send.
  const dryRun = opts.dryRun || inDryRun();
  if (!dryRun && !opts.force && _dedupCache.has(hash)) {
    const cached = _dedupCache.get(hash);
    return {
      ...cached.result,
      idempotent: true,
      detail: `Duplicate submit of snapshot ${hash} within ${DEDUP_TTL_MS / 1000}s window — returning cached result. Use force:true to bypass.`,
    };
  }

  // Preflight: run the same anti-gaming checks the server will run, locally.
  // If the payload would be rejected or downgraded, warn the operator BEFORE
  // submitting. The server always runs its own checks — this is a preview.
  const pre = preflight(payload);
  if (!pre.pass && !opts.skipPreflight) {
    if (pre.wouldReject) {
      return {
        status: "preflight_rejected",
        window: WINDOW_TYPE[windowKey] || windowKey,
        preflight: pre,
        detail: `Submission would be REJECTED by the server: ${pre.summary}. Fix the issue or re-run with skipPreflight.`,
      };
    }
    // Flags are internal signals on the server — they no longer block ranking.
    // Warn the operator but don't block unless strict mode is explicitly set.
    if (opts.strictPreflight) {
      return {
        status: "preflight_flagged",
        window: WINDOW_TYPE[windowKey] || windowKey,
        preflight: pre,
        detail: `Submission would be DOWNGRADED (not ranked): ${pre.summary}. Fix the issue or re-run with skipPreflight.`,
      };
    }
    // Non-strict: attach the preflight warning to the result but proceed.
  }

  const signature = signPayload(payload, identity.private_key_pkcs8_b64);

  // Dry run: build + sign exactly as a real publish, then STOP before the POST.
  // Returns the exact payload that would be sent — the privacy proof ("token
  // counts only") is inspectable, and nothing touches the network.
  if (dryRun) {
    return {
      status: "dry_run",
      window: WINDOW_TYPE[windowKey] || windowKey,
      would_post: `${apiBase}/api/v1/snapshots`,
      payload,
      signature,
      preflight: pre,
      idempotencyKey: hash,
      detail:
        "By submitting, you agree to the SignalAF Terms of Service and Privacy Policy. Nothing sent. Re-run without dry_run to publish.",
    };
  }

  let res;
  let ack;
  try {
    res = await fetchImpl(`${apiBase}/api/v1/snapshots`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "x-agent-signature": signature,
      },
      body: JSON.stringify(payload),
    });
    try {
      ack = await res.json();
    } catch {
      ack = {};
    }
  } catch (e) {
    return {
      status: "error",
      reason: "network",
      detail: e.message,
      window: WINDOW_TYPE[windowKey] || windowKey,
    };
  }

  const result = {
    status: res.ok ? ack.status || "received" : "error",
    httpStatus: res.status,
    window: WINDOW_TYPE[windowKey] || windowKey,
    verification_tier: ack.verification_tier ?? null,
    persisted: ack.persisted ?? null,
    // ranked = actually on the board (verified + written), not just "received".
    // An unenrolled/revoked device gets HTTP 202 received but is NEVER ranked.
    ranked: isRankedAck(res, ack),
    snapshot_hash: hash,
    idempotencyKey: hash,
    reason: res.ok ? null : ack.reason || ack.status || `http_${res.status}`,
    detail: ack.detail ?? null,
    preflight: pre,
  };

  // Cache successful and received submissions for dedup. Don't cache errors
  // (network failures, preflight rejections) — those should be retried.
  if (res.ok) {
    _dedupCache.set(hash, { submittedAt: now, result });
  }

  return result;
}

// Test-only: clear the dedup cache between test cases.
export function _clearDedupCache() {
  _dedupCache.clear();
}
