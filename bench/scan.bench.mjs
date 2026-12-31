// Local log scanning: what `npx sigrank` and the MCP tools do on every refresh.
// Reads a generated Claude Code transcripts folder, never the real ~/.claude.
import { afterAll, bench, describe } from "vitest";
import { tokenpull, claudeAdapter } from "../adapters/tokenpull.mjs";
import { turnSeries } from "../analytics/turn-series.mjs";
import { evaluate, listTranscripts, readTranscripts, WINDOWS } from "../lib/vendor/tokenpull-integrity/integrity.mjs";
import { makeClaudeFixture, NOW } from "./fixtures.mjs";

const fx = makeClaudeFixture();
afterAll(() => fx.cleanup());

describe("claude transcripts scan", () => {
  bench("tokenpull: windowed pillars, turns and sessions", async () => {
    const r = await tokenpull({ adapter: claudeAdapter, root: fx.root, now: NOW });
    if (!r.totalMessages) throw new Error("fixture produced no messages");
  });

  bench("turnSeries: per-session turn series (no cache)", async () => {
    const r = await turnSeries({ platform: "claude", root: fx.root, cache: false });
    if (!r.sessions.length) throw new Error("fixture produced no sessions");
  });

});

// The integrity check reads transcripts through a stream, whose chunk scheduling makes
// simulated cost vary between runs. Read once here and measure only the checks.
const tx = await readTranscripts(listTranscripts([fx.root]), { now: NOW });

describe("integrity check", () => {
  bench("evaluate: all four windows", () => {
    for (const windowName of Object.keys(WINDOWS)) {
      const r = evaluate({ tx, otel: null, windowName, now: NOW });
      if (!r.population.requests && windowName === "all") throw new Error("integrity saw no requests");
    }
  });
});
