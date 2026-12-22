/**
 * tools/submit-verified.mjs — submit_verified tool.
 */

import { ALL_PLATFORMS } from "../adapters/index.mjs";
import { ensureIdentity, readEnrolledIdentity } from "../identity/keystore.mjs";
import { asDryRun, inDryRun } from "../lib/send-guard.mjs";
import { submitSignedWindow } from "../submit/index.mjs";
import { assertToolArgs } from "../lib/tool-args.mjs";
import { SUBMIT_OUTPUT, ANNOTATIONS } from "./_schemas.mjs";
import { accountsOf, collectMultiPlatforms, multiAbortResult } from "./_multi.mjs";
import { pullByPlatform, WINDOW_TYPE } from "./_helpers.mjs";
import { _computeReportBlock } from "./_report.mjs";
import { runIntegrity, integrityBlock, populationMatch, INTEGRITY_SERVER_ACCEPTS } from "../lib/integrity.mjs";
import { normalizeSource, OTEL_SOURCE_TAG } from "../adapters/otel.mjs";
import {
  evaluatePublication,
  measureWindow,
  otelSubmissionMeta,
  publicationFields,
  turnsBasis,
} from "../submit/publication.mjs";

export const TOOL_DEF = {
  name: "submit_verified",
  description:
    "Publish your LOCAL token runs to the SigRank board as a VERIFIED operator — the enrolled, signed path. Reads your pillars (tokenpull), builds the canonical Schema 1.0 snapshot per window, ed25519-signs it with your device key, and POSTs to /api/v1/snapshots. Requires `npx sigrank enroll` first (a bound device). Only signed submissions from a trusted device rank on the board. Token-only; the private key never leaves your machine. Publishing requires `confirm: true` (ask the user first); pass dry_run:true to inspect the exact signed payload without publishing and without confirm. Optional `integrity: true` (default off) adds a Tokenpull Integrity block to the signed snapshot: per-check flag counts and scores plus the tool version and hash, no text, line numbers or session ids (Claude only; run check_integrity first to see the detail).",
  annotations: {
    title: "Submit verified score",
    ...ANNOTATIONS.destructiveHint,
    ...ANNOTATIONS.idempotentHint,
    ...ANNOTATIONS.openWorldHint,
  },
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      window: {
        type: "string",
        enum: ["7d", "30d", "90d", "all"],
        description: "submit only this window (default: all 4)",
      },
      platform: {
        type: "string",
        enum: [...ALL_PLATFORMS, "multi"],
        description:
          "source platform (default: claude). 'multi' = combined cascade summed across all locally-detected platforms (needs 2+ active); empty windows are skipped.",
      },
      source: {
        type: "string",
        enum: ["auto", "otel", "transcripts"],
        description:
          "Default transcripts. auto/otel read the local collector (Claude only) and may publish only when every window reports complete coverage and real turns/sessions; otherwise they are dry-run preview only and the blockers are returned.",
      },
      confirm: {
        type: "boolean",
        description:
          "REQUIRED to publish: must be true, set only after the user has explicitly approved submitting. Not needed with dry_run:true.",
      },
      integrity: {
        type: "boolean",
        description:
          "default false. When true, add an `integrity` block (tool, version, hash, window, per-check flags/score/codes, flagCount) to each signed snapshot. Scores and counts only. Claude platform only. Use dry_run:true to see the block before publishing.",
      },
      dry_run: {
        type: "boolean",
        description:
          "build + sign but do NOT publish — returns the exact payload that would be POSTed (token counts only), so you can inspect before submitting",
      },
    },
  },
  outputSchema: SUBMIT_OUTPUT,
};

export async function handleSubmitVerified(args, ctx) {
  assertToolArgs(TOOL_DEF, args);
  const run = () => submitVerified(args, ctx);
  return args?.dry_run || inDryRun() ? asDryRun(run) : run();
}

