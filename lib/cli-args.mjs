/**
 * Strict argument checking for every command that can send, enroll or change anything.
 * A typo must never be ignored: `submit --dry-rnu` is an error, not a live submission.
 * Read-only commands (board, compare, status, …) are not listed and stay lenient.
 */

import { ALL_PLATFORMS } from "../adapters/index.mjs";
import { SOURCE_MODES } from "../adapters/otel.mjs";

export class UsageError extends Error {}

export const isHelpRequest = (args) => args.some((a) => a === "--help" || a === "-h" || a === "help");

const WINDOWS = ["7d", "30d", "90d", "all"];
const SWITCH = { switch: true };
const oneOf = (values) => ({ values });
const count = { valid: (v) => /^[1-9]\d*$/.test(v), expects: "a whole number above 0" };
const positive = { valid: (v) => /^\d+(\.\d+)?$/.test(v) && Number(v) > 0, expects: "a number above 0" };
const port = { valid: (v) => /^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 65_535, expects: "a port from 1 to 65535" };
const text = {};
// Read straight from process.argv by the TUI, which only understands `--flag value`.
const spaced = (spec) => ({ ...spec, spaceOnly: true });

const FLAGS = {
  submit: {
    platform: oneOf([...ALL_PLATFORMS, "multi"]),
    window: oneOf(WINDOWS),
    source: oneOf(SOURCE_MODES),
    "dry-run": SWITCH,
  },
  watch: {
    platform: oneOf([...ALL_PLATFORMS, "all"]),
    window: oneOf(WINDOWS),
    source: oneOf(SOURCE_MODES),
    refresh: positive,
    submit: SWITCH,
    "dry-run": SWITCH,
  },
  enroll: { label: text },
  proxy: { port },
  tui: {
    platform: oneOf([...ALL_PLATFORMS, "all"]),
    window: oneOf(WINDOWS),
    theme: spaced(oneOf(["dark", "light", "highContrast", "high-contrast", "monochrome"])),
    "no-splash": SWITCH,
    // development tools
    render: spaced({ valid: (v) => /^\d+$/.test(v), expects: "a tab number" }),
    audit: SWITCH,
    ci: SWITCH,
    svg: SWITCH,
    png: SWITCH,
    "golden-save": SWITCH,
    "golden-check": SWITCH,
    record: spaced(text),
    "record-speed": spaced(count),
    "record-size": spaced(count),
  },
  // the unified dashboard can publish from its [S] key
  start: {},
  run: {},
};

// Developer options that only mean something with their mode. Without it the interactive
// TUI, which can publish, would open instead.
const TUI_NEEDS = {
  audit: ["golden-save", "golden-check", "ci", "svg", "png"],
  record: ["record-speed", "record-size"],
};
const TUI_EXCLUSIVE = [["render", "audit", "record"], ["golden-save", "golden-check"]];

const HOOK_ACTIONS = ["install-git", "uninstall-git"];
const COMMANDS = [...Object.keys(FLAGS), "board", "compare", "hook", "status", "summary", "standard", "export"];

const squash = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++)
      next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

/** " — did you mean X?" for the closest candidate, or "" when nothing is close. */
export function suggest(word, candidates, prefix = "") {
  const w = squash(word);
  if (!w) return "";
  const [best] = candidates
    .map((c) => [distance(w, squash(c)), c])
    .sort((a, b) => a[0] - b[0]);
  return best && best[0] <= Math.min(2, w.length - 1) ? ` — did you mean ${prefix}${best[1]}?` : "";
}

function parseFlags(command, args) {
  const specs = FLAGS[command];
  const names = Object.keys(specs);
  const flags = {};
  const fail = (message) => {
    throw new UsageError(`${command}: ${message}`);
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("--") || arg === "--") {
      fail(`unexpected argument "${arg}"${arg.startsWith("-") || Object.hasOwn(specs, arg) ? suggest(arg, names, "--") : ""}`);
    }
    const eq = arg.indexOf("=");
    const name = arg.slice(2, eq === -1 ? undefined : eq);
    if (!Object.hasOwn(specs, name)) fail(`unknown option "${arg}"${suggest(name, names, "--")}`);
    const spec = specs[name];
    let value = true;
    if (spec.switch) {
      if (eq !== -1) fail(`--${name} takes no value`);
    } else {
      if (eq !== -1 && spec.spaceOnly) fail(`write --${name} <value>, without "="`);
      value = eq === -1 ? args[++i] : arg.slice(eq + 1);
      if (value === undefined || value === "" || value.startsWith("-")) fail(`--${name} needs a value`);
      if (spec.values && !spec.values.includes(value))
        fail(`invalid --${name} "${value}" (expected ${spec.values.join(", ")})`);
      if (spec.valid && !spec.valid(value)) fail(`invalid --${name} "${value}" (expected ${spec.expects})`);
    }
    if (Object.hasOwn(flags, name)) fail(`--${name} given more than once`);
    flags[name] = value;
  }
  if (flags.submit && flags.source && flags.source !== "transcripts")
    fail("--submit only publishes with --source transcripts");
  if (command === "tui") checkTuiCombination(flags, fail);
  return flags;
}

function checkTuiCombination(flags, fail) {
  for (const [mode, options] of Object.entries(TUI_NEEDS)) {
    const orphan = options.find((o) => Object.hasOwn(flags, o));
    if (orphan && !Object.hasOwn(flags, mode)) fail(`--${orphan} only works with --${mode}`);
  }
  for (const group of TUI_EXCLUSIVE) {
    const used = group.filter((o) => Object.hasOwn(flags, o));
    if (used.length > 1) fail(`--${used[0]} and --${used[1]} cannot be combined`);
  }
}

/**
 * Check a full command line (without node and script path). Returns the parsed flags for a
 * strict command, null for a read-only one, and throws UsageError for anything invalid.
 */
export function parseCli(args) {
  const [command, ...rest] = args;
  if (command === undefined || command === "--version" || command === "-v") return null;
  if (Object.hasOwn(FLAGS, command)) return parseFlags(command, rest);
  if (command === "hook") {
    if (rest.length === 1 && HOOK_ACTIONS.includes(rest[0])) return {};
    const extra = rest.find((a) => !HOOK_ACTIONS.includes(a));
    throw new UsageError(
      `hook: expected exactly one of ${HOOK_ACTIONS.join(" | ")}${extra ? ` (got "${extra}"${suggest(extra, HOOK_ACTIONS)})` : ""}`,
    );
  }
  if (COMMANDS.includes(command)) return null;
  throw new UsageError(`unknown command "${command}"${suggest(command, COMMANDS)}`);
}

export function reportUsageError(error) {
  process.stderr.write(`sigrank: ${error.message}\nNothing was sent or changed. Run \`sigrank --help\`.\n`);
  process.exitCode = 2;
}
