import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { renderSummary, summaryRows, useColor, NO_DATA_MESSAGE } from "../presentation/summary.mjs";
import { cascade } from "../cascade.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(HERE, "../bin/sigrank.mjs");

const CANON = { input: 1251211, output: 11296121, cacheCreate: 128196310, cacheRead: 2555179769 };
const windows = [
  { window: "30d", pillars: CANON },
  { window: "7d", pillars: { input: 1000, output: 5000, cacheCreate: 20000, cacheRead: 400000 } },
  { window: "90d", pillars: { input: 0, output: 0, cacheCreate: 0, cacheRead: 0 } },
];

test("summary snapshot (no color)", () => {
  const out = renderSummary(windows, { color: false });
  assert.equal(
    out,
    [
      "SigRank summary · claude · local token windows",
      "Window  Class               Tokens  Op Ratio (cache:in:out)    Υ Yield     SNR  Leverage  Velocity",
      "7d      IGNITER III        426,000           400 : 1 : 5.00      2,000  0.8333       400         5",
      "30d     REFINER I    2,695,923,411         2,042 : 1 : 9.03  18,436.98  0.9003   2,042.2      9.03",
      "Token counts only. Class is keyed on total tokens; metrics from the canonical cascade.",
      "",
    ].join("\n"),
  );
  assert.ok(!out.includes("\x1b["));
});

test("summary reuses cascade(): values match, empty windows skipped", () => {
  const rows = summaryRows(windows);
  assert.deepEqual(rows.map((r) => r.window), ["7d", "30d"]);
  assert.deepEqual(rows[1].cascade, cascade(CANON));
  assert.equal(rows[1].cascade.yield, 18436.98);
});

test("summary has no grades or percentiles", () => {
  const out = renderSummary(windows);
  assert.doesNotMatch(out, /percentile|\bgrade\b|\b[A-F][+-]?\s*$/im);
});

test("color mode adds ANSI only when asked; NO_COLOR / non-TTY / --no-color disable", () => {
  assert.ok(renderSummary(windows, { color: true }).includes("\x1b["));
  assert.equal(useColor({ argv: [], env: {}, isTTY: true }), true);
  assert.equal(useColor({ argv: [], env: {}, isTTY: false }), false);
  assert.equal(useColor({ argv: [], env: { NO_COLOR: "1" }, isTTY: true }), false);
  assert.equal(useColor({ argv: ["--no-color"], env: {}, isTTY: true }), false);
});

test("no logs: says so and exits 0", () => {
  assert.equal(renderSummary([]), `${NO_DATA_MESSAGE}\n`);
  const home = mkdtempSync(path.join(tmpdir(), "sigrank-summary-"));
  const out = execFileSync(process.execPath, [BIN, "summary"], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, NO_COLOR: "1" },
  });
  assert.equal(out, `${NO_DATA_MESSAGE}\n`);
});
