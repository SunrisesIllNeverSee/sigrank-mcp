// diagnose_cascade `session` / `window_size` args. Temp dirs only; HOME and GEMINI_DATA_DIR are redirected.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = await mkdtemp(join(tmpdir(), "dsess-"));
process.env.HOME = join(base, "home");
process.env.GEMINI_DATA_DIR = join(base, "gemini");
const { handleDiagnoseCascade, TOOL_DEF } = await import("../tools/diagnose-cascade.mjs");

const T = (s) => `2026-11-30T10:${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}Z`;
const jsonl = (recs) => recs.map((r) => JSON.stringify(r)).join("\n") + "\n";
function claudeSession(sid, startSec, turns) {
  const recs = [];
  turns.forEach((u, i) => {
    const s = startSec + i * 10;
    recs.push({ type: "user", uuid: `${sid}-u${i}`, sessionId: sid, timestamp: T(s), message: { role: "user", content: `p${i}` } });
    recs.push({ type: "assistant", sessionId: sid, timestamp: T(s + 1), message: { id: `${sid}-m${i}`, usage: { input_tokens: u[0], output_tokens: u[1], cache_creation_input_tokens: u[2], cache_read_input_tokens: u[3] } } });
  });
  return jsonl(recs);
}

const PILLARS = "1000 5000 2000 90000";

test("omitted session: output has no session_health and is unchanged", async () => {
  const r = await handleDiagnoseCascade({ text: PILLARS });
  assert.equal("session_health" in r, false);
  assert.deepEqual(Object.keys(r), ["pillars", "cascade", "diagnosis", "summary"]);
  const again = await handleDiagnoseCascade({ text: PILLARS });
  assert.deepEqual(r, again);
  await assert.rejects(() => handleDiagnoseCascade({}), /requires a non-empty `text`/);
});

test("input schema stays backward compatible", () => {
  assert.deepEqual(Object.keys(TOOL_DEF.inputSchema.properties), ["text", "session", "window_size"]);
  assert.equal(TOOL_DEF.inputSchema.properties.window_size.minimum, 2);
  assert.equal(TOOL_DEF.inputSchema.properties.window_size.maximum, 10);
});

test("session=latest with fixtures", async () => {
  const proj = join(process.env.HOME, ".claude", "projects", "proj");
  await mkdir(proj, { recursive: true });
  const older = [[100, 500, 50, 5000], [100, 400, 0, 6000]];
  const latest = [
    [200, 800, 5000, 0], // cold first turn
    [100, 700, 0, 6000], // flow
    [100, 650, 0, 6500], // flow
    [100, 40, 0, 60000], // thrash
    [9000, 100, 0, 1000], // wander
    [100, 600, 0, 7000],
    [100, 900, 0, 8000],
  ];
  await writeFile(join(proj, "a.jsonl"), claudeSession("older", 0, older));
  await writeFile(join(proj, "b.jsonl"), claudeSession("newer", 600, latest));

  const r = await handleDiagnoseCascade({ session: "latest" });
  const h = r.session_health;
  assert.equal(h.platform, "claude");
  assert.equal(h.proxy, false);
  assert.equal(h.recent_rank, 1);
  assert.equal(h.sessions_available, 2);
  assert.equal(h.turns, 7);
  assert.equal(h.states.thrash, 1);
  assert.equal(h.states.wander, 1);
  assert.equal(h.states.flow + h.states.wander + h.states.thrash, 7);
  assert.equal(typeof h.cache_hit_rate, "number");
  assert.equal(typeof h.bloat_ratio, "number");
  assert.equal(h.yield_delta.window_size, 3);
  assert.equal(Number.isInteger(h.session), true);
  assert.deepEqual(Object.keys(h.explanations), ["flow", "wander", "thrash"]);
  assert.equal(h.thresholds.thrash_max_output_tokens, 300);
  assert.ok(Array.isArray(r.diagnosis));
  // privacy: nothing but numbers, enums and canned text
  const json = JSON.stringify(h);
  assert.ok(!json.includes(proj) && !json.includes("newer") && !/p\d/.test(json.replace(/explanations.*/, "")));

  // index 2 is the older session; window_size is honoured; out of range is an error object
  const r2 = await handleDiagnoseCascade({ session: 2, window_size: 2 });
  assert.equal(r2.session_health.turns, 2);
  assert.equal(r2.session_health.yield_delta, null);
  const r3 = await handleDiagnoseCascade({ session: 1, window_size: 2 });
  assert.equal(r3.session_health.yield_delta.window_size, 2);
  await assert.rejects(() => handleDiagnoseCascade({ session: 9 }), /session_out_of_range/);

  // session-only: pillars are the session totals, finite, no parse warnings
  assert.equal(r.pillars.output, 800 + 700 + 650 + 40 + 100 + 600 + 900);
  assert.ok(Number.isFinite(r.cascade.yield_));

  // numeric string session is coerced
  const r5 = await handleDiagnoseCascade({ session: "2" });
  assert.equal(r5.session_health.recent_rank, 2);
  await assert.rejects(() => handleDiagnoseCascade({ session: "0" }), /session/);

  // text + session disagree: text wins, a warning says so
  const r6 = await handleDiagnoseCascade({ session: "latest", text: PILLARS });
  assert.equal(r6.pillars.input, 1000);
  assert.ok(r6.cascade.warnings.some((w) => w.startsWith("session_totals_differ_from_text")));
  // text equal to the session totals: no warning
  const r7 = await handleDiagnoseCascade({ session: "latest", text: JSON.stringify({ input: r.pillars.input, output: r.pillars.output, cacheCreate: r.pillars.cacheCreate, cacheRead: r.pillars.cacheRead }) });
  assert.ok(!(r7.cascade.warnings || []).some((w) => w.startsWith("session_totals_differ_from_text")));
});

