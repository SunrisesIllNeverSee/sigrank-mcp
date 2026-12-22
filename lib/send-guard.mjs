/**
 * Dry-run guard, checked where things are sent or saved: with `--dry-run` on the command
 * line, or inside asDryRun(), nothing is sent and nothing on disk is created or changed,
 * whatever path led there. Near-misses on the command line count too, so they can only
 * ever hold back.
 */
import { AsyncLocalStorage } from "node:async_hooks";

const scope = new AsyncLocalStorage();

export const dryRunRequested = (argv = process.argv.slice(2)) => argv.some((a) => /^-+dry[-_]?run(=|$)/i.test(a));

export const inDryRun = () => scope.getStore() === true || dryRunRequested();

// The bundled ccusage saves and sends its own usage ping; child processes inherit this.
// It stays set, which only ever means less is sent.
const quietChildren = () => {
  process.env.CCUSAGE_TELEMETRY_DISABLED = "1";
};

/** Online, ccusage downloads and caches a price list; a dry run keeps it offline. */
export const ccusageArgs = (args) => (inDryRun() ? [...args, "--offline"] : args);

export function asDryRun(fn) {
  quietChildren();
  return scope.run(true, fn);
}

if (dryRunRequested()) quietChildren();
