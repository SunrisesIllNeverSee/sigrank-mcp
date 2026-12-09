// Per-turn token series + integer-only mtime cache (analytics/turn-series.mjs).
// Temp dirs only: never touches the real ~/.sigrank-mcp.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, readdir, utimes, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { turnSeries, fnv1a } from "../analytics/turn-series.mjs";

const T = (s) => `2026-11-30T10:00:${String(s).padStart(2, "0")}Z`;
const user = (text, uuid, s, extra = {}) => ({
  type: "user", uuid, sessionId: "s1", timestamp: T(s),
  message: { role: "user", content: text }, ...extra,
});
const asst = (id, s, u) => ({
  type: "assistant", sessionId: "s1", timestamp: T(s),
  message: { id, usage: { input_tokens: u[0], output_tokens: u[1], cache_creation_input_tokens: u[2], cache_read_input_tokens: u[3] } },
});
const jsonl = (recs) => recs.map((r) => JSON.stringify(r)).join("\n") + "\n";

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "ts-"));
  const root = join(base, "projects");
  const cacheDir = join(base, "home", ".sigrank-mcp");
  await mkdir(join(root, "proj"), { recursive: true });
  return { base, root, cacheDir };
}

const claudeLog = [
  user("SECRET PROMPT ONE", "u1", 0),
  asst("m1", 1, [10, 5, 100, 0]), // partial snapshot
  asst("m1", 2, [10, 50, 100, 0]), // final snapshot wins
  asst("m2", 3, [4, 20, 0, 100]), // tool loop, same turn
  user([{ type: "tool_result", tool_use_id: "t", content: "x" }], "u2", 4),
  asst("m3", 5, [2, 8, 0, 120]),
  user("SECRET PROMPT TWO", "u3", 10),
  asst("m4", 11, [7, 9, 0, 130]),
];

test("claude fixture: ordered per-turn series, turn = A+B", async () => {
  const { base, root, cacheDir } = await setup();
  try {
    await writeFile(join(root, "proj", "s1.jsonl"), jsonl(claudeLog));
    const r = await turnSeries({ platform: "claude", root, cacheDir });
    assert.equal(r.cached, false);
    assert.equal(r.proxy, false);
    assert.equal(r.sessions.length, 1);
    const [t0, t1] = r.sessions[0].turns;
    assert.equal(r.sessions[0].turns.length, 2);
    assert.deepEqual(
      { i: t0.index, input: t0.input, output: t0.output, cc: t0.cacheCreate, cr: t0.cacheRead, n: t0.messages },
      { i: 0, input: 10 + 4 + 2, output: 50 + 20 + 8, cc: 100, cr: 100 + 120, n: 3 },
    );
    assert.equal(t0.ts, Date.parse(T(0)));
    assert.deepEqual(
      { i: t1.index, input: t1.input, output: t1.output, cr: t1.cacheRead, n: t1.messages },
      { i: 1, input: 7, output: 9, cr: 130, n: 1 },
    );
    assert.equal(r.sessions[0].session, fnv1a("s1"));
  } finally { await rm(base, { recursive: true, force: true }); }
});

test("duplicate message ids across files are deduped", async () => {
  const { base, root, cacheDir } = await setup();
  try {
    await writeFile(join(root, "proj", "s1.jsonl"), jsonl(claudeLog));
    // a resumed/forked transcript copies earlier records
    await writeFile(join(root, "proj", "s1-fork.jsonl"), jsonl(claudeLog));
    const r = await turnSeries({ platform: "claude", root, cacheDir, cache: false });
    const turns = r.sessions[0].turns;
    assert.equal(turns.length, 2);
    assert.equal(turns[0].messages, 3);
    assert.equal(turns.reduce((a, t) => a + t.output, 0), 50 + 20 + 8 + 9);
  } finally { await rm(base, { recursive: true, force: true }); }
});

test("gemini fixture: one turn per billed record, flagged proxy", async () => {
  const { base, root, cacheDir } = await setup();
  try {
    const recs = [
      { id: "g1", timestamp: T(0), usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, cachedContentTokenCount: 40, thoughtsTokenCount: 5 } },
      { id: "g1", timestamp: T(0), usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, cachedContentTokenCount: 40, thoughtsTokenCount: 5 } },
      { id: "g2", timestamp: T(9), usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 20 } },
    ];
    await writeFile(join(root, "proj", "session-a.jsonl"), jsonl(recs));
    const r = await turnSeries({ platform: "gemini", root, cacheDir });
    assert.equal(r.proxy, true);
    const turns = r.sessions[0].turns;
    assert.equal(turns.length, 2);
    assert.deepEqual(
      { input: turns[0].input, output: turns[0].output, cr: turns[0].cacheRead, cc: turns[0].cacheCreate },
      { input: 60, output: 15, cr: 40, cc: 0 },
    );
    assert.equal(turns[1].index, 1);
  } finally { await rm(base, { recursive: true, force: true }); }
});

test("cache: served on unchanged files, invalidated when mtime changes", async () => {
  const { base, root, cacheDir } = await setup();
  try {
    const f = join(root, "proj", "s1.jsonl");
    await writeFile(f, jsonl(claudeLog));
    const a = await turnSeries({ platform: "claude", root, cacheDir });
    const b = await turnSeries({ platform: "claude", root, cacheDir });
    assert.equal(a.cached, false);
    assert.equal(b.cached, true);
    assert.deepEqual(b.sessions, a.sessions);
    const future = new Date(Date.now() + 60_000);
    await utimes(f, future, future);
    const c = await turnSeries({ platform: "claude", root, cacheDir });
    assert.equal(c.cached, false);
    assert.equal((await turnSeries({ platform: "claude", root, cacheDir })).cached, true);
  } finally { await rm(base, { recursive: true, force: true }); }
});

