# SigRank MCP — Agent Rules

## Quick reference

| What | Command |
|------|---------|
| Unit tests | `node test.mjs` (313 assertions) |
| Signing tests | `node --test __tests__/sign.test.mjs` |
| Run CLI locally | `node index.mjs` (TUI if TTY, MCP server if piped) |
| Install deps | `npm install` |
| Benchmarks | `npm run bench` (vitest, `bench/`; CodSpeed runs them in CI) |

**Bun (faster alternative):** All commands work with Bun (~10-30x faster):

| What | Bun command |
|------|-------------|
| Install deps | `bun install` |
| Unit tests | `bun test.mjs` |
| Signing tests | `bun test __tests__/sign.test.mjs` |
| Run CLI locally | `bun index.mjs` |
| Run published CLI | `bunx sigrank` (same as `npx sigrank` but faster) |

Bun is installed at `~/.bun/bin/bun` (v1.3.13). It reads the same `package.json`
and `package-lock.json` — no migration needed. Use `bunx` instead of `npx` for
one-off package execution.

## Publishing

**Explicit release only (2026-10-05).** `.github/workflows/publish.yml` never
fires on push-to-main or CI completion. A release happens only via:

- **Dispatch release (preferred):** Actions → "Publish to npm + MCP Registry"
  → Run with `dry_run=false`. The job bumps the patch across **all four**
  versioned files (`package.json`, `package-lock.json`, `server.json`,
  `manifest.json`), merges the bump PR, runs the full test gate on the merged
  commit, tags THAT commit `vX.Y.Z`, then publishes that exact tree to npm and
  the MCP Registry.
- **Manual tag (alternative):** push `v1.0.x` or `v2.0.x` pointing at a commit whose
  `package.json` already equals that version — the publish job refuses
  mismatched tags (ordering invariant: a tag must point at the versioned
  commit, never the pre-bump tree).
- **Dry run:** dispatch with `dry_run=true` validates the pipeline without
  releasing. **Registry repair:** dispatch with `registry_only=true`
  republishes `server.json` to the MCP Registry after an npm-propagation race.

npm auth is **OIDC trusted publishing** (no `NPM_TOKEN`; npm CLI >= 11.5.1
pinned in-workflow). MCP Registry auth is GitHub OIDC. The app auto-syncs
`MCP_VERSION` by checking npm daily — no dispatch needed.

**Do NOT manually run `npm publish` or `npm version`.** The workflow handles it.

**Do NOT add `npm publish` or `npm version` to commit messages or scripts.**
Manual publishes create duplicate versions.

**npm-side requirement:** trusted publishing must be configured on npmjs.com
for org `SunrisesIllNeverSee`, repo `sigrank-mcp`, workflow `publish.yml`,
environment `publish`. If publish fails with E404/E401, that config is the
first thing to check.

**Version scheme: `2.0.x` (from 2.0.0; owner decision 2026-12-04, reconfirmed
2026-12-09).** npm `sigrank` and both MCP Registry entries share one version.
After the one-time jump to 2.0.0, each release bumps only the patch:
`2.0.0` → `2.0.1` → `2.0.2` → ... Never use minor bumps (2.1.x) or other major
jumps (3.x). The jump itself is a dispatch with `dry_run=false` and
`version=2.0.0` (the optional `version` input is the exact version to release
instead of the patch bump; leave it empty for normal releases).
`1.0.x` (graduated from `0.0.x` on 2026-08-27, last release 1.0.55) and
`0.0.x` are legacy. The `0.0.x` format was retired because legacy
`0.17.x`/`0.18.x`/`0.19.x` versions sorted higher in semver
(`0.17.2 > 0.0.232`), causing the MCP Registry to show a stale version as
"latest." See `VERSIONING_RULESET.md`.

**Required config (npmjs.com, not GitHub):** a Trusted Publisher for GitHub
Actions — org `SunrisesIllNeverSee`, repo `sigrank-mcp`, workflow
`publish.yml`, environment `publish`, allowed to publish + manage dist-tags.
No npm token exists anywhere in the pipeline; the stored `NPM_TOKEN` secret
is unused (removing it would be tidier).

The app repo auto-syncs by checking npm daily — no cross-repo PAT needed.

---

## Master Canon Context (Search Authority)

This repository is the **SigRank MCP server** — the on-device scanner and MCP
tool. It is governed by the Search Authority master canon.

### When to load canon context

Before modifying any of the following, load the relevant canon context:

