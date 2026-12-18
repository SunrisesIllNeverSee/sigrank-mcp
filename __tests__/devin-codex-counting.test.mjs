// Counting-accuracy tests: Devin duplicate request rows, Codex .jsonl.zst logs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { devinAdapter } from "../adapters/index.mjs";
import {
  codexAdapter,
  tokenpullCodex,
  readZstText,
  rolloutStem,
} from "../adapters/tokenpull.mjs";

const have = (bin, arg) => spawnSync(bin, [arg], { stdio: "ignore" }).status === 0;
const HAS_SQLITE = have("sqlite3", "-version");
const HAS_ZSTD = have("zstd", "-V");

const msg = (reqId, input, output, cacheRead, at) =>
  JSON.stringify({
    role: "assistant",
    metadata: {
      ...(reqId ? { request_id: reqId } : {}),
      created_at: at,
      metrics: { input_tokens: input, output_tokens: output, cache_read_tokens: cacheRead },
    },
  });

async function collect(gen) {
  const out = [];
  for await (const r of gen) out.push(r);
  return out;
}

test("devin: a request stored many times is counted once", { skip: !HAS_SQLITE }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "sr-devin-dedupe-"));
  const db = join(dir, "sessions.db");
  const rows = [];
  // req-A stored 5x, req-B stored 2x (identical rows, same session)
  for (let i = 0; i < 5; i++) rows.push(["s1", msg("req-A", 1000, 100, 400, "2026-01-01T00:00:00Z")]);
  for (let i = 0; i < 2; i++) rows.push(["s1", msg("req-B", 500, 50, 0, "2026-01-02T00:00:00Z")]);
  // NULL request_id rows are distinct requests: kept, never merged
  rows.push(["s2", msg(null, 200, 20, 0, "2026-01-03T00:00:00Z")]);
  rows.push(["s2", msg(null, 200, 20, 0, "2026-01-03T00:00:00Z")]);
  // non-assistant row ignored
  rows.push(["s2", JSON.stringify({ role: "user", metadata: {} })]);
  const sql =
    "CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY, session_id TEXT, chat_message TEXT);" +
    rows
      .map(([s, m]) => `INSERT INTO message_nodes (session_id, chat_message) VALUES ('${s}', '${m.replace(/'/g, "''")}');`)
      .join("");
  execFileSync("sqlite3", [db, sql]);

  const recs = await collect(devinAdapter.records(dir));
  assert.equal(recs.length, 4, "req-A once, req-B once, two NULL-id rows kept");
  const sum = (k) => recs.reduce((a, r) => a + r[k], 0);
  assert.equal(sum("output"), 100 + 50 + 20 + 20);
  assert.equal(sum("cacheRead"), 400);
  assert.equal(sum("uncached"), 600 + 500 + 200 + 200);
});

test("rolloutStem strips .jsonl and .jsonl.zst", () => {
  assert.equal(rolloutStem("/a/b/rollout-1.jsonl"), "rollout-1");
  assert.equal(rolloutStem("/a/b/rollout-1.jsonl.zst"), "rollout-1");
});

const tokenLine = (out, ts) =>
  JSON.stringify({
    timestamp: ts,
    payload: {
      type: "token_count",
      info: { last_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: out, reasoning_output_tokens: 0 } },
    },
  });

function zstFile(path, text) {
  writeFileSync(path + ".tmp", text);
  execFileSync("zstd", ["-q", "-f", "-o", path, path + ".tmp"]);
}

test("codex: reads .jsonl.zst and dedupes against a plain copy of the same rollout", { skip: !HAS_ZSTD }, async () => {
  const root = mkdtempSync(join(tmpdir(), "sr-codex-zst-"));
  mkdirSync(join(root, "sessions", "2026"), { recursive: true });
  mkdirSync(join(root, "archived_sessions"), { recursive: true });
  // plain-only rollout: 10 output
  writeFileSync(join(root, "sessions", "2026", "rollout-plain.jsonl"), tokenLine(10, "2026-01-01T00:00:00Z") + "\n");
  // zst-only rollout: 20 + 30 output
  zstFile(
    join(root, "archived_sessions", "rollout-zst.jsonl.zst"),
    tokenLine(20, "2026-01-02T00:00:00Z") + "\n" + tokenLine(30, "2026-01-02T00:01:00Z") + "\n",
  );
  // same rollout present both plain and compressed: counted once (plain wins)
  writeFileSync(join(root, "sessions", "2026", "rollout-both.jsonl"), tokenLine(5, "2026-01-03T00:00:00Z") + "\n");
  zstFile(join(root, "archived_sessions", "rollout-both.jsonl.zst"), tokenLine(5, "2026-01-03T00:00:00Z") + "\n");

  const recs = await collect(codexAdapter.records(root));
  assert.equal(recs.reduce((a, r) => a + r.output, 0), 10 + 20 + 30 + 5);
  const res = await tokenpullCodex({ root, now: "2026-02-01T00:00:00Z" });
  assert.equal(res.windows.find((w) => w.window === "all").pillars.output, 65);
  assert.equal(res.notes, undefined);
});

