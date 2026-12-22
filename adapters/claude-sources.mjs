/**
 * adapters/claude-sources.mjs — which Claude Code transcript folders belong to this operator.
 *
 * SigRank measures an operator, not a login. One person can run several Claude Code
 * accounts, each with its own config folder (CLAUDE_CONFIG_DIR). This is the one place
 * that decides which folders are read; the usage reader, the turn series and the
 * integrity checks all use it, so they always look at the same logs.
 *
 * Order:
 *   1. an explicit root passed by the caller
 *   2. SIGRANK_CLAUDE_DIRS   comma-separated folders, each optionally `label=folder`
 *   3. ~/.sigrank-mcp/claude-sources.json   { "claude_dirs": ["~/.claude", { "label": "work", "path": "~/.claude-work" }] }
 *   4. ~/.claude/projects    (the single-account default, unchanged)
 *
 * CLAUDE_CONFIG_DIR alone is deliberately ignored: it names the account the current
 * process runs under, and following it would silently swap one account's numbers for
 * another's on the same profile. A second account is only read when it is configured.
 *
 * A configured folder that cannot be read is an error, never skipped: a total that is
 * missing an account would be published as if it were complete.
 *
 * Labels stay on this machine. They appear in local output only, never in a payload.
 */

import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";

export const CLAUDE_DIRS_ENV = "SIGRANK_CLAUDE_DIRS";
export const claudeSourcesFile = () => join(homedir(), ".sigrank-mcp", "claude-sources.json");
export const defaultClaudeRoot = () => join(homedir(), ".claude", "projects");

function sourceError(message) {
  const e = new Error(message);
  e.code = "SIGRANK_READ_FAILED"; // same class as a locked database: callers abort, nothing is submitted
  return e;
}

const expand = (p) => resolve(p.trim().replace(/^~(?=[/\\]|$)/, homedir()));

function fromEnv(value) {
  return value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const m = /^([A-Za-z0-9 ._-]{1,40})=(.+)$/.exec(s);
      return m ? { label: m[1].trim(), path: m[2] } : { path: s };
    });
}

function fromFile(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw sourceError(`${file} could not be read (${e?.code || "error"})`);
  }
  let list;
  try {
    list = JSON.parse(text)?.claude_dirs;
  } catch {
    throw sourceError(`${file} is not valid JSON`);
  }
  if (!Array.isArray(list) || !list.length)
    throw sourceError(`${file} needs a non-empty "claude_dirs" list`);
  return list.map((x) => {
    const entry = typeof x === "string" ? { path: x } : x;
    if (!entry || typeof entry.path !== "string" || !entry.path.trim())
      throw sourceError(`${file}: every claude_dirs entry needs a path`);
    return { path: entry.path, ...(typeof entry.label === "string" && entry.label.trim() ? { label: entry.label.trim().slice(0, 40) } : {}) };
  });
}

/** Resolve one configured folder to its transcripts folder (accepts the config folder or its projects/). */
function transcriptsRoot(path) {
  const dir = expand(path);
  const root = basename(dir) === "projects" ? dir : join(dir, "projects");
  try {
    readdirSync(root);
    return { root, real: realpathSync(root) };
  } catch (e) {
    throw sourceError(`Claude logs folder ${root} cannot be read (${e?.code || "error"}). Fix or remove it from ${CLAUDE_DIRS_ENV} / claude-sources.json.`);
  }
}

/**
 * claudeSources() → { origin: "default"|"env"|"file", sources: [{ label, root }] }.
 * The same folder listed twice (or reached through a symlink), and a folder inside
 * another listed one, are read once.
 */
export function claudeSources({ env = process.env, file = claudeSourcesFile() } = {}) {
  const raw = env[CLAUDE_DIRS_ENV];
  const fromEnvList = raw && raw.trim() ? fromEnv(raw) : null;
  const list = fromEnvList?.length ? fromEnvList : fromFile(file);
  if (!list) return { origin: "default", sources: [{ label: "default", root: defaultClaudeRoot() }] };

  const kept = [];
  for (const [i, entry] of list.entries()) {
    const { root, real } = transcriptsRoot(entry.path);
    const label = entry.label || `account ${i + 1}`;
    if (kept.some((k) => real === k.real || real.startsWith(k.real + sep))) continue;
    for (let j = kept.length - 1; j >= 0; j--) if (kept[j].real.startsWith(real + sep)) kept.splice(j, 1);
    kept.push({ label, root, real });
  }
  const names = new Set();
  for (const k of kept) {
    if (k.label.toLowerCase() === "shared") throw sourceError('"shared" is reserved for usage found in several accounts; use another label');
    if (names.has(k.label)) throw sourceError(`two Claude accounts share the label "${k.label}"; give each its own`);
    names.add(k.label);
  }
  return { origin: fromEnvList?.length ? "env" : "file", sources: kept.map(({ label, root }) => ({ label, root })) };
}

/** True when the operator configured which Claude accounts to read (even if that config is broken). */
export function claudeAccountsConfigured() {
  try {
    return claudeSources().origin !== "default";
  } catch {
    return true;
  }
}

/** Raise a read failure for one path inside a configured account. One log file deleted while its
 *  folder is still there is not a failure; a folder that is gone (an unmounted disk) is. */
