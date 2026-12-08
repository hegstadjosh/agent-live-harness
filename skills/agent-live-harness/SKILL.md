---
name: agent-live-harness
description: Set up Agent Live Harness for Claude Code, Codex, and Antigravity. Use it to discover local projects and guardrails, import a Chat Recap preset, and inspect agent handoffs and delivery evidence.
---

# Agent Live Harness

Agent Live Harness runs a cockpit on loopback. Use it to follow handoffs and overlapping work, inspect PRs and deployments, and check sessions against guardrails chosen by the user. Local collection uploads no raw transcripts. Optional semantic providers can receive redacted windows when configured.

## Prerequisites & API Keys

- Use Node.js 22.15 or later. Verify with `node -v`. Install via [nodejs.org](https://nodejs.org/en/download), `nvm install 22 && nvm use 22`, or `brew install node` on macOS.
- Have at least one local agent tool installed: Claude Code, Codex, or Antigravity. Run a session to produce logs for the harness to discover.

### What works with zero keys

Local collection, Swarm Wave Topology, Execution Waterfall, the receipt drawer, and transcripts work out of the box. Inspect shipped PR, commit, URL, and Notion receipts. The deterministic Policy Compliance Ledger uses rules curated by the user. Chat Recap `harness-preset.json` import and calibrated escalation scoring also run locally.

### Optional LLM summaries and executive briefings

1. Create one key at [OpenAI](https://platform.openai.com/api-keys) or [Anthropic](https://console.anthropic.com/settings/keys).
2. From the checkout, run `cp .env.example .env.local` if the target file doesn't already exist. Have the user paste their key after `OPENAI_API_KEY=` or `ANTHROPIC_API_KEY=` in that file, or export the matching variable in their shell. Restart with `npm run harness`.

Keep key values private. Nonempty shell variables take precedence over `.env.local`, which takes precedence over `.env` in the daemon and Next.js cockpit. `HARNESS_PROVIDER_PREF` accepts `auto` (default), `openai`, or `anthropic`. The harness redacts secrets and personally identifiable information locally before sending text to the configured provider.

### Auto-detected log paths

| Agent | Default | Optional override |
| --- | --- | --- |
| Claude Code | `~/.claude` | `CLAUDE_CONFIG_DIR` |
| Codex | `~/.codex` | `CODEX_HOME` |
| Antigravity | `~/.gemini/antigravity-cli` | `ANTIGRAVITY_APP_DATA_DIR` |

Use absolute paths for overrides in `.env.local` or the shell. Set `HARNESS_DB_PATH` for a custom SQLite file. Set `HARNESS_SSH_HOST` to an SSH host alias that already works to opt in to remote session collection. Leave it unset for local collection.

### Troubleshooting

- **Wrong Node version.** Check `node -v` in the launch terminal and switch to Node.js 22.15 or later.
- **No sessions found.** Check the log directories above and the corresponding overrides. Run a fresh local session if there are no logs within the default 24-hour lookback.
- **Port 3040 or 4318 is in use.** Run `npm run harness -- --port 3041 --daemon-port 4319` to change both ports, or pass only the flag for the port in use.

## Pass 1. Discover local projects and guardrails

If you need the checkout, use the clone command in **Setup & Harvest** on the [project site](https://agent-live-harness.vercel.app/). From the checkout, install dependencies and run setup.

```bash
npm ci
npm run setup
```

Setup scans local agent logs, workspaces, and `CLAUDE.md` and `AGENTS.md` files. It prints a short summary and the curation link. Run `npm run setup -- --dry-run` to preview the findings without saving them.

Guardrails come from the user's own instructions and session evidence. For example, a repository's `AGENTS.md` may tell agents to open a pull request instead of pushing directly to main.

## Pass 2. Curate in the cockpit

Run `npm run harness` from the checkout. This starts the cockpit at <http://127.0.0.1:3040/live> and the daemon on port 4318. Open <http://127.0.0.1:3040/live?setup=1>, then review, enable, or disable the proposed projects and guardrails. Save the checklist to confirm what the harness should monitor. Press Ctrl+C in the start terminal to stop both services.

Run `node ./bin/agent-live-harness.mjs status` to check daemon health. Run `node ./bin/agent-live-harness.mjs --help` for flags, including alternate ports and the session lookback.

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
