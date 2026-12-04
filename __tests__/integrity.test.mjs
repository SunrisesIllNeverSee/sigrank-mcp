// Tokenpull Integrity in sigrank-mcp: vendored pin, check_integrity (read-only),
// submit_verified's optional integrity block (byte-identical when off), TUI status cache.
// All data is synthetic and written to a temp folder.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callTool, TOOLS } from "../tools.mjs";
import { generateIdentity } from "../keystore.mjs";
import { canonicalJson, verifyPayload } from "../identity/sign.mjs";
import {
  VENDORED_SHA256,
  INTEGRITY_HASH,
  INTEGRITY_VERSION,
  INTEGRITY_WINDOWS,
  integrityBlock,
  runIntegrity,
  statusLine,
  readIntegrityCache,
  cacheEntry,
  refreshIntegrityInBackground,
  acquireIntegrityLock,
  releaseIntegrityLock,
  integrityLockHeld,
  checkView,
  retryInMinutes,
  writeIntegrityAttempt,
  RETRY_MS,
  renderIntegrityBlock,
  checkLabel,
  ageLabel,
  CACHE_TTL_MS,
} from "../lib/integrity.mjs";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const iso = (ms) => new Date(ms).toISOString();
const SECRET_SID = "session-secret-abc123";

// One session of clean turns plus two planted flaws (malformed line, impossible context).
function world() {
  const root = mkdtempSync(join(tmpdir(), "sig-integ-"));
  const proj = join(root, "projects", "-p");
  const data = join(root, "data");
  mkdirSync(proj, { recursive: true });
  mkdirSync(data);
  const lines = [];
  let parent = null;
  for (let i = 0; i < 8; i++) {
    const ms = NOW - 2 * 864e5 + i * 60e3;
    const bad = i === 6;
    lines.push({ type: "user", uuid: `u${i}`, parentUuid: parent, sessionId: SECRET_SID, timestamp: iso(ms - 1000), message: { role: "user", content: "private prompt text" } });
    lines.push({
      type: "assistant", uuid: `a${i}`, parentUuid: `u${i}`, sessionId: SECRET_SID, timestamp: iso(ms),
      requestId: `req_${String(i).padStart(20, "A")}`,
      message: {
        id: `msg_${String(i).padStart(20, "B")}`, role: "assistant", stop_reason: "end_turn",
        model: "claude-opus-5-5",
        usage: { input_tokens: 3, output_tokens: 200 + i * 50, cache_read_input_tokens: bad ? 2_000_000 : 20000 + i * 1500, cache_creation_input_tokens: 1500 },
      },
    });
    parent = `a${i}`;
  }
  const text = lines.map((l, i) => (i === 11 ? "{broken json" : JSON.stringify(l)));
  writeFileSync(join(proj, `${SECRET_SID}.jsonl`), text.join("\n") + "\n");
  return { roots: [join(root, "projects")], dataDir: data, root };
}

const mockAdapter = {
  platform: "claude",
  defaultRoot: () => "/mock",
  async *messages() {
    yield { id: "a", sid: "s1", ts: "2026-11-29T00:00:00Z", input: 100, output: 200, cacheCreate: 300, cacheRead: 400, file: "p/s1" };
  },
};
const enrolled = { ...generateIdentity({ device_id: "1f0c9a4e-2b6d-4a1c-9e3f-7d5b2a8c4e10" }), codename: "TestOp", operator_id: "op_1" };
const subOpts = (w, extra = {}) => ({ apiBase: "http://test.local", adapter: mockAdapter, identity: enrolled, now: NOW, integrity: { roots: w.roots, dataDir: w.dataDir }, ...extra });

test("vendored files are byte-identical to the pinned source", () => {
  for (const [name, want] of Object.entries(VENDORED_SHA256)) {
    const sha = createHash("sha256").update(readFileSync(new URL(`../lib/vendor/tokenpull-integrity/${name}`, import.meta.url))).digest("hex");
    assert.equal(sha, want, name);
  }
  assert.match(INTEGRITY_HASH, /^[0-9a-f]{16}$/);
  assert.equal(INTEGRITY_HASH, "62deaa86ac08746e", "toolHash over integrity.mjs + humanlike.mjs + model");
  assert.throws(() => readFileSync(new URL("../lib/vendor/tokenpull-integrity/crossadapter.mjs", import.meta.url)), "dev-only file is not vendored");
});

