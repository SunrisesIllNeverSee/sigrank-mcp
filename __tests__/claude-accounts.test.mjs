// Several Claude accounts, one operator: which folders are read, each billed message counted
// once, the same population for the integrity checks, and nothing about accounts in a payload.
// All data is synthetic and written to a temp folder.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, readFileSync, rmSync, chmodSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { claudeSources, claudeVerifierEnv, failUnreadable, isRateLimitProbe, notDefaultClaudeAccount } from "../adapters/claude-sources.mjs";
import { tokenpull, tokenpullAny, claudeAdapter } from "../adapters/tokenpull.mjs";
import { turnSeries } from "../analytics/turn-series.mjs";
import { runIntegrity, populationMatch, sourcesKey, cacheEntry, readIntegrityCache, integrityCachePath, renderIntegrityBlock, statusLine } from "../lib/integrity.mjs";
import { evaluatePublication } from "../submit/publication.mjs";
import { callTool, pullActivePlatforms } from "../tools.mjs";
import { generateIdentity } from "../keystore.mjs";

const NOW = Date.parse("2026-12-20T12:00:00Z");
const DAY = 864e5;
const at = (days, s = 0) => new Date(NOW - days * DAY + s * 1000).toISOString();
const id = (p, n) => `${p}_${String(n).padStart(20, "A")}`;

const say = (sid, n, ts, text = "please do the thing") => ({
  type: "user", uuid: `u-${n}`, parentUuid: null, sessionId: sid, timestamp: ts, entrypoint: "cli",
  message: { role: "user", content: text },
});
const reply = (sid, n, ts, u, extra = {}) => ({
  type: "assistant", uuid: `a-${n}${extra.part || ""}`, parentUuid: `u-${n}`, sessionId: sid, timestamp: ts, entrypoint: "cli",
  requestId: id("req", n),
  message: {
    id: id("msg", n), role: "assistant", model: "claude-opus-5-5", stop_reason: extra.partial ? null : "end_turn",
    content: [{ type: "text", text: extra.text || "done" }],
    usage: { input_tokens: u[0], output_tokens: u[1], cache_creation_input_tokens: u[2], cache_read_input_tokens: u[3] },
  },
});
const TMP = "/private/var/folders/ab/xyz/T";
const probe = (n) => [
  { type: "agent-setting", agentSetting: "probe", sessionId: `probe-${n}` },
  { ...say(`probe-${n}`, `p${n}`, at(1), "ok"), entrypoint: "sdk-cli", cwd: TMP },
  { ...reply(`probe-${n}`, `p${n}`, at(1, 2), [13000, 4, 0, 0], { text: "ok" }), entrypoint: "sdk-cli", cwd: TMP },
];

