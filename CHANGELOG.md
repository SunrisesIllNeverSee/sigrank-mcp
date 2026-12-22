# Changelog

## Unreleased

### Fixes

* `--help`, `-h` and `help` now print help anywhere on a command line. `sigrank submit --help` used to publish.
* `submit`, `watch`, `enroll`, `proxy`, `tui`, `start`/`run` and `hook` check every argument first. A misspelled or invalid one (for example `--dry-rnu`) exits 2 and nothing is sent or changed, where it used to be ignored.
* `--dry-run` blocks every send, including `watch --submit --dry-run`, which used to publish. A dry run (CLI or `submit_verified`) also creates and changes nothing on disk: no identity, no cache, no update check.
* Repeated options, `tui` developer options without their mode, an `interval_s` below 10 and anything that is not a `SIGR-XXXXX-XXXXX-XXXXX` connect code are refused.
* The `submit_verified`, `watch_tokenpull` and `enroll` MCP tools refuse unknown or mistyped properties such as `dryRun`.
* `watch_tokenpull` no longer publishes when `source: otel` or `auto` is asked for a platform other than Claude (the collector is Claude-only); it used to publish transcript data instead. `submit_verified` already refused this.

## 2.0.2

### Several Claude accounts, one operator

* List your Claude config folders in `~/.sigrank-mcp/claude-sources.json` or `SIGRANK_CLAUDE_DIRS` and they are read as one operator in the CLI, MCP tools, TUI and submissions. Nothing changes if you don't.
* Each message is counted once across accounts, resumed sessions and copied transcripts. A per-account split is returned locally and never submitted. A listed folder that can't be read stops the pull instead of shrinking the total.
* `check_integrity` and the `integrity` block read exactly the logs the snapshot was built from, and `submit_verified` refuses to send a block that doesn't match. New `live_coverage` shows how much of each window the local collector also recorded.

### Fixes

* Claude: an all-zero or unfinished copy of a message in a later file no longer replaces the finished one. Totals can rise slightly.
* Claude: sessions that a usage plugin starts only to read rate limits (agent `probe`, prompt "ok") are excluded as background tooling. Input, turns and sessions can drop for people who had such a plugin.
* Codex and Devin estimates no longer fall back silently to the default ratio when a configured Claude folder can't be read.

## 2.0.0 (unreleased)

npm `sigrank` and both MCP Registry entries move to 2.0.0 together and stay in step from here (see VERSIONING_RULESET.md). Changes since 1.0.54:

### Session health

* `diagnose_cascade` takes optional `session` (latest or 1-based index) and `window_size` (2-10, default 3) arguments and returns a `session_health` block: flow / wander / thrash turn counts, cache-hit rate, bloat ratio, Yield delta, thresholds and a Gemini proxy flag. Without them the output is unchanged. No new tool.

### CLI

* `sigrank status`, with `--quiet` and `--hook` modes for a Claude Code Stop hook or the statusline.
* `sigrank summary`: a scorecard of your usage.
* `sigrank hook install-git` / `uninstall-git`: a git hook that shows the status line on commit.

### Docs

* README: a CLAUDE.md snippet, status/statusline docs, and deep links to signalaf.com methodology, calculator and usage pages.

## 1.0.49

### Fixes

* Combined (`multi`) submission no longer silently drops a platform. A platform with no local data is still skipped, but a platform whose read fails or times out now aborts the multi submission with an error naming it, and nothing is sent for multi (applies to `submit_verified`, `tokenpull_submit`, `tokenpull` and the TUI/CLI submit). Real incident: a timed-out Devin read shrank a combined all-time total from 61.5B to 7.7B.
* Devin `sessions.db` read: timeout raised from 60s to 5 min and configurable with `SIGRANK_DEVIN_TIMEOUT_MS`; a timeout is now an error instead of looking like "no Devin data".

### CLI / TUI

* "Update available" notice (header in the TUI, one line in plain CLI output). Non-blocking, 1.5s cap, silent offline, cached ~24h in `~/.sigrank-mcp/update-check.json`. Opt out with `SIGRANK_NO_UPDATE_CHECK=1` (also `NO_UPDATE_NOTIFIER`, `CI`).
* Dashboard: the Your Cascade table scrolls reliably (↑/↓, j/k, PgUp/PgDn, Home/End). Combined rows are part of the scrollable table, the ▲/▼ hints are exact, and the view stays on the same row while platforms load in.