test("check_integrity is registered, read-only, and follows the tool conventions", () => {
  const t = TOOLS.find((x) => x.name === "check_integrity");
  assert.ok(t, "registered");
  assert.equal(t.annotations.readOnlyHint, true);
  assert.deepEqual(t.inputSchema.properties.window.enum, ["7d", "30d", "90d", "all"]);
  assert.equal(typeof t.description, "string");
  assert.equal(t.outputSchema.type, "object");
});

test("check_integrity: per-window checks, flags caught, samples are ordinal + line only", async () => {
  const w = world();
  try {
    const r = await callTool("check_integrity", {}, { now: NOW, integrity: { roots: w.roots, dataDir: w.dataDir } });
    assert.equal(r.version, INTEGRITY_VERSION);
    assert.equal(r.hash, INTEGRITY_HASH);
    assert.equal(r.windows.length, INTEGRITY_WINDOWS.length);
    const w7 = r.windows.find((x) => x.window === "7d");
    assert.ok(w7.flags >= 2, "planted flaws flagged");
    assert.ok(w7.checks.record_integrity.codes.malformed_json >= 1);
    assert.ok(w7.checks.record_integrity.codes.context_over_limit >= 1);
    assert.match(w7.overall, /flags? across/);
    for (const c of Object.values(w7.checks)) {
      for (const s of c.sample || []) assert.deepEqual(Object.keys(s).sort(), ["code", "file", "line"]);
    }
    // nothing private in the output
    const text = JSON.stringify(r);
    assert.ok(!text.includes(SECRET_SID) && !text.includes("private prompt text") && !text.includes(w.root));
    assert.ok(!/ingerprint/.test(text), "request-set fingerprints stay out of check_integrity");
    assert.ok("human_likelihood" in w7.checks && "double_counting" in w7.checks);
    // single window
    const one = await callTool("check_integrity", { window: "7d" }, { now: NOW, integrity: { roots: w.roots, dataDir: w.dataDir } });
    assert.equal(one.windows.length, 1);
    const bad = await callTool("check_integrity", { window: "1y" }, { now: NOW, integrity: { roots: w.roots, dataDir: w.dataDir } });
    assert.equal(bad.status, "error");
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

test("check_integrity iterates the checks the tool reports (no hardcoded list)", async () => {
  const w = world();
  try {
    const run = await runIntegrity({ windows: ["7d"], roots: w.roots, dataDir: w.dataDir, now: NOW });
    const r = await callTool("check_integrity", { window: "7d" }, { now: NOW, integrity: { roots: w.roots, dataDir: w.dataDir } });
    assert.deepEqual(Object.keys(r.windows[0].checks), Object.keys(run.reports["7d"].checks));
    // a check added later flows through both views
    const extra = { ...run.reports["7d"], checks: { ...run.reports["7d"].checks, human_likelihood: { flags: 3, score: 0.5, codes: { x: 3 }, sample: [{ code: "x", file: 1, line: 2, note: "n" }] } } };
    const b = integrityBlock(extra);
    assert.deepEqual(b.checks.human_likelihood, { flags: 3, score: 0.5, codes: { x: 3 } });
    assert.equal(b.flagCount, Object.values(extra.checks).reduce((n, c) => n + (Number.isFinite(c.flags) ? c.flags : 0), 0));
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

test("integrityBlock: scores and counts only, exact shape", async () => {
  const w = world();
  try {
    const run = await runIntegrity({ windows: ["7d"], roots: w.roots, dataDir: w.dataDir, now: NOW });
    const b = integrityBlock(run.reports["7d"]);
    assert.deepEqual(Object.keys(b).sort(), ["checks", "flagCount", "hash", "tool", "version", "window"]);
    for (const c of Object.values(b.checks)) {
      assert.deepEqual(Object.keys(c).sort(), ["codes", "flags", "score"]);
      assert.ok(Object.values(c.codes).every(Number.isFinite));
    }
    const text = JSON.stringify(b);
    assert.ok(!/"(sample|file|line|sid|path)"/.test(text));
    assert.ok(!/ingerprint|dayFingerprints|requestsCopied|distribution|calibration/.test(text), "counts/scores/codes only");
    assert.ok("human_likelihood" in b.checks && "double_counting" in b.checks);
    assert.ok(!text.includes(SECRET_SID) && !text.includes(w.root));
    // source_agreement had no collector rows: reported as not run, not as zero flags
    assert.equal(b.checks.source_agreement.flags, null);
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

test("submit_verified: integrity off leaves the signed payload byte-identical", async () => {
  const w = world();
  try {
    const base = await callTool("submit_verified", { window: "all", dry_run: true }, subOpts(w));
    const off = await callTool("submit_verified", { window: "all", dry_run: true, integrity: false }, subOpts(w));
    const p0 = base.windows[0], p1 = off.windows[0];
    assert.equal(p0.status, "dry_run");
    assert.ok(!("integrity" in p0.payload));
    assert.equal(canonicalJson(p0.payload), canonicalJson(p1.payload));
    assert.equal(p0.signature, p1.signature);
    assert.equal(p0.payload.agent.snapshot_hash, p1.payload.agent.snapshot_hash);
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

test("submit_verified: integrity on shows the block in dry_run, signed with the payload", async () => {
  const w = world();
  try {
    const off = await callTool("submit_verified", { window: "all", dry_run: true }, subOpts(w));
    const on = await callTool("submit_verified", { window: "all", dry_run: true, integrity: true }, subOpts(w));
    const p = on.windows[0].payload;
    assert.ok(p.integrity, "block present");
    assert.equal(p.integrity.window, "all");
    assert.equal(p.integrity.hash, INTEGRITY_HASH);
    assert.ok(p.integrity.flagCount >= 2);
    assert.notEqual(p.agent.snapshot_hash, off.windows[0].payload.agent.snapshot_hash, "block is part of the signed bytes");
    assert.ok(verifyPayload(p, on.windows[0].signature, p.agent.public_key), "signature verifies over the payload with the block");
    // everything else in the payload is unchanged
    const { integrity, ...rest } = p;
    const stripped = { ...rest, agent: { ...rest.agent, snapshot_hash: "" } };
    const ref = { ...off.windows[0].payload, agent: { ...off.windows[0].payload.agent, snapshot_hash: "" } };
    assert.equal(canonicalJson(stripped), canonicalJson(ref));
    assert.ok(!JSON.stringify(p.integrity).includes(SECRET_SID));
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

test("submit_verified: integrity publish POSTs the signed block; non-claude refused", async () => {
  const w = world();
  try {
    let body = null;
    const fetchImpl = async (_u, init) => { body = JSON.parse(init.body); return { ok: true, status: 202, json: async () => ({ status: "received" }) }; };
    const pub = await callTool("submit_verified", { window: "all", confirm: true, integrity: true }, subOpts(w, { fetchImpl }));
    assert.notEqual(pub.status, "error");
    assert.ok(body?.integrity, "block is in the POSTed body");
    assert.equal(body.integrity.hash, INTEGRITY_HASH);
    assert.ok(!JSON.stringify(body.integrity).includes(SECRET_SID));
    // flag off: the POSTed body has no integrity key
    body = null;
    await callTool("submit_verified", { window: "all", confirm: true }, subOpts(w, { fetchImpl, force: true }));
    assert.ok(body && !("integrity" in body));
    const other = await callTool("submit_verified", { window: "all", dry_run: true, integrity: true, platform: "codex" }, subOpts(w));
    assert.equal(other.reason, "integrity_claude_only");
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

test("TUI status line and cache: 'not checked' until a result exists", () => {
  assert.equal(statusLine(null, "7d"), "integrity: not checked · 7d");
  const cache = { at: NOW, windows: { "7d": { flags: 5, version: "0.1.0", hash: "x" }, "30d": { flags: 1, version: "0.1.0", hash: "x" } } };
  assert.equal(statusLine(cache, "7d"), "integrity: 5 flags · checked 7d · v0.1.0");
  assert.equal(statusLine(cache, "30d"), "integrity: 1 flag · checked 30d · v0.1.0");
  assert.equal(statusLine(cache, "90d"), "integrity: not checked · 90d");
  const dir = mkdtempSync(join(tmpdir(), "sig-integ-cache-"));
  try {
    assert.equal(readIntegrityCache(dir), null);
    writeFileSync(join(dir, "integrity-last.json"), JSON.stringify(cache));
    assert.deepEqual(readIntegrityCache(dir), cache);
    writeFileSync(join(dir, "integrity-last.json"), "{not json");
    assert.equal(readIntegrityCache(dir), null);
    assert.deepEqual(cacheEntry({ version: "0.1.0", hash: "h", checks: { a: { flags: 2 }, b: { status: "not_run" } } }), { flags: 2, version: "0.1.0", hash: "h", checks: { a: 2, b: null } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("background refresh: never blocks, honors TTL and opt-out", () => {
  const dir = mkdtempSync(join(tmpdir(), "sig-integ-bg-"));
  try {
    const calls = [];
    const fake = (cmd, args) => {
      calls.push([cmd, args]);
      const handlers = {};
      return { on: (e, f) => { handlers[e] = f; }, unref: () => {}, fire: () => handlers.exit?.() };
    };
    assert.equal(refreshIntegrityInBackground(null, { dir, env: { SIGRANK_NO_INTEGRITY: "1" }, spawnFn: fake }), null);
    assert.equal(refreshIntegrityInBackground(null, { dir, env: { CI: "true" }, spawnFn: fake }), null);
    assert.equal(calls.length, 0);
    let done = 0;
    const child = refreshIntegrityInBackground(() => { done++; }, { dir, env: {}, now: NOW, spawnFn: fake });
    assert.ok(child, "stale/missing cache starts a worker");
    assert.match(calls[0][1][0], /integrity-worker\.mjs$/);
    assert.equal(done, 0, "returns before the worker finishes");
    child.fire();
    assert.equal(done, 1);
    writeFileSync(join(dir, "integrity-last.json"), JSON.stringify({ at: NOW - 1000, windows: {} }));
    assert.equal(refreshIntegrityInBackground(null, { dir, env: {}, now: NOW, spawnFn: fake }), null, "fresh cache: no worker");
    assert.ok(CACHE_TTL_MS > 0);
    // a throwing spawn never reaches the caller
    writeFileSync(join(dir, "integrity-last.json"), JSON.stringify({ at: 0, windows: {} }));
    assert.equal(refreshIntegrityInBackground(null, { dir, env: {}, now: NOW, spawnFn: () => { throw new Error("boom"); } }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("worker lock: one at a time, stale locks are replaced, note is surfaced", () => {
  const dir = mkdtempSync(join(tmpdir(), "sig-integ-lock-"));
  try {
    const live = () => true, dead = () => false;
    assert.equal(acquireIntegrityLock(dir, { pid: 111, now: NOW, alive: live }), true);
    assert.equal(acquireIntegrityLock(dir, { pid: 222, now: NOW + 1000, alive: live }), false, "live lock blocks a second worker");
    assert.equal(integrityLockHeld(dir, { now: NOW + 1000, alive: live }), true);
    // refresh does not spawn while a worker holds the lock
    let spawned = 0;
    assert.equal(refreshIntegrityInBackground(null, { dir, env: {}, now: NOW + 1000, alive: live, spawnFn: () => { spawned++; return {}; } }), null);
    assert.equal(spawned, 0);
    assert.equal(acquireIntegrityLock(dir, { pid: 222, now: NOW + 1000, alive: dead }), true, "dead pid: stale, taken over");
    assert.equal(acquireIntegrityLock(dir, { pid: 333, now: NOW + 3_600_000, alive: live }), true, "too old: stale, taken over");
    releaseIntegrityLock(dir, 999); // not the owner: no-op
    assert.equal(integrityLockHeld(dir, { now: NOW + 3_600_000, alive: live }), true);
    releaseIntegrityLock(dir, 333);
    assert.equal(integrityLockHeld(dir, { now: NOW + 3_600_000, alive: live }), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const v = checkView({ flags: 1, score: 0.9, codes: { likely_scripted_session: 1 }, calibration: { auc: 0.9, note: "calibrated on one operator; false-alarm rate on other operators not yet measured" }, sample: [] });
  assert.match(v.note, /calibrated on one operator/);
  assert.ok(!("calibration" in v));
  assert.ok(!("note" in checkView({ flags: 0, score: 1, codes: {}, sample: [] })));
});

// ── TUI matrix block: render snapshots ──────────────────────────────────────────
const E = (checks) => ({ flags: 0, version: "0.1.0", hash: "62deaa86ac08746e", checks });
const CLEAN = { record_integrity: 0, source_agreement: 0, cache_pumping: 0, human_likelihood: 0, double_counting: 0 };
const mk = (per) => ({ at: NOW - 2 * 3600_000, windows: Object.fromEntries(Object.entries(per).map(([w, c]) => [w, E(c)])) });
const strip = (t) => t.replace(/\x1b\[[0-9;]*m/g, "");
const tag = (n) => (t) => `<${n}>${t}</${n}>`;
const painters = { ok: tag("g"), flag: tag("a"), off: tag("d"), head: tag("b") };

const lines = (cache, o) => renderIntegrityBlock(cache, { now: NOW, ...o }).map((l) => l.trimEnd());

test("integrity block: clean snapshot", () => {
  assert.deepEqual(lines(mk({ "7d": CLEAN, "30d": CLEAN, "90d": CLEAN, all: CLEAN })), [
    "INTEGRITY  v0.1.0 · 62deaa86 · checked 2h ago",
    "           7d    30d   90d   all",
    "records     ✓     ✓     ✓     ✓",
    "sources     ✓     ✓     ✓     ✓",
    "cache       ✓     ✓     ✓     ✓",
    "human       ✓     ✓     ✓     ✓",
    "double      ✓     ✓     ✓     ✓",
  ]);
});

test("integrity block: flagged snapshot, unknown check keeps its (shortened) key", () => {
  const flagged = { ...CLEAN, record_integrity: 3, cache_pumping: 12, brand_new_check_name: 1 };
  assert.deepEqual(lines(mk({ "7d": flagged, "30d": CLEAN, "90d": CLEAN, all: CLEAN })), [
    "INTEGRITY  v0.1.0 · 62deaa86 · checked 2h ago",
    "            7d    30d   90d   all",
    "records      3     ✓     ✓     ✓",
    "sources      ✓     ✓     ✓     ✓",
    "cache       12     ✓     ✓     ✓",
    "human        ✓     ✓     ✓     ✓",
    "double       ✓     ✓     ✓     ✓",
    "brand ne     1     –     –     –",
  ]);
  assert.equal(checkLabel("brand_new_check_name"), "brand ne");
  assert.equal(checkLabel("record_integrity"), "records");
});

test("integrity block: a check that did not run shows a dim dash, never a flag or a tick", () => {
  const out = lines(mk({ "7d": { ...CLEAN, source_agreement: null }, "30d": CLEAN }));
  assert.equal(out[3], "sources     –     ✓");
  const colored = renderIntegrityBlock(mk({ "7d": { ...CLEAN, source_agreement: null, cache_pumping: 2 } }), { now: NOW, color: painters });
  assert.ok(colored[3].includes("<d>"), "not-run cell is dim");
  assert.ok(colored[4].includes("<a>"), "flag count is amber");
  assert.ok(colored[2].includes("<g>"), "clean tick is green");
  assert.ok(!colored.join("").includes("red"), "never red");
});

test("integrity block: falls back to one line when narrow or short, and 'not checked' without a cache", () => {
  const c = mk({ "7d": { ...CLEAN, record_integrity: 5 }, "30d": CLEAN });
  c.windows["7d"].flags = 5;
  assert.deepEqual(lines(c, { width: 30 }), ["integrity: 5 flags · checked 7d · v0.1.0"]);
  assert.deepEqual(lines(c, { rows: 3 }), ["integrity: 5 flags · checked 7d · v0.1.0"]);
  assert.deepEqual(lines(c, { rows: 0 }), []);
  assert.deepEqual(lines(null), ["INTEGRITY  not checked"]);
  // a cache from before per-check cells existed has no matrix: single line
  const old = { at: NOW, windows: { "7d": { flags: 2, version: "0.1.0", hash: "x" } } };
  assert.deepEqual(lines(old), ["integrity: 2 flags · checked 7d · v0.1.0"]);
});

test("integrity block: NO_COLOR / plain mode has no ANSI", () => {
  const out = renderIntegrityBlock(mk({ "7d": { ...CLEAN, cache_pumping: 4, source_agreement: null } }), { now: NOW, color: null }).join("\n");
  assert.equal(out, strip(out));
  assert.ok(!out.includes("\x1b"));
  assert.equal(ageLabel(30_000), "just now");
  assert.equal(ageLabel(5 * 60_000), "5m ago");
  assert.equal(ageLabel(3 * 86400_000), "3d ago");
});

test("backoff: a failed attempt blocks respawn for 30 min, then retries; TUI says 'check failed'", () => {
  const dir = mkdtempSync(join(tmpdir(), "sig-integ-bo-"));
  try {
    let spawned = 0;
    const fake = () => { spawned++; return { on() {}, unref() {} }; };
    writeIntegrityAttempt(dir, false, NOW);
    assert.equal(retryInMinutes(dir, NOW + 10 * 60_000), 20);
    assert.equal(refreshIntegrityInBackground(null, { dir, env: {}, now: NOW + 10 * 60_000, spawnFn: fake }), null);
    assert.equal(spawned, 0);
    assert.equal(retryInMinutes(dir, NOW + RETRY_MS + 1), 0);
    assert.ok(refreshIntegrityInBackground(null, { dir, env: {}, now: NOW + RETRY_MS + 1, spawnFn: fake }), "retries after the window");
    assert.equal(spawned, 1);
    // spawning records an unfinished attempt, which also backs off
    assert.ok(retryInMinutes(dir, NOW + RETRY_MS + 2) > 0);
    writeIntegrityAttempt(dir, true, NOW);
    assert.equal(retryInMinutes(dir, NOW + 1), 0, "a successful attempt never blocks");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(lines(null, { retryIn: 12 }), ["INTEGRITY  integrity: check failed · retry in 12m"]);
  assert.deepEqual(lines(null, { retryIn: 0 }), ["INTEGRITY  not checked"]);
});

test("lock takeover race: two takeovers of a stale lock yield one worker", () => {
  const dir = mkdtempSync(join(tmpdir(), "sig-integ-race-"));
  try {
    assert.equal(acquireIntegrityLock(dir, { pid: 1, now: NOW + 3_540_000, alive: () => true }), true);
    let nested = false, bGot = null;
    const alive = (pid) => {
      if (pid === 2) return true; // B is live once it holds the lock
      if (!nested) { // A is mid-takeover when B completes its own takeover
        nested = true;
        bGot = acquireIntegrityLock(dir, { pid: 2, now: NOW + 3_600_000, alive: (p) => p === 2 });
      }
      return false; // pid 1 is dead
    };
    const aGot = acquireIntegrityLock(dir, { pid: 3, now: NOW + 3_600_000, alive });
    assert.equal(bGot, true);
    assert.equal(aGot, false, "A must not remove B's fresh lock");
    assert.equal(JSON.parse(readFileSync(join(dir, "integrity-worker.lock"), "utf8")).pid, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("integrity block cells: 99+ is padded from its own length; empty window is bad_window", async () => {
  const out = lines(mk({ "7d": { ...CLEAN, cache_pumping: 250 }, "30d": CLEAN }));
  assert.equal(out[4], "cache      99+    ✓");
  const bad = await callTool("check_integrity", { window: "" }, { now: NOW });
  assert.equal(bad.reason, "bad_window");
});

test("submit_verified: integrity failure and board rejection are explicit", async () => {
  const w = world();
  try {
    const broken = await callTool("submit_verified", { window: "all", dry_run: true, integrity: true }, subOpts(w, { integrity: { roots: 5, dataDir: w.dataDir } }));
    assert.equal(broken.reason, "integrity_failed");
    const reject = async () => ({ ok: false, status: 422, json: async () => ({ reason: "invalid_payload" }) });
    const r = await callTool("submit_verified", { window: "all", confirm: true, integrity: true }, subOpts(w, { fetchImpl: reject, force: true }));
    assert.equal(r.windows[0].reason, "integrity_block_rejected");
    assert.match(r.windows[0].detail, /integrity block/);
    const r2 = await callTool("submit_verified", { window: "all", confirm: true }, subOpts(w, { fetchImpl: reject, force: true }));
    assert.equal(r2.windows[0].reason, "invalid_payload", "no integrity block: reason untouched");
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});
