// Synthetic Claude Code transcripts for the benchmarks. Deterministic (seeded PRNG,
// fixed clock) so every run reads the same bytes. Shaped like real logs: prompts,
// tool loops with several billed messages per turn, tool results, streaming copies
// of one message, sub-agent transcripts and an excluded memory-plugin folder.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const NOW = Date.parse("2026-12-01T12:00:00Z");
const DAY = 86_400_000;

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const hex = (r, n) => Array.from({ length: n }, () => Math.floor(r() * 16).toString(16)).join("");

function session(r, sid, startMs, turns, { sidechain = false } = {}) {
  const lines = [];
  let ts = startMs;
  let parent = null;
  const rec = (o) => {
    const uuid = `${hex(r, 8)}-${hex(r, 4)}-${hex(r, 4)}-${hex(r, 12)}`;
    ts += 1000 + Math.floor(r() * 20_000);
    lines.push(
      JSON.stringify({
        parentUuid: parent,
        isSidechain: sidechain,
        userType: "external",
        cwd: "/home/dev/project",
        sessionId: sid,
        version: "2.1.0",
        entrypoint: "cli",
        uuid,
        timestamp: new Date(ts).toISOString(),
        ...o,
      }),
    );
    parent = uuid;
  };
  let context = 8_000;
  for (let t = 0; t < turns; t++) {
    rec({ type: "user", message: { role: "user", content: `Please refactor module ${t} and run the tests again.` } });
    const steps = 1 + Math.floor(r() * 5);
    for (let k = 0; k < steps; k++) {
      const id = `msg_01${hex(r, 22)}`;
      const requestId = `req_011${hex(r, 21)}`;
      const usage = (output) => ({
        input_tokens: 2 + Math.floor(r() * 40),
        cache_creation_input_tokens: Math.floor(r() * 3_000),
        cache_read_input_tokens: context,
        output_tokens: output,
        service_tier: "standard",
      });
      const output = 20 + Math.floor(r() * 1_500);
      const last = k === steps - 1;
      // Streaming copy written before the final record of the same message.
      rec({
        type: "assistant",
        requestId,
        message: { id, type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: "Working on it." }], stop_reason: null, usage: usage(1) },
      });
      rec({
        type: "assistant",
        requestId,
        message: {
          id,
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-5",
          content: last ? [{ type: "text", text: "Done." }] : [{ type: "tool_use", id: `toolu_${hex(r, 20)}`, name: "Bash", input: { command: "npm test" } }],
          stop_reason: last ? "end_turn" : "tool_use",
          usage: usage(output),
        },
      });
      if (!last) rec({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_${hex(r, 20)}`, content: "ok: 313 passed" }] } });
      context += 500 + Math.floor(r() * 4_000);
    }
  }
  return lines.join("\n") + "\n";
}

/**
 * Write a transcripts folder under the OS temp dir. Sessions are spread over the
 * last ~120 days so every window (7d/30d/90d/all) holds data.
 * Returns { root, cleanup }.
 */
export function makeClaudeFixture({ projects = 4, sessionsPerProject = 8, turnsPerSession = 12, seed = 42 } = {}) {
  const base = mkdtempSync(join(tmpdir(), "sigrank-bench-"));
  const root = join(base, "projects");
  const r = rng(seed);
  for (let p = 0; p < projects; p++) {
    const dir = join(root, `-home-dev-project-${p}`);
    mkdirSync(dir, { recursive: true });
    for (let s = 0; s < sessionsPerProject; s++) {
      const sid = `${hex(r, 8)}-${hex(r, 4)}-4${hex(r, 3)}-a${hex(r, 3)}-${hex(r, 12)}`;
      const start = NOW - Math.floor(r() * 120 * DAY);
      writeFileSync(join(dir, `${sid}.jsonl`), session(r, sid, start, turnsPerSession));
      if (s % 3 === 0) {
        mkdirSync(join(dir, sid, "subagents"), { recursive: true });
        writeFileSync(join(dir, sid, "subagents", `agent-${hex(r, 8)}.jsonl`), session(r, sid, start + 60_000, 3, { sidechain: true }));
      }
    }
  }
  const mem = join(root, "-home-dev-claude-mem-observer");
  mkdirSync(mem, { recursive: true });
  writeFileSync(join(mem, "observer.jsonl"), session(r, "observer", NOW - DAY, 4));
  return { root, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}
