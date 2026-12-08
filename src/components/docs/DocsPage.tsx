"use client";

import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { LocalConnect } from "@/components/landing/LandingPage";
import { CopyButton } from "@/components/ui/OpticalPrimitives";

const SECTIONS = [
  ["setup", "Prerequisites & API Keys"],
  ["cli", "CLI commands"],
  ["pipeline", "Pipeline"],
  ["calibrated-ml", "Calibrated ML"],
  ["policy-compliance", "Policy ledger"],
  ["recap-import", "Chat Recap"],
  ["skill", "Shareable skill"],
  ["mcp", "MCP"],
  ["terminal-status", "Terminal status"],
  ["grafana", "Prometheus & Grafana"],
] as const;

const ENV_VARS = [
  ["CLAUDE_CONFIG_DIR", "Claude Code log directory. Defaults to ~/.claude."],
  ["CODEX_HOME", "Codex log directory. Defaults to ~/.codex."],
  ["ANTIGRAVITY_APP_DATA_DIR", "Antigravity log directory. Defaults to ~/.gemini/antigravity-cli."],
  ["HARNESS_SSH_HOST", "Optional SSH host or alias for reading remote agent sessions. Unset by default."],
  ["HARNESS_DB_PATH", "SQLite file shared by the daemon and cockpit. The CLI defaults to .data/live-harness.sqlite in a checkout and ~/.agent-live-harness/live-harness.sqlite for an installed package."],
] as const;

const PIPELINE_STEPS = [
  {
    title: "Local redacted collection",
    summary: "Tail local Claude Code, Codex, and Antigravity logs into SQLite. Redact sensitive values and gather PRs, commits, deployments, and policy receipts.",
  },
  {
    title: "16-head operational reader and verbatim spans",
    summary: "Build window and session summaries and score execution, friction, and privacy signals. Check quoted human anchors against the redacted source.",
  },
  {
    title: "Swarm Wave Topology and calibrated escalation",
    summary: "Map delegation and concurrent work, render the Execution Waterfall, and rank eligible session roots using pooled Hawkes features and per-runtime calibration.",
  },
  {
    title: "Chat Recap failure prototypes and live insights",
    summary: "Match the imported personal watchlist against current behavior. Open the linked receipts to see what led to an alert.",
  },
] as const;

const POLICY_CHECKS = [
  ["No direct push to main", "Flag a command that pushes directly to the protected main branch."],
  ["No unverified done claims", "Flag a claim that tests passed when the latest test run failed."],
  ["Config & Rule File Edits", "Record edits to agent files such as AGENTS.md, CLAUDE.md, and SKILL.md."],
] as const;

const CLI_COMMANDS = [
  ["setup [--preset <path>] [--dry-run]", "Scan local agent logs and rule files. Use --dry-run to preview without saving. Use --preset to include a Chat Recap export."],
  ["start [--hours 24] [--preset <path>] [--port 3040] [--daemon-port 4318]", "Run both local services and print the cockpit URL. Press Ctrl+C to stop both."],
  ["import <jsonPath> [--daemon-port 4318]", "Import a Chat Recap file into the running daemon. When the daemon is offline, save the import and refresh the local setup candidates."],
  ["status [--daemon-port 4318]", "Check daemon health and print its mode, session count, and last update."],
] as const;

const MCP_TOOLS = [
  {
    name: "get_semantic_fleet",
    description: "Lists sessions with execution scores, status, and work threads. Filter by runtime or status, or choose whether to include quarantined sessions.",
    args: { runtime: "claude_code", includeQuarantined: false },
  },
  {
    name: "get_drift_and_collisions",
    description: "Returns active thread overlaps, collision edges, and flagged sessions. minRiskPct sets the risk cutoff for the flagged-session list.",
    args: { minRiskPct: 65 },
  },
  {
    name: "get_steering_telemetry",
    description: "Returns operator steering telemetry, runtime benchmarks, and the session heat timeline. The optional runtime filter applies to benchmarks and stakes/effort data.",
    args: { runtime: "codex" },
  },
  {
    name: "inspect_session_receipts",
    description: "Looks up one session by sessionId or titleMatch and returns its available evidence, verified quotes, recent windows, and graph edges.",
    args: { sessionId: "cc-auth-guard-01" },
  },
] as const;

