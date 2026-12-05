# SigRank distribution refresh

Owner-approved public positioning, 2026-12-05.

**Title:** SigRank — AI User Performance & Usage Analytics

**Current MCP:** Quantify AI user performance and diagnose operating patterns through token telemetry.

**Broader product direction (not an assertion of shipped language analysis):** Combine language metrics and token telemetry to quantify AI performance and operating patterns.

Use the current MCP description for npm, registry, GitHub About and local MCP directories. Use the broader direction only for product vision or clearly labeled future capabilities. Use the expanded [MCP description](../MCP_SERVER_DESCRIPTION.md) for directories with more space.

## Scope and constraints

- Lead with AI user performance, usage analytics, operator benchmarking, operating patterns and token telemetry.
- Keep Upsilon, Token Cascade, Yield and protocol terms in technical context rather than acquisition copy. Do not rename stable identifiers, change formulas, alter tool semantics, or change protocol authority. Existing internal architecture contract remains intact pending canon review.
- Scope performance claims to observable token-use patterns. Do not imply automatic background MCP collection, task quality, or shipped language metrics.
- Distinguish npm/stdio local MCP (io.github.SunrisesIllNeverSee/sigrank-mcp) from any independently verified remote HTTP listing. Never advertise local filesystem scanning on a remote-only endpoint.

## Agent execution checklist

| ID | Surface | Action and access requirement |
| --- | --- | --- |
| DIST-01 | GitHub | Review metadata PR; run npm test and npm run test:packaged; verify stdio initialize/tools/list, 26 registered tools and publication confirmation semantics. Review canon and stickypads per AGENTS.md. |
| DIST-02 | GitHub About | With repository admin access, set approved title/description and add ai-performance, ai-usage-analytics, ai-observability, ai-benchmarking, token-telemetry and ai-operator topics as appropriate. Retain relevant existing topics. |
| DIST-03 | npm + official MCP Registry | After merge and release approval, use the existing explicit publish workflow in AGENTS.md; run its dry-run gate first. No manual version bump or publication. Verify exact version, description, package integrity, registry title and stdio configuration. |
| DIST-04 | Glama | Confirm claimed listing and repository ingestion; request refresh if stale; verify install command and approved title/description. |
| DIST-05 | MCPBeat | Verify canonical registry ID and latest version; check mirrored description after upstream publication; contact directory only if stale and supported. |
| DIST-06 | Smithery / Cline | Find current verified listing or submission and ownership; update via supported account or contribution route. Do not create duplicates or submit credentials in public issues. |
| DIST-07 | Other directories | Verify AgentAtlas, GetMCPIndex, HostedMCP, Serverdex, ProtocolProbe, MCP.so, MCPDirectory, FindMCP, FreeMCP, MCPRepository, AllMCPs and Enterprise DNA individually; treat names as candidates until confirmed. Classify mirror vs managed listing; repair malformed install configuration and stale claims using supported paths. |
| DIST-08 | Remote registry | Verify actual current endpoint, server ID and available tools; align display branding without promising local scanner capabilities; coordinate with the remote server owner if separate repository. |
| DIST-09 | SignalAF | Align MCP landing page and product copy in the appropriate repo. Keep future language-metric capability explicitly distinct from deployed telemetry analysis. |
| DIST-10 | Verification | Record URL, identity, before/after title and description, version, timestamp, access method, install test, and status for each surface. Recheck stale mirrors after upstream refresh; report blockers rather than claiming propagation. |

Use this local MCP configuration (no inline explanatory comments inside arguments):

```json
{"mcpServers":{"sigrank":{"command":"npx","args":["-y","sigrank"]}}}
```

## Acceptance criteria

Approved public positioning is consistent; npm and registry metadata agree; local/remote capabilities are not conflated; install snippets parse; consent and privacy claims match implementation; no duplicate submissions or unauthorized releases. Report links, CI evidence, actual publication status and unresolved account-access requirements.