export function failUnreadable(path, e) {
  if (e?.code === "ENOENT" && path.endsWith(".jsonl") && existsSync(dirname(path))) return;
  throw sourceError(
    e?.code === "TOO_MANY_FILES"
      ? `Claude logs under ${path}: ${e.message}. Set SIGRANK_MAX_JSONL_FILES higher; a cut-off read would undercount.`
      : `Claude log ${path} cannot be read (${e?.code || "error"}). Nothing was counted, because the total would be missing it.`,
  );
}

/**
 * Normalise a caller's root (string, list of strings, or nothing) to [{ label, root, strict }].
 * strict: these accounts were named explicitly, so anything unreadable inside them is an error.
 * The single-account default keeps skipping unreadable files, as before.
 */
export function claudeRootsFor(root) {
  if (root == null || root === "") {
    const { origin, sources } = claudeSources();
    return sources.map((s) => ({ ...s, strict: origin !== "default" }));
  }
  const list = Array.isArray(root) ? root : [root];
  if (!list.length || !list.every((r) => typeof r === "string" && r)) throw new TypeError("Claude logs root must be a folder path or a list of them");
  return list.map((r, i) => ({ label: list.length === 1 ? "default" : `account ${i + 1}`, root: r, strict: list.length > 1 }));
}

/**
 * Environment for ccusage so it reads the same accounts (it takes a comma-separated list).
 * Undefined when nothing is configured: it then behaves exactly as before.
 */
export function claudeVerifierEnv(platform = "claude") {
  if (platform !== "claude") return undefined;
  let cfg;
  try {
    cfg = claudeSources();
  } catch {
    return undefined;
  }
  if (cfg.origin === "default") return undefined;
  return { CLAUDE_CONFIG_DIR: cfg.sources.map((s) => dirname(s.root)).join(",") };
}

/**
 * True when the configured accounts are anything other than just ~/.claude. tokscale and
 * token-dashboard only read that one folder; next to another total their number would look
 * like a discrepancy, so callers leave them out for Claude.
 */
export function notDefaultClaudeAccount(platform = "claude") {
  if (platform !== "claude") return false;
  try {
    const { sources } = claudeSources();
    return sources.length !== 1 || realpathSync(sources[0].root) !== realpathSync(defaultClaudeRoot());
  } catch {
    return claudeAccountsConfigured(); // the default folder may simply not exist
  }
}

/** The system temp folder itself (macOS, Linux, Windows), not a folder inside it. */
const SYSTEM_TEMP = /^((\/private)?(\/tmp|\/var\/tmp|\/var\/folders\/[^/]+\/[^/]+\/T)\/?|[A-Za-z]:\\.*\\Temp\\?)$/;
const PROBE_MAX_OUTPUT = 1_000; // some probes think before they answer "ok"
const PROBE_MAX_INPUT = 50_000;

/** The agent record is written first, so only the head of a file decides whether to look further. */
export const PROBE_HEAD = 4096;

/**
 * True for a transcript written by a plugin's rate-limit probe rather than by the operator.
 *
 * Some usage-tracking plugins start a headless Claude Code session every minute or so just
 * to read the plan's rate-limit headers: `claude -p "ok" --agent probe`. That is background
 * tooling, like the memory plugins EXCLUDE_TOOLING already drops, but it writes into an
 * ordinary project folder, so the path cannot identify it. All of these must hold: the
 * session's agent is "probe", it ran in the system temp folder and not from a
 * terminal, "ok" is the only thing asked, and
 * nothing was done: the one reply is "ok" too, no tool use, no more input than a bare prompt.
 * An agent that happens to be called "probe" but does work is counted like any other.
 */
export function isRateLimitProbe(text) {
  if (!text.slice(0, PROBE_HEAD).includes('"agentSetting":"probe"')) return false;
  let agent = false;
  let prompts = 0;
  const replies = new Set();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      return false;
    }
    if (r?.type === "agent-setting") {
      if (r.agentSetting !== "probe") return false;
      agent = true;
    }
    if (r?.type !== "user" && r?.type !== "assistant") continue;
    if (!r.entrypoint || r.entrypoint === "cli") return false; // typed in a terminal: the operator
    if (!SYSTEM_TEMP.test(r.cwd || "")) return false; // run in a project: somebody's agent, not a plugin's ping
    if (r.type === "assistant") {
      if (r.message?.model === "<synthetic>") continue; // the CLI's own note, e.g. a failed probe: nothing was used
      const u = r.message?.usage || {};
      const input = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
      if ((u.output_tokens || 0) > PROBE_MAX_OUTPUT || input > PROBE_MAX_INPUT) return false;
      for (const b of Array.isArray(r.message?.content) ? r.message.content : []) {
        if (b?.type === "text" ? !/^ok[.!]?$/i.test(String(b.text).trim()) : !/^(redacted_)?thinking$/.test(b?.type)) return false;
      }
      replies.add(r.message?.id);
      continue;
    }
    if (r.isMeta) continue;
    const c = r.message?.content;
    const said = typeof c === "string" ? c : Array.isArray(c) && c.every((b) => b?.type === "text") ? c.map((b) => b.text).join("") : null;
    if (said !== "ok") return false;
    prompts++;
  }
  return agent && prompts === 1 && replies.size <= 1;
}
