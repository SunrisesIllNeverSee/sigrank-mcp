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

/** "real" when the window carries countable turns+sessions, else "proxy". */
export function turnsBasis(w) {
  const tokens = tokensOf(w?.pillars);
  return Number.isFinite(w?.turns) &&
    Number.isFinite(w?.sessions) &&
    (tokens === 0 || w.turns > 0)
    ? "real"
    : "proxy";
}

/** Per-window reasons an otel window is not publishable ([] when it is). */
function otelWindowReasons(w) {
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
  }
  if (w.turnsSource !== "real" || w.turns == null || w.sessions == null)
    out.push(`${label}: no real turns/sessions from collector`);
  else if (tokensOf(w.pillars) > 0 && w.turns <= 0)
    out.push(`${label}: tokens present but turns = 0`);
  return out;
}

/**
 * evaluatePublication(pulled) → { eligible, reasons }.
 * Non-otel pulls are always eligible; an otel pull needs every window verified.
 */
export function evaluatePublication(pulled) {
  if (!pulled || pulled.source !== OTEL) return { eligible: true, reasons: [] };
  const windows = pulled.windows || [];
  if (!windows.length) return { eligible: false, reasons: ["collector returned no windows"] };
  const reasons = windows.flatMap(otelWindowReasons);
  return { eligible: reasons.length === 0, reasons };
}

/** Turns/sessions to submit for one pulled window, with their basis. */
export function measureWindow(w) {
  return { turns: w.turns, sessions: w.sessions, turns_source: turnsBasis(w) };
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
export function publicationFields(pulled) {
  if (pulled?.source !== OTEL) return {};
  const ev = evaluatePublication(pulled);
  return ev.eligible
    ? { publication_eligible: true }
    : {
        publication_eligible: false,
        publication_blockers: ev.reasons,
        source_note: `Preview only: ${ev.reasons.join(" | ")}`,
      };
}

/**
 * payloadProvenance(meta) — what, if anything, is added to the SIGNED payload to
 * describe the source. The board's ingest schema is strict at every level, so a
 * new key would reject the submission: this returns null until the board accepts
 * one. Switch it on here (and only here); buildPayload calls it.
 */
export function payloadProvenance(_meta) {
  return null;
}
