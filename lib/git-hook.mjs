/**
 * git-hook.mjs — `sigrank hook install-git` / `sigrank hook uninstall-git`.
 *
 * Installs a post-commit hook that runs `sigrank status --quiet` and lets its
 * one-line output reach the terminal (stderr is silenced). It uses an installed
 * `sigrank` on PATH if there is one, else `npx --no-install sigrank` (no
 * network, no download; it only works if sigrank is already resolvable
 * locally). If neither is available it skips silently.
 * post-commit is used because it runs after the commit is already recorded:
 * git ignores its exit status, so it can never block or fail a commit (unlike
 * pre-commit / commit-msg). The script also ends in `|| true` and `exit 0`.
 *
 * The script is a fixed string: no repo path, branch or message is ever
 * interpolated into it, so there is nothing to inject. It reads and writes no
 * prompt, response or path data; it only calls the status verb.
 *
 * Safety: never overwrites a hook we did not write (detected by MARKER);
 * honours core.hooksPath via `git rev-parse --git-path hooks`.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

export const HOOK_NAME = "post-commit";
export const MARKER = "# sigrank-managed-hook: installed by `sigrank hook install-git`";
export const HOOK_LINE = "sigrank status --quiet 2>/dev/null || true";
export const HOOK_BODY = [
  "if command -v sigrank >/dev/null 2>&1; then",
  "  sigrank status --quiet 2>/dev/null || true",
  "elif command -v npx >/dev/null 2>&1; then",
  "  npx --no-install sigrank status --quiet 2>/dev/null || true",
  "fi",
].join("\n");
export const HOOK_SCRIPT = `#!/bin/sh\n${MARKER}\n${HOOK_BODY}\nexit 0\n`;

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Resolve the effective hooks directory (core.hooksPath and worktrees aware). */
export function resolveHooksDir(cwd = process.cwd()) {
  const top = git(["rev-parse", "--show-toplevel"], cwd);
  let dir;
  try {
    dir = git(["rev-parse", "--path-format=absolute", "--git-path", "hooks"], top);
  } catch {
    dir = git(["rev-parse", "--git-path", "hooks"], top); // git < 2.31
  }
  return path.isAbsolute(dir) ? dir : path.resolve(top, dir);
}

export function installGitHook({ cwd = process.cwd() } = {}) {
  let dir;
  try {
    dir = resolveHooksDir(cwd);
  } catch {
    return { code: 1, message: "Not inside a git repository." };
  }
  const file = path.join(dir, HOOK_NAME);
  if (existsSync(file)) {
    if (readFileSync(file, "utf8").includes(MARKER)) {
      return { code: 0, message: `sigrank hook already installed: ${file}`, file };
    }
    return {
      code: 1,
      file,
      message:
        `A ${HOOK_NAME} hook already exists and is not sigrank's: ${file}\n` +
        `Left untouched. To add sigrank yourself, append this line to it:\n\n  ${HOOK_LINE}\n`,
    };
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, HOOK_SCRIPT, { flag: "wx", mode: 0o755 });
  chmodSync(file, 0o755);
  return { code: 0, message: `Installed ${HOOK_NAME} hook: ${file}`, file };
}

export function uninstallGitHook({ cwd = process.cwd() } = {}) {
  let dir;
  try {
    dir = resolveHooksDir(cwd);
  } catch {
    return { code: 1, message: "Not inside a git repository." };
  }
  const file = path.join(dir, HOOK_NAME);
  if (!existsSync(file)) return { code: 0, message: "No sigrank hook installed.", file };
  if (!readFileSync(file, "utf8").includes(MARKER)) {
    return { code: 1, file, message: `The ${HOOK_NAME} hook is not sigrank's; left untouched: ${file}` };
  }
  unlinkSync(file);
  return { code: 0, message: `Removed ${HOOK_NAME} hook: ${file}`, file };
}

/** CLI entry: argv[0] is "install-git" or "uninstall-git". Returns exit code. */
export function runHook(argv, { out = (s) => process.stdout.write(s), err = (s) => process.stderr.write(s) } = {}) {
  const sub = argv.length === 1 ? argv[0] : null; // extra arguments change nothing
  const fn = sub === "install-git" ? installGitHook : sub === "uninstall-git" ? uninstallGitHook : null;
  if (!fn) {
    err("Usage: sigrank hook install-git | uninstall-git\n");
    return 2;
  }
  const r = fn();
  (r.code === 0 ? out : err)(`${r.message}\n`);
  return r.code;
}
