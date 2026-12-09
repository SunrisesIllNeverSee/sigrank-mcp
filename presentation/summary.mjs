/**
 * summary.mjs — `sigrank summary`: a compact scorecard of local token windows.
 *
 * Pure presentation over the existing cascade() facade (which wraps
 * token-cascade). Nothing is recomputed here: Class, Υ Yield, SNR, Leverage
 * and Velocity all come straight from cascade(); Op Ratio is the canon display
 * form `cache : 1 : out` built from cascade's Leverage and Velocity. No letter
 * grades, no percentiles, no invented scores. Token counts only.
 */
import { cascade } from "../cascade.mjs";

const WINDOW_ORDER = ["7d", "30d", "90d", "all"];

const n = (v) => (v == null ? "—" : Number(v).toLocaleString("en-US"));
const fx = (v, d) =>
  v == null ? "—" : Number(v).toLocaleString("en-US", { maximumFractionDigits: d, minimumFractionDigits: 0 });

export function opRatio(c) {
  if (c.leverage == null || c.velocity == null) return "—";
  const lev = c.leverage >= 100 ? fx(Math.round(c.leverage), 0) : c.leverage.toFixed(1);
  return `${lev} : 1 : ${c.velocity.toFixed(2)}`;
}

/** Whether ANSI color should be used for this invocation. */
export function useColor({ argv = [], env = process.env, isTTY = process.stdout.isTTY } = {}) {
  if (argv.includes("--no-color")) return false;
  if (env.NO_COLOR != null && env.NO_COLOR !== "") return false;
  return Boolean(isTTY);
}

/** Cascade rows for windows that actually carry tokens, in canonical order. */
export function summaryRows(windows = []) {
  const byName = new Map((windows || []).map((w) => [w.window, w]));
  const rows = [];
  for (const name of WINDOW_ORDER) {
    const w = byName.get(name);
    const p = w?.pillars;
    if (!p) continue;
    const total = (p.input ?? 0) + (p.output ?? 0) + (p.cacheCreate ?? 0) + (p.cacheRead ?? 0);
    if (total <= 0) continue;
    const c = cascade({
      input: p.input ?? 0,
      output: p.output ?? 0,
      cacheCreate: p.cacheCreate ?? 0,
      cacheRead: p.cacheRead ?? 0,
    });
    rows.push({ window: name, total, cascade: c });
  }
  return rows;
}

export const NO_DATA_MESSAGE =
  "No local token logs found. Use an AI coding tool, then run `sigrank summary` again.";

export function renderSummary(windows, { color = false, platform = "claude" } = {}) {
  const rows = summaryRows(windows);
  if (!rows.length) return `${NO_DATA_MESSAGE}\n`;
  const bold = (s) => (color ? `\x1b[1m${s}\x1b[22m` : s);
  const dim = (s) => (color ? `\x1b[2m${s}\x1b[22m` : s);
  const cols = [
    ["Window", (r) => r.window, "l"],
    ["Class", (r) => r.cascade.class ?? "—", "l"],
    ["Tokens", (r) => n(r.total), "r"],
    ["Op Ratio (cache:in:out)", (r) => opRatio(r.cascade), "r"],
    ["Υ Yield", (r) => fx(r.cascade.yield, 2), "r"],
    ["SNR", (r) => fx(r.cascade.snr, 4), "r"],
    ["Leverage", (r) => fx(r.cascade.leverage, 1), "r"],
    ["Velocity", (r) => fx(r.cascade.velocity, 2), "r"],
  ];
  const cells = rows.map((r) => cols.map(([, f]) => f(r)));
  const widths = cols.map(([h], i) => Math.max([...h].length, ...cells.map((c) => [...c[i]].length)));
  const pad = (s, w, a) => (a === "r" ? " ".repeat(w - [...s].length) + s : s + " ".repeat(w - [...s].length));
  const line = (vals) => vals.map((v, i) => pad(v, widths[i], cols[i][2])).join("  ");
  const out = [
    bold(`SigRank summary · ${platform} · local token windows`),
    dim(line(cols.map(([h]) => h))),
    ...cells.map(line),
    dim("Token counts only. Class is keyed on total tokens; metrics from the canonical cascade."),
  ];
  return `${out.join("\n")}\n`;
}

/** CLI entry. Returns the process exit code (always 0 for no-data). */
export async function runSummary(argv, { write = (s) => process.stdout.write(s), pull } = {}) {
  const flagVal = (name, fallback) => {
    const eq = argv.find((a) => a.startsWith(`--${name}=`));
    if (eq) return eq.slice(name.length + 3);
    const i = argv.indexOf(`--${name}`);
    return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : fallback;
  };
  const platform = flagVal("platform", "claude");
  let windows = [];
  try {
    const pulled = pull
      ? await pull(platform)
      : await (await import("../tools.mjs")).callTool("tokenpull", { platform });
    windows = pulled?.windows || [];
  } catch {
    windows = [];
  }
  const color = useColor({ argv });
  if (argv.includes("--json")) {
    const rows = summaryRows(windows);
    write(`${JSON.stringify({ platform, windows: rows.map((r) => ({ window: r.window, tokens: r.total, ...r.cascade, op_ratio: opRatio(r.cascade) })) }, null, 2)}\n`);
    return 0;
  }
  write(renderSummary(windows, { color, platform }));
  return 0;
}