async function submitVerified(args, ctx) {
  // The enrolled, signed publish path → /api/v1/snapshots (only verified rows rank).
  // A dry run only reads the identity: it must not create or repair one.
  const dry = inDryRun();
  const id = ctx.opts.identity || (dry ? readEnrolledIdentity() : ensureIdentity()) || {};
  if (!id.codename || !id.operator_id) {
    return {
      status: "not_enrolled",
      detail: dry
        ? "This device is not enrolled (no complete local identity). Dry run: nothing was sent or changed. Run `npx sigrank enroll` first."
        : "Run `npx sigrank enroll` to bind this device first.",
    };
  }
  if (!args?.dry_run && args?.confirm !== true) {
    return {
      status: "confirmation_required",
      detail:
        "submit_verified publishes to the public board. Ask the user for approval, then call again with confirm: true (or use dry_run: true to preview).",
    };
  }
  const platform = args?.platform || "claude";
  const source = normalizeSource(args?.source ?? ctx.opts.source);
  if (source !== "transcripts" && platform !== "claude") {
    return { status: "error", reason: "otel_preview_only", detail: "The collector source is Claude-only; use source: transcripts for other platforms and multi.", windows: [] };
  }
  // One clock for the pull, the integrity run and the payload, so they cover the same window.
  const now = ctx.opts.now ?? Date.now();
  const pullOpts = { ...ctx.opts, source, now };

  // Optional integrity block (default off). Claude transcripts only: the checks read
  // Claude Code logs, so a block on another platform or on the combined cascade would
  // describe data the snapshot does not contain.
  const wantIntegrity = args?.integrity === true;
  if (wantIntegrity && platform !== "claude") {
    return { status: "error", reason: "integrity_claude_only", detail: "integrity: true is available for platform: claude only.", windows: [] };
  }
  if (wantIntegrity && !args?.dry_run && !INTEGRITY_SERVER_ACCEPTS) {
    return {
      status: "error",
      reason: "integrity_not_accepted_yet",
      detail: "The board does not accept an integrity block yet (its snapshot schema is strict). Use dry_run: true to inspect the block, or publish without integrity.",
      windows: [],
    };
  }
  let integrityRun = null;
  if (wantIntegrity) {
    try {
      integrityRun = await runIntegrity({
        windows: args?.window ? [args.window] : undefined,
        roots: ctx.opts.integrity?.roots,
        dataDir: ctx.opts.integrity?.dataDir,
        now,
      });
    } catch (e) {
      return { status: "error", reason: "integrity_failed", detail: `Integrity checks failed to run: ${e.message}. Nothing was sent; retry, or submit without integrity.`, windows: [] };
    }
  }
  const integrityFor = (wk) =>
    integrityRun?.reports?.[wk] ? { integrity: integrityBlock(integrityRun.reports[wk]) } : {};

  // MULTI: the combined cross-platform cascade. The dashboard already SUMS every
  // active platform's pillars (a "claude+codex" row) but never submitted it — this
  // is that missing submission. Aggregate every locally-detected platform's pillars
  // per window and publish as platform='multi' = the operator's TOTAL usage. Empty
  // windows are skipped so a no-activity window never lands as a degenerate row.
  if (platform === "multi") {
    const { detected, failed } = await collectMultiPlatforms(pullOpts);
    if (failed.length) return multiAbortResult(failed, { codename: id.codename, operator_id: id.operator_id });
    if (detected.length < 2) {
      return {
        platform: "multi",
        codename: id.codename,
        operator_id: id.operator_id,
        status: "skipped",
        reason: "need_2_platforms",
        detail: `multi needs 2+ active platforms; found ${detected.length} (${detected.map((d) => d.platform).join(", ") || "none"}).`,
        windows: [],
      };
    }
    const winKeys = args?.window
      ? [args.window]
      : ["7d", "30d", "90d", "all"];
    const out = [];
    for (const wk of winKeys) {
      const sum = { input: 0, output: 0, cacheCreate: 0, cacheRead: 0 };
      let msgs = 0;
      // Per platform: real turns/sessions where the reader supplied them, the
      // message proxy (turns = messages, sessions = messages/8) for the rest; summed.
      let turns = 0,
        sessions = 0,
        realN = 0,
        proxyN = 0;
      for (const d of detected) {
        const w = (d.windows || []).find((x) => x.window === wk);
        if (!w) continue;
        sum.input += w.pillars.input || 0;
        sum.output += w.pillars.output || 0;
        sum.cacheCreate += w.pillars.cacheCreate || 0;
        sum.cacheRead += w.pillars.cacheRead || 0;
        msgs += w.messages || 0;
        if (turnsBasis(w) === "real") {
          turns += w.turns;
          sessions += Math.max(1, w.sessions);
          realN++;
        } else if ((w.messages || 0) > 0) {
          turns += w.messages;
          sessions += Math.max(1, Math.round(w.messages / 8));
          proxyN++;
        }
      }
      if (sum.input + sum.output + sum.cacheCreate + sum.cacheRead <= 0)
        continue; // skip empty window
      const report = _computeReportBlock(sum);
      const r = await submitSignedWindow(wk, sum, msgs, id, {
        apiBase: ctx.apiBase,
        fetchImpl: ctx.doFetch,
        platform: "multi",
        now,
        dryRun: !!args?.dry_run,
        force: !!ctx.opts.force,
        report,
        turns,
        sessions,
      });
      out.push({
        window: wk,
        pillars: sum,
        turns_source: !proxyN ? "real" : realN ? "mixed" : "proxy",
        ...r,
      });
    }
    return {
      platform: "multi",
      codename: id.codename,
      operator_id: id.operator_id,
      sources: detected.map((d) => d.platform),
      ...accountsOf(detected),
      windows: out,
    };
  }

  const pulled = await pullByPlatform(platform, pullOpts);
  // Collector claims never unlock publishing alone: cross-check against our own
  // transcript count for the same platform (and use it for turns/sessions).
  const local =
    pulled.source === OTEL_SOURCE_TAG
      ? await pullByPlatform(platform, { ...pullOpts, source: "transcripts" }).catch(() => null)
      : undefined;
  const pub = evaluatePublication(pulled, local, { window: args?.window });
  if (!pub.eligible && !args?.dry_run) {
    return {
      status: "error",
      reason: "otel_preview_only",
      detail: `Collector data is not publication-verified (blocked: ${pub.blocked.join(", ") || "all"}): ${pub.reasons.join("; ")}. Fix the collector, or publish with source: transcripts.`,
      blockers: pub.reasons,
      source: pulled.source,
      windows: [],
    };
  }
  const targets = args?.window
    ? pulled.windows.filter((w) => w.window === args.window)
    : pulled.windows;
  // An integrity block vouches for the snapshot it travels with. If the checks saw different
  // usage than the snapshot carries, do not send one that says otherwise.
  if (integrityRun && !ctx.opts.adapter) {
    const off = targets
      .map((w) => ({ window: w.window, ...populationMatch(w, integrityRun.coverage[w.window]) }))
      .filter((m) => !m.match);
    if (off.length)
      return {
        status: "error",
        reason: "integrity_population_mismatch",
        detail: `The integrity checks and this snapshot do not cover the same usage (${off.map((m) => `${m.window}: ${m.differs.join("/")}`).join("; ")}). Nothing was sent; retry, or submit without integrity.`,
        windows: [],
      };
  }
  const out = [];
  for (const w of targets) {
    // Compute the cascade report block (mode + badges + health) for this window.
    // Pure math, computed locally, submitted alongside the 4 token pillars.
    const report = _computeReportBlock(w.pillars);
    const r = await submitSignedWindow(w.window, w.pillars, w.messages, id, {
      apiBase: ctx.apiBase,
      fetchImpl: ctx.doFetch,
      platform: pulled.platform,
      now,
      dryRun: !!args?.dry_run,
      force: !!ctx.opts.force,
      report,
      ...measureWindow(w, local),
      ...integrityFor(w.window),
    });
    const sent = integrityFor(w.window);
    if (sent.integrity && r.httpStatus >= 400 && r.httpStatus < 500) {
      const why = r.detail || r.reason;
      r.reason = "integrity_block_rejected";
      r.detail = `The board rejected this snapshot with HTTP ${r.httpStatus} and it carried an integrity block (${why}). The integrity block may be the cause; retry without integrity: true.`;
    }
    out.push({
      window: w.window,
      pillars: w.pillars,
      turns_source: measureWindow(w, local).turns_source,
      ...(pulled.source === OTEL_SOURCE_TAG ? { source_meta: otelSubmissionMeta(w) } : {}),
      ...(w.accounts ? { accounts: w.accounts } : {}), // local result only; never in the payload
      ...(integrityRun ? { live_coverage: integrityRun.coverage[w.window] } : {}),
      ...r,
    });
  }
  return {
    platform: pulled.platform,
    codename: id.codename,
    operator_id: id.operator_id,
    generatedAt: pulled.generatedAt,
    source: pulled.source,
    ...accountsOf([pulled]),
    ...publicationFields(pulled, pub),
    ...(pulled.otelFallback ? { otel_fallback: pulled.otelFallback } : {}),
    windows: out,
  };
}
