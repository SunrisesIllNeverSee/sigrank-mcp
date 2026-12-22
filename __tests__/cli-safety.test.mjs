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

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BIN = join(ROOT, "bin", "sigrank.mjs");
const CAPTURE = pathToFileURL(join(ROOT, "__tests__", "fixtures", "capture-fetch.mjs")).href;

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
    writeFileSync(join(home, ".sigrank-mcp", "identity.json"), JSON.stringify(id));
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
      SIGRANK_TEST_CAPTURE: capture, SIGRANK_NO_UPDATE_CHECK: "1",
    },
    requests: () => readFileSync(capture, "utf8").split("\n").filter(Boolean),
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
  ],
  watch: [
    "--submit --dry-rnu", "--submit --dryrun", "--submit --dry-run=true", "--submit=true", "--submit true",
    "--submit -dry-run", "--submit --window 1d", "--submit --refresh abc", "--submit --refresh 0",
    "--submit --platform bogus", "--submit --source otel", "--submit --once", "--submit extra", "--sumbit",
  ],
  enroll: ["--dry-run", "--dry-rnu", "--label", "--lable x", "SIGR-AAAAA-BBBBB-CCCCC", "-l x", "--code x"],
  start: ["--dry-run", "--nope", "extra"],
  run: ["--dry-run", "--platform claude"],
  tui: ["--dry-run", "--nope", "--platform bogus", "--theme", "--theme=dark", "extra"],
  proxy: ["--dry-run", "--port", "--port abc", "--port 70000", "--prot 9000", "9000"],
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
  for (const c of ["submit --dry-run", "submit --dry-run --window 7d", "submit --window 7d --dry-run --dry-run"]) {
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
  test("read-only commands keep tolerating unknown flags", () =>
    valid(["board", "--once", "--whatever"], null, (w, r) => assert.equal(r.code, 0, r.stdout + r.stderr)));
});

// Runs inside a child with the throwaway HOME, so tools can never read the real logs.
async function inChild(argv, body) {
  const w = world();
  try {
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
    return { out: JSON.parse(r.stdout), writes: w.writes(), requests: w.requests() };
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
