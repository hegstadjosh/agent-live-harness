# Agent Live Harness

Agent Live Harness is a local multi-agent cockpit for Claude Code, Codex, and Antigravity. It reads session logs and shows what agents are working on, where they need input, and what they shipped.

## Prerequisites & API Keys

- Install Node.js 22.15 or later and verify it with `node -v`. Use [nodejs.org](https://nodejs.org/en/download), `nvm install 22 && nvm use 22`, or `brew install node` on macOS.
- Install at least one local agent tool: Claude Code, Codex, or Antigravity. Run a session so the harness has a log to discover.

### Start locally with zero API keys

From the repository checkout, run the commands below. If you need the checkout, the **Setup & Harvest** tab on the [project site](https://agent-live-harness.vercel.app/) has the clone command.

```bash
npm ci
npm run setup
npm run harness
```

Confirm your projects and guardrails on the [setup screen](http://127.0.0.1:3040/live?setup=1), then open the [local cockpit](http://127.0.0.1:3040/live). Press Ctrl+C in the terminal to stop both services.

Local collection, Swarm Wave Topology, and the Execution Waterfall work with zero keys. Open the receipt drawer or transcripts to inspect shipped PR, commit, URL, and Notion receipts. The deterministic Policy Compliance Ledger checks the rules you confirm. Chat Recap `harness-preset.json` import and calibrated escalation scoring also work locally.

### Optional LLM summaries and executive briefings

1. Create one API key at [OpenAI](https://platform.openai.com/api-keys) or [Anthropic](https://console.anthropic.com/settings/keys).
2. In the checkout, run `cp .env.example .env.local` if you don't already have a `.env.local` file. Edit the file and paste the key after `OPENAI_API_KEY=` or `ANTHROPIC_API_KEY=`. You can also export the matching variable in your shell. Stop the harness with Ctrl+C and restart it with `npm run harness`.

The daemon and Next.js cockpit inherit the same settings. Nonempty shell variables take precedence, then `.env.local`, then `.env`. `HARNESS_PROVIDER_PREF` defaults to `auto` and also accepts `openai` or `anthropic`. The harness redacts secrets and personally identifiable information locally before sending text to the configured provider. Keep keys private in your shell or ignored `.env.local` file.

### Log locations and custom paths

| Agent | Auto-detected directory | Optional override |
| --- | --- | --- |
| Claude Code | `~/.claude` | `CLAUDE_CONFIG_DIR` |
| Codex | `~/.codex` | `CODEX_HOME` |
| Antigravity | `~/.gemini/antigravity-cli` | `ANTIGRAVITY_APP_DATA_DIR` |

Set overrides to absolute paths in `.env.local` or export them in your shell. Set `HARNESS_DB_PATH` to override the SQLite file. To collect remote sessions, set `HARNESS_SSH_HOST` to an SSH host alias you can already connect to. Remote collection is off by default.

### Troubleshooting

- **Wrong Node version.** Run `node -v` and switch to Node.js 22.15 or later in the terminal that starts the harness.
- **No sessions found.** Run a local agent session, check that it wrote logs under the matching directory above, and set its override if needed. The default lookback is 24 hours.
- **Port 3040 or 4318 is in use.** Pass `--port` for the cockpit or `--daemon-port` for the daemon. For example, run `npm run harness -- --port 3041 --daemon-port 4319` and open the printed URL.

## Chat Recap

Export `harness-preset.json` from [Chat Recap](https://mychatrecap.com). Its schema is `agent-live-harness-preset-v1`. Import it during setup to carry over your confirmed projects and guardrails.

```bash
npm run setup -- --preset ~/Downloads/harness-preset.json
```

The [shareable skill](https://agent-live-harness.vercel.app/api/skill) gives your agent setup and monitoring instructions.

## License

MIT. See [LICENSE](LICENSE).
