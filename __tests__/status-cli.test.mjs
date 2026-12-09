// sigrank status [--quiet]. Temp dirs only; HOME is redirected.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = resolve(dirname(fileURLToPath(import.meta.url)), "../bin/sigrank.mjs");
const T = (s) => `2026-11-30T10:${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}Z`;
function session(sid, turns) {
  const recs = [];
  turns.forEach((u, i) => {
    recs.push({ type: "user", uuid: `${sid}-u${i}`, sessionId: sid, timestamp: T(i * 10), message: { role: "user", content: `p${i}` } });
    recs.push({ type: "assistant", sessionId: sid, timestamp: T(i * 10 + 1), message: { id: `${sid}-m${i}`, usage: { input_tokens: u[0], output_tokens: u[1], cache_creation_input_tokens: u[2], cache_read_input_tokens: u[3] } } });
  });
  return recs.map((r) => JSON.stringify(r)).join("\n") + "\n";
}
async function home(files) {
  const h = await mkdtemp(join(tmpdir(), "status-"));
  const proj = join(h, ".claude", "projects", "proj");
  await mkdir(proj, { recursive: true });
  for (const [n, c] of Object.entries(files)) await writeFile(join(proj, n), c);
  return h;
}
const run = (h, args) =>
  spawnSync(process.execPath, [BIN, ...args], {
    encoding: "utf8",
    env: { ...process.env, HOME: h, GEMINI_DATA_DIR: join(h, "gemini"), NO_COLOR: "1" },
  });

const healthy = [[200, 800, 5000, 0], [100, 700, 0, 6000], [100, 650, 0, 6500], [100, 600, 0, 7000]];
const thrashing = [...healthy, [100, 40, 0, 60000]];

test("quiet: silent and exit 0 when healthy", async () => {
  const r = run(await home({ "a.jsonl": session("s", healthy) }), ["status", "--quiet"]);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
});

test("quiet: one line when the latest turn thrashes", async () => {
  const r = run(await home({ "a.jsonl": session("s", thrashing) }), ["status", "--quiet"]);
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim().split("\n").length, 1);
  assert.match(r.stdout, /thrash/);
  assert.doesNotMatch(r.stdout, /\u001b/);
});

test("quiet: exit 0 and silent with no logs or bad logs", async () => {
  const none = run(await mkdtemp(join(tmpdir(), "status-")), ["status", "--quiet"]);
  assert.equal(none.status, 0);
  assert.equal(none.stdout, "");
  const bad = run(await home({ "a.jsonl": "{not json\n\u0000\u0000garbage" }), ["status", "--quiet"]);
  assert.equal(bad.status, 0);
  assert.equal(bad.stdout, "");
});

test("plain: summary with a session, message without logs, no prompt text", async () => {
  const r = run(await home({ "a.jsonl": session("s", thrashing) }), ["status"]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /5 turns/);
  assert.match(r.stdout, /cache-hit rate/);
  assert.match(r.stdout, /yield delta/);
  assert.doesNotMatch(r.stdout, /p0|proj|\.jsonl/);
  const none = run(await mkdtemp(join(tmpdir(), "status-")), ["status"]);
  assert.equal(none.status, 0);
  assert.match(none.stdout, /no local session logs/);
});

test("quiet --hook: empty when healthy, systemMessage JSON when thrash, exit 0", async () => {
  const ok = run(await home({ "a.jsonl": session("s", healthy) }), ["status", "--quiet", "--hook"]);
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout, "");
  const bad = run(await home({ "a.jsonl": session("s", thrashing) }), ["status", "--quiet", "--hook"]);
  assert.equal(bad.status, 0);
  const j = JSON.parse(bad.stdout);
  assert.deepEqual(Object.keys(j), ["systemMessage"]);
  assert.match(j.systemMessage, /thrash/);
});