test("zero-token session and empty input do not break", async () => {
  const home3 = join(base, "home3");
  const proj = join(home3, ".claude", "projects", "z");
  await mkdir(proj, { recursive: true });
  await writeFile(join(proj, "z.jsonl"), claudeSession("zero", 0, [[0, 0, 0, 0], [0, 0, 0, 0]]));
  const prev = process.env.HOME;
  process.env.HOME = home3;
  try {
    const r = await handleDiagnoseCascade({ session: "latest" });
    assert.deepEqual(r.pillars, { input: 0, output: 0, cacheCreate: 0, cacheRead: 0 });
    assert.ok(Array.isArray(r.diagnosis));
    assert.equal(r.session_health.turns, 2);
  } finally {
    process.env.HOME = prev;
  }
  await assert.rejects(() => handleDiagnoseCascade({ text: "" }), /requires a non-empty `text`/);
  await assert.rejects(() => handleDiagnoseCascade({ session: null }), /requires a non-empty `text`/);
});

test("invalid window_size and session are rejected", async () => {
  for (const w of [1, 11, 2.5, "3"])
    await assert.rejects(() => handleDiagnoseCascade({ session: "latest", window_size: w }), /window_size/);
  await assert.rejects(() => handleDiagnoseCascade({ text: PILLARS, window_size: 3 }), /needs `session`/);
  for (const s of [0, -1, "newest", 1.5])
    await assert.rejects(() => handleDiagnoseCascade({ session: s }), /session/);
});

test("Gemini sessions are flagged proxy", async () => {
  // Isolate: point HOME at an empty dir so no Claude sessions exist, so the tool falls back to Gemini.
  const home2 = join(base, "home2");
  await mkdir(join(home2, ".claude", "projects"), { recursive: true });
  const gem = join(base, "gemini");
  await mkdir(gem, { recursive: true });
  const rec = (i) => ({ id: `g${i}`, timestamp: T(i * 5), usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, cachedContentTokenCount: 40 } });
  await writeFile(join(gem, "session-a.jsonl"), jsonl([0, 1, 2, 3].map(rec)));
  const prev = process.env.HOME;
  process.env.HOME = home2;
  try {
    const r = await handleDiagnoseCascade({ session: "latest" });
    if (r.status === "error") assert.fail(JSON.stringify(r));
    assert.equal(r.session_health.platform, "gemini");
    assert.equal(r.session_health.proxy, true);
    assert.equal(r.session_health.turns, 4);
    for (const k of ["input", "output", "cacheCreate", "cacheRead"]) assert.ok(Number.isFinite(r.pillars[k]), k);
  } finally {
    process.env.HOME = prev;
  }
});
