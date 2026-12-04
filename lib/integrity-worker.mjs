// lib/integrity-worker.mjs — background runner for the TUI integrity status.
// Spawned detached by the TUI so the (seconds-long) transcript scan never shares its
// event loop. Runs the checks, writes ~/.sigrank-mcp/integrity-last.json (counts only,
// dir 0700, file 0600, same as the update-check cache), exits. No network.
import { chmodSync, mkdirSync, writeFileSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import { runIntegrity, cacheEntry, integrityCachePath } from "./integrity.mjs";

async function main() {
  const res = await runIntegrity();
  const windows = {};
  for (const [w, rep] of Object.entries(res.reports)) windows[w] = cacheEntry(rep);
  const file = integrityCachePath();
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ at: Date.now(), windows }), { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* best effort */
  }
  renameSync(tmp, file);
}

main().then(
  () => process.exit(0),
  () => process.exit(1),
);
