import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { PRODUCT_ARCHITECTURE, SIGRANK_STANDARD_VERSION } from "../tools/standard-record.mjs";

test("product roles are explicit while the wire identifier remains stable", () => {
  assert.deepEqual(PRODUCT_ARCHITECTURE, {
    brand: "SignalAF",
    governance: "MO§ES™",
    product: "Upsilon",
    leaderboard: "SigRank",
    wire_spec: "sigrank/0.1-draft",
    protocol: "tteop/0.1-draft",
    protocol_authority: "tteop-spec@0.1.5-draft",
  });
  assert.equal(SIGRANK_STANDARD_VERSION, "sigrank/0.1-draft");
});

test("CLI identity exposes Upsilon without renaming the compatibility command", () => {
  const output = execFileSync(process.execPath, ["bin/sigrank.mjs", "standard", "--json"], {
    encoding: "utf8",
  });
  const identity = JSON.parse(output);
  assert.equal(identity.architecture.product, "Upsilon");
  assert.equal(identity.architecture.leaderboard, "SigRank");
  assert.equal(identity.spec, "sigrank/0.1-draft");
});

test("MCP Registry description stays within the publisher limit", () => {
  const registryManifest = JSON.parse(readFileSync(new URL("../server.json", import.meta.url), "utf8"));
  assert.ok(registryManifest.description.length <= 100);
});


test("public package and registry descriptions remain aligned", () => {
  const registry = JSON.parse(readFileSync(new URL("../server.json", import.meta.url), "utf8"));
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const glama = JSON.parse(readFileSync(new URL("../glama.json", import.meta.url), "utf8"));
  assert.equal(registry.description, pkg.description);
  assert.equal(registry.title, glama.displayName);
  assert.ok(registry.description.length <= 100);
});
