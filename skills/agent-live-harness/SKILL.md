---
name: agent-live-harness
description: Set up Agent Live Harness for Claude Code, Codex, and Antigravity. Use it to discover local projects and guardrails, import a Chat Recap preset, and inspect agent handoffs and delivery evidence.
---

# Agent Live Harness

Agent Live Harness runs a cockpit on loopback. Use it to follow handoffs and overlapping work, inspect PRs and deployments, and check sessions against guardrails chosen by the user. Local collection uploads no raw transcripts. Optional semantic providers can receive redacted windows when configured.

## Pass 1. Discover local projects and guardrails

Use Node.js 22.15 or later. Clone the [GitHub repository](https://github.com/hegstadjosh/agent-live-harness) and run setup.

```bash
git clone https://github.com/hegstadjosh/agent-live-harness.git && cd agent-live-harness && npm ci && npm run setup
```

Setup scans local agent logs, workspaces, and `CLAUDE.md` and `AGENTS.md` files. It prints a short summary and the curation link. Run `npm run setup -- --dry-run` to preview the findings without saving them.

Guardrails come from the user's own instructions and session evidence. For example, a repository's `AGENTS.md` may tell agents to open a pull request instead of pushing directly to main.

## Pass 2. Curate in the cockpit

Run `npm run harness` from the checkout. This starts the cockpit at <http://127.0.0.1:3040/live> and the daemon on port 4318. Open <http://127.0.0.1:3040/live?setup=1>, then review, enable, or disable the proposed projects and guardrails. Save the checklist to confirm what the harness should monitor. Press Ctrl+C in the start terminal to stop both services.

Run `node ./bin/agent-live-harness.mjs status` to check daemon health. Run `node ./bin/agent-live-harness.mjs --help` for flags, including alternate ports and the session lookback. Set `HARNESS_SSH_HOST` before starting the cockpit to opt in to reading sessions from an SSH host you control.

## Bring over choices from Chat Recap

Download `harness-preset.json` from [Chat Recap Producer Studio](https://mychatrecap.com). The canonical schema identifier is `agent-live-harness-preset-v1` in the top-level `schema` field. A curated preset can carry these fields:

| Field | Contents |
| --- | --- |
| `confirmedProjects` | Project objects with `name` and optional `id`, `aliases`, `category`, `episodesCount`, and `confirmed`. |
| `confirmedGuardrails` | Guardrail objects with `label` and optional `id`, `sourceFile`, `trigger`, `action`, and `enabled`. |
| `crashoutTriggers` | Watch patterns, such as repeated attempts at the same failing test. |
| `recommendations` | Recommendation objects with fields such as `id`, `priority`, `title`, and `actionableChange`. |
| `archetype` | The operator archetype from the recap. |
| `curationMode` | Use `user_confirmed` for choices already approved in Chat Recap. |

Provide the preset during setup to combine it with the local harvest. Confirmed choices carry into the cockpit checklist so the user can review new discoveries without re-entering earlier decisions.

```bash
npm run setup -- --preset ~/Downloads/harness-preset.json
```

To import later, run `node ./bin/agent-live-harness.mjs import ~/Downloads/harness-preset.json` from the checkout. If the daemon is offline, the CLI saves the import and refreshes the local setup candidates. The daemon also accepts a standalone ReportV2 or a local `chat-recap-local-export-v1` or `aiw-bundle-v1` export. Local conversation exports can supply historical repair transitions. Check `GET /api/v1/recap-import` on the daemon for the imported profile and sample count.

## Inspect flagged sessions

- Open the session from the Swarm Wave map or Execution Waterfall. Verify delivery using its PR, commit, Notion, and deployment receipts.
- Read `GET /api/v1/policy-compliance` on the daemon for guardrail observations and examples. Open the corresponding session before drawing conclusions from a flag.
- A Re-plan Candidate badge identifies a human-steered session with a higher chance of needing intervention. Review the observed reason and matching Chat Recap patterns in the session.

## Optional integrations

- The cockpit serves MCP at `POST /api/mcp` and Prometheus metrics at `GET /api/metrics`.
- The daemon writes `pane-pulse.json` beside its database for terminal integrations.
- [Developer reference](https://agent-live-harness.vercel.app/docs)