test("codex: missing zstd skips .zst files and surfaces a note", async () => {
  const root = mkdtempSync(join(tmpdir(), "sr-codex-nozstd-"));
  mkdirSync(join(root, "sessions"), { recursive: true });
  writeFileSync(join(root, "sessions", "rollout-a.jsonl"), tokenLine(10, "2026-01-01T00:00:00Z") + "\n");
  writeFileSync(join(root, "sessions", "rollout-b.jsonl.zst"), "not really zstd");
  const old = process.env.SIGRANK_ZSTD_BIN;
  process.env.SIGRANK_ZSTD_BIN = join(root, "no-such-zstd");
  try {
    const res = await tokenpullCodex({ root, now: "2026-02-01T00:00:00Z" });
    assert.equal(res.windows.find((w) => w.window === "all").pillars.output, 10);
    assert.match(res.notes[0], /^1 compressed Codex log/);
    assert.match(res.notes[0], /zstd binary is not installed/);
    assert.deepEqual(await readZstText("x", { bin: join(root, "nope") }), { error: "missing" });
  } finally {
    if (old === undefined) delete process.env.SIGRANK_ZSTD_BIN;
    else process.env.SIGRANK_ZSTD_BIN = old;
  }
});

test("payload: only devin carries platform.counting_version", async () => {
  const { buildPayload } = await import("../submit/index.mjs");
  const ident = { codename: "T", device_id: "d", agent_version: "1", public_key: "k" };
  const pillars = { input: 1000, output: 5000, cacheCreate: 0, cacheRead: 10 };
  const mk = (plat) => buildPayload("30d", pillars, 800, ident, plat, { now: Date.parse("2026-12-01T12:00:00Z") });
  assert.equal(mk("devin").platform.counting_version, "devin-2");
  for (const plat of ["claude", "codex", "gemini", "other"])
    assert.equal("counting_version" in mk(plat).platform, false, plat);
});

test("codex: plain rollout in both sessions/ and archived_sessions/ is counted once", async () => {
  const root = mkdtempSync(join(tmpdir(), "sr-codex-dupdir-"));
  mkdirSync(join(root, "sessions"), { recursive: true });
  mkdirSync(join(root, "archived_sessions"), { recursive: true });
  for (const d of ["sessions", "archived_sessions"])
    writeFileSync(join(root, d, "rollout-x.jsonl"), tokenLine(7, "2026-01-01T00:00:00Z") + "\n");
  const recs = await collect(codexAdapter.records(root));
  assert.equal(recs.reduce((a, r) => a + r.output, 0), 7);
});

test("codex: zstd note counts only .zst files actually skipped", async () => {
  const root = mkdtempSync(join(tmpdir(), "sr-codex-notecount-"));
  mkdirSync(join(root, "sessions"), { recursive: true });
  writeFileSync(join(root, "sessions", "rollout-a.jsonl"), tokenLine(10, "2026-01-01T00:00:00Z") + "\n");
  writeFileSync(join(root, "sessions", "rollout-a.jsonl.zst"), "x"); // plain copy exists: not skipped
  writeFileSync(join(root, "sessions", "rollout-b.jsonl.zst"), "x");
  writeFileSync(join(root, "sessions", "rollout-c.jsonl.zst"), "x");
  const old = process.env.SIGRANK_ZSTD_BIN;
  process.env.SIGRANK_ZSTD_BIN = join(root, "no-such-zstd");
  try {
    const res = await tokenpullCodex({ root, now: "2026-02-01T00:00:00Z" });
    assert.match(res.notes[0], /^2 compressed Codex log/);
  } finally {
    if (old === undefined) delete process.env.SIGRANK_ZSTD_BIN;
    else process.env.SIGRANK_ZSTD_BIN = old;
  }
});
