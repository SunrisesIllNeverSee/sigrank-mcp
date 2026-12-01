// Real turns/sessions on the board submit (owner 2026-12-01: turn = A+B = one user
// prompt + Claude's reply; messages counted separately).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { typedPrompt, tokenpull, claudeAdapter } from "../adapters/tokenpull.mjs";
import { buildPayload } from "../submit/index.mjs";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const user = (text, extra = {}) => ({
  type: "user",
  uuid: extra.uuid || Math.random().toString(36),
  sessionId: "s1",
  timestamp: "2026-11-30T10:00:00Z",
  message: { role: "user", content: text },
  ...extra,
});
const asst = (id, extra = {}) => ({
  type: "assistant",
  sessionId: "s1",
  timestamp: "2026-11-30T10:00:05Z",
  message: { id, usage: { input_tokens: 10, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
  ...extra,
});

test("typedPrompt: real prompts count (string and text-block content)", () => {
  assert.equal(typedPrompt(user("fix the bug")), true);
  assert.equal(typedPrompt(user([{ type: "text", text: "hello" }])), true);
});
test("typedPrompt: tool-result user records are not prompts", () => {
  assert.equal(typedPrompt(user([{ type: "tool_result", tool_use_id: "t1", content: "ok" }])), false);
});
test("typedPrompt: compaction summaries, meta and harness wrappers are not prompts", () => {
  assert.equal(typedPrompt(user("This session is being continued...", { isCompactSummary: true })), false);
  assert.equal(typedPrompt(user("meta", { isMeta: true })), false);
  assert.equal(typedPrompt(user("<command-name>/clear</command-name>")), false);
  assert.equal(typedPrompt(user("<local-command-stdout>x</local-command-stdout>")), false);
  assert.equal(typedPrompt(user("<system-reminder>x</system-reminder>")), false);
  assert.equal(typedPrompt(user("   ")), false);
});
test("typedPrompt: sidechain (subagent) messages are not prompts", () => {
  assert.equal(typedPrompt(user("subagent task", { isSidechain: true })), false);
});
test("typedPrompt: assistant records are never prompts", () => {
  assert.equal(typedPrompt(asst("m1")), false);
});

test("tokenpull: turns = prompts (A+B), messages counted separately, sessions distinct", async () => {
  const root = await mkdtemp(join(tmpdir(), "rt-"));
  try {
    const proj = join(root, "proj");
    await mkdir(join(proj, "s1", "subagents"), { recursive: true });
    const recs = [
      user("first prompt", { uuid: "u1" }),
      asst("m1"),
      asst("m2"), // tool loop: several API messages, still one turn
      user([{ type: "tool_result", tool_use_id: "t", content: "r" }], { uuid: "u2" }),
      asst("m3"),
      user("second prompt", { uuid: "u3" }),
      asst("m4"),
      user("summary", { uuid: "u4", isCompactSummary: true }),
      user("sidechain", { uuid: "u5", isSidechain: true }),
    ];
    await writeFile(join(proj, "s1.jsonl"), recs.map((r) => JSON.stringify(r)).join("\n"));
    // second session
    await writeFile(
      join(proj, "s2.jsonl"),
      [user("other session", { uuid: "u6", sessionId: "s2" }), asst("m5", { sessionId: "s2" })].map((r) => JSON.stringify(r)).join("\n"),
    );
    // subagent transcript: its prompts are excluded entirely
    await writeFile(
      join(proj, "s1", "subagents", "agent-a.jsonl"),
      [user("agent prompt", { uuid: "u7" }), asst("m6")].map((r) => JSON.stringify(r)).join("\n"),
    );
    // duplicate record copied into a forked file: counted once
    await writeFile(join(proj, "fork.jsonl"), JSON.stringify(user("first prompt", { uuid: "u1" })));

    const r = await tokenpull({ adapter: claudeAdapter, root, now: NOW });
    const all = r.windows.find((w) => w.window === "all");
    assert.equal(all.turns, 3); // u1, u3, u6
    assert.equal(all.sessions, 2); // s1, s2
    assert.equal(all.messages, 6); // m1..m6 billed messages, a different count
    const d7 = r.windows.find((w) => w.window === "7d");
    assert.equal(d7.turns, 3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("tokenpull: adapters without prompts() carry no turns/sessions (proxy fallback)", async () => {
  const adapter = { platform: "x", defaultRoot: () => "/x", async *messages() { yield { id: "a", ts: "2026-11-30T00:00:00Z", input: 1, output: 1, cacheCreate: 0, cacheRead: 0 }; } };
  const r = await tokenpull({ adapter, root: "/x", now: NOW });
  assert.equal(r.windows[0].turns, undefined);
});

const ident = { codename: "T", device_id: "d", agent_version: "1", public_key: "k" };
const pillars = { input: 1000, output: 5000, cacheCreate: 0, cacheRead: 10 };

test("buildPayload: real turns/sessions override the message proxy", () => {
  const p = buildPayload("30d", pillars, 800, ident, "claude", { now: NOW, turns: 90, sessions: 12 });
  assert.equal(p.raw_telemetry.turns_total, 90);
  assert.equal(p.raw_telemetry.sessions_count, 12);
  assert.equal(p.background_metrics.message_volume, 800); // messages stay separate
});
test("buildPayload: without real turns the legacy proxy is unchanged", () => {
  const p = buildPayload("30d", pillars, 800, ident, "claude", { now: NOW });
  assert.equal(p.raw_telemetry.turns_total, 800);
  assert.equal(p.raw_telemetry.sessions_count, 100);
});
test("buildPayload: sessions never exceed turns", () => {
  const p = buildPayload("30d", pillars, 800, ident, "claude", { now: NOW, turns: 3, sessions: 9 });
  assert.ok(p.raw_telemetry.sessions_count <= p.raw_telemetry.turns_total);
});

// ── review round: interrupts, image-only, turns=0 fallback, plausibility ─────
import { preflight } from "../submit/preflight.mjs";

test("typedPrompt: '[Request interrupted by user' records are not prompts", () => {
  assert.equal(typedPrompt(user("[Request interrupted by user]")), false);
  assert.equal(typedPrompt(user("[Request interrupted by user for tool use]")), false);
  assert.equal(typedPrompt(user([{ type: "text", text: "[Request interrupted by user]" }])), false);
});
test("typedPrompt: image-only prompts (no text) are not counted, same as sigrank-otel typed()", () => {
  assert.equal(typedPrompt(user([{ type: "image", source: {} }])), false);
  assert.equal(typedPrompt(user([{ type: "image", source: {} }, { type: "text", text: "what is this" }])), true);
});

test("buildPayload: turns=0 with tokens>0 is no real data, falls back to proxy (not a forced 1 turn)", () => {
  const p = buildPayload("30d", pillars, 800, ident, "claude", { now: NOW, turns: 0, sessions: 0 });
  assert.equal(p.raw_telemetry.turns_total, 800);
  assert.equal(p.raw_telemetry.sessions_count, 100);
});
test("buildPayload: turns>0 with sessions 0 (prompts without session ids) gets 1 session", () => {
  const p = buildPayload("30d", pillars, 800, ident, "claude", { now: NOW, turns: 40, sessions: 0 });
  assert.equal(p.raw_telemetry.turns_total, 40);
  assert.equal(p.raw_telemetry.sessions_count, 1);
});

test("preflight: realistic real-turn ratio (90 turns / 800 msgs / ~5M output) passes the plausibility gate", () => {
  const big = { input: 400_000, output: 5_000_000, cacheCreate: 20_000_000, cacheRead: 300_000_000 };
  const p = buildPayload("30d", big, 800, ident, "claude", { now: NOW, turns: 90, sessions: 12 });
  const pre = preflight(p);
  assert.deepEqual(pre.issues, []);
  assert.equal(pre.pass, true);
});
test("preflight: this machine's measured 7d/30d/all (turns, sessions, messages) pass", () => {
  const rows = [
    ["7d", 309, 46, 7588],
    ["30d", 1787, 199, 28998],
    ["all", 3194, 344, 59674],
  ];
  for (const [w, turns, sessions, msgs] of rows) {
    const out = msgs * 700; // ~700 output tokens per billed message
    const pl = { input: msgs * 50, output: out, cacheCreate: out * 4, cacheRead: out * 60 };
    const p = buildPayload(w, pl, msgs, ident, "claude", { now: NOW, turns, sessions });
    assert.deepEqual(preflight(p).issues, [], w);
  }
});
