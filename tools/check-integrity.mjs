/**
 * tools/check-integrity.mjs — check_integrity tool.
 *
 * Read-only Tokenpull Integrity: runs the vendored checks over your LOCAL Claude Code
 * transcripts and stored collector rows. Nothing is sent or signed.
 */

import { INTEGRITY_OUTPUT, ANNOTATIONS } from "./_schemas.mjs";
import {
  INTEGRITY_WINDOWS,
  runIntegrity,
  windowView,
  flagCount,
  overallLine,
} from "../lib/integrity.mjs";

export const TOOL_DEF = {
  name: "check_integrity",
  description:
    "Run Tokenpull Integrity over your LOCAL data and report, per window (7d/30d/90d/all-time), each check's result: flags, score, flag codes, and a few samples as transcript-file ordinal + line number. Checks cover record integrity, agreement between transcripts and the live collector, cache pumping, and double counting. A flag means 'worth a look', not 'cheating'. Reads Claude Code session logs and stored collector rows on this machine; no text, paths or session ids are returned, and nothing is sent or signed. Returns the tool version and hash so a run can be reproduced. To attach a scores-and-counts summary to a signed submission, use submit_verified with integrity: true.",
  annotations: { title: "Check integrity", ...ANNOTATIONS.readOnlyHint, ...ANNOTATIONS.openWorldHint },
  inputSchema: {
    type: "object",
    properties: {
      window: {
        type: "string",
        enum: ["7d", "30d", "90d", "all"],
        description: "check only this window (default: all 4)",
      },
    },
  },
  outputSchema: INTEGRITY_OUTPUT,
};

export async function handleCheckIntegrity(args, ctx) {
  const windows = args?.window !== undefined ? [args.window] : INTEGRITY_WINDOWS;
  if (!INTEGRITY_WINDOWS.includes(windows[0])) {
    return { status: "error", reason: "bad_window", detail: `window must be one of ${INTEGRITY_WINDOWS.join(", ")}.` };
  }
  const io = ctx?.opts?.integrity || {};
  const res = await runIntegrity({ windows, roots: io.roots, dataDir: io.dataDir, now: ctx?.opts?.now ?? io.now });
  const reps = windows.map((w) => res.reports[w]);
  const total = reps.reduce((n, r) => n + flagCount(r), 0);
  return {
    tool: res.tool,
    version: res.version,
    hash: res.hash,
    overall:
      reps.length === 1
        ? overallLine(reps[0])
        : `${total} flag${total === 1 ? "" : "s"} across ${reps.length} windows · ${res.tool} v${res.version} (${res.hash}) · a flag means worth a look, not cheating · local only, nothing sent`,
    windows: reps.map((r) => windowView(r, res.coverage[r.window])),
  };
}