## 1.0.54 (2026-12-04)

### Integrity

* New read-only MCP tool `check_integrity`: runs Tokenpull Integrity (record integrity, source agreement, cache pumping, double counting) over your local Claude Code logs and returns per-window flags, scores, codes, and a few samples as file ordinal + line. A flag means worth a look, not cheating. Nothing is sent or signed.
* `submit_verified` takes an optional `integrity: true` (default off). When on, the signed snapshot carries an `integrity` block of per-check flag counts and scores plus tool version and hash. No text, line numbers or session ids. `dry_run` shows it. With the flag off the payload is byte-identical. The board accepts the block (sigrank-app #521).
* TUI Dashboard: an integrity matrix (checks by windows; tick when clean, amber count when flagged, dash when not run) from a cached last result, refreshed by one detached background process at a time, with a 30-minute backoff after a failed run (`SIGRANK_NO_INTEGRITY=1` to opt out). Falls back to one line on small terminals and shows "not checked" until a result exists.

### TUI

* Dashboard identity block: build archetype (pixel glyph + name), Υ, operating ratio and class for your combined all-time cascade; one-line form on small terminals
* Cascade table: Build (archetype) column per window on wide terminals; note when 7d/30d/90d are identical because no activity was logged between 7 and 90 days ago
* Four Degrees: values match signalaf.com/wiki/four-degrees; "Your Read" and the Top column no longer compare you against your own all-time numbers; new "Where you sit" Υ line
* Submit preview ([S]): shows every stat that will be sent per platform × window (token pillars, messages, mode, health, badges) plus what the board derives (Υ, op ratio, class, archetype), including the combined multi submission; [P] pages platforms
* Board: [U] toggles all submissions ↔ best row per operator; large Υ shown as M/B; spaced operating ratios
* Trends: unimplemented metrics folded into one "coming later" line; compact op ratio on narrow terminals
* Compare: source checklist (found / how to install) instead of a wall of text; sections render whole or not at all
* Narrow windows: footer hints wrap/compact instead of being cut off; tab bar sheds the clock/site/version before overflowing; terminal-cell-accurate widths; cut lines end in "…"; sections that don't fit are listed on a "▾ … below" line
* Platform colors follow brand colors (Claude orange, OpenAI green, Google blue/green, Devin blue, Copilot/Qwen purple, Kilo yellow, xAI silver, OpenClaw red)

## 1.0.46

### Security / privacy

* `enroll`: device label no longer defaults to the OS hostname; default is `sigrank <version> · <platform>` (opt-in override: `device_label` arg or `SIGRANK_DEVICE_LABEL`)
* `enroll` (MCP): refuses to re-bind an already-enrolled device; re-enroll from the CLI
* `submit_verified`: requires `confirm: true` to publish (not for `dry_run`); CLI/TUI pass it after their own consent
* `tokscale_developer_profile`: returns `workspace_count` only, no workspace/project names
* `validateApiBase`: https required except loopback hosts
* Pinned `ccusage` 20.0.30 and `tokscale` 4.18.0 exactly; removed stale `tokscale@latest` comment
* Proxy: rejects non-loopback Host headers and cross-site browser requests (403)
* Keystore: identity backups chmod 0600
* README / privacy-model corrected to list exactly what leaves the machine

## [1.0.44](https://github.com/SunrisesIllNeverSee/sigrank-mcp/releases/tag/v1.0.44) (2026-10-05)

### Features

* MCP: explicit opt-in support for protocol revision 2026-07-28 via `serveStdio` — a `server/discover` probe with the modern `_meta` envelope pins the connection to the modern era; `initialize` openings keep the 2025-era protocol unchanged (dual-era serving, `legacy: 'serve'`)
* Docs: `docs/PROTOCOL-COMPATIBILITY.md` — served eras, negotiation rules, host/client matrix

### Tests

* stdio characterization suite 15 → 24: 9 modern-era tests (discover negotiation, era parity, envelope-claim requirement, `-32022` late-initialize, probe→initialize fallback, modern stdout purity + EOF)

## [1.0.43](https://github.com/SunrisesIllNeverSee/sigrank-mcp/releases/tag/v1.0.43) (2026-10-05)

### Breaking Changes

* Node.js >= 20 required (was >= 18)

### Features

* MCP: migrated `@modelcontextprotocol/sdk` v1 → official v2 packages (`@modelcontextprotocol/server` 2.3.0); zero v1 imports remain
* `sigrank standard --json`: `sigrank/0.1-draft` now correctly labeled `legacy_alias` under TTEOP authority (`tteop-spec@0.1.5-draft`)

### Fixes

* Release workflow: explicit releases only — no auto-publish after CI; real npm OIDC trusted publishing (dead NPM_TOKEN path removed); `--dry-run` + collision pre-gates; `--provenance`

### Tests

* 15-test SDK-agnostic stdio behavior freeze locked identical across v1 → v2 (tools/prompts/resources, error classes, stdout purity, routing, EOF) on Node 20/22/26

## [1.0.37](https://github.com/SunrisesIllNeverSee/sigrank-mcp/releases/tag/v1.0.37) (2026-09-08)

### Fixes

* TUI: remove "multi" from Lifetime Tokens display (combined total, not a platform)
* TUI: Four Degrees "Top" column uses live operator cascade metrics instead of static snapshot
* TUI: "all" cascade row uses server batched data (from 1.0.36)
* Added Devin as first-class platform (P.09) across MCP + app

## [1.0.36](https://github.com/SunrisesIllNeverSee/sigrank-mcp/releases/tag/v1.0.36) (2026-09-08)

### Fixes

* TUI: "all" cascade row override uses server batched data to match Lifetime Tokens

## [1.0.35](https://github.com/SunrisesIllNeverSee/sigrank-mcp/releases/tag/v1.0.35) (2026-09-07)

### Fixes

* TUI presentation updates and audit fixes

## [0.0.203](https://github.com/SunrisesIllNeverSee/sigrank-mcp/compare/v0.0.202...v0.0.203) (2026-08-12)

### Chores

* auto-publish version bump (github-actions bot)

## [0.0.202](https://github.com/SunrisesIllNeverSee/sigrank-mcp/compare/v0.0.201...v0.0.202) (2026-08-12)

### Docs

* add bestuser-router-mcp + sigarena to ecosystem table in README — all 4 repos now have identical 7-repo ecosystem tables

## [0.0.201](https://github.com/SunrisesIllNeverSee/sigrank-mcp/compare/v0.0.200...v0.0.201) (2026-08-12)

### Chores

* sync package.json + server.json + manifest.json to 0.0.201 (match npm published version)

## [0.0.200](https://github.com/SunrisesIllNeverSee/sigrank-mcp/compare/v0.0.179...v0.0.200) (2026-07-27 — 2026-08-10)

### Features

* 24-sub-stage experience ladder — mirror server's RS05_CLASS_THRESHOLDS ([adbd6e2](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/adbd6e2))
* oh-my-pi (omp) added as a native 4-pillar platform adapter (#32) ([c7ddb78](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/c7ddb78))
* opt-in provider usage proxy for capturing real token counts from API responses ([410113f](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/410113f))
* omp dashboard loading is now opt-in in the TUI ([23613ed](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/23613ed))
* omp Stage 2 — incremental SQLite cache for omp scans ([ffdf67c](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/ffdf67c))
* sync 10 build archetypes — new names, families, construction-before-reuse precedence ([120be0b](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/120be0b))

### Bug Fixes

* resolve 8-pass review + privacy — single source of truth for version, tiers, cascade, constants ([56653ab](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/56653ab))
* npm audit fix — resolve 3 transitive dependency vulnerabilities ([3bb7a11](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/3bb7a11))
* resolve package.json path in cli.mjs (./ → ../) ([4fe94cd](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/4fe94cd))
* ARCH+ sub-stage thresholds — 7T/3T/1T split (was all 7T) ([da0f12e](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/da0f12e))
* add 9router to TOKSCALE_CLIENT_MAP — closes platform sync gap ([d4b35ad](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/d4b35ad))
* dedup duplicate messages + estimate cacheCreate when NULL ([ff60117](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/ff60117))
* read native cache_creation_tokens instead of estimating, then reverted back to ioRatio estimation ([fc83512](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/fc83512), [f310f49](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/f310f49))
* replace legacy 3-tier references with canonical 8-tier ladder ([f37701b](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/f37701b))
* harden publish push-back + wire 3 missing contract tests into CI ([cdaa511](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/cdaa511))
* publish to npm BEFORE git commit (prevents drift on failed publish) ([083b066](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/083b066))

### Performance

* omp Stage 1 — bounded concurrency (c=8) + line guard ([9643c91](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/9643c91))

### CI/Chores

* auto-publish to npm on push to main + dispatch version-sync to app ([f6ebc35](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/f6ebc35))
* remove cross-repo dispatch — app auto-syncs from npm directly ([d590885](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/d590885))
* full repo cleanup — organize, dedupe, sync versions ([9992127](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/9992127))
* add workflow_dispatch trigger to publish.yml ([6ec383b](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/6ec383b))
* add .DS_Store to .gitignore ([fa78f50](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/fa78f50))
* gitignore bun.lock ([adee455](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/adee455))
* add bunx sigrank to README quickstart ([977b92e](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/977b92e))
* add Bun/bunx quick reference to AGENTS.md ([2c73d0c](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/2c73d0c))
* sync server.json to 0.0.200 + publish to MCP Registry ([9c97b5f](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/9c97b5f))

## [0.0.179](https://github.com/SunrisesIllNeverSee/sigrank-mcp/compare/v0.0.178...v0.0.179) (2026-07-27)

### Features

* consent acknowledgment in enroll + submit flows (D1) — `tools/enroll.mjs` sends `consent_acknowledged=true` + `terms_version` + `privacy_version`; `presentation/cli.mjs` prompts for explicit TTY consent; `submit/index.mjs` embeds consent fields in Schema 1.0 payloads; new `resources/data-policy.md` registered as `sigrank://data-policy` MCP resource ([6789952](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/6789952))

### Bug Fixes

* TUI input during startup — navigation/quit now accepted while startup data is still loading ([d2078ab](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/d2078ab))
* CI failures — `client_rollup: []` + `detected_clients: []` added to empty-data early returns in `tokscale_analytics.mjs`; contract test pointed at `submit/index.mjs` (was `submit.mjs` re-export); `@hono/node-server ^2.0.5` override for fast-uri vuln GHSA-v2hh-gcrm-f6hx ([6b56419](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/6b56419), [a2ebe8e](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/a2ebe8e))
* regenerate `package-lock.json` from scratch — previous lock file had invalid package tree (`npm ci` failed in CI) ([81781ec](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/81781ec))

### Refactor

* observatory-spine restructure — `tools.mjs` split into 28 individual tool files under `tools/`; files moved to domain dirs (`adapters/`, `analytics/`, `identity/`, `presentation/`, `prompts/`, `resources/`, `submit/`); inline resources/prompts extracted; root `.mjs` files are now 1-line re-export shims; observatory spine synced from sigrank-app ([6c06fee](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/6c06fee), [dc66eff](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/dc66eff), [9c92223](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/9c92223))

### Chores

* remove release-please workflow — versioning is now manual per VERSIONING_RULESET.md; release-please was causing version jumps (0.0.178 → 0.11.4 → 0.19.0) despite `bump-patch-only` ([adeeb65](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/adeeb65))
* owner-only tools (ops-review + retire-operator) moved to sigadmin MCP ([0c9564b](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/0c9564b))
* add OKF frontmatter to all spine docs (30 files) ([a6c722e](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/a6c722e))
* remove fake DRS environment.yaml ([71d3d60](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/71d3d60))
* remove restructure planning docs (restructure complete) ([a8ae8cc](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/a8ae8cc))
* CI: bump actions/checkout 4→7, setup-node 4→7, upload-artifact 4→7, github-script 7→9 ([9063b5e](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/9063b5e), [e7f5039](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/e7f5039), [e897921](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/e897921), [c4dcf16](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/c4dcf16))
* deps: bump tokscale in the patch-updates group ([b204b40](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/b204b40))

## [0.19.1](https://github.com/SunrisesIllNeverSee/sigrank-mcp/compare/v0.19.0...v0.19.1) (2026-07-17)


### Bug Fixes

* revert to 3-digit versioning (0.0.178) + enforce in CI ([40aa9a6](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/40aa9a6d1c51ca299974e6fdfc4b36f24369635f))

## [0.19.0](https://github.com/SunrisesIllNeverSee/sigrank-mcp/compare/v0.18.1...v0.19.0) (2026-07-14)


### Features

* add 'other' platform adapter for user-supplied token data ([0e6af8e](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/0e6af8e36620df88c13822e292499b003442f645))
* auto-detect platforms via tokscale instead of brute-force all adapters ([e72d2d9](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/e72d2d9f5615832cd58eaeff7e17ab961dc6fa49))
* complete tokscale client map (40 clients) + model breakdown tool ([657b87a](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/657b87a690576ad81396e219c61447198ada67d8))
* platform sync automation script + weekly CI check ([29096aa](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/29096aad1b2f3c0bce6dad15d8c4fa59871793e4))


### Bug Fixes

* unescaped backticks in index.mjs template literal + add devin/opencode to CLI platform list ([24cfdfe](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/24cfdfe956f4776fe8d88f2108a6dd644f7269d8))

## [0.18.1](https://github.com/SunrisesIllNeverSee/sigrank-mcp/compare/v0.18.0...v0.18.1) (2026-07-14)


### Bug Fixes

* **test:** ALL_PLATFORMS count 15→16 + accept records() for devin adapter ([8d7f0f5](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/8d7f0f56cea3686e046a407732233f9bbd7d4916))

## [0.18.0](https://github.com/SunrisesIllNeverSee/sigrank-mcp/compare/v0.17.2...v0.18.0) (2026-07-14)


### Features

* Lane 3 — intent schema files + competitive layer + eval benchmark ([42b9607](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/42b9607ba4cec8aa5f169b1caf74aa05017c4856))
* multi-platform support in tokenpull + tokenpull_submit ([c2d1458](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/c2d1458d1f899034e9826d2100b8ec60b421ddd4))


### Bug Fixes

* align manifest.json version to 0.17.2 (matches package.json + server.json) ([30c3a37](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/30c3a372b3ac212bc99fd64535687cf6789922f2))
* auto-clear code buffer on sign-in failure (0.17.5) ([72caa9a](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/72caa9a246c85e38663989981cd233ae98c3b03f))
* curl fallback for Vercel bot protection 403 (0.0.177) ([abc8610](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/abc861041a3db14497383caecb39550667ec3b93))
* Devin adapter reads from sessions.db (real per-message telemetry) ([a5aaaf2](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/a5aaaf275516e793aec0e58c13c09d985e68d05c))
* Devin tokens now readable via tokenpull (tokscale fallback) ([abfb1eb](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/abfb1eb93fd92f669d742ce8b383dffc35ef094f))
* Esc/arrow-key race condition in TUI (0.17.4) ([555e6bd](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/555e6bd3dd5e45963eff2ff95d85b02955d40e2b))
* resolve CodeQL url-substring-sanitization alert (0.0.176) ([babf863](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/babf86379a2d97869738a1c8b01269c1d8c149bf))
* route Devin through Codex-style ioRatio split ([08d4441](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/08d4441437ce38bdfacc8936d1771d654999ac28))
* unblock sign-in deadlock + keystore resilience (0.17.3) ([569fc94](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/569fc948cd0f74fdf930113074c562724927ffe8))

## [0.17.0](https://github.com/SunrisesIllNeverSee/sigrank-mcp/compare/v0.16.1...v0.17.0) (2026-07-10)


### Features

* add 4 MCP resources (scoring formula, class tiers, install guide, privacy model) ([1227828](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/1227828159c299bd1a5e0ebf3bb47aece3d3583d))


### Bug Fixes

* add .mcpbignore + fix manifest.json repository object for MCPB bundle ([eb1046f](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/eb1046f6e291db8681e01aa06593091a9b94447d))
* add title annotations to all 15 MCP tools (Anthropic directory requirement E) ([36e7d5d](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/36e7d5d793fe25d4dd9d780422309594a4118311))
* bump manifest.json to 0.16.1 + update description ([abd19b0](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/abd19b0a6a713389c1f0b4eb6b17ccc41c9825bd))
* Smithery bundle + metadata fixes ([d2a3a10](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/d2a3a10d5106c506ea2a57ac3f6ccc36ee9a55f6))
* update server.json — add registryBaseUrl, _meta, better description ([a929a6e](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/a929a6e4052b9edb9d549434f803a85f5d4fc572))

## [0.16.1](https://github.com/SunrisesIllNeverSee/sigrank-mcp/compare/v0.16.0...v0.16.1) (2026-07-09)


### Bug Fixes

* remove readOnlyHint from watch_tokenpull ([c867eed](https://github.com/SunrisesIllNeverSee/sigrank-mcp/commit/c867eedc9de1f4f37e0a9db08bc41aa0d426be33))
