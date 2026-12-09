# SigRank MCP Versioning Ruleset

> **Status:** Active — updated 2026-12-09 (2.x scheme added; 1.0.x is now legacy)
> **Supersedes:** The 0.0.NNN 3-digit ruleset (2026-07-14 through 2026-08-26)
> **History:** The 0.18.x / 0.19.x whole-number bumps (release-please default semver) were deprecated 2026-07-14. The 0.0.NNN 3-digit scheme was used 2026-07-14 through 2026-08-26. Graduated to 1.0.x on 2026-08-27 to fix MCP Registry semver sorting. Jumped to 2.0.0 (owner decision 2026-12-04, reconfirmed 2026-12-09) so npm and both MCP Registry entries share one version.

## The Rule

**From 2.0.0 onward, all MCP releases use the `2.0.NNN` format** (see "2.x" below). Releases up to 1.0.55 used the `1.0.NNN` format, described here as history:

**1.0.x releases used the `1.0.NNN` format**, where `NNN` is a monotonically incrementing patch number (third decimal).

```
1.0.0 → 1.0.1 → 1.0.2 → 1.0.3 → ... → 1.0.999
```

The patch (third decimal) increments on every release. No minor bumps, no major jumps.

## Why 1.0.x?

The `0.0.x` scheme was retired early (at 0.0.232, before reaching 0.0.999) because of a **semver sorting conflict with the MCP Registry**:

```
0.17.2 > 0.0.232    (semver: minor 17 > minor 0)
1.0.0 > 0.19.0      (semver: major 1 > major 0)
```

Legacy versions `0.17.x`, `0.18.x`, `0.19.x` were published during a whole-number experiment in July 2026. Under the `0.0.x` scheme, the MCP Registry treated `0.17.2` as "latest" forever, because semver sorts `0.17.2 > 0.0.232`. Graduating to `1.0.x` fixes this — `1.0.0` sorts above all legacy versions.

The patch-in-third-decimal pattern is preserved: every release still bumps one number. The only change is the prefix (`1.0.` instead of `0.0.`).

## 2.x (current)

**Decision:** recorded 2026-12-09 14:44 UTC. The owner decided on 2026-12-04, and reconfirmed on 2026-12-09, that npm `sigrank` and both MCP Registry entries (`io.github.SunrisesIllNeverSee/sigrank-mcp` and the hosted `com.signalaf/sigrank`) move together to **2.0.0** and stay in step after that.

**Why:** npm and both registry entries share one version, so one number tells you what is live everywhere.

**The jump** from 1.0.55 to 2.0.0 is a one-time major release the owner approved. It is not a precedent: no other major or minor bump is allowed. It is done by dispatching the Publish workflow with `dry_run=false` and `version=2.0.0`. The `version` input is the exact version to release in place of the patch bump; it must pass `scripts/check-version.mjs` and be greater than the current version.

**After the jump** every release bumps only the patch: `2.0.0 → 2.0.1 → 2.0.2 → ...` (dispatch with `version` empty). Format is `2.0.NNN`, patch 0-999. 3.x and any minor bump (2.1.x) are rejected by check-version.

## What happens at 2.0.999?

Not decided. check-version rejects patch numbers above 999; the owner decides before that point.

## How releases work (auto-publish workflow)

The `.github/workflows/publish.yml` workflow handles versioning automatically:

1. **Push to main** triggers the workflow (if CI passes).
2. **Tests run** (unit, signing, TUI, version format check, pack check).
3. **`npm version patch`** bumps the third decimal: `1.0.NNN → 1.0.NNN+1`.
4. **`npm publish`** publishes the new version to npm.
5. **`mcp-publisher publish`** publishes the updated `server.json` to the MCP Registry.
6. **Version commit** is pushed back to main (package.json + server.json + manifest.json).

Manual publishing is still possible if the workflow is broken (bump version, commit, push, `npm publish`, `mcp-publisher publish`).

> **Batch changes.** Per AGENTS.md: do not publish for small changes. Accumulate fixes/features in git. Publish when there's a meaningful batch.

## What NOT to do

- **No minor bumps** (1.1.0, 2.1.0) — these break the sequence.
- **No major bumps beyond the approved 1.0.55 → 2.0.0 jump** (3.0.0 and up are rejected).
- **No skipping numbers** — every release gets the next sequential patch number.
- **No unpublishing** — npm doesn't allow it after 72 hours. Bad versions stay published but get superseded by `latest`.
- **No auto-bumping outside the workflow** — the publish workflow handles bumps. Manual bumps only when the workflow is broken.

## Current state (as of 2026-08-27; 1.0.55 shipped 2026-12-09, 2.0.0 pending)

| Version range | Status | Notes |
|---------------|--------|-------|
| 0.0.175–0.0.177 | Published (legacy) | The original 0.0.x sequence |
| 0.17.1–0.17.5 | Published (legacy) | Whole-number experiment — deprecated |
| 0.18.0–0.18.5 | Published (legacy) | Whole-number experiment — deprecated |
| 0.19.0 | Published (legacy) | Last whole-number bump — deprecated |
| 0.0.178–0.0.232 | Published (legacy) | 3-digit sequence, now superseded by 1.0.x |
| 1.0.0–1.0.55 | Published (legacy) | Graduated from 0.0.x to fix MCP Registry semver sorting |
| **2.0.0+** | **Current** | One-time jump, owner-approved (see 2.x above); then patch-only 2.0.NNN |

The `latest` tag on npm points to the highest `1.0.x` version. All legacy versions (`0.0.x`, `0.17.x`, `0.18.x`, `0.19.x`) sort below `1.0.0` in semver.

> **Deprecating legacy versions (optional):**
> ```bash
> npm deprecate sigrank@0.19.0 "Use 1.0.x+ (graduated versioning)"
> npm deprecate sigrank@0.18.5 "Use 1.0.x+ (graduated versioning)"
> npm deprecate sigrank@0.17.2 "Use 1.0.x+ (graduated versioning)"
> ```

## Enforcement

The `scripts/check-version.mjs` script fails CI if:
- The version in `package.json` is not `0.0.NNN` (legacy), `1.0.NNN` (legacy) or `2.0.NNN` (current) format
- The patch number exceeds 999
- The version uses minor bumps or a major above 2
