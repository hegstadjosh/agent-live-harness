import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CORS_PNA_HEADERS,
  HARNESS_PROFILES,
  TranscriptMonitor,
  buildSnapshot,
  createHarnessHttpHandler,
  createRedactionTally,
  redact,
} from "../public/harness.mjs";

const DUMMY_GITHUB_TOKEN = "ghp" + "_" + "dummy1234567890abcdef";
const DUMMY_OPENAI_TOKEN = "sk-" + "testdummy1234567890abcdef";
const DUMMY_BEARER_TOKEN = "sk-" + "dummybearer1234567890abcdef";
const HARNESS_PATH = fileURLToPath(new URL("../public/harness.mjs", import.meta.url));

function makeTempFixtures() {
  const root = mkdtempSync(join(tmpdir(), "agent-harness-test-"));
  const now = Date.now();
  const ts = (offsetSec) => new Date(now + offsetSec * 1000).toISOString();

  // 1. Claude Code root + agent-* subagent linked via sessionId
  const ccProjectDir = join(root, ".claude", "projects", "demo-proj");
  mkdirSync(join(ccProjectDir, "cc-root-uuid", "subagents"), { recursive: true });

  const ccRootLines = [
    JSON.stringify({
      type: "user",
      timestamp: ts(-120),
      sessionId: "cc-root-uuid",
      cwd: "/Users/alice/Build/secret-app",
      gitBranch: "feat/live-harness",
      promptSource: "typed",
      message: {
        role: "user",
        content:
          `Debug auth with OPENAI_API_KEY=${DUMMY_OPENAI_TOKEN} and ${DUMMY_GITHUB_TOKEN}`,
      },
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: ts(-100),
      sessionId: "cc-root-uuid",
      message: {
        role: "assistant",
        model: "claude-opus-4-6",
        content: [
          {
            type: "text",
            text: "Checking postgres://alice:superSecretPass@db.example.com:5432/prod and emailing alice@example.com.",
          },
          {
            type: "tool_use",
            id: "tool_1",
            name: "Bash",
            input: { command: `curl -H 'Authorization: Bearer ${DUMMY_BEARER_TOKEN}' https://api.example.com` },
          },
          {
            type: "tool_use",
            id: "tool_2",
            name: "Agent",
            input: { description: "Run auth verifier subagent" },
          },
        ],
      },
    }),
    JSON.stringify({
      type: "user",
      timestamp: ts(-90),
      sessionId: "cc-root-uuid",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tool_1", content: "Exit code 0\nOK", is_error: false }],
      },
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: ts(-75),
      sessionId: "cc-root-uuid",
      message: {
        role: "assistant",
        model: "claude-opus-4-6",
        content: [{ type: "text", text: "Should I rotate the staging key next?" }],
      },
    }),
  ];
  writeFileSync(join(ccProjectDir, "cc-root-uuid.jsonl"), ccRootLines.join("\n") + "\n", "utf8");

  const ccSubLines = [
    JSON.stringify({
      type: "user",
      timestamp: ts(-95),
      sessionId: "cc-root-uuid",
      isSidechain: true,
      cwd: "/Users/alice/Build/secret-app",
      message: { role: "user", content: "Verify failing auth tests and report back." },
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: ts(-80),
      sessionId: "cc-root-uuid",
      isSidechain: true,
      message: {
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: [{ type: "tool_use", id: "sub_t1", name: "Bash", input: { command: "npm test" } }],
      },
    }),
    JSON.stringify({
      type: "user",
      timestamp: ts(-70),
      sessionId: "cc-root-uuid",
      isSidechain: true,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "sub_t1", content: "Exit code 1\nFail 1", is_error: true }],
      },
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: ts(-60),
      sessionId: "cc-root-uuid",
      isSidechain: true,
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "sub_t2", name: "Bash", input: { command: "npm test" } }],
      },
    }),
    JSON.stringify({
      type: "user",
      timestamp: ts(-50),
      sessionId: "cc-root-uuid",
      isSidechain: true,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "sub_t2", content: "Exit code 1\nFail 2", is_error: true }],
      },
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: ts(-40),
      sessionId: "cc-root-uuid",
      isSidechain: true,
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "sub_t3", name: "Bash", input: { command: "npm test" } }],
      },
    }),
    JSON.stringify({
      type: "user",
      timestamp: ts(-30),
      sessionId: "cc-root-uuid",
      isSidechain: true,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "sub_t3", content: "Exit code 1\nFail 3", is_error: true }],
      },
    }),
  ];
  writeFileSync(
    join(ccProjectDir, "cc-root-uuid", "subagents", "agent-verifier.jsonl"),
    ccSubLines.join("\n") + "\n",
    "utf8",
  );

  // 2. Codex session (session_meta + function_call + message)
  const codexDir = join(root, ".codex", "sessions", "2026", "12");
  mkdirSync(codexDir, { recursive: true });
  const codexLines = [
    JSON.stringify({
      type: "session_meta",
      timestamp: ts(-60),
      payload: {
        id: "codex-main-1",
        timestamp: ts(-60),
        cwd: "/Users/alice/projects/codex-demo",
        model: "gpt-5.3-codex",
      },
    }),
    JSON.stringify({
      type: "response_item",
      timestamp: ts(-55),
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Refactor parser and run unit tests" }],
      },
    }),
    JSON.stringify({
      type: "response_item",
      timestamp: ts(-45),
      payload: {
        type: "function_call",
        name: "exec_command",
        arguments: JSON.stringify({ cmd: "node --test" }),
        call_id: "call_1",
      },
    }),
    JSON.stringify({
      type: "response_item",
      timestamp: ts(-40),
      payload: {
        type: "function_call_output",
        call_id: "call_1",
        output: "Process exited with code 0\nAll passed",
      },
    }),
    JSON.stringify({
      type: "response_item",
      timestamp: ts(-15),
      payload: {
        type: "message",
        role: "assistant",
        phase: "final",
        content: [{ type: "output_text", text: "Parser refactored and unit tests pass." }],
      },
    }),
  ];
  writeFileSync(join(codexDir, "rollout-codex-main-1.jsonl"), codexLines.join("\n") + "\n", "utf8");

  // 3. Antigravity parent + child via invoke_subagent conversationId + send_message
  const agyParentUuid = "11111111-2222-3333-4444-555555555555";
  const agyChildUuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const agyParentDir = join(root, ".gemini", "antigravity-cli", "brain", agyParentUuid);
  const agyChildDir = join(root, ".gemini", "antigravity-cli", "brain", agyChildUuid);
  mkdirSync(agyParentDir, { recursive: true });
  mkdirSync(agyChildDir, { recursive: true });

  const agyParentLines = [
    JSON.stringify({
      type: "USER_INPUT",
      created_at: ts(-50),
      source: "USER_EXPLICIT",
      content:
        "<ADDITIONAL_METADATA>\nActive Workspaces:\n- /Users/alice/Build/agy-workspace\n</ADDITIONAL_METADATA>\n<USER_REQUEST>\nDelegate telemetry audit to subagent\n</USER_REQUEST>",
    }),
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      created_at: ts(-40),
      content: "Spawning research subagent now.",
      tool_calls: [{ name: "invoke_subagent", args: { Role: "Auditor", Prompt: "Check telemetry" } }],
    }),
    JSON.stringify({
      type: "TOOL_RESULT",
      created_at: ts(-35),
      tool_name: "invoke_subagent",
      output: JSON.stringify({ conversationId: agyChildUuid }),
    }),
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      created_at: ts(-20),
      content: "Sending follow-up guidance to subagent.",
      tool_calls: [{ name: "send_message", args: { Recipient: agyChildUuid, Message: "Focus on redaction" } }],
    }),
  ];
  writeFileSync(join(agyParentDir, "transcript.jsonl"), agyParentLines.join("\n") + "\n", "utf8");

  const agyChildLines = [
    JSON.stringify({
      type: "USER_INPUT",
      created_at: ts(-34),
      source: "USER_EXPLICIT",
      content: "<SYSTEM_MESSAGE>\nYou are Auditor. Check telemetry.\n</SYSTEM_MESSAGE>",
    }),
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      created_at: ts(-12),
      content: "Reading files and verifying schema.",
      tool_calls: [
        { name: "read_file", args: { Path: "/Users/alice/Build/agy-workspace/schema.ts" } },
        { name: "grep_search", args: { Query: "redact" } },
      ],
    }),
  ];
  writeFileSync(join(agyChildDir, "transcript.jsonl"), agyChildLines.join("\n") + "\n", "utf8");

  return { root, agyParentUuid, agyChildUuid };
}

