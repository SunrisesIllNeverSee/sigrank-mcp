// Help, misspelled flags and invalid arguments must never send, enroll or change anything.
// Every command runs in a throwaway HOME with a fake identity; fetch is replaced by a
// local recorder (fixtures/capture-fetch.mjs), so nothing can reach the network.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { generateIdentity } from "../identity/keystore.mjs";
import { parseCli } from "../lib/cli-args.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BIN = join(ROOT, "bin", "sigrank.mjs");
const CAPTURE = pathToFileURL(join(ROOT, "__tests__", "fixtures", "capture-fetch.mjs")).href;

// enrolled: true | false (no keystore) | "incomplete" (binding only in a backup, so a
// repairing read would rewrite identity.json).
function world({ enrolled = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sig-cli-"));
  const home = join(dir, "home");
  const repo = join(dir, "repo");
  mkdirSync(join(home, ".claude", "projects", "-p"), { recursive: true });
  mkdirSync(repo);
  execFileSync("git", ["init", "-q"], { cwd: repo });
  if (enrolled) {
    mkdirSync(join(home, ".sigrank-mcp"));
    const id = { ...generateIdentity(), codename: "TEST-OP", operator_id: "op-test" };
    const file = join(home, ".sigrank-mcp", "identity.json");
    if (enrolled === "incomplete") {
      writeFileSync(`${file}.bak-1`, JSON.stringify(id));
      writeFileSync(file, JSON.stringify({ ...id, codename: null, operator_id: null }));
    } else writeFileSync(file, JSON.stringify(id));
  }
  const ts = (s) => new Date(Date.now() - 3600_000 + s * 1000).toISOString();
  const base = { sessionId: "s1", entrypoint: "cli" };
  writeFileSync(
    join(home, ".claude", "projects", "-p", "s1.jsonl"),
    [
      { ...base, type: "user", uuid: "u1", parentUuid: null, timestamp: ts(0), message: { role: "user", content: "hello" } },
      {
        ...base, type: "assistant", uuid: "a1", parentUuid: "u1", timestamp: ts(5), requestId: "req_AAAAAAAAAAAAAAAAAAA1",
        message: {
          id: "msg_AAAAAAAAAAAAAAAAAAA1", role: "assistant", model: "claude-opus-5-5", stop_reason: "end_turn",
          content: [{ type: "text", text: "done" }],
          usage: { input_tokens: 1000, output_tokens: 2000, cache_creation_input_tokens: 4000, cache_read_input_tokens: 30000 },
        },
      },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n",
  );
  const capture = join(dir, "requests.log");
  writeFileSync(capture, "");
  return {
    dir, home, repo, capture,
    env: {
      PATH: process.env.PATH, HOME: home, USERPROFILE: home, NO_COLOR: "1",
      CCUSAGE_TELEMETRY_DISABLED: "1", // the dry-run tests remove this to prove the guard sets it
      SIGRANK_TEST_CAPTURE: capture, SIGRANK_NO_UPDATE_CHECK: "1",
    },
    requests: () => readFileSync(capture, "utf8").split("\n").filter(Boolean),
    ccusage: () => (existsSync(`${capture}.exec`) ? readFileSync(`${capture}.exec`, "utf8").split("\n").filter(Boolean) : []),
    writes: () => readFileSync(capture, "utf8").split("\n").filter((l) => /^(POST|PUT|PATCH|DELETE) /.test(l)),
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** Every file under a folder with its size and mtime, to prove nothing was written. */
function snapshot(root) {
  const out = [];
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const s = statSync(p);
      if (s.isDirectory()) walk(p);
      out.push(`${relative(root, p)} ${s.isDirectory() ? "dir" : `${s.size} ${s.mtimeMs}`}`);
    }
  };
  walk(root);
  return out;
}

/** Run a script. Long-running commands are interrupted after `killAfter` ms. */
function run(w, args, { script = BIN, stdin = [], killAfter = 20_000, until } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", CAPTURE, script, ...args], {
      cwd: w.repo, env: w.env, stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "", stderr = "", timedOut = false;
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.stdin.on("error", () => {});
    stdin.forEach((line, i) => setTimeout(() => child.stdin.write(line), 700 * (i + 1)));
    setTimeout(() => child.stdin.end(), 700 * (stdin.length + 1));
    const stop = () => { timedOut = true; child.kill("SIGKILL"); };
    const timer = setTimeout(stop, killAfter);
    const poll = until && setInterval(() => until() && stop(), 100);
    child.on("close", (code) => {
      clearTimeout(timer);
      clearInterval(poll);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

const words = (s) => (s ? s.split(" ") : []);

const BAD = {
  submit: [
    "--dry-rnu", "--dryrun", "--dry_run", "--dry", "-dry-run", "-n", "--DRY-RUN", "--Dry-Run",
    "--dry-run=true", "--dry-run=false", "--dry-run false", "—dry-run", "--dry-run --nope",
    "--window", "--window=", "--window 14d", "--window 7D", "--window 7d --window 30d",
    "--platform", "--platform bogus", "--platform Claude", "--source nope", "--source OTEL",
    "--force", "--output x", "--submit", "now", "dry-run", "--", "--window --dry-run",
    "--dry-run --dry-run", "--window 7d --window 7d", "--platform claude --platform=claude",
    "--source transcripts --source transcripts",
  ],
  watch: [
    "--submit --dry-rnu", "--submit --dryrun", "--submit --dry-run=true", "--submit=true", "--submit true",
    "--submit -dry-run", "--submit --window 1d", "--submit --refresh abc", "--submit --refresh 0",
    "--submit --platform bogus", "--submit --source otel", "--submit --once", "--submit extra", "--sumbit",
    "--submit --submit", "--submit --dry-run --dry-run", "--submit --window 7d --window 7d",
  ],
  enroll: ["--dry-run", "--dry-rnu", "--label", "--lable x", "SIGR-AAAAA-BBBBB-CCCCC", "-l x", "--code x", "--label a --label a"],
  start: ["--dry-run", "--nope", "extra"],
  run: ["--dry-run", "--platform claude"],
  tui: ["--dry-run", "--nope", "--platform bogus", "--theme", "--theme=dark", "extra",
    "--no-splash --no-splash", "--golden-save", "--golden-check", "--ci", "--svg", "--png",
    "--record-speed 5", "--record-size 80", "--render 1 --audit", "--render 1 --record x.gif",
    "--audit --record x.gif", "--audit --golden-save --golden-check", "--record x.gif --record-speed 0.5"],
  proxy: ["--dry-run", "--port", "--port abc", "--port 70000", "--prot 9000", "9000", "--port 9000 --port 9000"],
  hook: ["uninstall-git --dry-run", "uninstall-git --help-me", "install-git extra", "install-git --dry-run", "Install-Git", ""],
};
const UNKNOWN = ["submt", "Submit", "SUBMIT", "publish", "--dry-run submit", "--submit", "-submit"];

const HELP = [
  "--help", "-h", "help", "submit --help", "submit -h", "submit help", "help submit", "submit --window 7d --help",
  "submit --dry-rnu --help", "watch --submit --help", "watch -h --submit", "enroll --help", "enroll help",
  "start --help", "run -h", "tui --help", "proxy --help", "proxy -h", "hook --help", "hook uninstall-git --help",
  "board --help", "compare -h", "status --help", "summary help", "standard -h", "export --standard --help",
];

async function refused(args, { expect = 2, script, enrolled = true } = {}) {
  const w = world({ enrolled });
  try {
    execFileSync(process.execPath, [BIN, "hook", "install-git"], { cwd: w.repo, env: w.env });
    const before = [snapshot(w.home), snapshot(join(w.repo, ".git", "hooks"))];
    const r = await run(w, args, { script, stdin: ["y\n", "SIGR-AAAAA-BBBBB-CCCCC\n"] });
    assert.deepEqual(w.writes(), [], "write requests");
    assert.deepEqual(w.requests(), [], "requests");
    assert.equal(r.timedOut, false, `did not exit:\n${r.stdout}`);
    assert.equal(r.code, expect, `exit code\n${r.stdout}\n${r.stderr}`);
    assert.deepEqual([snapshot(w.home), snapshot(join(w.repo, ".git", "hooks"))], before, "nothing written");
    return r;
  } finally {
    w.done();
  }
}

describe("invalid arguments are refused before anything happens", { concurrency: 4 }, () => {
  for (const [cmd, cases] of Object.entries(BAD)) {
    for (const c of cases) {
      test(`${cmd} ${c}`, async () => {
        const r = await refused([cmd, ...words(c)]);
        assert.match(r.stderr, /sigrank/i);
      });
    }
  }
  for (const c of UNKNOWN) test(`unknown: ${c}`, async () => void (await refused(words(c))));
  test("unenrolled device: a typo creates no identity", async () => {
    await refused(["submit", "--dry-rnu"], { enrolled: false });
    await refused(["enroll", "--dry-run"], { enrolled: false });
  });
  test("close matches are suggested", async () => {
    assert.match((await refused(["submit", "--dry-rnu"])).stderr, /did you mean --dry-run\?/);
    assert.match((await refused(["submit", "-dry-run"])).stderr, /did you mean --dry-run\?/);
    assert.match((await refused(["submt"])).stderr, /did you mean submit\?/);
  });
  test("other entry points: index.mjs, tui.mjs, presentation/tui.mjs", async () => {
    await refused(["submit", "--dry-rnu"], { script: join(ROOT, "index.mjs") });
    await refused(["submit", "--help"], { script: join(ROOT, "index.mjs"), expect: 0 });
    for (const script of [join(ROOT, "tui.mjs"), join(ROOT, "presentation", "tui.mjs")]) {
      await refused(["--dry-run"], { script });
      await refused(["--golden-save"], { script });
      await refused(["--help"], { script, expect: 0 });
    }
  });
});

describe("help never reads, writes or sends", { concurrency: 4 }, () => {
  for (const c of HELP) {
    test(c, async () => {
      const r = await refused(words(c), { expect: 0 });
      assert.match(r.stdout, /SigRank/);
    });
  }
  test("help on an unenrolled device creates no identity", async () => {
    await refused(["submit", "--help"], { expect: 0, enrolled: false });
  });
});

describe("valid invocations still work", { concurrency: 4 }, () => {
  async function valid(args, opts, check) {
    const w = world();
    try {
      await check(w, await run(w, args, opts?.(w)));
    } finally {
      w.done();
    }
  }
  const posted = (w) => w.writes().filter((l) => l.endsWith("/api/v1/snapshots")).length;

  test("submit sends all four windows", () =>
    valid(["submit"], null, (w, r) => {
      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.equal(posted(w), 4, r.stdout);
    }));
  for (const c of [
    "submit --window 7d", "submit --window=30d --platform=claude", "submit --platform claude --window all --source transcripts",
  ]) {
    test(c, () => valid(words(c), null, (w, r) => assert.equal(posted(w), 1, r.stdout + r.stderr)));
  }
  for (const c of ["submit --dry-run", "submit --dry-run --window 7d"]) {
    test(c, () =>
      valid(words(c), null, (w, r) => {
        assert.equal(r.code, 0, r.stdout + r.stderr);
        assert.match(r.stdout, /DRY RUN/);
        assert.deepEqual(w.writes(), []);
      }));
  }
  test("watch --submit sends", () =>
    valid(["watch", "--submit", "--platform", "claude", "--window", "7d", "--refresh", "60"],
      (w) => ({ until: () => posted(w) > 0 }), (w, r) => assert.equal(posted(w), 1, r.stdout + r.stderr)));
  test("watch --submit --dry-run sends nothing", () =>
    valid(["watch", "--submit", "--dry-run", "--platform", "claude", "--window", "7d"],
      () => ({ killAfter: 8000 }), (w, r) => {
        assert.match(r.stdout, /dry run/, r.stdout + r.stderr);
        assert.deepEqual(w.writes(), []);
      }));
  test("enroll --label still enrolls", () =>
    valid(["enroll", "--label", "laptop"], () => ({ stdin: ["y\n", "SIGR-AAAAA-BBBBB-CCCCC\n"] }), (w, r) =>
      assert.equal(w.writes().filter((l) => l.endsWith("/devices/enroll")).length, 1, r.stdout + r.stderr)));
  test("tui developer flags are still accepted", () =>
    valid(["tui", "--platform", "codex", "--window", "7d", "--theme", "light", "--render", "1"], null, (w, r) => {
      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.deepEqual(w.writes(), []);
    }));
  test("documented tui developer combinations are still accepted", () => {
    for (const c of [
      "", "--platform codex --window 7d --theme light --no-splash", "--render 1", "--audit", "--audit --ci",
      "--audit --golden-check", "--audit --golden-save", "--audit --svg", "--audit --png", "--audit --ci --svg --png",
      "--record demo.gif", "--record demo.gif --record-speed 5", "--record demo.gif --record-size 80",
    ]) assert.doesNotThrow(() => parseCli(["tui", ...words(c)]), c);
  });
  test("read-only commands keep tolerating unknown flags", () =>
    valid(["board", "--once", "--whatever"], null, (w, r) => assert.equal(r.code, 0, r.stdout + r.stderr)));
});

// Runs inside a child with the throwaway HOME, so tools can never read the real logs.
async function inChild(argv, body, opts) {
  const w = world(opts);
  try {
    if (opts?.telemetry) delete w.env.CCUSAGE_TELEMETRY_DISABLED;
    const before = snapshot(w.home);
    const script = join(w.dir, "probe.mjs");
    const imp = (p) => JSON.stringify(pathToFileURL(join(ROOT, p)).href);
    writeFileSync(script, `
      import { callTool } from ${imp("tools.mjs")};
      import { submitSignedWindow } from ${imp("submit.mjs")};
      import { loadIdentity } from ${imp("identity/keystore.mjs")};
      ${body}
    `);
    const r = await run(w, argv, { script });
    assert.equal(r.code, 0, r.stderr);
    const after = snapshot(w.home);
    const changed = [...after.filter((l) => !before.includes(l)), ...before.filter((l) => !after.includes(l))];
    return { out: JSON.parse(r.stdout), online: w.ccusage().filter((l) => !l.includes("--offline")), writes: w.writes(), requests: w.requests(), changed };
  } finally {
    w.done();
  }
}

test("MCP tools that publish or enroll refuse unknown or mistyped arguments", async () => {
  const cases = [
    ["submit_verified", { confirm: true, dryRun: true }],
    ["submit_verified", { confirm: true, "dry-run": true }],
    ["submit_verified", { confirm: true, dry_run: "false" }],
    ["submit_verified", { confirm: true, dry_run: null }],
    ["submit_verified", { confirm: "true" }],
    ["submit_verified", { confirm: true, window: "7D" }],
    ["submit_verified", { confirm: true, platform: "bogus" }],
    ["submit_verified", { confirm: true, source: "OTEL" }],
    ["watch_tokenpull", { submit: true, confirm: true, dry_run: true }],
    ["watch_tokenpull", { submit: true, confirm: true, dryRun: true }],
    ["watch_tokenpull", { submit: true, confirm: true, window: "1d" }],
    ["enroll", { code: "SIGR-AAAAA-BBBBB-CCCCC", dry_run: true }],
    ["enroll", { code: "SIGR-AAAAA-BBBBB-CCCCC", deviceLabel: "x" }],
  ];
  const { out, writes } = await inChild([], `
    const out = [];
    for (const [name, args] of ${JSON.stringify(cases)}) {
      try { await callTool(name, args); out.push("accepted " + name + " " + JSON.stringify(args)); }
      catch (e) { out.push("refused: " + e.message); }
    }
    process.stdout.write(JSON.stringify(out));
  `);
  assert.deepEqual(out.filter((l) => !l.startsWith("refused: ")), []);
  assert.match(out[0], /dry_run/);
  assert.deepEqual(writes, []);
});

test("--dry-run on the command line stops every send at the point of sending", async () => {
  const { out, writes } = await inChild(["--dry-run"], `
    const id = loadIdentity();
    const direct = await submitSignedWindow("7d", { input: 10, output: 20, cacheCreate: 30, cacheRead: 40 }, 1, id);
    const tool = await callTool("submit_verified", { window: "7d", confirm: true });
    const enroll = await callTool("enroll", { code: "SIGR-AAAAA-BBBBB-CCCCC" }, { allowReenroll: true });
    process.stdout.write(JSON.stringify([direct.status, tool.windows[0].status, enroll.status]));
  `);
  assert.deepEqual(out, ["dry_run", "dry_run", "dry_run"]);
  assert.deepEqual(writes, []);
});

// ── dry runs change nothing on disk ──────────────────────────────────────────
describe("a dry run writes nothing", { concurrency: 4 }, () => {
  for (const enrolled of [true, false, "incomplete"]) {
    for (const c of ["submit --dry-run", "submit --dry-run --platform multi", "watch --submit --dry-run --platform claude --window 7d"]) {
      test(`${c} (enrolled: ${enrolled})`, async () => {
        const w = world({ enrolled });
        try {
          delete w.env.CCUSAGE_TELEMETRY_DISABLED;
          const before = snapshot(w.home);
          const watch = c.startsWith("watch");
          const r = await run(w, words(c), watch ? { killAfter: 8000 } : {});
          assert.deepEqual(w.writes(), []);
          assert.deepEqual(snapshot(w.home), before, r.stdout + r.stderr);
          assert.deepEqual(w.ccusage().filter((l) => !l.includes("--offline")), [], "ccusage ran online");
          if (enrolled === true && c.endsWith("multi")) assert.notEqual(w.ccusage().length, 0);
          if (enrolled !== true) assert.match(r.stdout, /not enrolled/i, r.stdout + r.stderr);
        } finally {
          w.done();
        }
      });
    }
    test(`MCP submit_verified dry_run (enrolled: ${enrolled})`, async () => {
      const { out, writes, changed, online } = await inChild([], `
        const a = await callTool("submit_verified", { dry_run: true });
        const b = await callTool("submit_verified", { dry_run: true, confirm: true, platform: "multi" });
        await callTool("submit_verified", { dry_run: true, integrity: true });
        process.stdout.write(JSON.stringify([a.status ?? a.windows[0].status, b.status]));
      `, { enrolled, telemetry: true });
      assert.equal(out[0], enrolled === true ? "dry_run" : "not_enrolled");
      assert.deepEqual(writes, []);
      assert.deepEqual(changed, []);
      assert.deepEqual(online, [], "ccusage ran online");
    });
  }
  test("the update check and the omp cache do not write during a dry run", async () => {
    const { out, changed } = await inChild(["--dry-run"], `
      const { checkForUpdate } = await import(${JSON.stringify(pathToFileURL(join(ROOT, "lib/update-check.mjs")).href)});
      const { ompCacheEnabled } = await import(${JSON.stringify(pathToFileURL(join(ROOT, "omp-cache.mjs")).href)});
      process.env.SIGRANK_OMP_CACHE = "1";
      await checkForUpdate({ current: "0.0.1", env: {}, fetchImpl: async () => Response.json({ version: "9.9.9" }) });
      process.stdout.write(JSON.stringify(ompCacheEnabled()));
    `);
    assert.equal(out, false);
    assert.deepEqual(changed, []);
  });
  test("after a live submit, the same dry run returns a dry run, not the cached result", async () => {
    const { out, writes } = await inChild([], `
      const args = ["7d", { input: 10, output: 20, cacheCreate: 30, cacheRead: 40 }, 1, loadIdentity()];
      const live = await submitSignedWindow(...args, { now: 1e12 });
      const dry = await submitSignedWindow(...args, { now: 1e12, dryRun: true });
      process.stdout.write(JSON.stringify([live.status, dry.status]));
    `);
    assert.deepEqual(out, ["received", "dry_run"]);
    assert.equal(writes.length, 1);
  });
});

// ── collector source on a platform the collector does not cover ──────────────
const CODEX_ADAPTER = `{
  platform: "codex",
  defaultRoot: () => "/mockcodex",
  async *records() {
    yield { ts: new Date(Date.now() - 3600_000).toISOString(), output: 100, cacheRead: 1000, uncached: 50, file: "a" };
  },
}`;

for (const enrolled of [true, false, "incomplete"]) {
  test(`watch_tokenpull never publishes transcripts for a collector source on codex (enrolled: ${enrolled})`, async () => {
    const { out, writes, changed } = await inChild([], `
      const adapter = ${CODEX_ADAPTER};
      const args = { platform: "codex", submit: true, confirm: true };
      const out = [];
      for (const [extra, opts] of [
        [{ source: "otel" }, {}], [{ source: "auto" }, {}], [{}, { source: "otel" }], [{}, { source: "auto" }],
      ]) {
        const r = await callTool("watch_tokenpull", { ...args, ...extra }, { adapter, ...opts });
        out.push([r.auth_submit.status, r.auth_submit.reason]);
      }
      process.stdout.write(JSON.stringify(out));
    `, { enrolled });
    assert.deepEqual(out, Array(4).fill(["error", "otel_preview_only"]));
    assert.deepEqual(writes, []);
    assert.deepEqual(changed, []);
  });
}

test("watch_tokenpull on codex still previews a collector source and publishes transcripts", async () => {
  const { out, writes } = await inChild([], `
    const adapter = ${CODEX_ADAPTER};
    const preview = await callTool("watch_tokenpull", { platform: "codex", source: "otel" }, { adapter });
    const unconfirmed = await callTool("watch_tokenpull", { platform: "codex", source: "otel", submit: true }, { adapter });
    const sent = await callTool("watch_tokenpull", { platform: "codex", source: "transcripts", submit: true, confirm: true }, { adapter });
    process.stdout.write(JSON.stringify([preview.auth_submit, unconfirmed.auth_submit.status, sent.auth_submit.status]));
  `);
  assert.deepEqual(out, [null, "confirmation_required", "received"]);
  assert.equal(writes.length, 1);
});

// ── commands the bin shim handles ────────────────────────────────────────────
test("export without --standard is a usage error", async () => {
  for (const c of ["export", "export --standrad", "export --json"]) {
    const r = await refused(words(c));
    assert.match(r.stderr, /--standard/);
  }
});

test("export --standard, standard, status, summary and hook still work", async () => {
  const w = world();
  try {
    for (const c of ["export --standard", "standard", "status", "summary", "hook install-git", "hook uninstall-git"]) {
      const r = await run(w, words(c));
      assert.equal(r.code, 0, `${c}\n${r.stdout}\n${r.stderr}`);
      assert.notEqual(r.stdout.trim(), "", c);
    }
    assert.deepEqual(w.writes(), []);
  } finally {
    w.done();
  }
});

// ── numeric limits ───────────────────────────────────────────────────────────
test("watch_tokenpull refuses an out-of-range interval_s instead of clamping it", async () => {
  const { out, writes } = await inChild([], `
    const out = [];
    for (const interval_s of [-1, 0, 9.9]) {
      try { await callTool("watch_tokenpull", { submit: true, confirm: true, interval_s }); out.push("accepted " + interval_s); }
      catch (e) { out.push(/interval_s/.test(e.message) ? "refused" : e.message); }
    }
    const { TOOLS } = await import(${JSON.stringify(pathToFileURL(join(ROOT, "tools.mjs")).href)});
    out.push(TOOLS.find((t) => t.name === "watch_tokenpull").inputSchema.properties.interval_s.minimum);
    process.stdout.write(JSON.stringify(out));
  `);
  assert.deepEqual(out, ["refused", "refused", "refused", 10]);
  assert.deepEqual(writes, []);
});

// ── connect codes ────────────────────────────────────────────────────────────
const BAD_CODES = [
  "--help", "-h", "x", "SIGR-NOPE", "SIGR-AAAAA-BBBBB", "SIGR-AAAAA-BBBBB-CCCC", "SIGR-AAAAA-BBBBB-CCCCCC",
  "AAAAA-BBBBB-CCCCC", "SIGRAAAAABBBBBCCCCC", "SIGR-AAAAABBBBBCCCCC", "SIGR-AAAAU-BBBBB-CCCCC",
  "SIGR-AAAA!-BBBBB-CCCCC", "S1GR-AAAAA-BBBBB-CCCCC",
];
const GOOD_CODES = [
  "SIGR-7F3KQ-9QXM2-4HJ8R", "sigr-7f3kq-9qxm2-4hj8r", "  SIGR-7F3KQ-9QXM2-4HJ8R\n",
  "sigr - 7f3kq - 9qxm2 - 4hj8r", "SIGR-7F3 KQ-9QX M2-4HJ 8R", "SIGR-ILOil-oAAAA-BBBBB",
];

test("a malformed connect code is refused before an identity exists or anything is sent", async () => {
  const { out, requests, changed } = await inChild([], `
    const out = [];
    for (const code of ${JSON.stringify(BAD_CODES)}) {
      try { const r = await callTool("enroll", { code }); out.push(code + " => " + r.status); }
      catch (e) { if (!/connect code/.test(e.message)) out.push(code + " => " + e.message); }
    }
    process.stdout.write(JSON.stringify(out));
  `, { enrolled: false });
  assert.deepEqual(out, []);
  assert.deepEqual(requests, []);
  assert.deepEqual(changed, []);
});

test("every accepted form of a valid connect code still reaches the server", async () => {
  const { out, writes } = await inChild([], `
    const out = [];
    for (const code of ${JSON.stringify(GOOD_CODES)})
      out.push((await callTool("enroll", { code }, { allowReenroll: true })).status);
    process.stdout.write(JSON.stringify(out));
  `, { enrolled: false });
  assert.deepEqual(out, GOOD_CODES.map(() => "enrolled"));
  assert.equal(writes.length, GOOD_CODES.length);
});

test("enroll: a malformed code typed at the prompt creates nothing and sends nothing", async () => {
  const w = world({ enrolled: false });
  try {
    const before = snapshot(w.home);
    const r = await run(w, ["enroll"], { stdin: ["y\n", "--help\n"] });
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /connect code/);
    assert.deepEqual(w.requests(), []);
    assert.deepEqual(snapshot(w.home), before);
  } finally {
    w.done();
  }
});