function put(base, rel, records) {
  const f = join(base, "projects", rel);
  mkdirSync(join(f, ".."), { recursive: true });
  writeFileSync(f, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

/** Two accounts. Session s2 was started in one and copied into the other, then continued there. */
function world() {
  const dir = mkdtempSync(join(tmpdir(), "sig-acct-"));
  const one = join(dir, "one");
  const two = join(dir, "two");
  put(one, "-p/s1.jsonl", [
    say("s1", 1, at(2)),
    reply("s1", 1, at(2, 5), [10, 5, 100, 1000], { partial: true, part: "x" }), // partial, then final
    reply("s1", 1, at(2, 6), [10, 50, 100, 1000]),
    say("s1", 2, at(40)),
    reply("s1", 2, at(40, 5), [20, 60, 200, 2000]),
  ]);
  const shared = [say("s2", 3, at(3)), reply("s2", 3, at(3, 5), [30, 70, 300, 3000])];
  put(one, "-p/s2.jsonl", shared);
  put(two, "-q/s2.jsonl", [...shared, say("s2", 4, at(1)), reply("s2", 4, at(1, 5), [40, 80, 400, 4000])]);
  put(two, "-q/s2/subagents/x.jsonl", [reply("s2", 5, at(1, 9), [5, 9, 50, 500])]);
  put(two, "-q/probe-1.jsonl", probe(1));
  put(two, "-claude-mem-observer-sessions/obs.jsonl", [say("obs", 7, at(1)), reply("obs", 7, at(1, 3), [900, 900, 900, 900])]);
  return { dir, one, two, roots: [join(one, "projects"), join(two, "projects")], done: () => rmSync(dir, { recursive: true, force: true }) };
}
const win = (r, k) => r.windows.find((w) => w.window === k);
const FULL = { input: 105, output: 269, cacheCreate: 1050, cacheRead: 10500 };

function withEnv(vars, fn) {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  const set = (o) => { for (const [k, v] of Object.entries(o)) v === undefined ? delete process.env[k] : (process.env[k] = v); };
  set(vars);
  return Promise.resolve().then(fn).finally(() => set(old));
}

test("one account: the default is ~/.claude/projects, and CLAUDE_CONFIG_DIR does not move it", () => {
  const s = claudeSources({ env: { CLAUDE_CONFIG_DIR: "/somewhere/else" }, file: "/nonexistent/x.json" });
  assert.deepEqual(s, { origin: "default", sources: [{ label: "default", root: join(homedir(), ".claude", "projects") }] });
  assert.equal(claudeAdapter.defaultRoot(), join(homedir(), ".claude", "projects"));
});

test("sources: env and file, labels, projects/ accepted, symlink and nested folders read once", () => {
  const w = world();
  try {
    const env = claudeSources({ env: { SIGRANK_CLAUDE_DIRS: `first=${w.one}, ${w.two}/projects` } });
    assert.deepEqual(env, { origin: "env", sources: [{ label: "first", root: w.roots[0] }, { label: "account 2", root: w.roots[1] }] });

    symlinkSync(w.one, join(w.dir, "link"));
    const dup = claudeSources({ env: { SIGRANK_CLAUDE_DIRS: `${w.one},${join(w.dir, "link")},${w.two}` } });
    assert.equal(dup.sources.length, 2, "a symlink to the same folder is the same account");

    const file = join(w.dir, "sources.json");
    writeFileSync(file, JSON.stringify({ claude_dirs: [w.one, { label: "work", path: w.two }] }));
    const f = claudeSources({ env: {}, file });
    assert.deepEqual(f.sources.map((s) => s.label), ["account 1", "work"]);
    assert.equal(f.origin, "file");
  } finally { w.done(); }
});

test("sources: a configured folder that cannot be read is an error, never a smaller total", async () => {
  const w = world();
  try {
    const isRead = (e) => e.code === "SIGRANK_READ_FAILED";
    assert.throws(() => claudeSources({ env: { SIGRANK_CLAUDE_DIRS: `${w.one},${w.dir}/gone` } }), isRead);
    for (const bad of ["{", "{}", '{"claude_dirs":[]}', '{"claude_dirs":[{"label":"x"}]}']) {
      writeFileSync(join(w.dir, "bad.json"), bad);
      assert.throws(() => claudeSources({ env: {}, file: join(w.dir, "bad.json") }), isRead, bad);
    }
    assert.throws(() => claudeSources({ env: { SIGRANK_CLAUDE_DIRS: `a=${w.one},a=${w.two}` } }), isRead, "duplicate labels");
    await withEnv({ SIGRANK_CLAUDE_DIRS: `${w.one},${w.dir}/gone` }, async () => {
      await assert.rejects(tokenpullAny("claude", { now: NOW }), isRead);
      await assert.rejects(tokenpullAny("codex", { now: NOW }), isRead, "the Codex estimate uses Claude's ratio");
    });
  } finally { w.done(); }
});

test("combined pull: every message once, all pillars, windows, turns and sessions", async () => {
  const w = world();
  try {
    const r = await tokenpull({ root: w.roots, now: NOW });
    assert.deepEqual(win(r, "all").pillars, FULL);
    assert.equal(win(r, "all").messages, 5);
    assert.equal(win(r, "all").turns, 4, "the copied prompt counts once; the probe is not a turn");
    assert.equal(win(r, "all").sessions, 2, "one session continued in another account is one session");
    assert.deepEqual(win(r, "30d").pillars, { input: 85, output: 209, cacheCreate: 850, cacheRead: 8500 });
    assert.equal(win(r, "7d").turns, 3);
    assert.ok(r.excludedTooling.some((x) => /rate-limit probes \(1 /.test(x)), "the exclusion is reported");

    // Same answer whichever account comes first.
    const back = await tokenpull({ root: [...w.roots].reverse(), now: NOW });
    for (const k of ["7d", "30d", "90d", "all"]) assert.deepEqual(win(back, k).pillars, win(r, k).pillars);
  } finally { w.done(); }
});

test("combined pull: split by account adds up, and a message in both is 'shared', not assigned", async () => {
  const w = world();
  try {
    const all = win(await tokenpull({ root: w.roots, now: NOW }), "all");
    assert.deepEqual(all.accounts.map((a) => [a.label, a.messages, a.turns]), [["account 1", 2, 2], ["account 2", 2, 1], ["shared", 1, 1]]);
    for (const k of Object.keys(FULL)) assert.equal(all.accounts.reduce((n, a) => n + a.pillars[k], 0), FULL[k]);
  } finally { w.done(); }
});

test("one account: same shape as before, no account fields", async () => {
  const w = world();
  try {
    const r = await tokenpull({ root: w.roots[0], now: NOW });
    assert.equal(r.root, w.roots[0]);
    assert.ok(!("accounts" in r) && !("roots" in r) && !("accounts" in r.windows[0]));
    assert.deepEqual(win(r, "all").pillars, { input: 60, output: 180, cacheCreate: 600, cacheRead: 6000 });
  } finally { w.done(); }
});

test("copies: an all-zero or partial copy never replaces the real numbers, in either order", async () => {
  const real = reply("s", 9, at(1), [7, 90, 70, 700]);
  const zero = reply("f", 9, at(1), [0, 0, 0, 0]);
  const partial = reply("f", 9, at(1), [7, 2, 70, 700], { partial: true });
  for (const other of [zero, partial])
    for (const [a, b] of [[real, other], [other, real]]) {
      const dir = mkdtempSync(join(tmpdir(), "sig-copy-"));
      try {
        put(dir, "-p/a.jsonl", [a]);
        put(dir, "-p/b.jsonl", [b]);
        const r = await tokenpull({ root: join(dir, "projects"), now: NOW });
        assert.deepEqual(win(r, "all").pillars, { input: 7, output: 90, cacheCreate: 70, cacheRead: 700 });
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
});

test("rate-limit probe: only the exact background signature is dropped", () => {
  const text = (rs) => rs.map((r) => JSON.stringify(r)).join("\n");
  assert.equal(isRateLimitProbe(text(probe(1))), true);
  const [h, q, a] = probe(1);
  assert.equal(isRateLimitProbe(text([q, a])), false, "no agent record");
  assert.equal(isRateLimitProbe(text([{ ...h, agentSetting: "reviewer" }, q, a])), false, "another agent");
  assert.equal(isRateLimitProbe(text([h, { ...q, message: { content: "ok, now fix the bug" } }, a])), false, "a real prompt");
  for (const cwd of ["/srv/project", `${TMP}/work`, undefined]) assert.equal(isRateLimitProbe(text([h, { ...q, cwd }, { ...a, cwd }])), false, `run in ${cwd}`);
  assert.equal(isRateLimitProbe(text([h, { ...q, entrypoint: "cli" }, a])), false, "typed in a terminal");
  assert.equal(isRateLimitProbe(text([h, { ...q, entrypoint: "claude-desktop" }, { ...a, entrypoint: "claude-desktop" }])), true, "started by the desktop app's hooks");
  assert.equal(isRateLimitProbe(text([h, q, a, { ...q, message: { content: "ok" } }])), false, "asked more than once");
});

test("integrity reads the same usage as the snapshot, and says what was never confirmed live", async () => {
  const w = world();
  const data = join(w.dir, "data");
  mkdirSync(data);
  // The collector saw account 2's own requests (and the probe); nothing from account 1.
  const row = (n, ts, u, sid = "s2") => JSON.stringify({ kind: "logs", name: "claude_code.api_request", time: String(BigInt(Date.parse(ts)) * 1000000n), attrs: { request_id: id("req", n), "session.id": sid, input_tokens: u[0], output_tokens: u[1], cache_creation_tokens: u[2], cache_read_tokens: u[3], query_source: "main" } }).replace('"name":', '"event":"claude_code.api_request","name":');
  writeFileSync(join(data, "otel.jsonl"), [row(4, at(1, 5), [40, 80, 400, 4000]), row(5, at(1, 9), [5, 9, 50, 500]), row("p1", at(1, 2), [13000, 4, 0, 0], "probe-1"), row(7, at(1, 3), [900, 900, 900, 900], "obs"), row(8, at(1, 4), [1, 2, 3, 4], "deleted")].join("\n") + "\n");
  try {
    const run = await runIntegrity({ roots: w.roots, dataDir: data, now: NOW });
    const pulled = await tokenpull({ root: w.roots, now: NOW });
    for (const k of ["7d", "30d", "90d", "all"]) {
      assert.deepEqual(run.coverage[k].transcript_pillars, win(pulled, k).pillars, k);
      assert.deepEqual(populationMatch(win(pulled, k), run.coverage[k]), { match: true, differs: [] });
      assert.equal(run.reports[k].population.storedOnly, 0, "only what the snapshot contains is checked");
      assert.equal(run.coverage[k].recorded_without_transcript, 1, "a lost transcript is reported; background tooling is not");
    }
    const c = run.coverage.all;
    assert.equal(c.complete, false);
    assert.equal(c.requests, 5);
    assert.equal(c.confirmed_live, 2);
    assert.deepEqual(c.accounts.map((a) => [a.label, a.requests, a.confirmed_live]).sort(), [["account 1", 2, 0], ["account 2", 2, 2], ["shared", 1, 0]]);
    assert.match(c.note, /Incomplete history: 40%/);
    assert.deepEqual(populationMatch({ pillars: { ...FULL, input: 9e6 } }, c).differs, ["input"]);
  } finally { w.done(); }
});

test("configured accounts reach every reader: tools, turn series, verifiers, cache key", async () => {
  const w = world();
  try {
    const before = sourcesKey();
    await withEnv({ SIGRANK_CLAUDE_DIRS: `one=${w.one},two=${w.two}` }, async () => {
      const t = await callTool("tokenpull", {}, { now: NOW });
      assert.deepEqual(t.windows.find((x) => x.window === "all").pillars, FULL);
      assert.deepEqual(t.claude_accounts, ["one", "two"]);
      const s = await turnSeries({ platform: "claude", cache: false });
      assert.equal(s.sessions.flatMap((x) => x.turns).reduce((n, x) => n + x.output, 0), FULL.output);
      assert.deepEqual(claudeVerifierEnv("claude"), { CLAUDE_CONFIG_DIR: `${w.one},${w.two}` });
      assert.equal(claudeVerifierEnv("codex"), undefined);
      assert.equal(notDefaultClaudeAccount(), true);
      assert.notEqual(sourcesKey(), before, "a new account makes the cached integrity result stale");
    });
    assert.equal(notDefaultClaudeAccount("codex"), false);
  } finally { w.done(); }
});

test("submit: combined numbers are signed; accounts, labels and coverage stay local", async () => {
  const w = world();
  const identity = { ...generateIdentity({ device_id: "1f0c9a4e-2b6d-4a1c-9e3f-7d5b2a8c4e10" }), codename: "TestOp", operator_id: "op_1" };
  try {
    await withEnv({ SIGRANK_CLAUDE_DIRS: `secretlabel=${w.one},two=${w.two}` }, async () => {
      const opts = { apiBase: "http://test.local", identity, now: NOW, integrity: { roots: w.roots, dataDir: join(w.dir, "none") } };
      const r = await callTool("submit_verified", { dry_run: true, integrity: true }, opts);
      const all = r.windows.find((x) => x.window === "all_time" || x.window === "all");
      assert.equal(all.payload.raw_telemetry.tokens_output, FULL.output);
      assert.equal(all.payload.raw_telemetry.turns_total, 4);
      assert.equal(all.live_coverage.complete, false);
      assert.deepEqual(r.claude_accounts, ["secretlabel", "two"]);
      for (const x of r.windows) assert.ok(!/secretlabel|account \d|claude_accounts|"accounts"|"shared"|live_coverage/.test(JSON.stringify(x.payload)), "nothing about accounts is signed or sent");

      // Checks pointed at one account while the snapshot holds both: refuse, send nothing.
      let posts = 0;
      const bad = await callTool("submit_verified", { confirm: true, integrity: true }, { ...opts, integrity: { ...opts.integrity, roots: [w.roots[0]] }, fetchImpl: async () => { posts++; return new Response("{}"); } });
      assert.equal(bad.reason, "integrity_population_mismatch");
      assert.equal(posts, 0);
    });
  } finally { w.done(); }
});

test("integrity worker: the cached result covers every configured account and is tied to that list", () => {
  const w = world();
  try {
    const home = join(w.dir, "home");
    const cache = join(w.dir, "cache");
    mkdirSync(home);
    const worker = new URL("../lib/integrity-worker.mjs", import.meta.url).pathname;
    const env = { ...process.env, HOME: home, SIGRANK_INTEGRITY_DIR: cache, SIGRANK_CLAUDE_DIRS: `${w.one},${w.two}` };
    execFileSync(process.execPath, [worker], { env });
    const c = JSON.parse(readFileSync(join(cache, "integrity-last.json"), "utf8"));
    assert.equal(c.sources, sourcesKey(w.roots));
    assert.notEqual(c.sources, sourcesKey(w.roots[0]));
    assert.deepEqual(Object.keys(c.windows), ["7d", "30d", "90d", "all"]);
  } finally { w.done(); }
});

// ── Unreadable logs, copies without ids, and what the checks are compared on ──

test("unreadable folder or file inside a configured account stops every path; a vanished one does not", { skip: process.getuid?.() === 0 }, async () => {
  const w = world();
  const isRead = (e) => e.code === "SIGRANK_READ_FAILED";
  const identity = { ...generateIdentity({ device_id: "1f0c9a4e-2b6d-4a1c-9e3f-7d5b2a8c4e10" }), codename: "TestOp", operator_id: "op_1" };
  try {
    for (const target of [join(w.roots[1], "-q"), join(w.roots[1], "-q/s2.jsonl")]) {
      chmodSync(target, 0);
      try {
        await assert.rejects(tokenpull({ root: w.roots, now: NOW }), isRead);
        await withEnv({ SIGRANK_CLAUDE_DIRS: `${w.one},${w.two}` }, async () => {
          await assert.rejects(tokenpullAny("codex", { now: NOW }), isRead);
          await assert.rejects(turnSeries({ platform: "claude", cache: false }), isRead);
          let posts = 0;
          const opts = { apiBase: "http://test.local", identity, now: NOW, fetchImpl: async () => { posts++; return new Response("{}"); } };
          await assert.rejects(callTool("submit_verified", { confirm: true }, opts), isRead);
          assert.equal(posts, 0);
          const active = await pullActivePlatforms({}, { now: NOW, detectClients: async () => ["codex"] });
          assert.ok(active.failed.some((f) => f.platform === "claude"), "auto-detection reports the account instead of dropping it");
        });
      } finally { chmodSync(target, 0o700); }
    }
    // The unconfigured single-account default keeps its old behaviour.
    chmodSync(join(w.roots[0], "-p/s2.jsonl"), 0);
    assert.equal(win(await tokenpull({ root: w.roots[0], now: NOW }), "all").messages, 2);
  } finally { chmodSync(join(w.roots[0], "-p/s2.jsonl"), 0o600); w.done(); }
});

test("one configured account in another folder is found even when auto-detection misses Claude", async () => {
  const w = world();
  try {
    await withEnv({ SIGRANK_CLAUDE_DIRS: w.two }, async () => {
      const r = await pullActivePlatforms({}, { now: NOW, detectClients: async () => ["omp"] });
      assert.ok(r.active.some((a) => a.platform === "claude"));
    });
  } finally { w.done(); }
});

test("copies without message ids or prompt uuids are counted once", async () => {
  const w = world();
  try {
    const p = say("s9", 9, at(1)); delete p.uuid;
    const a = reply("s9", 9, at(1, 1), [1, 2, 3, 4]); delete a.message.id; delete a.uuid;
    const b = reply("s9", 10, at(1, 2), [5, 6, 7, 8]); delete b.message.id;
    put(w.one, "-n/s9.jsonl", [p, a, b]);
    put(w.two, "-n/s9.jsonl", [p, a, b]);
    const all = win(await tokenpull({ root: w.roots, now: NOW }), "all");
    assert.deepEqual(all.pillars, { input: 111, output: 277, cacheCreate: 1060, cacheRead: 10512 });
    assert.equal(all.turns, 5);
  } finally { w.done(); }
});

test("copies: finished beats a later unfinished one in the same file; equal outputs do not depend on order", async () => {
  const one = async (files) => {
    const dir = mkdtempSync(join(tmpdir(), "sig-copy2-"));
    try {
      files.forEach((recs, i) => put(dir, `-p/${i}.jsonl`, recs));
      return win(await tokenpull({ root: join(dir, "projects"), now: NOW }), "all").pillars;
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  const full = reply("s", 9, at(1), [7, 90, 70, 700]);
  assert.deepEqual(await one([[full, reply("s", 9, at(1, 1), [7, 3, 70, 700], { partial: true })]]), { input: 7, output: 90, cacheCreate: 70, cacheRead: 700 });
  const other = reply("s", 9, at(1), [9, 90, 60, 500]);
  assert.deepEqual(await one([[full], [other]]), await one([[other], [full]]));
});

test("population check: a small account missing from the checks is caught, by id and by amount", async () => {
  const w = world();
  try {
    const pulled = await tokenpull({ root: w.roots, now: NOW });
    const less = await runIntegrity({ roots: [w.roots[0]], dataDir: join(w.dir, "none"), now: NOW });
    const m = populationMatch(win(pulled, "all"), less.coverage.all);
    assert.equal(m.match, false);
    assert.ok(m.differs.includes("messages") && m.differs.includes("input"));
    // Same amounts, different messages.
    const swapped = { pillars: win(pulled, "all").pillars, messageIds: new Set(["x", "y", "z", "p", "q"]) };
    const whole = await runIntegrity({ roots: w.roots, dataDir: join(w.dir, "none"), now: NOW });
    assert.deepEqual(populationMatch(swapped, whole.coverage.all).differs, ["messages"]);
    // A tiny account next to a large one stays under any percentage; the folder list does not.
    const many = Object.assign({ pillars: whole.coverage.all.transcript_pillars }, { messageIds: whole.coverage.all.messageIds, readFrom: [w.roots[0]] });
    assert.deepEqual(populationMatch(many, whole.coverage.all).differs, ["accounts"]);
    const empty = Object.assign({ pillars: many.pillars }, { messageIds: many.messageIds, readFrom: w.roots, usedFrom: [w.roots[0]] });
    assert.deepEqual(populationMatch(empty, whole.coverage.all).differs, ["accounts"], "same folders, one came up empty");
    assert.ok(!/messageIds|msg_/.test(JSON.stringify([pulled, whole.coverage])), "ids are never part of any output");
  } finally { w.done(); }
});

test("an agent called probe that does work is counted", () => {
  const text = (rs) => rs.map((r) => JSON.stringify(r)).join("\n");
  const [h, q, a] = probe(1);
  const msg = (over, usage) => ({ ...a, message: { ...a.message, ...over, usage: { ...a.message.usage, ...usage } } });
  assert.equal(isRateLimitProbe(text([h, q, msg({ content: [{ type: "thinking", thinking: "" }, { type: "text", text: "ok" }] }, { output_tokens: 300 })])), true);
  assert.equal(isRateLimitProbe(text([h, q, msg({ content: [{ type: "text", text: "risky" }] })])), false);
  assert.equal(isRateLimitProbe(text([h, q, msg({ content: [{ type: "tool_use", name: "Bash" }] })])), false);
  assert.equal(isRateLimitProbe(text([h, q, msg({}, { output_tokens: 5000 })])), false);
  assert.equal(isRateLimitProbe(text([h, q, msg({}, { input_tokens: 200000 })])), false);
  assert.equal(isRateLimitProbe(text([h, q, a, msg({ id: "msg_other" })])), false);
  assert.equal(isRateLimitProbe(text([h, q, msg({ model: "<synthetic>", content: [{ type: "text", text: "API Error: the request could not be completed" }] }, { input_tokens: 0, output_tokens: 0 })])), true, "a probe that failed");
});

test("TUI cache: hidden once the account list changes, and incomplete history is visible", async () => {
  const w = world();
  try {
    const run = await runIntegrity({ roots: w.roots, dataDir: join(w.dir, "none"), now: NOW });
    const windows = Object.fromEntries(Object.entries(run.reports).map(([k, r]) => [k, cacheEntry(r, run.coverage[k])]));
    const dir = join(w.dir, "cache");
    mkdirSync(dir);
    await withEnv({ SIGRANK_CLAUDE_DIRS: `${w.one},${w.two}` }, () => {
      writeFileSync(integrityCachePath(dir), JSON.stringify({ at: NOW, sources: sourcesKey(), windows }));
      const c = readIntegrityCache(dir);
      assert.match(renderIntegrityBlock(c, { now: NOW }).at(-1), /^live\s+0%\s+0%\s+0%\s+0%/);
      assert.match(statusLine(c, "7d"), /incomplete history, 0% confirmed live/);
    });
    await withEnv({ SIGRANK_CLAUDE_DIRS: w.one }, () => assert.equal(readIntegrityCache(dir), null));
  } finally { w.done(); }
});

test("the label shared is reserved", () => {
  const w = world();
  try {
    assert.throws(() => claudeSources({ env: { SIGRANK_CLAUDE_DIRS: `Shared=${w.one},b=${w.two}` } }), /reserved/);
  } finally { w.done(); }
});

test("a log folder that disappears is a failure; one deleted log file is not", () => {
  const w = world();
  const gone = Object.assign(new Error("x"), { code: "ENOENT" });
  try {
    assert.doesNotThrow(() => failUnreadable(join(w.roots[0], "-p/deleted.jsonl"), gone));
    assert.throws(() => failUnreadable(join(w.dir, "unmounted/projects"), gone), (e) => e.code === "SIGRANK_READ_FAILED");
    assert.throws(() => failUnreadable(join(w.dir, "unmounted/projects/-p/s.jsonl"), gone), (e) => e.code === "SIGRANK_READ_FAILED");
  } finally { w.done(); }
});

test("collector totals are never published for several accounts", () => {
  const coverage = { complete: true, duplicates: 0, gapDays: [], firstAnyMs: 1, windowStartMs: 2, missingRequests: 0, reasons: [] };
  const w = { window: "7d", pillars: { input: 100, output: 100, cacheCreate: 100, cacheRead: 100 }, turns: 5, sessions: 1, turnsSource: "real", coverage };
  const local = { windows: [w] };
  assert.equal(evaluatePublication({ source: "otel-cc", windows: [w] }, local).eligible, true);
  const r = evaluatePublication({ source: "otel-cc", windows: [w] }, { ...local, accounts: ["a", "b"] });
  assert.deepEqual([r.eligible, r.blocked], [false, ["7d"]]);
});

test("one-folder tools are left out when a single other account is configured", async () => {
  const w = world();
  try {
    await withEnv({ SIGRANK_CLAUDE_DIRS: w.two }, () => assert.equal(notDefaultClaudeAccount(), true));
  } finally { w.done(); }
});

test("a session copied into another account is scored once by the human-likelihood check", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sig-human-"));
  try {
    const recs = [];
    for (let i = 0; i < 12; i++) recs.push(say("h", 100 + i, at(1, i * 600), `look at case ${i} and tell me what differs`), reply("h", 100 + i, at(1, i * 600 + 30), [3, 200 + i, 50, 500]));
    put(join(dir, "a"), "-p/h.jsonl", recs);
    put(join(dir, "b"), "-q/h.jsonl", recs.slice(0, 20));
    const run = (roots) => runIntegrity({ roots, windows: ["all"], dataDir: join(dir, "none"), now: NOW }).then((r) => r.reports.all.checks.human_likelihood);
    const one = await run([join(dir, "a", "projects")]);
    const both = await run([join(dir, "a", "projects"), join(dir, "b", "projects")]);
    assert.equal(one.coverage.typedPrompts, 12);
    assert.deepEqual(both.coverage, one.coverage);
    assert.equal(both.sessionsScored, one.sessionsScored);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
