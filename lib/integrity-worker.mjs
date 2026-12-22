// lib/integrity-worker.mjs — background runner for the TUI integrity status.
// Spawned detached by the TUI so the (seconds-long) transcript scan never shares its
// event loop. Runs the checks, writes ~/.sigrank-mcp/integrity-last.json (counts only,
// dir 0700, file 0600, same as the update-check cache), exits. No network.
import { chmodSync, mkdirSync, writeFileSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import { runIntegrity, cacheEntry, integrityCachePath, sourcesKey, acquireIntegrityLock, releaseIntegrityLock, writeIntegrityAttempt } from "./integrity.mjs";

const done = (code) => {
  writeIntegrityAttempt(undefined, code === 0);
  releaseIntegrityLock();
  process.exit(code);
};
// One worker at a time; exit quietly if another is live.
if (!acquireIntegrityLock()) process.exit(0);
// Spawned detached so quitting the TUI does not kill a mid-scan worker; a hard time limit
// keeps a hung scan from lingering.
setTimeout(() => done(1), 10 * 60 * 1000).unref();
process.on("SIGTERM", () => done(1));
process.on("SIGINT", () => done(1));

async function main() {
  const sources = sourcesKey(); // before the scan: a config change during it makes the result stale
  const res = await runIntegrity();
  const windows = {};
  for (const [w, rep] of Object.entries(res.reports)) windows[w] = cacheEntry(rep, res.coverage[w]);
  const file = integrityCachePath();
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ at: Date.now(), sources, windows }), { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* best effort */
  }
  renameSync(tmp, file);
}

main().then(
  () => done(0),
  () => done(1),
);