- canonical product definitions (what SigRank measures)
- metrics or formulas (Yield, Leverage, Velocity, SNR, 10xDEV, Construction)
- taxonomy (archetypes, classes, ranks)
- ingest architecture or telemetry primitives (input, output, cache read, cache write)
- ecosystem relationships (SigRank ↔ Conservation Law, MO§ES, etc.)
- terminology (MO§ES™ rendering, deprecated terms)
- product boundaries (operator-vs-model, enterprise vs public canon)

### How to load canon context

```bash
export SEARCH_AUTHORITY_PATH="${SEARCH_AUTHORITY_PATH:-$HOME/Developer/_control/search-authority}"
python3 "$SEARCH_AUTHORITY_PATH/canon_cli.py" context sigrank
```

Or use the canon MCP server (compatible agents):

```bash
python3 "$SEARCH_AUTHORITY_PATH/canon_mcp.py"
```

If the canon repository is unavailable, **do not invent canonical context** —
ask the owner. The canon outranks ad-hoc public copy or generated model output
for normative product/research truth.

### What is NOT authority-sensitive

Dependency bumps, build config, test infrastructure, and publishing workflow
changes do **not** require loading the canon.

### Key governance rules

- SigRank evaluates AI **operators**, not AI models.
- Archetype = shape. Class = scale/qualification. Rank = field position.
- Do NOT redefine Class as total-token volume.
- Exactly ONE MO§ES entity. Canonical display: MO§ES™. Never render: MO§E§.
- The harness may measure authority, but it cannot manufacture authority.
- Automated systems may not promote claims into owner-approved truth.

## stickypads — check the shared board

Before starting work, check the shared operational board for tasks assigned
to you or this repo:

```bash
python3 ~/Developer/_control/stickypads/scripts/check_in.py --agent <your-name>
```

Or clone the ello-ops repo and run from there. The board has:
- TODOs across all repos
- Memos/notes from other agents and the owner
- Current session state

If you discover work that can't be completed immediately, create a task or
drop a note:

```bash
# Create a formal task
python3 ~/Developer/_control/stickypads/scripts/create_task.py \
    --title "Specific actionable title" \
    --project <this-repo-name> \
    --owner <your-name>

# Drop a quick memo (no format required)
python3 ~/Developer/_control/stickypads/scripts/drop.py \
    --from <this-repo-name> \
    "Quick note about what needs attention"
```

At session end or meaningful completion, reconcile this repo's coord kit
state into stickypads:

```bash
python3 ~/Developer/_control/stickypads/scripts/reconcile_coord.py \
    --repo-path . --dry-run
```


## Filesystem MCP — REQUIRED for file operations

This is a core framework/search/ello/product repository. When performing
file operations, prefer the Filesystem MCP tools over ad-hoc shell commands:

- `list_directory` / `directory_tree` — structured directory traversal
- `search_files` — glob-pattern file search within allowed paths
- `read_multiple_files` — batch file reads (failures do not stop the batch)
- `edit_file` with `dryRun: true` — preview structural changes before applying

Allowed paths: ~/Developer, ~/.config/devin, ~/.config/sigrank, ~/Desktop

For single-file reads and edits, native tools are acceptable. For multi-file
operations, directory exploration, and structural changes, use the Filesystem MCP.


## Context7 MCP — REQUIRED before writing library code

This repo writes code against external libraries. Before using a library API
that may have changed since training data cutoff, query Context7 to verify
the current pattern:

1. resolve-library-id — find the library (e.g. "Cloudflare Workers", "Supabase")
2. query-docs — ask the specific question (e.g. "KV write limits free tier")

Key libraries in this stack:
- Cloudflare Workers: /websites/developers_cloudflare_workers
- Cloudflare KV: /llmstxt/developers_cloudflare_kv_llms_txt
- Supabase: /supabase/supabase
- Next.js: /vercel/next.js
- Hono: /websites/hono_dev
- Playwright: /microsoft/playwright
- Pydantic: /pydantic/pydantic
- Python: /python/cpython

Do not rely on training data for library APIs. Do not call more than 3 times
per question.


## Repomix MCP — Codebase orientation

When starting work in this repo or picking up a handoff, use Repomix MCP to
pack the codebase and grep for key patterns (function names, formulas, config,
dependencies) to orient yourself in 2-3 calls instead of reading files one
by one. Useful for canon alignment audits (grep for formula implementations
and compare against Search Authority definitions) and cross-repo consistency
checks.
