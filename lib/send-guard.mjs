/**
 * Last check before a write request: `--dry-run` on the command line means nothing is
 * sent, whatever path led here. Near-misses count too, so they can only ever hold back.
 */
export const dryRunRequested = (argv = process.argv.slice(2)) => argv.some((a) => /^-+dry[-_]?run(=|$)/i.test(a));