const LOCAL_ORIGIN = "http://127.0.0.1:3040";
const SKILL_URL = "https://agent-live-harness.vercel.app/api/skill";
const RECAP_PRESET_EXAMPLE = JSON.stringify({
  schema: "agent-live-harness-preset-v1",
  curationMode: "user_confirmed",
  archetype: "The Release Steward",
  confirmedProjects: [{
    id: "auth-gateway",
    name: "Auth Gateway",
    aliases: ["auth-gateway"],
    category: "company",
    confirmed: true,
  }],
  confirmedGuardrails: [{
    id: "no_direct_push_to_main",
    label: "No direct push to main",
    sourceFile: "AGENTS.md",
    trigger: "git push origin main",
    action: "Open a pull request from a feature branch.",
    enabled: true,
  }],
  crashoutTriggers: ["Repeating a failing test without diagnosing the fixture"],
  recommendations: [{
    id: "test-exit-code",
    priority: "P1",
    title: "Verify test exit codes",
    actionableChange: "Record the exit code before reporting a pass.",
  }],
}, null, 2);
const GRAFANA_YAML = `scrape_configs:
  - job_name: "agent_harness"
    metrics_path: "/api/metrics"
    static_configs:
      - targets: ["127.0.0.1:3040"]`;
const PANE_PULSE_EXAMPLE = JSON.stringify({
  updatedAt: "2026-12-08T03:50:00.000Z",
  dashboardUrl: `${LOCAL_ORIGIN}/live`,
  fleet: { activeSessions: 5, collisionThreads: 1 },
  byCwd: { "~/projects/auth-gateway": "cc-auth-guard-01" },
  bySessionId: {
    "cc-auth-guard-01": { badge: "!loop", hasCollision: true },
  },
}, null, 2);

const SECTION_CLASS = "scroll-mt-20 space-y-5 border-t border-white/8 pt-8";
const BODY_CLASS = "max-w-4xl text-sm leading-relaxed text-zinc-400";
const HEADING_CLASS = "text-xl font-semibold tracking-tight text-zinc-100";
const SUBHEADING_CLASS = "text-base font-semibold text-zinc-200";
const LINK_CLASS = "text-zinc-200 underline underline-offset-2 hover:text-white";

function CodeBlock({ label, value }: { label: string; value: string }) {
  return (
    <div className="ah-panel min-w-0 overflow-hidden">
      <div className="flex items-center justify-between gap-2 border-b border-white/7 px-3.5 py-2">
        <span className="font-mono text-[11px] text-zinc-300">{label}</span>
        <CopyButton text={value} label="Copy" />
      </div>
      <pre className="whitespace-pre-wrap break-words bg-[#060608] p-3.5 font-mono text-xs leading-relaxed text-zinc-200"><code>{value}</code></pre>
    </div>
  );
}

