# SigRank — AI User Performance & Usage Analytics

Quantify AI user performance and diagnose operating patterns through token telemetry.

Analyze supported local AI session metadata or supplied token counts, establish usage baselines, compare operating patterns, simulate changes, and optionally publish a signed snapshot to the [SigRank leaderboard on SignalAF](https://signalaf.com).

```bash
npx sigrank
```

[![npm](https://img.shields.io/npm/v/sigrank.svg?style=flat-square)](https://www.npmjs.com/package/sigrank)
[![CI](https://github.com/SunrisesIllNeverSee/sigrank-mcp/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/SunrisesIllNeverSee/sigrank-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg?style=flat-square)](./LICENSE)
[![CodSpeed](https://img.shields.io/endpoint?url=https://codspeed.io/badge.json)](https://app.codspeed.io/SunrisesIllNeverSee/sigrank-mcp?utm_source=badge)

**[Website](https://signalaf.com) · [Quickstart](#get-started) · [MCP setup](#connect-an-mcp-client) · [Tool and adapter reference](./docs/CLI-MCP-REFERENCE.md) · [Privacy](#privacy)**

![The SigRank leaderboard on signalaf.com](https://raw.githubusercontent.com/SunrisesIllNeverSee/sigrank-mcp/main/.github/assets/board.png)

## What it does

- Reads usage metadata from supported local AI session logs.
- Shows input, output, cache-write, and cache-read counts across available time windows.
- Calculates Yield, Leverage, Velocity, SNR, and 10xDEV locally.
- Provides a terminal dashboard and MCP tools for AI clients.
- Submits signed telemetry only when you choose to publish.

This evaluates observable token-processing patterns, not model quality, work quality, productivity, or business outcomes. An adapter may estimate a pillar when its source does not expose it separately; those limitations are documented in the [adapter reference](./docs/CLI-MCP-REFERENCE.md#platform-adapters).

## Get started

Requires **Node.js 20 or later**. No global install is required.

### Explore locally

```bash
npx sigrank                       # interactive dashboard in a terminal
npx sigrank board --once          # public leaderboard, one-shot
npx sigrank board --window 7d --once
```

The dashboard includes Dashboard, Trends, Compare, Board, Watch, and Connect tabs. Use `1`–`6` or the arrow keys to switch, `R` to refresh, and `Q` to quit.

### Inspect live collector measurements

```bash
sigrank watch --platform claude --source otel  # require local collector
sigrank watch --platform claude --source auto  # collector, else transcripts
sigrank submit --source otel --dry-run         # signed preview (publishes only with complete coverage)
```

The Claude collector exposes `/api/pillars` on `http://127.0.0.1:4318` (`SIGRANK_OTEL_URL` may select another loopback HTTP(S) origin). All four windows must validate or the entire `auto` pull falls back to transcripts. Explicit `otel` allows a longer bounded read for a cold collector. Newer collectors also report real `turns`/`sessions`, `provenance` and per-window `coverage` (all optional; absent on older collectors). Normal CLI/MCP reads default to transcripts. The TUI Watch tab may show collector data and labels it separately; its Dashboard and submit preview remain transcript-based. Non-Claude platforms retain their existing readers. A collector pull is publication-eligible per window only when its coverage is complete and self-consistent (no gap days, duplicates or missing requests), it reports real turns > 0, and it cross-checks against this machine's own transcript count: each pillar total within 2% of the transcripts path (collector history beyond the transcripts on disk cannot be verified) and turns within 10% / 5. Submitted turns/sessions are always the local transcript count, never the collector's. With `--window`/`window`, only that window gates; otherwise every window must pass. Otherwise it stays preview-only and the specific reasons are returned. Combined (`multi`) OTEL totals are not enabled, and `watch --submit` still uses transcripts. MCP publishing still requires explicit confirmation. Source, provenance and coverage appear in the tool/CLI response only; no field is added to the signed payload.

### Publish your own snapshot

1. Sign in at [signalaf.com](https://signalaf.com) and create a connect code in Settings.
2. Enroll this device, then inspect the dry-run payload.
3. Submit when you are ready to publish.

```bash
npx sigrank enroll
npx sigrank submit --dry-run
npx sigrank submit
```

Enrollment binds a device signing key to your operator account. The private key stays on your device. The server verifies and re-scores submitted telemetry; a local preview is not a guaranteed public rank.

For repeated use, an optional global installation provides the same commands:

```bash
npm install -g sigrank
sigrank
```

## Connect an MCP client

Add this server to your client's MCP configuration:

```json
{
  "mcpServers": {
    "sigrank": {
      "command": "npx",
      "args": ["-y", "sigrank"]
    }
  }
}
```

The entry point automatically runs an MCP stdio server when launched without a terminal. MCP tool names are called by the client; they are not shell commands.

| Task | Tools |
| --- | --- |
| Inspect local usage | `tokenpull`, `rank_windows`, `tokenpull_compare`, `check_integrity` |
| Calculate from supplied counts | `rank_paste`, `get_sigrank_standard_record` |
| Read public results | `get_leaderboard`, `get_operator`, `discover_peers` |
| Explore possible changes | `diagnose_cascade`, `simulate_change`, `suggest_improvements` |
| Enroll and submit | `enroll`, `submit_verified` |

For the full list, arguments, and adapter paths, see the [CLI and MCP reference](./docs/CLI-MCP-REFERENCE.md). Publishing through `submit_verified` requires `confirm: true`; `dry_run: true` inspects the payload without publishing.

### Try it on Glama

[![SunrisesIllNeverSee/sigrank-mcp MCP server](https://glama.ai/mcp/servers/SunrisesIllNeverSee/sigrank-mcp/badges/card.svg)](https://glama.ai/mcp/servers/SunrisesIllNeverSee/sigrank-mcp)

The [Glama listing](https://glama.ai/mcp/servers/SunrisesIllNeverSee/sigrank-mcp) lets you browse the server's tools and check its quality score, and test it online with the [MCP Inspector](https://glama.ai/mcp/inspector) before installing.

### Tell Claude Code how to use SigRank

Paste this into your project's `CLAUDE.md` so Claude Code reaches for the right tools:

```markdown
## SigRank (token usage)
- When I ask about token usage, cache efficiency, or whether this session is going badly, call `diagnose_cascade` with `session: "latest"`. It reports session health: turns in flow, wander and thrash states, the cache-hit rate, and the Yield delta.
- Use `diagnose_cascade` first to find the leak, then `simulate_change` with a `changes` object (for example `{"cacheRead": "+50000"}`) to test a fix before changing anything.
- These tools read token counts only. They never see prompt or response content.
- Never call `submit_verified` or `watch_tokenpull` with `submit: true` without my explicit confirmation. Use `dry_run: true` to preview.
```

## Command guide

| Command | Purpose |
| --- | --- |
| `sigrank` | Open the terminal dashboard |
| `sigrank board --once` | Print the public leaderboard |
| `sigrank compare --platform codex` | Audit token counts across available local sources |
| `sigrank watch --window 7d` | Watch local usage updates |
| `sigrank enroll` | Bind a device using a connect code |
| `sigrank submit --dry-run` | Inspect a signed submission without sending it |
| `sigrank submit` | Publish a verified submission |
| `sigrank status` | Summarize your latest local session (state counts, cache-hit rate, Yield delta) |
| `sigrank status --quiet` | Print one line only if the latest turn is thrashing; otherwise silent, always exit 0 |
| `sigrank proxy` | Start the optional loopback usage proxy |
| `sigrank --help` | Show the current command reference |
| `sigrank hook install-git` | Install a post-commit hook that prints the `sigrank status --quiet` line after each commit |
| `sigrank hook uninstall-git` | Remove that hook (only if sigrank installed it) |

The git hook never overwrites an existing `post-commit` hook and never fails a commit. It runs an installed `sigrank` found on PATH; if there is none it tries `npx --no-install sigrank` (no download and no network, so it works only when sigrank is already resolvable locally); if neither works it does nothing, silently.

### Session alerts: Stop hook and statusline

`sigrank status --quiet` reads your most recent local session and stays silent unless its latest turn is in the `thrash` state (very little output on a heavy context). Then it prints one plain line. It always exits 0, including with no logs, and uses token counts only.

Claude Code Stop hook, in `.claude/settings.json`:

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          { "type": "command", "command": "npx -y sigrank status --quiet --hook" }
        ]
      }
    ]
  }
}
```

`--hook` prints the line as a `{"systemMessage": "..."}` JSON object, which Claude Code shows to you; a Stop hook's plain stdout is not shown. Without `--hook`, the plain line is printed.

Statusline one-liner (shows nothing while the session is healthy). The statusline command runs on every refresh and `status` reads your local session logs each time, so install globally (`npm i -g sigrank`) instead of using `npx`, which re-resolves the package on every run. Claude Code passes session JSON on stdin; `status` ignores it.

```json
{
  "statusLine": { "type": "command", "command": "sigrank status --quiet" }
}
```

Set `NO_COLOR=1` for plain text; the output has no color codes. Use `sigrank status` for the full summary.

### Optional usage proxy

Some clients do not persist all provider-reported usage in their session files. `sigrank proxy` can capture usage from compatible Anthropic or OpenAI API traffic when a client supports a custom API base URL.

The proxy is **off by default** and binds only to loopback. It forwards provider-bound request/response content and credentials in memory, but does not persist their content. Its local usage log contains token counts and metadata. See the [privacy contract](./docs/CLI-MCP-REFERENCE.md#privacy) before using it.

## How measurement works

Four token pillars feed the calculation:

```text
Yield (Υ) = (cache_read × output) / input²
Leverage  = cache_read / input
Velocity  = output / input
SNR       = output / (input + output)
10xDEV    = log₁₀(Leverage)
```

SigRank uses Token Cascade metrics to characterize operating patterns. For the underlying measurement implementation, wire compatibility, and protocol authority, see the technical references below. The existing Upsilon engine and protocol identifiers remain unchanged; the public leaderboard and proof surface are hosted on SignalAF.

The implementation delegates canonical calculations through `token-cascade` to `tteop-spec`. See the [TTEOP implementation profile](./TTEOP-IMPLEMENTATION-PROFILE.md) and [protocol compatibility notes](./docs/PROTOCOL-COMPATIBILITY.md).

## Privacy

Local inspection does not publish your usage. Signed submissions include the four pillars plus account/device identifiers, signature, platform/version information, counts, and report metadata. Enrollment also sends a device label.

Prompt text, response text, source code, repository contents, and local file paths are not part of the ranked submission payload. The optional proxy's transient handling of content is separate from what is persisted or submitted.

Read the [full payload and privacy details](./docs/CLI-MCP-REFERENCE.md#privacy), and use `submit --dry-run` to inspect what would be sent.

## FAQ

### What leaves my machine?

No prompts, responses, code or file paths leave your machine. Submissions carry token counts plus the metadata below.

The usage content of a submission is four numbers: input, output, cache-create and cache-read tokens. The signed submission also carries your codename, device id, device public key, an ed25519 signature, agent version, platform, window dates, session, turn and message counts, ratios computed from the four numbers, and the weekly report block. `enroll` sends a device label that defaults to `sigrank <version> · <platform>`; your hostname is not sent unless you set `SIGRANK_DEVICE_LABEL` or pass a label yourself. Repository and project names and environment variables are never sent. Nothing is published unless you run `submit`, and `submit --dry-run` shows what would be sent. See [the privacy model](./resources/privacy-model.md).

### How is this different from ccusage?

They answer different questions. ccusage reads local usage logs and reports token usage and cost. SigRank starts from the same kind of token counts and computes Υ Yield, Leverage, Velocity, SNR and 10xDEV, which describe cache reuse and output relative to input and can be compared with other operators on the public board. They can be used together; SigRank also uses ccusage to read some tools' logs. Yield describes token patterns, not work quality. More at [signalaf.com/vs/ccusage](https://signalaf.com/vs/ccusage). Other tools in this space are listed in [ccusage alternatives](https://signalaf.com/alternatives/ccusage-alternatives) and [token tracking tools](https://signalaf.com/alternatives/token-tracking-tools), and [signalaf.com/compare](https://signalaf.com/compare) compares two operators on the board.

### Which tools does it read?

Local session data from Claude Code, Codex, Devin CLI, Amp, Kimi, pi-agent, oh-my-pi, OpenClaw, Droid, Codebuff, Hermes, Kilo, Qwen, Goose, Gemini CLI and GitHub Copilot CLI, plus the opt-in local proxy and a user-supplied JSON file. The `antigravity`, `grok`, `zcode`, `cline` and `dsh` platforms are read through the bundled ccusage reader. Copilot CLI only writes usable logs if `COPILOT_OTEL_ENABLED=true` and `COPILOT_OTEL_EXPORTER_TYPE=file` are set before the session starts. Codex, Qwen, Gemini CLI and Goose do not expose every pillar, so some of their values are estimated. See the [adapter reference](./docs/CLI-MCP-REFERENCE.md#platform-adapters) for paths and limits. If you use more than one Claude account, you can [combine them into one profile](./docs/CLI-MCP-REFERENCE.md#several-claude-accounts).

### What is Υ Yield?

Υ Yield = cache_read × output ÷ input², which is Leverage × Velocity, where Leverage = cache_read ÷ input and Velocity = output ÷ input. When input is 0, Yield (like Leverage and Velocity) is undefined and is reported as null rather than as a number. It is computed from token counts and describes reuse patterns, not work quality.

The full scoring method is on [signalaf.com/methodology](https://signalaf.com/methodology). To try the formula on your own numbers, use the [Yield calculator](https://signalaf.com/tools/yield-calculator). For what the token pillars mean, see [token telemetry](https://signalaf.com/token-telemetry), and for Claude Code specifically, [Claude Code usage](https://signalaf.com/claude-code-usage).

## Development

```bash
git clone https://github.com/SunrisesIllNeverSee/sigrank-mcp.git
cd sigrank-mcp
npm install
npm test
npm run test:packaged
```

Run `node index.mjs` in a terminal for the dashboard, or configure the checked-out entry point in an MCP client. Release versions are managed by the repository's explicit publishing workflow; a documentation commit does not publish an npm release.

## Related projects

- [sigrank-app](https://github.com/SunrisesIllNeverSee/sigrank-app) — SignalAF website, profiles, public API, and leaderboard.
- [token-cascade](https://www.npmjs.com/package/token-cascade) — measurement implementation consumed by this package.
- [TTEOP](https://github.com/SunrisesIllNeverSee/otep-spec) — protocol specification and semantics.

## Contributing and security

See the [contributing guide](./.github/CONTRIBUTING.md). Open bugs in [GitHub Issues](https://github.com/SunrisesIllNeverSee/sigrank-mcp/issues); report vulnerabilities privately through the [security policy](https://github.com/SunrisesIllNeverSee/sigrank-mcp/security/policy).

## License

[MIT](./LICENSE).