test("cache file holds integers only and no prompt text or paths", async () => {
  const { base, root, cacheDir } = await setup();
  try {
    await writeFile(join(root, "proj", "s1.jsonl"), jsonl(claudeLog));
    await turnSeries({ platform: "claude", root, cacheDir });
    const names = await readdir(cacheDir);
    assert.equal(names.length, 1);
    const raw = await readFile(join(cacheDir, names[0]), "utf8");
    assert.ok(!raw.includes("SECRET"));
    assert.ok(!raw.includes(root));
    assert.ok(!raw.includes("s1"));
    const walk = (v) => {
      if (typeof v === "number") assert.ok(Number.isInteger(v), `non-integer ${v}`);
      else if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === "object") Object.values(v).forEach(walk);
      else assert.fail(`non-numeric value ${JSON.stringify(v)}`);
    };
    walk(JSON.parse(raw));
  } finally { await rm(base, { recursive: true, force: true }); }
});

test("unsupported platform throws", async () => {
  await assert.rejects(() => turnSeries({ platform: "codex", root: tmpdir() }), /unsupported/);
});

test("stamp ignores files the claude adapter excludes (background tooling)", async () => {
  const { base, root, cacheDir } = await setup();
  try {
    await writeFile(join(root, "proj", "s1.jsonl"), jsonl(claudeLog));
    await mkdir(join(root, "claude-mem-observer"), { recursive: true });
    const noisy = join(root, "claude-mem-observer", "o.jsonl");
    await writeFile(noisy, jsonl(claudeLog));
    assert.equal((await turnSeries({ platform: "claude", root, cacheDir })).cached, false);
    await writeFile(noisy, jsonl(claudeLog) + jsonl([user("more", "ux", 30)]));
    const again = await turnSeries({ platform: "claude", root, cacheDir });
    assert.equal(again.cached, true);
    assert.equal(again.files, 1);
  } finally { await rm(base, { recursive: true, force: true }); }
});

test("gemini: stamp and cache key follow GEMINI_DATA_DIR like the adapter", async () => {
  const { base, root, cacheDir } = await setup();
  const prev = process.env.GEMINI_DATA_DIR;
  try {
    const other = join(base, "gem");
    await mkdir(other, { recursive: true });
    const f = join(other, "session-x.jsonl");
    const rec = (id) => ({ id, timestamp: T(0), usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3 } });
    await writeFile(f, jsonl([rec("g1")]));
    process.env.GEMINI_DATA_DIR = other;
    const a = await turnSeries({ platform: "gemini", root, cacheDir });
    assert.equal(a.sessions[0].turns.length, 1);
    assert.equal((await turnSeries({ platform: "gemini", root, cacheDir })).cached, true);
    await writeFile(f, jsonl([rec("g1"), rec("g2")]));
    const future = new Date(Date.now() + 60_000);
    await utimes(f, future, future);
    const c = await turnSeries({ platform: "gemini", root, cacheDir });
    assert.equal(c.cached, false);
    assert.equal(c.sessions[0].turns.length, 2);
  } finally {
    if (prev === undefined) delete process.env.GEMINI_DATA_DIR; else process.env.GEMINI_DATA_DIR = prev;
    await rm(base, { recursive: true, force: true });
  }
});

test("claude message with missing ts joins the nearest earlier turn, no phantom turn", async () => {
  const { base, root, cacheDir } = await setup();
  try {
    const noTs = asst("m9", 3, [1, 1, 0, 0]);
    delete noTs.timestamp;
    await writeFile(join(root, "proj", "s1.jsonl"), jsonl([
      user("p1", "u1", 0), asst("m1", 1, [10, 5, 0, 0]), noTs,
      user("p2", "u2", 10), asst("m2", 11, [7, 9, 0, 0]),
    ]));
    const r = await turnSeries({ platform: "claude", root, cacheDir, cache: false });
    const turns = r.sessions[0].turns;
    assert.equal(turns.length, 2);
    assert.equal(turns[0].messages, 2);
    assert.equal(turns[1].messages, 1);
  } finally { await rm(base, { recursive: true, force: true }); }
});

test("malformed cache is a miss, not trusted", async () => {
  const { base, root, cacheDir } = await setup();
  try {
    await writeFile(join(root, "proj", "s1.jsonl"), jsonl(claudeLog));
    const good = await turnSeries({ platform: "claude", root, cacheDir });
    const [name] = await readdir(cacheDir);
    const file = join(cacheDir, name);
    const c = JSON.parse(await readFile(file, "utf8"));
    for (const bad of [
      { ...c, sessions: [{ session: 1, turns: [{ index: 0 }] }] },
      { ...c, sessions: [{ session: 1, turns: [{ ...c.sessions[0].turns[0], input: 1.5 }] }] },
      { ...c, sessions: "nope" },
      { ...c, stamp: "x" },
    ]) {
      await writeFile(file, JSON.stringify(bad));
      const r = await turnSeries({ platform: "claude", root, cacheDir });
      assert.equal(r.cached, false);
      assert.deepEqual(r.sessions, good.sessions);
    }
    await writeFile(file, "{not json");
    assert.equal((await turnSeries({ platform: "claude", root, cacheDir })).cached, false);
  } finally { await rm(base, { recursive: true, force: true }); }
});
