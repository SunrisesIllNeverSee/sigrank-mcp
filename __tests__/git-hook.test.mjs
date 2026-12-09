import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, statSync, mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  installGitHook,
  uninstallGitHook,
  resolveHooksDir,
  MARKER,
  HOOK_SCRIPT,
  HOOK_LINE,
} from "../lib/git-hook.mjs";

function repo(prefix = "sigrank hook repo ") {
  // space in the path on purpose: paths must be handled without a shell
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  execFileSync("git", ["init", "-q"], { cwd: d });
  return d;
}

test("installs an executable post-commit hook with the marker", () => {
  const d = repo();
  const r = installGitHook({ cwd: d });
  assert.equal(r.code, 0);
  const f = path.join(d, ".git", "hooks", "post-commit");
  assert.equal(readFileSync(f, "utf8"), HOOK_SCRIPT);
  assert.ok(statSync(f).mode & 0o100);
  assert.match(HOOK_SCRIPT, new RegExp(MARKER.replace(/[`$]/g, "\\$&")));
  assert.ok(HOOK_SCRIPT.includes("npx -y sigrank status --quiet"));
  assert.ok(HOOK_SCRIPT.includes("|| true") && HOOK_SCRIPT.trimEnd().endsWith("exit 0"));
});

test("hook never interpolates the repo path", () => {
  const d = repo("sigrank-$(touch pwned)-");
  installGitHook({ cwd: d });
  const body = readFileSync(path.join(d, ".git", "hooks", "post-commit"), "utf8");
  assert.ok(!body.includes(d) && !body.includes("pwned"));
});

test("idempotent: second install leaves one identical hook, exit 0", () => {
  const d = repo();
  installGitHook({ cwd: d });
  const f = path.join(d, ".git", "hooks", "post-commit");
  const before = readFileSync(f, "utf8");
  const r = installGitHook({ cwd: d });
  assert.equal(r.code, 0);
  assert.match(r.message, /already installed/);
  assert.equal(readFileSync(f, "utf8"), before);
});

test("refuses to overwrite a foreign hook; prints the manual line; non-zero", () => {
  const d = repo();
  const f = path.join(d, ".git", "hooks", "post-commit");
  mkdirSync(path.dirname(f), { recursive: true });
  writeFileSync(f, "#!/bin/sh\necho mine\n", { mode: 0o755 });
  const r = installGitHook({ cwd: d });
  assert.notEqual(r.code, 0);
  assert.ok(r.message.includes(HOOK_LINE));
  assert.equal(readFileSync(f, "utf8"), "#!/bin/sh\necho mine\n");
});

test("respects core.hooksPath (relative and absolute)", () => {
  const d = repo();
  execFileSync("git", ["config", "core.hooksPath", ".githooks"], { cwd: d });
  const r = installGitHook({ cwd: d });
  assert.equal(r.code, 0);
  assert.ok(existsSync(path.join(d, ".githooks", "post-commit")));
  assert.ok(!existsSync(path.join(d, ".git", "hooks", "post-commit")));

  const d2 = repo();
  const abs = realpathSync(mkdtempSync(path.join(tmpdir(), "sigrank-abs-")));
  execFileSync("git", ["config", "core.hooksPath", abs], { cwd: d2 });
  assert.equal(resolveHooksDir(d2), abs);
  assert.equal(installGitHook({ cwd: d2 }).code, 0);
  assert.ok(existsSync(path.join(abs, "post-commit")));
});

test("works from a subdirectory", () => {
  const d = repo();
  const sub = path.join(d, "a", "b");
  mkdirSync(sub, { recursive: true });
  assert.equal(installGitHook({ cwd: sub }).code, 0);
  assert.ok(existsSync(path.join(d, ".git", "hooks", "post-commit")));
});

test("uninstall removes only our hook", () => {
  const d = repo();
  const f = path.join(d, ".git", "hooks", "post-commit");
  assert.equal(uninstallGitHook({ cwd: d }).code, 0); // nothing there
  installGitHook({ cwd: d });
  assert.equal(uninstallGitHook({ cwd: d }).code, 0);
  assert.ok(!existsSync(f));
  writeFileSync(f, "#!/bin/sh\necho mine\n", { mode: 0o755 });
  assert.notEqual(uninstallGitHook({ cwd: d }).code, 0);
  assert.equal(readFileSync(f, "utf8"), "#!/bin/sh\necho mine\n");
});

test("outside a git repo: non-zero, nothing written", () => {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), "sigrank-nogit-")));
  assert.notEqual(installGitHook({ cwd: d }).code, 0);
});

test("an installed hook does not fail a git commit", () => {
  const d = repo();
  installGitHook({ cwd: d });
  writeFileSync(path.join(d, "f"), "x");
  const env = { ...process.env, PATH: "/usr/bin:/bin" }; // npx absent -> hook must still succeed
  execFileSync("git", ["add", "f"], { cwd: d, env });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x"], { cwd: d, env });
});