test("redact() scrubs secrets, DB passwords, emails, Luhn cards, SSNs, and user home paths with 0 leaks", () => {
  const tally = createRedactionTally();
  const sample = [
    "key1=sk-" + "abc1234567890abcdef1234",
    `gh=${DUMMY_GITHUB_TOKEN}`,
    "OPENAI_API_KEY=mySuperSecretKey987654",
    "db=postgres://alice:verySecretPass12@db.example.com:5432/app",
    "contact=alice.dev@example.com",
    "ssn=000-12-3456",
    "card=4242-4242-4242-4242",
    "ts=1764876512345",
    "path=/Users/alice/Build/secret-app/index.ts",
    "win=C:\\Users\\alice\\Documents\\notes.txt",
  ].join(" ");

  const scrubbed = redact(sample, tally);
  for (const leaked of [
    ("sk-" + "abc1234567890abcdef1234"),
    DUMMY_GITHUB_TOKEN,
    "mySuperSecretKey987654",
    "verySecretPass12",
    "alice.dev@example.com",
    "000-12-3456",
    "4242-4242-4242-4242",
    "/Users/alice",
    "\\Users\\alice",
  ]) {
    assert.equal(scrubbed.includes(leaked), false, `Secret leaked: ${leaked}`);
  }
  assert.ok(scrubbed.includes("/Users/[me]"));
  assert.ok(scrubbed.includes("postgres://alice:[secret]@db.example.com"));
  assert.ok(scrubbed.includes("1764876512345"), "Unix ms timestamp must not be redacted as card");
  assert.ok(tally.secret >= 4);
  assert.equal(tally.email, 1);
  assert.equal(tally.card, 1);
  assert.equal(tally.id_number, 1);
  assert.equal(tally.path_user, 2);
});

