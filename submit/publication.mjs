/**
 * submit/publication.mjs — the one place that decides whether a pull may be
 * published and how its turns/sessions are measured. Transcripts and the otel
 * collector both go through here.
 *
 * transcripts: always eligible (turns/sessions are real when the reader counted
 *   prompts, otherwise the message proxy applies in buildPayload).
 * otel-cc: eligible only when EVERY window has coverage.complete === true and
 *   turnsSource === "real" with turns > 0 whenever tokens > 0.
 */

const OTEL = "otel-cc";
const tokensOf = (p) =>
  (p?.input || 0) + (p?.output || 0) + (p?.cacheCreate || 0) + (p?.cacheRead || 0);

/** "real" when the window carries countable turns (>0) and sessions, else "proxy". */
export function turnsBasis(w) {
  return Number.isFinite(w?.turns) && Number.isFinite(w?.sessions) && w.turns > 0
    ? "real"
    : "proxy";
}

const TURN_TOL_FRAC = 0.1;
const TURN_TOL_ABS = 5;
const TOKEN_TOL_FRAC = 0.02; // each pillar total within 2% of the transcripts path, both ways
const PILLARS = ["input", "output", "cacheCreate", "cacheRead"];

/** Coverage fields must agree with complete:true; returns contradiction texts. */
function coverageContradictions(w) {
  const c = w.coverage;
  const out = [];
  if (c.gapDays?.length) out.push(`gap days ${c.gapDays.slice(0, 5).join(", ")}`);
  if ((c.duplicates ?? 0) !== 0) out.push(`${c.duplicates} duplicates`);
  if (c.missingRequests != null && c.missingRequests !== 0)
    out.push(`${c.missingRequests} missing requests`);
  if (w.window !== "all") {
    if (c.firstAnyMs == null || c.windowStartMs == null)
      out.push("window start / first record unknown");
    else if (c.firstAnyMs > c.windowStartMs)
      out.push("collector history starts after the window start");
  }
  return out;
}

/** Per-window reasons an otel window is not publishable ([] when it is). */
function otelWindowReasons(w, local) {
  const out = [];
  const label = w.window;
  const cov = w.coverage;
  if (!cov) out.push(`${label}: collector reported no coverage (older collector?)`);
  else if (cov.complete !== true) {
    const why = cov.reasons?.length
      ? cov.reasons.join("; ")
      : cov.gapDays?.length
        ? `gap days ${cov.gapDays.slice(0, 5).join(", ")}${cov.gapDays.length > 5 ? "…" : ""}`
        : "coverage incomplete";
    out.push(`${label}: coverage incomplete (${why})`);
  } else {
    const bad = coverageContradictions(w);
    if (bad.length)
      out.push(`${label}: coverage says complete but contradicts itself (${bad.join("; ")})`);
  }
  if (w.turnsSource !== "real" || w.turns == null || w.sessions == null)
    out.push(`${label}: no real turns/sessions from collector`);
  else if (tokensOf(w.pillars) > 0 && w.turns <= 0)
    out.push(`${label}: tokens present but turns = 0`);

  // Cross-check against our own transcript count (local === undefined: display only).
  if (local !== undefined) {
    const lw = (local?.windows || []).find((x) => x.window === w.window);
    if (!lw) out.push(`${label}: no local transcript window to cross-check`);
    else {
      const below = PILLARS.filter((k) => (w.pillars?.[k] || 0) < (lw.pillars?.[k] || 0) * (1 - TOKEN_TOL_FRAC));
      const above = PILLARS.filter((k) => (w.pillars?.[k] || 0) > (lw.pillars?.[k] || 0) * (1 + TOKEN_TOL_FRAC));
      if (below.length)
        out.push(`${label}: collector ${below.join("/")} below transcripts`);
      if (above.length)
        out.push(`${label}: collector history beyond the transcripts on disk can't be verified (${above.join("/")})`);
      if (tokensOf(lw.pillars) > 0 && turnsBasis(lw) !== "real")
        out.push(`${label}: no local transcript turns to cross-check`);
      else if (Number.isFinite(w.turns) && Number.isFinite(lw.turns)) {
        const d = Math.abs(w.turns - lw.turns);
        if (d > TURN_TOL_ABS && d > TURN_TOL_FRAC * Math.max(w.turns, lw.turns))
          out.push(`${label}: collector turns ${w.turns} disagree with local transcripts ${lw.turns}`);
      }
    }
  }
  return out;
}

/**
 * evaluatePublication(pulled, local, { window }) → { eligible, reasons, blocked }.
 * Non-otel pulls are always eligible. An otel pull needs every selected window
 * verified. `local` is the transcripts pull of the same platform: it supplies the
 * cross-check (turns within tolerance, tokens not below) and is REQUIRED for
 * publishing paths (pass null if unavailable); leave undefined for display only.
 */
export function evaluatePublication(pulled, local, opts = {}) {
  if (!pulled || pulled.source !== OTEL) return { eligible: true, reasons: [], blocked: [] };
  const windows = (pulled.windows || []).filter((w) => !opts.window || w.window === opts.window);
  if (!windows.length) return { eligible: false, reasons: ["collector returned no matching windows"], blocked: [] };
  // The collector reports one total for every account, and the tolerances below could hide a
  // small account it never saw. With several accounts, only our own logs can be published.
  if (local?.accounts?.length > 1)
    return { eligible: false, reasons: ["several Claude accounts are combined, and collector totals can't be checked per account"], blocked: windows.map((w) => w.window) };
  const per = windows.map((w) => ({ w: w.window, r: otelWindowReasons(w, local) }));
  const reasons = per.flatMap((x) => x.r);
  return { eligible: reasons.length === 0, reasons, blocked: per.filter((x) => x.r.length).map((x) => x.w) };
}

/**
 * Turns/sessions to submit for one pulled window. The collector's own counts are
 * never submitted: for an otel pull the window's numbers come from our transcript
 * count (`local` pull of the same platform); transcripts pulls use themselves.
 */
export function measureWindow(w, local) {
  const lw = local ? (local.windows || []).find((x) => x.window === w.window) : null;
  const src = lw || w;
  return { turns: src.turns, sessions: src.sessions, turns_source: turnsBasis(src) };
}

/** Compact, count-only collector summary carried in submission metadata. */
export function otelSubmissionMeta(w) {
  const c = w.coverage;
  return {
    source: OTEL,
    provenance: w.provenance ?? null,
    coverage: c
      ? { complete: c.complete, gap_days: c.gapDays?.length ?? 0, duplicates: c.duplicates ?? 0 }
      : null,
  };
}

/** Result-level fields describing eligibility, shared by submit/watch/tokenpull. */
export function publicationFields(pulled, ev = evaluatePublication(pulled)) {
  if (pulled?.source !== OTEL) return {};
  return ev.eligible
    ? { publication_eligible: true }
    : {
        publication_eligible: false,
        publication_blockers: ev.reasons,
        source_note: `Preview only: ${ev.reasons.join(" | ")}`,
      };
}