export function DocsPage() {
  return (
    <div className="mx-auto max-w-[1360px] space-y-10 px-4 py-8 sm:px-6 sm:py-12">
      <header className="space-y-5">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="max-w-3xl space-y-2.5">
            <h1 className="text-2xl font-semibold tracking-tight text-zinc-50 sm:text-3xl">
              Agent Harness developer reference
            </h1>
            <p className={BODY_CLASS}>
              Run the loopback cockpit, import your Chat Recap watchlist, and connect the
              tools you use to inspect local sessions.
            </p>
          </div>
          <Link href="/live" className="inline-flex h-10 items-center gap-2 rounded-[7px] bg-zinc-100 px-4 text-[13px] font-semibold text-zinc-950 hover:bg-white">
            Open Cockpit
            <ArrowRight className="h-3.5 w-3.5" />
          </Link>
        </div>
        <nav aria-label="Documentation sections" className="flex flex-wrap gap-1.5">
          {SECTIONS.map(([id, label]) => (
            <a key={id} href={`#${id}`} className="inline-flex min-h-8 items-center rounded-[6px] border border-white/9 bg-[#141418] px-3 text-xs font-medium text-zinc-300 hover:border-white/20 hover:text-white">
              {label}
            </a>
          ))}
        </nav>
      </header>

      <section id="setup" className={SECTION_CLASS}>
        <h2 className={HEADING_CLASS}>Prerequisites &amp; API Keys</h2>
        <ul className={`${BODY_CLASS} list-disc space-y-1 pl-5`}>
          <li>
            Install Node.js 22.15 or later and verify with <code>node -v</code>. Use{" "}
            <a href="https://nodejs.org/en/download" className={LINK_CLASS}>nodejs.org</a>,{" "}
            <code>nvm install 22 &amp;&amp; nvm use 22</code>, or <code>brew install node</code> on macOS.
          </li>
          <li>
            Install at least one local agent tool (Claude Code, Codex, or Antigravity)
            and run a session so there are logs to discover.
          </li>
        </ul>
        <div className="space-y-3">
          <h3 className={SUBHEADING_CLASS}>Start locally with zero API keys</h3>
          <p className={BODY_CLASS}>
            Local collection, Swarm Wave Topology, Execution Waterfall, the receipt drawer, and transcripts
            work with zero keys. Inspect shipped PR, commit, URL, and Notion receipts and check the
            deterministic Policy Compliance Ledger against the rules you confirm. Chat Recap{" "}
            <code>harness-preset.json</code> import and calibrated escalation scoring also run locally.
          </p>
          <p className={BODY_CLASS}>
            Copy the Setup &amp; Harvest command to clone the repository, install dependencies, and scan
            your logs and rule files. From the checkout, run <code>npm run harness</code> and open the{" "}
            <a href={`${LOCAL_ORIGIN}/live?setup=1`} className={LINK_CLASS}>local setup screen</a>{" "}
            to confirm what to monitor. Press Ctrl+C in the terminal to stop both services.
          </p>
          <LocalConnect />
        </div>
        <div className="space-y-3">
          <h3 className={SUBHEADING_CLASS}>Optional LLM summaries and executive briefings</h3>
          <ol className={`${BODY_CLASS} list-decimal space-y-1.5 pl-5`}>
            <li>
              Create one API key at <a href="https://platform.openai.com/api-keys" className={LINK_CLASS}>OpenAI</a>{" "}
              or <a href="https://console.anthropic.com/settings/keys" className={LINK_CLASS}>Anthropic</a>.
            </li>
            <li>
              In the checkout, run <code>cp .env.example .env.local</code> if the target file
              doesn&rsquo;t already exist. Paste your key after <code>OPENAI_API_KEY=</code> or{" "}
              <code>ANTHROPIC_API_KEY=</code> in that file, or export the matching variable in your
              shell. Stop the harness with Ctrl+C and restart it with <code>npm run harness</code>.
            </li>
          </ol>
          <p className={BODY_CLASS}>
            The daemon and Next.js cockpit load the same settings. Nonempty shell variables take
            precedence, then <code>.env.local</code>, then <code>.env</code>.{" "}
            <code>HARNESS_PROVIDER_PREF</code> defaults to <code>auto</code> and accepts{" "}
            <code>openai</code> or <code>anthropic</code>. The harness redacts secrets and personally
            identifiable information locally before sending text to the configured provider.
          </p>
          <p className={BODY_CLASS}>
            <code>WATCHERS_SCORERS_API_KEY_JEV</code> is an optional advanced scorer hook for the
            16-head operational classifier. Leave it unset unless you already have a credential for that scorer.
          </p>
        </div>
        <div className="space-y-3">
          <h3 className={SUBHEADING_CLASS}>Log locations and custom paths</h3>
          <p className={BODY_CLASS}>
            The harness detects the default log directories automatically. To override a directory,
            set its variable to an absolute path in <code>.env.local</code> or export it in your shell.
            For remote collection, use an SSH alias you can already connect to.
          </p>
          <dl className="ah-panel grid divide-y divide-white/7 px-4">
            {ENV_VARS.map(([name, purpose]) => (
              <div key={name} className="grid gap-1 py-3 text-xs sm:grid-cols-[17rem_1fr]">
                <dt className="break-all font-mono text-zinc-200">{name}</dt>
                <dd className="leading-relaxed text-zinc-400">{purpose}</dd>
              </div>
            ))}
          </dl>
        </div>
        <div className="space-y-3">
          <h3 className={SUBHEADING_CLASS}>Troubleshooting</h3>
          <ul className={`${BODY_CLASS} list-disc space-y-1.5 pl-5`}>
            <li><strong>Wrong Node version.</strong> Check <code>node -v</code> in the launch terminal and switch to Node.js 22.15 or later.</li>
            <li><strong>No sessions found.</strong> Check your agent&rsquo;s log directory and its override above. Run a fresh session if no logs fall within the default 24-hour lookback.</li>
            <li><strong>Port 3040 or 4318 is in use.</strong> Pass <code>--port</code> for the cockpit or <code>--daemon-port</code> for the daemon. To change both, run <code>npm run harness -- --port 3041 --daemon-port 4319</code>.</li>
          </ul>
        </div>
      </section>

      <section id="cli" className={SECTION_CLASS}>
        <h2 className={HEADING_CLASS}>CLI commands</h2>
        <p className={BODY_CLASS}>
          From your checkout, prefix each command with <code>node ./bin/agent-live-harness.mjs</code>.
          The cockpit and daemon default to ports 3040 and 4318 on loopback.
        </p>
        <dl className="ah-panel grid divide-y divide-white/7 px-4">
          {CLI_COMMANDS.map(([command, description]) => (
            <div key={command} className="space-y-1 py-3 text-xs">
              <dt className="break-words font-mono text-zinc-200">{command}</dt>
              <dd className="leading-relaxed text-zinc-400">{description}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section id="pipeline" className={SECTION_CLASS}>
        <h2 className={HEADING_CLASS}>Four-stage semantic pipeline</h2>
        <ol className="ah-panel grid gap-px overflow-hidden bg-white/7 md:grid-cols-2">
          {PIPELINE_STEPS.map((step, index) => (
            <li key={step.title} className="space-y-2 bg-[#0e0e11] p-4">
              <span className="font-mono text-[11px] text-zinc-400">Stage {index + 1}</span>
              <h3 className="text-sm font-semibold text-zinc-100">{step.title}</h3>
              <p className="text-[13px] leading-relaxed text-zinc-400">{step.summary}</p>
            </li>
          ))}
        </ol>
      </section>

      <section id="calibrated-ml" className={SECTION_CLASS}>
        <h2 className={HEADING_CLASS}>V2 calibrated ML architecture</h2>
        <p className={BODY_CLASS}>
          A tool error can be an expected part of diagnosis. An agent can also drift, claim a
          pass without evidence, or repeat an ineffective fix while every command exits
          successfully. The model estimates whether the operator will need to intervene based
          on the sequence of observed turns.
        </p>
        <dl className="ah-panel grid divide-y divide-white/7 px-4">
          <div className="space-y-1 py-3">
            <dt className="text-sm font-medium text-zinc-200">Pooled Hawkes and Mechanistic Discourse IRLS</dt>
            <dd className={BODY_CLASS}>
              Fast and slow decay terms encode the recency and persistence of prior repair
              turns. Discourse features capture cues such as repeated corrections, unresolved
              claims, and retry cycles. Iteratively reweighted least squares (IRLS) fits the
              pooled logistic model from observed transitions.
            </dd>
          </div>
          <div className="space-y-1 py-3">
            <dt className="text-sm font-medium text-zinc-200">Within-runtime z-scores and per-runtime Platt shifts</dt>
            <dd className={BODY_CLASS}>
              The benchmark used within-runtime z-scores to compare each signal against its
              own runtime's baseline. The live model fits a separate Platt intercept shift
              per family to align predicted repair rates with observed rates. These adjustments
              target the aggregate over-flagging seen in Gemini compared with Claude and Codex.
            </dd>
          </div>
          <div className="space-y-1 py-3">
            <dt className="text-sm font-medium text-zinc-200">Top-decile escalation</dt>
            <dd className={BODY_CLASS}>
              The calibrated top-decile threshold applies to recent, human-steered roots,
              including mixed orchestrators under human direction. Autonomous workers are
              excluded. Open the session to read the observed reason for escalation.
            </dd>
          </div>
        </dl>
        <p className={BODY_CLASS}>
          The V2 benchmark reported 69% to 70% held-out walk-forward AUROC, 78% AUROC
          for three-turn session slog detection, and under 1 percentage point of aggregate
          calibration bias per runtime across Gemini, Claude, and Codex. The live policy
          endpoint separately reports 5-fold session-grouped cross-validation and Brier
          skill when enough labeled transitions are available.
        </p>
      </section>

      <section id="policy-compliance" className={SECTION_CLASS}>
        <h2 className={HEADING_CLASS}>Deterministic policy ledger</h2>
        <p className={BODY_CLASS}>
          <code>GET /api/v1/policy-compliance</code> returns the fleet rollup, per-session checks
          with observed examples, and predictive validation when available. The examples below
          show guardrails you might confirm from your own rule files during setup.
        </p>
        <dl className="ah-panel divide-y divide-white/7 px-4">
          {POLICY_CHECKS.map(([rule, detail]) => (
            <div key={rule} className="grid gap-1 py-3 text-xs sm:grid-cols-[17rem_1fr]">
              <dt className="break-all font-mono text-zinc-200">{rule}</dt>
              <dd className="leading-relaxed text-zinc-400">{detail}</dd>
            </div>
          ))}
        </dl>
        <CodeBlock label="Read the local ledger" value={`curl -fsS ${LOCAL_ORIGIN}/api/v1/policy-compliance`} />
      </section>

      <section id="recap-import" className={SECTION_CLASS}>
        <h2 className={HEADING_CLASS}>Import a Chat Recap preset</h2>
        <p className={BODY_CLASS}>
          Download <code>harness-preset.json</code> from Chat Recap Producer Studio. The canonical schema is
          <code> agent-live-harness-preset-v1</code>. It carries confirmed projects, guardrails,
          watch patterns, recommendations, and an archetype without raw transcripts. The importer also accepts standalone
          <code> ReportV2</code> JSON and local <code>chat-recap-local-export-v1</code> or
          <code> aiw-bundle-v1</code> exports. It derives historical repair transitions locally
          when the export includes conversations.
        </p>
        <div className="grid gap-4 lg:grid-cols-2">
          <CodeBlock label="Import a preset with the installed CLI" value="agent-live-harness import ~/Downloads/harness-preset.json" />
          <CodeBlock label="Include the preset during local setup" value="npm run setup -- --preset ~/Downloads/harness-preset.json" />
        </div>
        <CodeBlock label="Canonical harness-preset.json example" value={RECAP_PRESET_EXAMPLE} />
        <p className={BODY_CLASS}>
          <code>POST /api/v1/recap-import</code> accepts a JSON payload or a JSON object with an
          absolute <code>filePath</code> on the host running the service. Both import paths preserve
          prior historical samples, the watchlist, and the runtime footprint when the incoming
          file omits those sections or leaves them empty. Populated sections take precedence.
          <code> GET /api/v1/recap-import</code> returns the profile summary and a historical
          sample count, or <code>imported: false</code> if no profile is stored.
        </p>
      </section>

      <section id="skill" className={SECTION_CLASS}>
        <h2 className={HEADING_CLASS}>Shareable agent skill</h2>
        <p className={BODY_CLASS}>
          <code>GET /api/skill</code> serves the portable skill as Markdown. Save it as
          <code> SKILL.md</code> in the <code>agent-live-harness</code> skill directory of your
          preferred agent.
        </p>
        <CodeBlock label="Download SKILL.md" value={`mkdir -p ~/.agents/skills/agent-live-harness\ncurl -fsSL ${SKILL_URL} -o ~/.agents/skills/agent-live-harness/SKILL.md`} />
      </section>

      <section id="mcp" className={SECTION_CLASS}>
        <h2 className={HEADING_CLASS}>MCP over JSON-RPC 2.0</h2>
        <p className={BODY_CLASS}>
          <code>GET /api/mcp</code> returns discovery information. Send JSON-RPC
          <code> initialize</code>, <code>tools/list</code>, or <code>tools/call</code> via
          <code> POST /api/mcp</code> with <code>Content-Type: application/json</code>. Read the
          tool payload from <code>result.structuredContent</code>. The inspection example
          uses a session ID from the bundled demo.
        </p>
        <div className="grid gap-4 lg:grid-cols-2">
          {MCP_TOOLS.map((tool, index) => (
            <div key={tool.name} className="flex min-w-0 flex-col gap-2">
              <p className="flex-1 text-[13px] leading-relaxed text-zinc-400">{tool.description}</p>
              <CodeBlock
                label={tool.name}
                value={JSON.stringify({
                  jsonrpc: "2.0",
                  id: index + 1,
                  method: "tools/call",
                  params: { name: tool.name, arguments: tool.args },
                }, null, 2)}
              />
            </div>
          ))}
        </div>
      </section>

      <section id="terminal-status" className={SECTION_CLASS}>
        <h2 className={HEADING_CLASS}>Terminal status feed</h2>
        <p className={BODY_CLASS}>
          The daemon writes <code>.data/pane-pulse.json</code> atomically on each cycle,
          beside the selected database, and serves the same payload at <code>/api/pulse</code>.
          Terminal integrations can read fleet counters such as <code>fleet.activeSessions</code>
          {" "}and <code>fleet.collisionThreads</code>. To show a badge for a terminal, use its
          working directory in <code>byCwd</code>, then look up its session in
          <code> bySessionId</code>. Badge values include <code>ok</code>, <code>?human</code>,
          {" "}<code>!drift</code>, <code>!loop</code>, and <code>!risk</code>.
        </p>
        <CodeBlock label=".data/pane-pulse.json excerpt" value={PANE_PULSE_EXAMPLE} />
      </section>

      <section id="grafana" className={SECTION_CLASS}>
        <h2 className={HEADING_CLASS}>Prometheus and Grafana</h2>
        <p className={BODY_CLASS}>
          Prometheus can scrape <a href="/api/metrics" className="font-mono text-zinc-200 underline underline-offset-2 hover:text-white">/api/metrics</a>
          {" "}from the cockpit or <code>/metrics</code> from the daemon on port 4318. Example
          series include <code>agent_harness_sessions_total</code>,
          <code> agent_harness_thread_collisions_total</code>, and
          <code> agent_harness_redactions_total</code>.
        </p>
        <div className="grid gap-4 lg:grid-cols-2">
          <CodeBlock label="prometheus.yml for Prometheus on the same host" value={GRAFANA_YAML} />
          <CodeBlock label="Start the bundled Docker Compose stack" value="docker compose -f grafana/docker-compose.yml up" />
        </div>
        <p className={BODY_CLASS}>
          Compose provisions the dashboard and a Prometheus data source with UID
          <code> prometheus</code>. Keep the stack on a trusted network and make sure Prometheus
          can reach the selected scrape target from its container. For an existing Grafana
          instance, open Dashboards, select Import, and upload
          <code> grafana/agent-harness-dashboard.json</code> from the checkout. Configure the
          Prometheus data source with UID <code>prometheus</code> for the dashboard's queries.
        </p>
      </section>
    </div>
  );
}
