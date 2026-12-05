# SigRank — AI User Performance & Usage Analytics

Quantify AI user performance and diagnose operating patterns through token telemetry.

SigRank quantifies AI user performance and diagnoses operating patterns through token telemetry. Analyze supplied token counts or supported local AI session metadata, compare usage across time windows, diagnose inefficiencies, simulate changes and explore the public SignalAF leaderboard. Local-first analysis; optional signed submissions require confirmation. Measures observable token-use patterns, not task correctness or work quality.

## Capabilities

- Inspect input, output, cache-write and cache-read counts from supported local AI tools, or supply your own counts.
- Compare available 7-day, 30-day, 90-day and all-time measurements.
- Diagnose usage patterns and simulate changes to token composition.
- Explore public operator profiles, field rankings and peers on SignalAF.
- Optionally enroll a device and publish a signed snapshot after explicit confirmation.

Token Cascade metrics include Yield, Leverage, Velocity, SNR and 10xDEV. These characterize observable token-processing patterns; they are not direct measures of work quality, task success or overall proficiency. Simulations describe hypothetical metric changes, not guaranteed improvements.

## Install

Requires Node.js 20 or later.

```bash
npx sigrank
```

For an MCP client:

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

The command opens the terminal dashboard in a terminal or serves MCP over stdio when launched without a terminal. See the [README](README.md) and [CLI and MCP reference](docs/CLI-MCP-REFERENCE.md).

## MCP capabilities

The local server currently registers 26 tools. Use the client's live tools/list response for exact schemas and capabilities.

| Task | Tools |
| --- | --- |
| Analyze supplied counts | rank_paste, get_sigrank_standard_record |
| Inspect local telemetry | tokenpull, rank_windows, tokenpull_compare, check_integrity, watch_tokenpull |
| Read public results | get_leaderboard, get_operator, discover_peers |
| Diagnose and simulate | diagnose_cascade, simulate_change, suggest_improvements, self_improve |
| Preview a submission | submit_paste, tokenpull_submit |
| Enroll and publish | enroll, submit_verified |
| Local tokscale analytics | tokscale_breakdown, tokscale_market_share, tokscale_developer_profile, tokscale_model_trends, tokscale_cost_analysis, tokscale_device_profile, tokscale_mcp_usage, tokscale_competitive_intel |

watch_tokenpull reads one snapshot per call. Publishing through submit_verified or watch_tokenpull requires explicit confirmation; preview tools never publish. Enrollment requires a connect code from SignalAF settings. The live public read tools do not require enrollment.

## Privacy

Local analysis does not publish usage. Signed submissions contain token counts plus account/device identifiers, signature, platform/version information, counts and report metadata. Prompt text, response text, source code, repository contents and local file paths are not part of the ranked submission payload. The optional loopback proxy is off by default and forwards provider-bound content in memory without persisting it. See the [privacy contract](docs/CLI-MCP-REFERENCE.md#privacy) for details.

## Distribution

- Website and leaderboard: https://signalaf.com
- npm: https://www.npmjs.com/package/sigrank
- GitHub: https://github.com/SunrisesIllNeverSee/sigrank-mcp
- MCP Registry identifier: io.github.SunrisesIllNeverSee/sigrank-mcp
- Transport: stdio
- License: MIT
- Category: Developer Tools
