#!/usr/bin/env node
/**
 * Enforces the versioning ruleset (VERSIONING_RULESET.md).
 *
 * Accepts three formats:
 *   - 0.0.NNN  (legacy 3-digit patch, 0 minor, 0 major)
 *   - 1.0.NNN  (graduated 1.0 scheme, patch increments in third decimal)
 *   - 2.0.NNN  (2.x scheme, owner-approved 2026-12-09; npm and both MCP
 *               Registry entries share one version)
 *
 * Fails CI if:
 *   - package.json version doesn't match any format
 *   - The version uses minor bumps (0.1.x, 1.1.x, 2.1.x) or a major above 2 (3.x)
 *   - The patch number exceeds 999
 *
 * Run: node scripts/check-version.mjs
 *      node scripts/check-version.mjs --validate <version>   (format only; used by the publish workflow)
 * Exit 0 = OK, 1 = violation
 */
import { pkgVersion } from "../lib/pkg-version.mjs";

const FORMATS = [
  [/^0\.0\.(\d{1,3})$/, "0.0 (legacy)"],
  [/^1\.0\.(\d{1,3})$/, "1.0"],
  [/^2\.0\.(\d{1,3})$/, "2.0"],
];

function checkFormat(ver) {
  const hit = FORMATS.find(([re]) => re.test(ver));
  if (!hit) {
    console.error(`✗ Version "${ver}" violates the versioning ruleset.`);
    console.error("  Accepted formats: 0.0.NNN (legacy), 1.0.NNN, or 2.0.NNN (current)");
    console.error("  Examples: 0.0.178, 1.0.42, 2.0.0, 2.0.7");
    console.error("  See VERSIONING_RULESET.md for details.");
    process.exit(1);
  }
  const patch = parseInt(ver.split(".")[2], 10);
  if (patch > 999) {
    console.error(`✗ Version "${ver}" exceeds patch 999.`);
    console.error("  See VERSIONING_RULESET.md before going further.");
    process.exit(1);
  }
  return hit[1];
}

const vi = process.argv.indexOf("--validate");
if (vi !== -1) {
  const candidate = process.argv[vi + 1] ?? "";
  const scheme = checkFormat(candidate);
  console.log(`✓ Version "${candidate}" complies with ${scheme} ruleset.`);
  process.exit(0);
}

const ver = pkgVersion();
const scheme = checkFormat(ver);
console.log(`✓ Version "${ver}" complies with ${scheme} ruleset.`);

// Cross-file drift gate — every versioned surface must agree with
// package.json. Added 2026-10-05 after package-lock drifted two releases
// behind (release workflow bumped package.json but never staged the lock).
import { readFileSync } from "node:fs";

const read = (f) => JSON.parse(readFileSync(new URL(`../${f}`, import.meta.url), "utf8"));
const lock = read("package-lock.json");
const server = read("server.json");
const manifest = read("manifest.json");

const drift = [];
if (lock.version !== ver) drift.push(`package-lock.json root version ${lock.version}`);
if (lock.packages?.[""]?.version !== ver)
  drift.push(`package-lock.json packages[""] version ${lock.packages?.[""]?.version}`);
if (server.version !== ver) drift.push(`server.json version ${server.version}`);
for (const [i, p] of (server.packages ?? []).entries())
  if (p.version !== ver) drift.push(`server.json packages[${i}] version ${p.version}`);
if (manifest.version !== ver) drift.push(`manifest.json version ${manifest.version}`);

if (drift.length) {
  console.error(`✗ Version drift — package.json is ${ver} but:`);
  for (const d of drift) console.error(`    ${d}`);
  process.exit(1);
}
console.log("✓ package.json / package-lock.json / server.json / manifest.json versions agree.");
process.exit(0);
