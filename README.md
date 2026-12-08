# Agent Live Harness

Agent Live Harness is a 100% local multi-agent cockpit for Claude Code, Codex, and Antigravity. It reads local session logs and shows what agents are working on, where they need input, and which commits, pull requests, or deployments they delivered.

## Quick start

Requires Node.js 22.15 or later.

```bash
git clone https://github.com/hegstadjosh/agent-live-harness.git && cd agent-live-harness && npm ci && npm run setup
npm run harness
```

Open [the local cockpit](http://127.0.0.1:3040/live) and review the projects and guardrails at [the setup screen](http://127.0.0.1:3040/live?setup=1). Press Ctrl+C to stop the cockpit and collector.

Collection and deterministic checks run locally. Optional semantic providers can receive redacted text when configured. Set `HARNESS_SSH_HOST` to opt in to reading sessions from an SSH host you control.

## Chat Recap

Export `harness-preset.json` from [Chat Recap](https://mychatrecap.com). Its schema is `agent-live-harness-preset-v1`. Import it during setup to carry over your confirmed projects and guardrails.

```bash
npm run setup -- --preset ~/Downloads/harness-preset.json
```

The [shareable skill](https://agent-live-harness.vercel.app/api/skill) gives your agent setup and monitoring instructions.

## License

MIT. See [LICENSE](LICENSE).