test("parses Claude Code, Codex, and Antigravity transcripts, DAG edges, subtree rollups, and zero leaks", () => {
  const fx = makeTempFixtures();
  try {
    const monitor = new TranscriptMonitor({ dirs: [fx.root], minutes: 180 });
    monitor.poll();
    const snap = buildSnapshot(monitor, HARNESS_PROFILES.solo, { minutes: 180 });

    assert.equal(snap.sourceMode, "loopback");
    assert.equal(snap.activeProfile, "solo");
    assert.equal(snap.agents.length, 5);
    assert.equal(snap.summary.actualExternalSpendUsd, 0);
    assert.ok(snap.summary.apiEquivSavedUsd > 0);
    assert.equal(snap.velocityTimeline.length, 12);

    // 0 leaks anywhere in full serialized snapshot
    const serialized = JSON.stringify(snap);
    for (const secret of [
      DUMMY_OPENAI_TOKEN,
      DUMMY_GITHUB_TOKEN,
      "superSecretPass",
      "alice@example.com",
      DUMMY_BEARER_TOKEN,
      "/Users/alice",
    ]) {
      assert.equal(serialized.includes(secret), false, `Snapshot leaked ${secret}`);
    }
    assert.ok(snap.redactions.secret >= 3);
    assert.ok(snap.redactions.email >= 1);
    assert.ok(snap.redactions.path_user >= 1);

    // Claude Code root + subagent linked via sessionId
    const ccRoot = snap.agents.find((a) => a.agentId === "cc-root-uuid");
    const ccChild = snap.agents.find((a) => a.agentId === "cc-agent-verifier");
    assert.ok(ccRoot, "Claude Code root present");
    assert.ok(ccChild, "Claude Code subagent present");
    assert.equal(ccRoot.runtime, "claude_code");
    assert.equal(ccRoot.modelLabel, "claude-opus-4-6");
    assert.equal(ccRoot.status, "awaiting_human");
    assert.equal(ccChild.parentAgentId, ccRoot.agentId);
    assert.equal(ccChild.delegationDepth, 1);
    assert.equal(ccChild.kind, "delegated");
    // Solo loop limit is 3, child has 3 consecutive errors -> loop_warning
    assert.equal(ccChild.consecutiveErrors, 3);
    assert.equal(ccChild.status, "loop_warning");
    assert.ok(ccChild.recommendedIntervention);
    assert.equal(ccRoot.toolMixSubtree.total, ccRoot.toolMixOwn.total + ccChild.toolMixOwn.total);

    // Codex session
    const codex = snap.agents.find((a) => a.runtime === "codex");
    assert.ok(codex);
    assert.equal(codex.modelLabel, "gpt-5.3-codex");
    assert.equal(codex.toolMixOwn.shell, 1);
    assert.equal(codex.consecutiveErrors, 0);
    assert.equal(codex.humanSteers, 1);

    // Antigravity parent + child linked via invoke_subagent + send_message
    const agyParent = snap.agents.find((a) => a.agentId === `agy-${fx.agyParentUuid}`);
    const agyChild = snap.agents.find((a) => a.agentId === `agy-${fx.agyChildUuid}`);
    assert.ok(agyParent && agyChild);
    assert.equal(agyParent.runtime, "antigravity");
    assert.equal(agyChild.parentAgentId, agyParent.agentId);
    assert.equal(agyChild.delegationDepth, 1);
    assert.ok(agyParent.messagedAgentIds.includes(agyChild.agentId));
    assert.equal(agyParent.toolMixSubtree.total, agyParent.toolMixOwn.total + agyChild.toolMixOwn.total);

    assert.ok(
      snap.edges.some(
        (e) =>
          e.relation === "spawned_by" &&
          e.fromAgentId === ccChild.agentId &&
          e.toAgentId === ccRoot.agentId,
      ),
    );
    assert.ok(
      snap.edges.some(
        (e) =>
          e.relation === "spawned_by" &&
          e.fromAgentId === agyChild.agentId &&
          e.toAgentId === agyParent.agentId,
      ),
    );
    assert.ok(
      snap.edges.some(
        (e) =>
          e.relation === "messaged_by" &&
          e.fromAgentId === agyChild.agentId &&
          e.toAgentId === agyParent.agentId,
      ),
    );
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("profile loop threshold and zero_text prose stripping + repo masking", () => {
  const fx = makeTempFixtures();
  try {
    const monitor = new TranscriptMonitor({ dirs: [fx.root], minutes: 180 });
    monitor.poll();

    // Under afk (loop limit 6), 3 errors is NOT loop_warning
    const afkSnap = buildSnapshot(monitor, HARNESS_PROFILES.afk, { minutes: 180 });
    const ccChildAfk = afkSnap.agents.find((a) => a.agentId === "cc-agent-verifier");
    assert.notEqual(ccChildAfk.status, "loop_warning");

    // Under zero_text, all prose stripped and repos masked
    const zeroSnap = buildSnapshot(monitor, HARNESS_PROFILES.zero_text, { minutes: 180 });
    assert.equal(zeroSnap.activeProfile, "zero_text");
    for (const a of zeroSnap.agents) {
      assert.match(a.repo, /^~\/workspace\/project-[1-4]$/);
      assert.equal(a.title, `${a.callsign} (${a.runtime.replace("_", " ")})`);
      for (const t of a.recentTurns) {
        assert.match(t.text, /^\[prose stripped by Zero-Text Safe profile\]$/);
      }
    }
    const steerEvents = zeroSnap.events.filter((e) => e.category === "steer");
    assert.ok(steerEvents.length > 0);
    for (const ev of steerEvents) {
      assert.equal(ev.summary, "[human steer recorded; text stripped by profile]");
    }
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("incremental tailer picks up appended JSONL lines quickly and resets errors on success", () => {
  const fx = makeTempFixtures();
  try {
    const monitor = new TranscriptMonitor({ dirs: [fx.root], minutes: 180 });
    const p1 = monitor.poll();
    assert.equal(p1.changed, true);

    const pIdle = monitor.poll();
    assert.equal(pIdle.changed, false);
    assert.ok(pIdle.elapsedMs < 15, `Expected idle poll <15ms, got ${pIdle.elapsedMs}ms`);

    // Append a successful tool_result to cc-agent-verifier to clear consecutiveErrors
    const subFile = join(fx.root, ".claude", "projects", "demo-proj", "cc-root-uuid", "subagents", "agent-verifier.jsonl");
    appendFileSync(
      subFile,
      JSON.stringify({
        type: "user",
        timestamp: new Date().toISOString(),
        sessionId: "cc-root-uuid",
        isSidechain: true,
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "sub_t3", content: "Exit code 0\nPassed", is_error: false }],
        },
      }) + "\n",
      "utf8",
    );

    const p2 = monitor.poll();
    assert.equal(p2.changed, true);
    assert.ok(p2.elapsedMs < 150, `Expected fast incremental poll, got ${p2.elapsedMs}ms`);

    const snap = buildSnapshot(monitor, HARNESS_PROFILES.solo, { minutes: 180 });
    const ccChild = snap.agents.find((a) => a.agentId === "cc-agent-verifier");
    assert.equal(ccChild.consecutiveErrors, 0);
    assert.notEqual(ccChild.status, "loop_warning");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("HTTP handler serves CORS + PNA headers, /health, /snapshot, and /events SSE", () => {
  const fx = makeTempFixtures();
  try {
    const monitor = new TranscriptMonitor({ dirs: [fx.root], minutes: 180 });
    monitor.poll();
    const snap = buildSnapshot(monitor, HARNESS_PROFILES.swarm, { minutes: 180 });
    const sseClients = new Set();
    const handler = createHarnessHttpHandler({
      getSnapshot: () => snap,
      getProfileId: () => "swarm",
      sseClients,
    });

    const invoke = (method, url) => {
      const req = new EventEmitter();
      req.method = method;
      req.url = url;
      const chunks = [];
      const res = {
        statusCode: 0,
        headers: {},
        writeHead(code, headers) {
          this.statusCode = code;
          this.headers = headers;
        },
        write(data) {
          chunks.push(String(data));
          return true;
        },
        end(data) {
          if (data) chunks.push(String(data));
        },
      };
      handler(req, res);
      return { req, res, body: chunks.join("") };
    };

    const opt = invoke("OPTIONS", "/snapshot");
    assert.equal(opt.res.statusCode, 204);
    assert.equal(opt.res.headers["Access-Control-Allow-Private-Network"], "true");
    assert.equal(opt.res.headers["Access-Control-Allow-Origin"], "*");

    const health = invoke("GET", "/health");
    assert.equal(health.res.statusCode, 200);
    assert.deepEqual(JSON.parse(health.body), { ok: true, agents: 5, profile: "swarm" });

    const snapRes = invoke("GET", "/snapshot");
    assert.equal(snapRes.res.statusCode, 200);
    assert.equal(JSON.parse(snapRes.body).snapshotId, snap.snapshotId);

    const sse = invoke("GET", "/events");
    assert.equal(sse.res.statusCode, 200);
    assert.equal(sse.res.headers["Content-Type"], "text/event-stream; charset=utf-8");
    assert.ok(sse.body.startsWith("data: "));
    assert.ok(sse.body.endsWith("\n\n"));
    assert.equal(sseClients.size, 1);
    sse.req.emit("close");
    assert.equal(sseClients.size, 0);
    assert.equal(CORS_PNA_HEADERS["Access-Control-Allow-Private-Network"], "true");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("CLI snapshot & scan via child process emit valid LiveFleetSnapshot and table", () => {
  const fx = makeTempFixtures();
  try {
    const out = execFileSync(
      process.execPath,
      [HARNESS_PATH, "snapshot", "--dir", fx.root, "--profile", "zero_text"],
      { encoding: "utf8" },
    );
    const snap = JSON.parse(out);
    assert.equal(snap.sourceMode, "loopback");
    assert.equal(snap.activeProfile, "zero_text");
    assert.equal(snap.agents.length, 5);
    assert.equal(out.includes(DUMMY_OPENAI_TOKEN), false);

    const scanOut = execFileSync(
      process.execPath,
      [HARNESS_PATH, "scan", "--dir", fx.root, "--profile", "solo"],
      { encoding: "utf8" },
    );
    assert.ok(scanOut.includes("Dry scan complete: nothing sent over the network."));
    assert.ok(scanOut.includes("claude_code"));
    assert.ok(scanOut.includes("codex"));
    assert.ok(scanOut.includes("antigravity"));
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("CLI mcp JSON-RPC 2.0 server handles initialize, tools/list, and all 4 tools/call", async () => {
  const fx = makeTempFixtures();
  try {
    const child = spawn(process.execPath, [HARNESS_PATH, "mcp", "--dir", fx.root, "--profile", "solo"], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    const responses = [];
    let buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const l of lines) {
        if (l.trim()) responses.push(JSON.parse(l));
      }
    });

    const send = (obj) => child.stdin.write(JSON.stringify(obj) + "\n");
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_active_agents", arguments: {} } });
    send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_delegation_dag", arguments: {} } });
    send({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "get_fleet_alerts", arguments: {} } });
    send({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "inspect_agent_session", arguments: { agentId: "cc-agent-verifier" } },
    });
    child.stdin.end();

    const code = await new Promise((resolveExit) => child.on("close", resolveExit));
    assert.equal(code, 0);
    assert.equal(responses.length, 6);

    const byId = new Map(responses.map((r) => [r.id, r]));
    assert.equal(byId.get(1).result.serverInfo.name, "agent-harness");
    assert.deepEqual(
      byId.get(2).result.tools.map((t) => t.name),
      ["list_active_agents", "get_delegation_dag", "get_fleet_alerts", "inspect_agent_session"],
    );

    const listed = JSON.parse(byId.get(3).result.content[0].text);
    assert.equal(listed.agents.length, 5);

    const dag = JSON.parse(byId.get(4).result.content[0].text);
    assert.equal(dag.maxDelegationDepth, 1);
    assert.ok(dag.edges.length >= 3);

    const alerts = JSON.parse(byId.get(5).result.content[0].text);
    assert.ok(alerts.alertCount >= 2);

    const inspected = JSON.parse(byId.get(6).result.content[0].text);
    assert.equal(inspected.agent.agentId, "cc-agent-verifier");
    assert.equal(inspected.agent.status, "loop_warning");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("CLI snapshot override flags (--loop-limit, --burst-limit, --strip-prose, --mask-repos) and watch lifecycle", async () => {
  const fx = makeTempFixtures();
  try {
    // Under afk (loop limit 6) overridden with --loop-limit 3, cc-agent-verifier triggers loop_warning
    const out = execFileSync(
      process.execPath,
      [
        HARNESS_PATH,
        "snapshot",
        "--dir",
        fx.root,
        "--profile",
        "afk",
        "--loop-limit",
        "3",
        "--burst-limit",
        "2",
        "--strip-prose",
        "--mask-repos",
      ],
      { encoding: "utf8" },
    );
    const snap = JSON.parse(out);
    assert.equal(snap.activeProfile, "afk");
    const ccChild = snap.agents.find((a) => a.agentId === "cc-agent-verifier");
    assert.equal(ccChild.status, "loop_warning");
    assert.match(ccChild.repo, /^~\/workspace\/project-[1-4]$/);
    assert.equal(ccChild.title, `${ccChild.callsign} (claude code)`);

    // Spawn watch on ephemeral port 0 and shut down cleanly via SIGTERM
    const child = spawn(
      process.execPath,
      [HARNESS_PATH, "watch", "--port", "0", "--dir", fx.root, "--profile", "solo"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stderr = "";
    await new Promise((resolveReady, rejectReady) => {
      const timer = setTimeout(() => rejectReady(new Error(`watch startup timeout: ${stderr}`)), 4000);
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (d) => {
        stderr += d;
        if (stderr.includes("[harness] watching on http://127.0.0.1:")) {
          clearTimeout(timer);
          resolveReady();
        }
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        rejectReady(new Error(`watch exited early with ${code}: ${stderr}`));
      });
    });
    child.kill("SIGTERM");
    const exitCode = await new Promise((resolveExit) => child.on("close", resolveExit));
    assert.equal(exitCode, 0);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});
