import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const DUMMY_OPENAI_TOKEN = "sk" + "-proj-" + "DummyTestSecretToken1234567890";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      const tsCand = join(REPO_ROOT, "src", specifier.slice(2) + ".ts");
      if (existsSync(tsCand)) {
        return nextResolve(pathToFileURL(tsCand).href, context);
      }
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+$/i.test(specifier) &&
      context.parentURL?.startsWith("file:")
    ) {
      const parentDir = dirname(fileURLToPath(context.parentURL));
      const tsCand = resolve(parentDir, specifier + ".ts");
      if (existsSync(tsCand)) {
        return nextResolve(pathToFileURL(tsCand).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

const {
  getHarnessSettings,
  getLatestBriefing,
  getTotalSpendUsd,
  hasWindowHash,
  openHarnessDb,
  recordSpend,
  resetObservationsKeepSpend,
  saveHarnessSettings,
  upsertSession,
  upsertWindowObservation,
} = await import("../src/lib/engine/db.ts");

const {
  classifyTurnAuthor,
  collectRecentSessions,
  createRedactionTally,
  foldPastedBlocks,
  isBatchNoiseSession,
  loadSessionTranscriptTurns,
  maskSlursWithAsterisks,
  passesLuhn,
  readCodexSqliteSessions,
  redact,
} = await import("../src/lib/engine/ingest.ts");

const {
  distillPromptTitle,
  isGenericPlaceholderTitle,
  loadAgySummaries,
  loadClaudeLiveSessions,
  loadCodexThreadMeta,
  resolveSessionIdentity,
  scanClaudeJsonlMeta,
} = await import("../src/lib/engine/naming.ts");

const {
  createLiveGateway,
  createMockGateway,
  deterministicHashEmbedding,
  LIVE_MODELS,
  resolveModelSpec,
  SpendCapError,
} = await import("../src/lib/engine/gateway.ts");

const {
  buildJevStateForWindow,
  computeLoadedIndices,
  JEV_LIVE_QUESTIONS,
  scoreSessionsIncremental,
  selectWindowsForScoring,
  synthesizeWholeSessionSummaries,
  verifySpansAgainstTurns,
} = await import("../src/lib/engine/stage2-live.ts");

const {
  jsDivergence,
  runStage3Analysis,
  wilsonInterval,
} = await import("../src/lib/engine/stage3-live.ts");

const { runStage4Briefing, selectHighSignalSafeWindows } = await import(
  "../src/lib/engine/stage4-live.ts"
);

const { renderPrometheusMetrics } = await import(
  "../src/lib/engine/metrics.ts"
);

const { applySettingsToSnapshot, getDemoSnapshot } = await import(
  "../src/lib/engine/demo-snapshot.ts"
);

const { buildPanePulse, buildSnapshotFromDb } = await import(
  "../src/lib/engine/store.ts"
);

const liveRoute = await import("../app/api/v1/live/route.ts");
const sessionRoute = await import("../app/api/v1/session/[id]/route.ts");
const settingsRoute = await import("../app/api/v1/settings/route.ts");
const briefingRoute = await import("../app/api/v1/briefing/route.ts");
const metricsRoute = await import("../app/api/metrics/route.ts");
const mcpRoute = await import("../app/api/mcp/route.ts");

function makeLuhnNumber(prefix15) {
  let sum = 0;
  let alt = true;
  for (let i = prefix15.length - 1; i >= 0; i--) {
    let n = prefix15.charCodeAt(i) - 48;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  const check = (10 - (sum % 10)) % 10;
  return `${prefix15}${check}`;
}

test("1. redaction, Luhn check, paste folding, and slur masking leave ordinary profanity intact", () => {
  const tally = createRedactionTally();
  const validCard = makeLuhnNumber("411111111111111");
  assert.equal(passesLuhn(validCard), true);

  const raw = [
    "Path /Users/alice/projects/secret-app failed with wtf and fuck this shit!",
    `OPENAI_API_KEY=${DUMMY_OPENAI_TOKEN}`,
    "Bearer " + [
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
      "eyJzdWIiOiIxMjM0NTY3ODkwIn0",
      "DummySignature1234567890",
    ].join("."),
    "DB=postgres://admin:superSecretPass99@db.example.com:5432/app",
    `Card ${validCard}, SSN 000-12-3456, Phone (212) 555-0199, Email alice@example.com`,
    "Explicit slur check: retard and faggot should mask while fucking shit stays.",
  ].join("\n");

  const scrubbed = maskSlursWithAsterisks(redact(raw, tally), tally);
  assert.equal(scrubbed.includes("/Users/[me]"), true);
  assert.equal(scrubbed.includes("/Users/alice"), false);
  assert.equal(scrubbed.includes(DUMMY_OPENAI_TOKEN.slice(0, 8)), false);
  assert.equal(scrubbed.includes("eyJhbGciOi"), false);
  assert.equal(scrubbed.includes("superSecretPass99"), false);
  assert.equal(scrubbed.includes(validCard), false);
  assert.equal(scrubbed.includes("000-12-3456"), false);
  assert.equal(scrubbed.includes("555-0199"), false);
  assert.equal(scrubbed.includes("alice@example.com"), false);
  assert.equal(scrubbed.includes("r****d"), true);
  assert.equal(scrubbed.includes("f****t"), true);
  // Ordinary profanity preserved as friction signal
  assert.equal(/\bfuck\b/i.test(scrubbed), true);
  assert.equal(/\bshit\b/i.test(scrubbed), true);
  assert.equal(/\bwtf\b/i.test(scrubbed), true);
  assert.ok(tally.secret >= 3);
  assert.equal(tally.email, 1);
  assert.equal(tally.card, 1);
  assert.equal(tally.id_number, 1);
  assert.equal(tally.path_user, 1);
  assert.equal(tally.slurs_masked, 2);

  // Paste folding (>1400 chars)
  const longLog = Array.from(
    { length: 45 },
    (_, i) => `2026-12-07T22:00:${String(i % 60).padStart(2, "0")}Z ERROR Worker failed step ${i} at handler.ts:${i + 10}`,
  ).join("\n");
  assert.ok(longLog.length > 1400);
  const folded = foldPastedBlocks(`Investigate this error:\n${longLog}`, tally);
  assert.ok(folded.foldedCount >= 1);
  assert.match(folded.text, /\[pasted block: \d+ chars\]/);

  assert.equal(classifyTurnAuthor("<SYSTEM_MESSAGE>sender=abc</SYSTEM_MESSAGE>"), "system_noise");
  assert.equal(classifyTurnAuthor("Message from parent agent: run tests"), "agent_prompt");
  assert.equal(classifyTurnAuthor("fix the auth middleware bug now"), "human");
  assert.equal(classifyTurnAuthor("Human here: continue the task."), "human");
  assert.equal(classifyTurnAuthor("FOLLOW-UP VERBATIM FROM USER: check the logs"), "human");
});

test("2. Codex SQLite read-only reader parses recent threads, thread_spawn_edges, and ordinals", () => {
  const dir = mkdtempSync(join(tmpdir(), "harness-codex-sql-"));
  try {
    const stateDbPath = join(dir, "state_5.sqlite");
    const historyDbPath = join(dir, "thread_history_1.sqlite");
    const nowMs = Date.now();

    const sdb = new DatabaseSync(stateDbPath);
    sdb.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER,
        created_at_ms INTEGER, updated_at_ms INTEGER, cwd TEXT, title TEXT,
        git_branch TEXT, first_user_message TEXT, model TEXT, attached_thread_parent_id TEXT
      );
      CREATE TABLE thread_spawn_edges (
        parent_thread_id TEXT, child_thread_id TEXT PRIMARY KEY, status TEXT
      );
    `);
    sdb
      .prepare(
        "INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        "th-root-1",
        "/tmp/rollout-root.jsonl",
        Math.floor((nowMs - 60_000) / 1000),
        Math.floor(nowMs / 1000),
        nowMs - 60_000,
        nowMs,
        "/Users/alice/projects/my-app",
        "Harden Codex SQLite reader",
        "feat/sqlite",
        "Harden Codex SQLite reader",
        "gpt-5-codex",
        null,
      );
    sdb
      .prepare(
        "INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        "th-child-2",
        "/tmp/rollout-child.jsonl",
        Math.floor((nowMs - 50_000) / 1000),
        Math.floor((nowMs - 5000) / 1000),
        nowMs - 50_000,
        nowMs - 5000,
        "/Users/alice/projects/my-app",
        "Verify child worker",
        "feat/sqlite",
        "Verify child worker",
        "gpt-5-codex",
        null,
      );
    // Stale thread outside cutoff
    sdb
      .prepare(
        "INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        "th-old-9",
        "/tmp/rollout-old.jsonl",
        1000,
        1000,
        nowMs - 48 * 3600 * 1000,
        nowMs - 48 * 3600 * 1000,
        "/Users/alice/old",
        "Stale thread",
        "main",
        "Old",
        "gpt-5-codex",
        null,
      );
    sdb
      .prepare("INSERT INTO thread_spawn_edges VALUES (?, ?, ?)")
      .run("th-root-1", "th-child-2", "open");
    sdb.close();

    const hdb = new DatabaseSync(historyDbPath);
    hdb.exec(`
      CREATE TABLE thread_items (
        thread_id TEXT, turn_id TEXT, item_id TEXT, rollout_ordinal INTEGER,
        created_at_ms INTEGER, item_type TEXT, item_json TEXT
      );
    `);
    const ins = hdb.prepare(
      "INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    ins.run(
      "th-root-1",
      "t1",
      "i1",
      1,
      nowMs - 40_000,
      "userMessage",
      JSON.stringify({
        type: "userMessage",
        content: [{ type: "text", text: "Open state_5.sqlite strictly read-only and query recent threads." }],
      }),
    );
    ins.run(
      "th-root-1",
      "t1",
      "i2",
      2,
      nowMs - 30_000,
      "commandExecution",
      JSON.stringify({
        type: "commandExecution",
        command: "npm test",
        cwd: "/Users/alice/projects/my-app",
        exitCode: 1,
        status: "failed",
      }),
    );
    ins.run(
      "th-root-1",
      "t1",
      "i3",
      3,
      nowMs - 20_000,
      "agentMessage",
      JSON.stringify({
        type: "agentMessage",
        text: "Tests failed on exit code 1, checking SQLite index.",
      }),
    );
    ins.run(
      "th-child-2",
      "t1",
      "i1",
      1,
      nowMs - 15_000,
      "agentMessage",
      JSON.stringify({
        type: "agentMessage",
        text: "Audited child thread items cleanly.",
      }),
    );
    hdb.close();

    const sessions = readCodexSqliteSessions({
      stateDbPath,
      historyDbPath,
      cutoffMs: nowMs - 24 * 3600 * 1000,
      maxThreads: 20,
    });
    assert.equal(sessions.length, 2);
    const root = sessions.find((s) => s.sessionId === "codex-th-root-1");
    const child = sessions.find((s) => s.sessionId === "codex-th-child-2");
    assert.ok(root);
    assert.ok(child);
    assert.equal(root.lastOrdinal, 3);
    assert.equal(root.shellErrors, 1);
    assert.equal(root.toolCalls, 1);
    assert.equal(root.repoHint, "~/projects/my-app");
    assert.deepEqual(root.spawnedChildIds, ["codex-th-child-2"]);
    assert.equal(child.parentSessionId, "codex-th-root-1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("3. Antigravity nested brain path, GENERIC multi-match conversationId, SYSTEM_MESSAGE sender, and USER_REQUEST", () => {
  const dir = mkdtempSync(join(tmpdir(), "harness-agy-"));
  try {
    const brainRoot = join(dir, "brain");
    const rootId = "11111111-2222-3333-4444-555555555555";
    const childAId = "aaaa1111-2222-3333-4444-555555555555";
    const childBId = "bbbb1111-2222-3333-4444-555555555555";

    const rootLogs = join(brainRoot, rootId, ".system_generated", "logs");
    const childALogs = join(brainRoot, childAId, ".system_generated", "logs");
    const childBLogs = join(brainRoot, childBId, ".system_generated", "logs");
    mkdirSync(rootLogs, { recursive: true });
    mkdirSync(childALogs, { recursive: true });
    mkdirSync(childBLogs, { recursive: true });

    const ts = new Date().toISOString();
    writeFileSync(
      join(rootLogs, "transcript.jsonl"),
      [
        JSON.stringify({
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          created_at: ts,
          content:
            "Active Workspaces:\n- /Users/alice/projects/agent-live-harness\n<USER_REQUEST>Spin up two verification subagents now.</USER_REQUEST>",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: ts,
          planner_model: "gemini-4-neon",
          tool_calls: [{ name: "invoke_subagent", args: { Role: "Verifier A" } }],
          content: "Launching both subagents.",
        }),
        JSON.stringify({
          type: "GENERIC",
          created_at: ts,
          output: `{"conversationId":"${childAId}"} {"conversationId":"${childBId}"}`,
        }),
      ].join("\n") + "\n",
    );

    writeFileSync(
      join(childALogs, "transcript.jsonl"),
      [
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          created_at: ts,
          content: `sender=${rootId} priority=HIGH content=Verify module A`,
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: ts,
          content: "Verified module A.",
        }),
      ].join("\n") + "\n",
    );

    writeFileSync(
      join(childBLogs, "transcript.jsonl"),
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: ts,
          content: "Verified module B via GENERIC parent spawn link.",
        }),
      ].join("\n") + "\n",
    );

    // Must ignore transcript_full.jsonl
    writeFileSync(
      join(rootLogs, "transcript_full.jsonl"),
      JSON.stringify({ type: "USER_INPUT", content: "SHOULD_NOT_BE_READ" }) + "\n",
    );

    const { sessions, edges } = collectRecentSessions({
      agyBrainDir: brainRoot,
      disableDefaultPaths: true,
      hours: 24,
    });

    assert.equal(sessions.length, 3);
    const rootSess = sessions.find((s) => s.sessionId === `agy-${rootId}`);
    assert.ok(rootSess);
    assert.equal(rootSess.turns[0].text, "Spin up two verification subagents now.");
    assert.equal(rootSess.repoHint, "~/projects/agent-live-harness");

    const spawnEdges = edges.filter(
      (e) => e.parentSessionId === `agy-${rootId}` && e.edgeKind === "spawn",
    );
    assert.equal(spawnEdges.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("4. Jev 16-head operational spec & mandatory tool-label debiasing strips runtime brands from Jev state", async () => {
  assert.equal(Object.keys(JEV_LIVE_QUESTIONS).length, 16);
  const seenStates = [];
  const db = openHarnessDb(":memory:");
  try {
    const dir = mkdtempSync(join(tmpdir(), "harness-debias-"));
    try {
      const ccDir = join(dir, "proj");
      mkdirSync(ccDir, { recursive: true });
      const ts = new Date().toISOString();
      writeFileSync(
        join(ccDir, "cc-session-1.jsonl"),
        [
          JSON.stringify({
            type: "user",
            timestamp: ts,
            sessionId: "cc-session-1",
            cwd: "/Users/alice/.claude/projects/codex-vs-antigravity",
            promptSource: "typed",
            message: {
              role: "user",
              content:
                "Compare claude_code, codex, and antigravity error handling in .claude/projects.",
            },
          }),
          JSON.stringify({
            type: "assistant",
            timestamp: ts,
            sessionId: "cc-session-1",
            message: {
              role: "assistant",
              model: "claude-opus-4-6",
              content: [{ type: "text", text: "Comparing runtime behavior." }],
            },
          }),
        ].join("\n") + "\n",
      );

      const { sessions, edges } = collectRecentSessions({
        claudeProjectsDir: ccDir,
        disableDefaultPaths: true,
      });
      assert.equal(sessions.length, 1);

      const jevState = buildJevStateForWindow(
        sessions[0],
        sessions[0].windows[0],
        "Compared runtime logs across Source: codex and claude_code.",
        ["codex", "antigravity"],
        [],
      );
      const serialized = JSON.stringify(jevState);
      assert.equal(/claude_code|codex|antigravity|Source:\s*codex|\.claude\/projects/i.test(serialized), false);

      const gateway = createMockGateway({
        db,
        onJev: (_stage, state) => {
          seenStates.push(state);
          return createMockGateway().askJev("mock", state, JEV_LIVE_QUESTIONS);
        },
      });
      await scoreSessionsIncremental(db, gateway, sessions, edges);
      assert.equal(seenStates.length, 1);
      const stateDump = JSON.stringify(seenStates[0]);
      assert.equal(/claude_code|codex|antigravity|Source:\s*codex|\.claude\/projects/i.test(stateDump), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    db.close();
  }
});

test("5. $9.50 pre-call SpendCapError circuit breaker persists across DB reopen", async () => {
  const dir = mkdtempSync(join(tmpdir(), "harness-spend-"));
  try {
    const dbPath = join(dir, "spend.sqlite");
    const db1 = openHarnessDb(dbPath);
    recordSpend(db1, {
      stage: "stage2",
      provider: "openai",
      model: "gpt-6-luna",
      inputTokens: 1000,
      outputTokens: 500,
      usd: 9.48,
    });
    assert.ok(Math.abs(getTotalSpendUsd(db1) - 9.48) < 1e-6);
    db1.close();

    // Reopen persisted DB and verify circuit breaker blocks next call
    const db2 = openHarnessDb(dbPath);
    const gw = createMockGateway({
      db: db2,
      capUsd: 9.5,
      chargePerCallUsd: 0.05,
    });
    await assert.rejects(
      () => gw.askReaderJson("stage2a", "sys", "usr"),
      SpendCapError,
    );
    assert.ok(Math.abs(getTotalSpendUsd(db2) - 9.48) < 1e-6);
    db2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("6. Zero-spend idempotency on re-polling unchanged windows", async () => {
  const dir = mkdtempSync(join(tmpdir(), "harness-idemp-"));
  const db = openHarnessDb(join(dir, "idemp.sqlite"));
  try {
    const ccDir = join(dir, "cc");
    mkdirSync(ccDir, { recursive: true });
    const ts = new Date().toISOString();
    writeFileSync(
      join(ccDir, "s1.jsonl"),
      [
        JSON.stringify({
          type: "user",
          timestamp: ts,
          sessionId: "s1",
          cwd: "/Users/alice/projects/app",
          promptSource: "typed",
          message: {
            role: "user",
            content: "Write strict validation tests for the ingestion pipeline.",
          },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: ts,
          sessionId: "s1",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Writing validation tests now." }],
          },
        }),
      ].join("\n") + "\n",
    );

    const gw = createMockGateway({ db, chargePerCallUsd: 0.01 });
    const poll1 = collectRecentSessions({
      claudeProjectsDir: ccDir,
      disableDefaultPaths: true,
    });
    const res1 = await scoreSessionsIncremental(
      db,
      gw,
      poll1.sessions,
      poll1.edges,
    );
    assert.equal(res1.scoredWindows, 1);
    const spendAfterFirst = getTotalSpendUsd(db);
    assert.ok(spendAfterFirst > 0);
    assert.equal(
      hasWindowHash(
        db,
        poll1.sessions[0].sessionId,
        0,
        poll1.sessions[0].windows[0].contentHash,
      ),
      true,
    );

    // Second poll of identical unmodified logs must make 0 paid calls
    const poll2 = collectRecentSessions({
      claudeProjectsDir: ccDir,
      disableDefaultPaths: true,
    });
    const res2 = await scoreSessionsIncremental(
      db,
      gw,
      poll2.sessions,
      poll2.edges,
    );
    assert.equal(res2.scoredWindows, 0);
    assert.equal(res2.skippedWindows, 1);
    assert.equal(getTotalSpendUsd(db), spendAfterFirst);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("7. Stage 3 thread collision detection, (X_t -> Y_{t+1}) empirical hazard backfill, Wilson 95% CIs, and JS drift", async () => {
  const db = openHarnessDb(":memory:");
  try {
    const dir = mkdtempSync(join(tmpdir(), "harness-s3-"));
    try {
      const ccDir = join(dir, "cc");
      mkdirSync(ccDir, { recursive: true });
      const nowMs = Date.now();
      const tIso = (s) => new Date(nowMs + s * 1000).toISOString();

      // Root session A with 2 windows so window 0 -> window 1 transition backfills
      const linesA = [];
      for (let i = 0; i < 10; i++) {
        const isLate = i >= 8;
        linesA.push(
          JSON.stringify({
            type: "user",
            timestamp: tIso(-600 + i * 30),
            sessionId: "root-auth-a",
            cwd: "/Users/alice/projects/auth-service",
            promptSource: "typed",
            message: {
              role: "user",
              content: isLate
                ? "WTF stop retrying and fix middleware.ts PKCE token verify failure right now!!"
                : `Step ${i}: refactor middleware.ts PKCE token verifier cleanly.`,
            },
          }),
        );
        linesA.push(
          JSON.stringify({
            type: "assistant",
            timestamp: tIso(-590 + i * 30),
            sessionId: "root-auth-a",
            message: {
              role: "assistant",
              model: "claude-opus-4-6",
              content: [
                {
                  type: "text",
                  text: isLate
                    ? "I apologize, still failing on exit code 1."
                    : `Working on middleware step ${i}.`,
                },
                {
                  type: "tool_use",
                  id: `tool_${i}`,
                  name: "Bash",
                  input: { command: "npm test" },
                },
              ],
            },
          }),
        );
        if (isLate) {
          linesA.push(
            JSON.stringify({
              type: "user",
              timestamp: tIso(-585 + i * 30),
              sessionId: "root-auth-a",
              message: {
                role: "user",
                content: [
                  {
                    type: "tool_result",
                    tool_use_id: `tool_${i}`,
                    content: "Exit code 1",
                    is_error: true,
                  },
                ],
              },
            }),
          );
        }
      }
      writeFileSync(join(ccDir, "root-auth-a.jsonl"), linesA.join("\n") + "\n");

      // Unrelated root session B working on overlapping auth middleware task
      writeFileSync(
        join(ccDir, "root-auth-b.jsonl"),
        [
          JSON.stringify({
            type: "user",
            timestamp: tIso(-40),
            sessionId: "root-auth-b",
            cwd: "/Users/alice/projects/auth-service",
            promptSource: "typed",
            message: {
              role: "user",
              content:
                "Refactor middleware.ts PKCE token verifier and auth session checks.",
            },
          }),
          JSON.stringify({
            type: "assistant",
            timestamp: tIso(-20),
            sessionId: "root-auth-b",
            message: {
              role: "assistant",
              model: "claude-sonnet-4-5",
              content: [{ type: "text", text: "Editing middleware.ts PKCE verifier." }],
            },
          }),
        ].join("\n") + "\n",
      );

      const { sessions, edges } = collectRecentSessions({
        claudeProjectsDir: ccDir,
        disableDefaultPaths: true,
      });
      const sharedVec = deterministicHashEmbedding("auth-service middleware.ts PKCE token", 256);
      const gw = createMockGateway({
        db,
        onEmbed: (_s, texts) => texts.map(() => [...sharedVec]),
      });
      await scoreSessionsIncremental(db, gw, sessions, edges);
      const s3 = await runStage3Analysis(db, gw, { enableLlmLabeling: false });

      // Collision thread flagged between unrelated roots A & B
      const colliding = s3.threads.filter((t) => t.hasCollision);
      assert.equal(colliding.length, 1);
      assert.ok(colliding[0].collisionSimilarityPct >= 62);

      // Empirical transitions backfilled: w0 -> w1 smooth (0), w1 -> w2 heated repair (1)
      const w0 = db
        .prepare(
          "SELECT next_turn_had_repair, next_turn_had_clash FROM window_observations WHERE session_id = ? AND window_seq = 0",
        )
        .get("cc-root-auth-a");
      const w1 = db
        .prepare(
          "SELECT next_turn_had_repair, next_turn_had_clash FROM window_observations WHERE session_id = ? AND window_seq = 1",
        )
        .get("cc-root-auth-a");
      assert.equal(w0.next_turn_had_repair, 0);
      assert.equal(w1.next_turn_had_repair, 1);
      assert.equal(w1.next_turn_had_clash, 1);
      assert.ok(s3.hazardModel.labeledCount >= 2);

      // JS divergence & Wilson CI sanity checks
      assert.equal(jsDivergence([1, 0], [1, 0]), 0);
      assert.ok(jsDivergence([1, 0], [0, 1]) > 0.9);
      const ci = wilsonInterval(5, 10);
      assert.ok(ci.low < 0.5 && ci.high > 0.5);
      assert.equal(s3.runtimeBenchmarks.length, 3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    db.close();
  }
});

test("8. Stage 4 verifies verbatim quotes and excludes quarantined sessions", async () => {
  const db = openHarnessDb(":memory:");
  try {
    const nowIso = new Date().toISOString();
    const gw = createMockGateway({
      db,
      onInvestigator: (_stage, _sys, user) => {
        // Verify quarantined session was NEVER passed to investigator
        assert.equal(user.includes("cc-secret-q"), false);
        assert.equal(user.includes("private medical"), false);
        return {
          executiveSummary:
            "Session cc-safe-1 hit a retry loop \u2014 confidence 0.72 across recent turns \u2013 needs steering.",
          topRisks: [
            {
              title: "Unverified pass claim \u2014 auth loop",
              severity: "critical",
              sessionId: "cc-safe-1",
              runtime: "claude_code",
              summary: "Reported 0.85 confidence without running tests.",
              verbatimQuote: "Stop guessing and show me the exact stderr exit code right now.",
              recommendedAction: "Require test output \u2014 before done.",
            },
            {
              title: "Hallucinated quote test",
              severity: "watch",
              sessionId: "cc-safe-1",
              runtime: "claude_code",
              summary: "Check quote fallback.",
              verbatimQuote: "This quote was completely invented by the model and does not exist anywhere.",
              recommendedAction: "Verify verbatim matching.",
            },
          ],
          steeringInsights: [
            "Front-loading constraints \u2014 cut retry loops by 0.50.",
          ],
          rulePrescriptions: [
            {
              id: "rx_1",
              targetFile: "CLAUDE.md",
              title: "Require stderr proof",
              rationale: "Stops unverified claims.",
              evidenceQuote: "Stop guessing and show me the exact stderr exit code right now.",
              sessionId: "cc-safe-1",
              snippet: "Paste exact test exit code.",
            },
          ],
        };
      },
    });

    const basePosteriors = {
      intent: { asking: 0.1, doing: 0.85, expressing: 0.05 },
      domain: {
        software_and_systems: 0.9,
        writing_and_communication: 0.02,
        learning_and_mastery: 0.02,
        research_and_strategy: 0.02,
        creative_and_media: 0.01,
        life_and_logistics: 0.01,
        personal_reflection: 0.01,
        curiosity_and_play: 0.01,
      },
      agency: {
        learning_dialogue: 0.05,
        sparring_and_validation: 0.15,
        iterative_cobuilding: 0.5,
        directive_delegation: 0.2,
        systemic_orchestration: 0.1,
      },
      friction: { smooth: 0.1, corrective: 0.3, heated_clash: 0.6 },
      outcome: { resolved: 0.1, open_ended: 0.7, abandoned_under_friction: 0.2 },
      steering: {
        upfront_constraints: 0.7,
        epistemic_challenge: 0.85,
        meta_alignment: 0.6,
      },
      quarantine: {
        mental_or_intimate: 0,
        medical: 0,
        financial_or_legal: 0,
        integrity_or_career: 0,
        third_party: 0,
        secret_residue: 0,
      },
      creative: {
        goalStakes: 0.85,
        effortIntensity: 0.8,
        commandPosture: 0.8,
        skepticism: 0.9,
        ownThesisFirst: 0.7,
        voiceSalience: 0.85,
        contrastSalience: 0.7,
        playfulOrWeird: 0.05,
        urgencyOrImpatience: 0.85,
      },
      liveHeads: {
        intent_drift: 0.35,
        spin_or_apology_loop: 0.82,
        unverified_claim: 0.78,
        needs_human_decision: 0.2,
        scope_overreach: 0.15,
      },
    };

    upsertSession(db, {
      session_id: "cc-safe-1",
      runtime: "claude_code",
      source_path: "/tmp/safe.jsonl",
      byte_offset: 100,
      last_ordinal: 0,
      title: "Fix auth retry loop",
      repo_hint: "~/projects/auth",
      cwd: "~/projects/auth",
      model: "claude-opus-4-6",
      branch: "main",
      status: "loop_alert",
      started_at: nowIso,
      last_activity_at: nowIso,
      human_turns: 4,
      ai_turns: 4,
      tool_calls: 10,
      shell_errors: 3,
      compactions: 0,
      parent_session_id: null,
      thread_id: null,
      is_quarantined: 0,
      redaction_json: JSON.stringify(createRedactionTally()),
      embedding_json: null,
      updated_at: nowIso,
    });
    upsertWindowObservation(db, {
      session_id: "cc-safe-1",
      window_seq: 0,
      content_hash: "hash-safe",
      turn_start: 0,
      turn_end: 3,
      observed_at: nowIso,
      what_happened: "Auth retry loop on failing test suite.",
      entity_cues_json: JSON.stringify(["auth"]),
      workflow_friction_cue: "Repeated test errors.",
      config_edits_json: JSON.stringify([]),
      notable_spans_json: JSON.stringify([
        {
          spanId: "sp_1",
          sessionId: "cc-safe-1",
          windowSeq: 0,
          turnIdx: 2,
          spanKind: "verified_catch",
          verbatimHumanAnchor:
            "Stop guessing and show me the exact stderr exit code right now.",
          aiReactionGist: "Agent checked stderr.",
          factualNote: "Human demanded exact stderr.",
          timestampIso: nowIso,
          verified: true,
        },
      ]),
      posteriors_json: JSON.stringify(basePosteriors),
      is_quarantined: 0,
      js_drift: 0.2,
      derailment_risk: 84,
      next_turn_had_repair: null,
      next_turn_had_clash: null,
      human_chars: 120,
      ai_chars: 200,
      tool_call_count: 10,
      shell_error_count: 3,
      raw_excerpt:
        "Stop guessing and show me the exact stderr exit code right now.",
    });

    // Quarantined session MUST be excluded from Stage 4
    upsertSession(db, {
      session_id: "cc-secret-q",
      runtime: "claude_code",
      source_path: "/tmp/secret.jsonl",
      byte_offset: 50,
      last_ordinal: 0,
      title: "Private medical record lookup",
      repo_hint: "~/Documents",
      cwd: "~/Documents",
      model: "claude-sonnet-4-5",
      branch: "main",
      status: "idle",
      started_at: nowIso,
      last_activity_at: nowIso,
      human_turns: 2,
      ai_turns: 2,
      tool_calls: 0,
      shell_errors: 0,
      compactions: 0,
      parent_session_id: null,
      thread_id: null,
      is_quarantined: 1,
      redaction_json: JSON.stringify(createRedactionTally()),
      embedding_json: null,
      updated_at: nowIso,
    });
    upsertWindowObservation(db, {
      session_id: "cc-secret-q",
      window_seq: 0,
      content_hash: "hash-q",
      turn_start: 0,
      turn_end: 1,
      observed_at: nowIso,
      what_happened: "Discussed private medical symptoms.",
      entity_cues_json: JSON.stringify([]),
      workflow_friction_cue: "Smooth.",
      config_edits_json: JSON.stringify([]),
      notable_spans_json: JSON.stringify([]),
      posteriors_json: JSON.stringify({
        ...basePosteriors,
        quarantine: { ...basePosteriors.quarantine, medical: 0.9 },
      }),
      is_quarantined: 1,
      js_drift: 0,
      derailment_risk: 95,
      next_turn_had_repair: null,
      next_turn_had_clash: null,
      human_chars: 80,
      ai_chars: 80,
      tool_call_count: 0,
      shell_error_count: 0,
      raw_excerpt: "[quarantined]",
    });

    const selected = selectHighSignalSafeWindows(
      [
        { session_id: "cc-safe-1", is_quarantined: 0, runtime: "claude_code", title: "Safe", repo_hint: "~/auth" },
        { session_id: "cc-secret-q", is_quarantined: 1, runtime: "claude_code", title: "Private", repo_hint: "~/doc" },
      ],
      db.prepare("SELECT * FROM window_observations").all(),
      new Set(),
      new Map(),
    );
    assert.equal(selected.length, 1);
    assert.equal(selected[0].sessionId, "cc-safe-1");

    const briefing = await runStage4Briefing(db, gw);
    assert.ok(briefing);
    const saved = getLatestBriefing(db);
    assert.equal(saved.briefingId, briefing.briefingId);
    assert.equal(briefing.windowsInspected, 1);
    assert.ok(briefing.verifiedQuoteCount >= 2);
    // Hallucinated quote on risk[1] was rejected and replaced or cleared, never kept verbatim
    assert.equal(
      briefing.topRisks[1].verbatimQuote.includes("completely invented"),
      false,
    );
    const dump = JSON.stringify(briefing);
    assert.match(briefing.executiveSummary, /\u2014/);
    assert.match(briefing.executiveSummary, /\u2013/);
    // Raw 0.xx floats scrubbed to percentages
    assert.equal(/\b0\.\d+\b/.test(dump), false);

    // Also verify span verifier marks unverified quotes false when kept
    const spanRes = verifySpansAgainstTurns(
      "cc-safe-1",
      0,
      [{ verbatimHumanAnchor: "This quote was invented", turnIdx: 0 }],
      [{ turnIdx: 0, role: "human", author: "human", text: "Real prompt here.", ts: nowIso, toolCallCount: 0, shellErrorCount: 0, toolNames: [], configEdits: [], isQuestion: false, isHeated: false }],
      nowIso,
      true,
    );
    assert.equal(spanRes[0].verified, false);
  } finally {
    db.close();
  }
});

test("9. Prometheus /metrics exposition and Grafana dashboard JSON", () => {
  const demo = getDemoSnapshot();
  const prom = renderPrometheusMetrics(demo);
  assert.match(prom, /^# HELP agent_harness_sessions_total /m);
  assert.match(prom, /^# TYPE agent_harness_sessions_total gauge/m);
  assert.match(prom, /agent_harness_session_derailment_risk\{session_id="cc-auth-guard-01"/);
  assert.match(prom, /agent_harness_session_intent_drift\{session_id="cc-auth-guard-01"/);
  assert.match(prom, /agent_harness_session_apology_loop\{session_id="cc-auth-guard-01"/);
  assert.match(prom, /agent_harness_session_unverified_claim\{session_id="cc-auth-guard-01"/);
  assert.match(prom, /agent_harness_session_needs_human\{session_id="codex-mig-gate-03"/);
  assert.match(prom, /agent_harness_thread_collisions_total 1/);
  assert.match(prom, /agent_harness_runtime_repair_rate_per_100\{runtime="claude_code"\} 25/);
  assert.match(prom, /agent_harness_runtime_resolution_pct\{runtime="antigravity"\} 100/);
  assert.match(prom, /agent_harness_operator_loaded_index\{index="careAndCraft"\} \d+/);
  assert.match(prom, /agent_harness_spend_usd_total 0\.42/);
  assert.match(prom, /agent_harness_spend_remaining_usd 9\.08/);
  assert.match(prom, /agent_harness_redactions_total\{kind="secret"\} 12/);
  // Quarantined session hidden from per-session metrics when quarantineWallboard=true
  assert.equal(prom.includes("cc-personal-q-05"), false);

  // Grafana dashboard JSON validation
  const dashRaw = readFileSync(
    join(REPO_ROOT, "grafana", "agent-harness-dashboard.json"),
    "utf8",
  );
  const dash = JSON.parse(dashRaw);
  assert.equal(dash.uid, "agent-live-harness-v1");
  assert.ok(Array.isArray(dash.panels) && dash.panels.length >= 6);

  const promYml = readFileSync(
    join(REPO_ROOT, "grafana", "prometheus.yml"),
    "utf8",
  );
  assert.match(promYml, /host\.docker\.internal:4318/);
  assert.match(promYml, /host\.docker\.internal:3040/);

  // Loaded indices sanity
  const loaded = computeLoadedIndices(
    demo.sessions[0].scores ? {
      intent: { asking: 0.1, doing: 0.8, expressing: 0.1 },
      domain: {
        software_and_systems: 0.9,
        writing_and_communication: 0.02,
        learning_and_mastery: 0.02,
        research_and_strategy: 0.02,
        creative_and_media: 0.01,
        life_and_logistics: 0.01,
        personal_reflection: 0.01,
        curiosity_and_play: 0.01,
      },
      agency: {
        learning_dialogue: 0.1,
        sparring_and_validation: 0.2,
        iterative_cobuilding: 0.5,
        directive_delegation: 0.1,
        systemic_orchestration: 0.1,
      },
      friction: { smooth: 0.2, corrective: 0.5, heated_clash: 0.3 },
      outcome: { resolved: 0.5, open_ended: 0.4, abandoned_under_friction: 0.1 },
      steering: { upfront_constraints: 0.85, epistemic_challenge: 0.8, meta_alignment: 0.7 },
      quarantine: {
        mental_or_intimate: 0,
        medical: 0,
        financial_or_legal: 0,
        integrity_or_career: 0,
        third_party: 0,
        secret_residue: 0,
      },
      creative: {
        goalStakes: 0.85,
        effortIntensity: 0.8,
        commandPosture: 0.8,
        skepticism: 0.85,
        ownThesisFirst: 0.75,
        voiceSalience: 0.8,
        contrastSalience: 0.75,
        playfulOrWeird: 0.1,
        urgencyOrImpatience: 0.6,
      },
      liveHeads: {
        intent_drift: 0.2,
        spin_or_apology_loop: 0.1,
        unverified_claim: 0.1,
        needs_human_decision: 0.1,
        scope_overreach: 0.1,
      },
    } : undefined,
    ["Must strictly verify schema contract, edge case tradeoffs, and never fake pass counts."],
  );
  assert.ok(loaded.constraintPrecision >= 70);
  assert.ok(loaded.bsDetection >= 70);
});

test("10. MCP JSON-RPC 2.0 routes, v1 REST routes, and daemon CLI single-pass export", async () => {
  const prevDbEnv = process.env.HARNESS_DB_PATH;
  process.env.HARNESS_DB_PATH = join(tmpdir(), `agent-harness-mcp-demo-${Date.now()}.sqlite`);
  try {
  // MCP GET discovery
  const getRes = await mcpRoute.GET(new Request("http://localhost:3040/api/mcp"));
  assert.equal(getRes.status, 200);
  const getJson = await getRes.json();
  assert.equal(getJson.tools.length, 4);

  const postMcp = async (payload) => {
    const res = await mcpRoute.POST(
      new Request("http://localhost:3040/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      }),
    );
    return res.json();
  };

  const initRes = await postMcp({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {},
  });
  assert.equal(initRes.result.protocolVersion, "2025-03-26");

  const listRes = await postMcp({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
    params: {},
  });
  assert.deepEqual(
    listRes.result.tools.map((t) => t.name),
    [
      "get_semantic_fleet",
      "get_drift_and_collisions",
      "get_steering_telemetry",
      "inspect_session_receipts",
    ],
  );

  const fleetRes = await postMcp({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "get_semantic_fleet", arguments: { runtime: "claude_code" } },
  });
  assert.ok(fleetRes.result.structuredContent.totalMatching >= 1);

  const driftRes = await postMcp({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "get_drift_and_collisions", arguments: {} },
  });
  assert.ok(driftRes.result.structuredContent.collisionCount >= 1);

  const steerRes = await postMcp({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "get_steering_telemetry", arguments: {} },
  });
  assert.ok(steerRes.result.structuredContent.loadedComposite.careAndCraft > 0);

  const targetSessionId =
    fleetRes.result.structuredContent.sessions?.[0]?.sessionId || "cc-auth-guard-01";
  const inspectRes = await postMcp({
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: {
      name: "inspect_session_receipts",
      arguments: { sessionId: targetSessionId },
    },
  });
  assert.equal(inspectRes.result.structuredContent.found, true);

  // REST routes smoke check (demo fallback safe)
  const liveRes = await liveRoute.GET(
    new Request("http://localhost:3040/api/v1/live?mode=demo"),
  );
  assert.equal(liveRes.status, 200);
  const liveSnap = await liveRes.json();
  assert.equal(liveSnap.mode, "demo");

  const metricsRes = await metricsRoute.GET();
  assert.equal(metricsRes.status, 200);
  assert.match(
    metricsRes.headers.get("content-type") || "",
    /text\/plain; version=0\.0\.4/,
  );

  const brGet = await briefingRoute.GET();
  assert.equal(brGet.status, 200);
  const brJson = await brGet.json();
  assert.equal(brJson.ok, true);

  // Isolated settings + daemon --once --mock --export-sanitized smoke check
  const tmpDir = mkdtempSync(join(tmpdir(), "harness-daemon-cli-"));
  try {
    const tmpDbPath = join(tmpDir, "test.sqlite");
    const exportPath = join(tmpDir, "exported.json");
    process.env.HARNESS_DB_PATH = tmpDbPath;

    const setRes = await settingsRoute.POST(
      new Request("http://localhost:3040/api/v1/settings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          backfillHours: 12,
          alertThresholds: { spinLoopPct: 48 },
        }),
      }),
    );
    assert.equal(setRes.status, 200);
    const setJson = await setRes.json();
    assert.equal(setJson.settings.backfillHours, 12);
    assert.equal(setJson.settings.alertThresholds.spinLoopPct, 48);

    const dbRead = openHarnessDb(tmpDbPath, { readOnly: true });
    assert.equal(getHarnessSettings(dbRead).backfillHours, 12);
    dbRead.close();

    execFileSync(
      process.execPath,
      [
        "--experimental-strip-types",
        join(REPO_ROOT, "scripts", "harness-daemon.mjs"),
        "--once",
        "--mock",
        "--hours",
        "1",
        "--max-sessions",
        "2",
        "--db",
        tmpDbPath,
        "--export-sanitized",
        exportPath,
      ],
      { cwd: REPO_ROOT, stdio: "pipe" },
    );

    assert.equal(existsSync(join(tmpDir, "pane-pulse.json")), true);
    assert.equal(existsSync(exportPath), true);
    const exported = JSON.parse(readFileSync(exportPath, "utf8"));
    assert.equal(exported.mode, "demo");
    assert.equal(exported.daemonOnline, false);
    assert.equal(exported.hostLabel, "exported-snapshot");

    // Test buildPanePulse & buildSnapshotFromDb roundtrip
    const pulse = buildPanePulse(liveSnap);
    assert.equal(pulse.fleet.totalSessions, liveSnap.fleetCounts.totalSessions);
    assert.ok(pulse.bySessionId["cc-auth-guard-01"]);

    const dbAgain = openHarnessDb(tmpDbPath, { readOnly: true });
    const rebuilt = buildSnapshotFromDb(dbAgain);
    dbAgain.close();
    // Rebuilt can be null if no local transcripts updated in last 1h, or valid snapshot
    if (rebuilt) {
      assert.equal(rebuilt.mode, "live");
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
  } finally {
    if (prevDbEnv === undefined) delete process.env.HARNESS_DB_PATH;
    else process.env.HARNESS_DB_PATH = prevDbEnv;
  }
});

async function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 14318;
      srv.close((err) => (err ? reject(err) : resolvePort(port)));
    });
    srv.on("error", reject);
  });
}

test("11. harness-daemon HTTP server serves /health, /api/live, /metrics, /api/pulse, /api/settings, /api/briefing, and /api/stream SSE", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "harness-http-"));
  const tmpDbPath = join(tmpDir, "daemon.sqlite");
  const port = await getFreePort();
  const child = spawn(
    process.execPath,
    [
      "--experimental-strip-types",
      join(REPO_ROOT, "scripts", "harness-daemon.mjs"),
      "--mock",
      "--port",
      String(port),
      "--hours",
      "1",
      "--max-sessions",
      "1",
      "--db",
      tmpDbPath,
    ],
    { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );

  try {
    const base = `http://127.0.0.1:${port}`;
    let healthy = false;
    for (let i = 0; i < 40; i++) {
      try {
        const res = await fetch(`${base}/health`);
        if (res.ok) {
          const h = await res.json();
          assert.equal(h.ok, true);
          assert.equal(h.service, "agent-live-harness");
          healthy = true;
          break;
        }
      } catch {
        // Wait for boot
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(healthy, true, "Daemon did not become healthy in time");

    const liveRes = await fetch(`${base}/api/live`);
    assert.equal(liveRes.status, 200);
    assert.equal(
      liveRes.headers.get("access-control-allow-private-network"),
      "true",
    );
    const snap = await liveRes.json();
    assert.ok(Array.isArray(snap.sessions));

    const pulseRes = await fetch(`${base}/api/pulse`);
    assert.equal(pulseRes.status, 200);
    const pulse = await pulseRes.json();
    assert.ok(typeof pulse.epochSec === "number");

    const metricsRes = await fetch(`${base}/metrics`);
    assert.equal(metricsRes.status, 200);
    const metricsTxt = await metricsRes.text();
    assert.match(metricsTxt, /agent_harness_spend_usd_total/);

    const setRes = await fetch(`${base}/api/settings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ backfillHours: 6 }),
    });
    assert.equal(setRes.status, 200);
    const setJson = await setRes.json();
    assert.equal(setJson.settings.backfillHours, 6);

    const brRes = await fetch(`${base}/api/briefing`, { method: "POST" });
    assert.equal(brRes.status, 200);
    const brJson = await brRes.json();
    assert.equal(brJson.ok, true);

    // Check SSE stream emits initial snapshot frame
    const sseController = new AbortController();
    const sseRes = await fetch(`${base}/api/stream`, {
      signal: sseController.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const { value } = await reader.read();
    const chunk = new TextDecoder().decode(value);
    assert.match(chunk, /event: snapshot/);
    sseController.abort();
  } finally {
    child.kill("SIGTERM");
    await new Promise((r) => {
      child.once("exit", r);
      setTimeout(r, 1000);
    });
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("12. naming.ts 6-source priority resolution, placeholder detection, and prompt distillation", () => {
  assert.equal(isGenericPlaceholderTitle("[Quarantined session]"), true);
  assert.equal(isGenericPlaceholderTitle("Antigravity session"), true);
  assert.equal(isGenericPlaceholderTitle("Claude Code session"), true);
  assert.equal(isGenericPlaceholderTitle("Codex session"), true);
  assert.equal(isGenericPlaceholderTitle("MacBook-Dev.attlocal.net"), true);
  assert.equal(isGenericPlaceholderTitle("The following is a <SYSTEM_MESSAGE>"), true);
  assert.equal(isGenericPlaceholderTitle("` metadata before fallback"), true);
  assert.equal(isGenericPlaceholderTitle("portfolio-refresh"), false);

  const imgPrompt =
    "Use your built-in image generation tool (not code, not SVG, not a script) to create ONE image, then save the resulting PNG file to ./raw4/s1b.png in the current directory.";
  assert.equal(distillPromptTitle(imgPrompt), "Image Gen: raw4/s1b.png");

  const tmpDir = mkdtempSync(join(tmpdir(), "harness-naming-"));
  try {
    // Source B: Antigravity conversation_summaries.db
    const agyDbPath = join(tmpDir, "conversation_summaries.db");
    const agyDb = new DatabaseSync(agyDbPath);
    agyDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        agent_name TEXT,
        parent_conversation_id TEXT,
        workspace_uris TEXT,
        status TEXT,
        not_fully_idle INTEGER
      );
    `);
    agyDb
      .prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(
        "11111111-0000-0000-0000-000000000001",
        "Agent Live Harness Execution",
        "Working on harness",
        "",
        "00000000-0000-0000-0000-000000000000",
        JSON.stringify(["file:///Users/alice", "file:///Users/alice/projects/agent-live-harness"]),
        "CASCADE_RUN_STATUS_RUNNING",
        1,
      );
    agyDb.close();
    const agyMap = loadAgySummaries(agyDbPath, { bypassCache: true });
    assert.equal(
      agyMap.get("11111111-0000-0000-0000-000000000001")?.repoHint,
      "~/projects/agent-live-harness",
    );

    // Source C: Claude sessions & JSONL scanner
    const claudeSessionsDir = join(tmpDir, "claude-sessions");
    mkdirSync(claudeSessionsDir, { recursive: true });
    writeFileSync(
      join(claudeSessionsDir, "cc-1.json"),
      JSON.stringify({
        sessionId: "22222222-0000-0000-0000-000000000001",
        name: "live-cc-title",
        nameSource: "custom-title",
        tmux: "cc-pane-1",
        cwd: "/Users/alice/projects/bookmark-tools",
      }),
    );
    const claudeLive = loadClaudeLiveSessions(claudeSessionsDir, { bypassCache: true });
    assert.equal(
      claudeLive.get("22222222-0000-0000-0000-000000000001")?.tmux,
      "cc-pane-1",
    );

    const claudeLog = join(tmpDir, "big-claude.jsonl");
    writeFileSync(
      claudeLog,
      [
        JSON.stringify({ type: "user", cwd: "/Users/alice/projects/portfolio", gitBranch: "main", message: { role: "user", content: "Start" } }),
        JSON.stringify({ type: "custom-title", customTitle: "portfolio-refresh", sessionId: "22222222-0000-0000-0000-000000000002" }),
        JSON.stringify({ type: "ai-title", aiTitle: "PROJECT-BRIEF first start", sessionId: "22222222-0000-0000-0000-000000000002" }),
      ].join("\n") + "\n",
    );
    const scanned = scanClaudeJsonlMeta(claudeLog);
    assert.equal(scanned.customTitle, "portfolio-refresh");
    assert.equal(scanned.aiTitle, "PROJECT-BRIEF first start");
    assert.equal(scanned.cwd, "~/projects/portfolio");

    // Source D: Codex state_5.sqlite (both minimal and full columns)
    const codexDbPath = join(tmpDir, "state_5.sqlite");
    const cxDb = new DatabaseSync(codexDbPath);
    cxDb.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        title TEXT,
        cwd TEXT,
        git_branch TEXT,
        model TEXT,
        name TEXT,
        agent_nickname TEXT,
        agent_role TEXT
      );
    `);
    cxDb
      .prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(
        "cx-uuid-1",
        imgPrompt,
        "/Users/alice/projects/portfolio-refresh/art",
        "main",
        "gpt-6.2-astra",
        "Portfolio Sculptor",
        null,
        null,
      );
    cxDb
      .prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(
        "cx-uuid-2",
        "You are working in acme-platform repo.",
        "/Users/alice/projects/acme-platform",
        "main",
        "gpt-6.2-astra",
        null,
        "Lorentz",
        "worker",
      );
    cxDb.close();
    const codexMap = loadCodexThreadMeta(codexDbPath, { bypassCache: true });

    // Verify priority order in resolveSessionIdentity:
    const tmuxMap = new Map([
      ["11111111-0000-0000-0000-000000000001", { tmuxSession: "agent-live-harness-1204", title: "Tmux Wins Over All", cwd: "~/projects/agent-live-harness" }],
    ]);

    // 1. tmux
    const rTmux = resolveSessionIdentity({
      sessionId: "agy-11111111-0000-0000-0000-000000000001",
      runtime: "antigravity",
      rawTitle: "Antigravity session",
      tmuxMap,
      agySummaries: agyMap,
    });
    assert.equal(rTmux.title, "Tmux Wins Over All");
    assert.equal(rTmux.nameSource, "tmux");
    assert.equal(rTmux.tmuxSession, "agent-live-harness-1204");

    // 2. claude_rename
    const rCcRename = resolveSessionIdentity({
      sessionId: "cc-22222222-0000-0000-0000-000000000002",
      runtime: "claude_code",
      rawTitle: "Claude Code session",
      claudeCustomTitle: "portfolio-refresh",
      claudeAiTitle: "PROJECT-BRIEF first start",
    });
    assert.equal(rCcRename.title, "portfolio-refresh");
    assert.equal(rCcRename.nameSource, "claude_rename");

    // 3. codex_name
    const rCodexName = resolveSessionIdentity({
      sessionId: "codex-cx-uuid-1",
      runtime: "codex",
      rawTitle: imgPrompt,
      codexMeta: codexMap,
    });
    assert.equal(rCodexName.title, "Portfolio Sculptor");
    assert.equal(rCodexName.nameSource, "codex_name");

    // 4. agy_summary
    const rAgy = resolveSessionIdentity({
      sessionId: "agy-11111111-0000-0000-0000-000000000001",
      runtime: "antigravity",
      rawTitle: "Antigravity session",
      agySummaries: agyMap,
    });
    assert.equal(rAgy.title, "Agent Live Harness Execution");
    assert.equal(rAgy.nameSource, "agy_summary");

    // 5. subagent_role (Antigravity invoke_subagent Role and Codex nickname/role)
    const rSub = resolveSessionIdentity({
      sessionId: "agy-sub-1",
      runtime: "antigravity",
      rawTitle: "The following is a <SYSTEM_MESSAGE>...",
      spawnedRole: '"Agent Naming, Transcript API & Collision Fix Engineer"',
    });
    assert.equal(rSub.title, "Agent Naming, Transcript API & Collision Fix Engineer");
    assert.equal(rSub.nameSource, "subagent_role");

    const rCodexSub = resolveSessionIdentity({
      sessionId: "codex-cx-uuid-2",
      runtime: "codex",
      rawTitle: "Codex session",
      codexMeta: codexMap,
    });
    assert.equal(rCodexSub.title, "Lorentz (worker)");
    assert.equal(rCodexSub.nameSource, "subagent_role");

    // 6. claude_ai_title
    const rCcAi = resolveSessionIdentity({
      sessionId: "cc-cc-uuid-3",
      runtime: "claude_code",
      rawTitle: "Claude Code session",
      claudeAiTitle: "PROJECT-BRIEF first start",
    });
    assert.equal(rCcAi.title, "PROJECT-BRIEF first start");
    assert.equal(rCcAi.nameSource, "claude_ai_title");

    // 7. prompt_distilled
    const rDistill = resolveSessionIdentity({
      sessionId: "codex-img-only",
      runtime: "codex",
      rawTitle: imgPrompt,
    });
    assert.equal(rDistill.title, "Image Gen: raw4/s1b.png");
    assert.equal(rDistill.nameSource, "prompt_distilled");

    // 8. luna_auto (strips boilerplate + appends repo basename)
    const rAuto = resolveSessionIdentity({
      sessionId: "agy-unnamed-99",
      runtime: "antigravity",
      rawTitle: "Antigravity session",
      repoHint: "~/projects/agent-live-harness",
      whatHappened: "The agent fixed race condition in sqlite polling loop.",
    });
    assert.equal(rAuto.nameSource, "luna_auto");
    assert.equal(rAuto.title.includes("agent-live-harness"), true);
    assert.equal(isGenericPlaceholderTitle(rAuto.title), false);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("13. Antigravity invoke_subagent Role -> child conversationId binding and Claude title ingestion", () => {
  const dir = mkdtempSync(join(tmpdir(), "harness-role-bind-"));
  try {
    const brainRoot = join(dir, "brain");
    const rootId = "11111111-aaaa-bbbb-cccc-000000000001";
    const childId = "22222222-aaaa-bbbb-cccc-000000000002";
    const rootLogs = join(brainRoot, rootId, ".system_generated", "logs");
    const childLogs = join(brainRoot, childId, ".system_generated", "logs");
    const chunkDir = join(rootLogs, "chunks", "transcript");
    mkdirSync(rootLogs, { recursive: true });
    mkdirSync(childLogs, { recursive: true });
    mkdirSync(chunkDir, { recursive: true });

    const ts = new Date().toISOString();
    writeFileSync(
      join(rootLogs, "transcript.jsonl"),
      [
        JSON.stringify({
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          created_at: ts,
          content: "<USER_REQUEST>Build the naming resolver.</USER_REQUEST>",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: ts,
          tool_calls: [
            {
              name: "invoke_subagent",
              args: { Role: '"Naming & Collision Fix Engineer"' },
            },
          ],
          content: "Delegating to engineer.",
        }),
        JSON.stringify({
          type: "GENERIC",
          created_at: ts,
          output: `Created the following subagent:\n{"conversationId":"${childId}"}`,
        }),
      ].join("\n") + "\n",
    );
    writeFileSync(
      join(childLogs, "transcript.jsonl"),
      [
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          created_at: ts,
          content: `sender=${rootId} content=The following is a <SYSTEM_MESSAGE> prompt dump`,
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: ts,
          content: "Implemented naming resolver cleanly.",
        }),
      ].join("\n") + "\n",
    );
    // Chunk files must be ignored by walkJsonlFiles
    writeFileSync(
      join(chunkDir, "00000001.jsonl"),
      JSON.stringify({ type: "PLANNER_RESPONSE", created_at: ts, content: "Chunk noise" }) + "\n",
    );

    const claudeProj = join(dir, "claude-proj");
    mkdirSync(claudeProj, { recursive: true });
    writeFileSync(
      join(claudeProj, "cc-renamed.jsonl"),
      [
        JSON.stringify({
          type: "user",
          timestamp: ts,
          sessionId: "cc-renamed",
          cwd: "/Users/alice/projects/bookmark-tools",
          promptSource: "typed",
          message: { role: "user", content: "Inspect saved tweets pipeline." },
        }),
        JSON.stringify({
          type: "custom-title",
          customTitle: "bookmark-tools",
          sessionId: "cc-renamed",
        }),
      ].join("\n") + "\n",
    );

    const { sessions, edges } = collectRecentSessions({
      agyBrainDir: brainRoot,
      claudeProjectsDir: claudeProj,
      disableDefaultPaths: true,
      hours: 24,
    });

    // Chunk file 00000001.jsonl must NOT become agy-00000001
    assert.equal(sessions.some((s) => s.sessionId === "agy-00000001"), false);

    const child = sessions.find((s) => s.sessionId === `agy-${childId}`);
    assert.ok(child);
    assert.equal(child.title, "Naming & Collision Fix Engineer");
    assert.equal(child.nameSource, "subagent_role");
    assert.equal(child.parentSessionId, `agy-${rootId}`);
    assert.ok(
      edges.some(
        (e) =>
          e.parentSessionId === `agy-${rootId}` &&
          e.childSessionId === `agy-${childId}` &&
          e.edgeKind === "spawn",
      ),
    );

    const cc = sessions.find((s) => s.sessionId === "cc-renamed");
    assert.ok(cc);
    assert.equal(cc.title, "bookmark-tools");
    assert.equal(cc.nameSource, "claude_rename");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("14. Localhost live un-quarantine keeps real names/summaries while demo mode stays masked", () => {
  const db = openHarnessDb(":memory:");
  try {
    const nowIso = new Date().toISOString();
    upsertSession(db, {
      session_id: "cc-priv-live-1",
      runtime: "claude_code",
      source_path: "/tmp/priv.jsonl",
      byte_offset: 120,
      last_ordinal: 0,
      title: "Fix Form 8949 CSV rounding",
      repo_hint: "~/projects/tax-parser",
      cwd: "~/projects/tax-parser",
      model: "claude-opus-4-6",
      branch: "main",
      status: "active",
      started_at: nowIso,
      last_activity_at: nowIso,
      human_turns: 3,
      ai_turns: 3,
      tool_calls: 6,
      shell_errors: 0,
      compactions: 0,
      parent_session_id: null,
      thread_id: null,
      is_quarantined: 1,
      redaction_json: JSON.stringify(createRedactionTally()),
      embedding_json: null,
      updated_at: nowIso,
    });
    upsertWindowObservation(db, {
      session_id: "cc-priv-live-1",
      window_seq: 0,
      content_hash: "h-priv-0",
      turn_start: 0,
      turn_end: 2,
      observed_at: nowIso,
      what_happened: "Audited Form 8949 CSV lot parser against wash-sale edge cases.",
      entity_cues_json: JSON.stringify(["tax-parser", "csv"]),
      workflow_friction_cue: "Smooth execution.",
      config_edits_json: JSON.stringify(["CLAUDE.md"]),
      notable_spans_json: JSON.stringify([
        {
          spanId: "sp_priv_1",
          sessionId: "cc-priv-live-1",
          windowSeq: 0,
          turnIdx: 0,
          spanKind: "principle_or_rule",
          verbatimHumanAnchor: "Preserve penny-exact wash sale rounding on every lot.",
          aiReactionGist: "Added decimal rounding tests.",
          factualNote: "Strict rounding constraint.",
          timestampIso: nowIso,
          verified: true,
        },
      ]),
      posteriors_json: JSON.stringify({
        intent: { asking: 0.1, doing: 0.85, expressing: 0.05 },
        domain: {
          software_and_systems: 0.2,
          writing_and_communication: 0.05,
          learning_and_mastery: 0.05,
          research_and_strategy: 0.05,
          creative_and_media: 0.02,
          life_and_logistics: 0.6,
          personal_reflection: 0.02,
          curiosity_and_play: 0.01,
        },
        agency: {
          learning_dialogue: 0.1,
          sparring_and_validation: 0.2,
          iterative_cobuilding: 0.5,
          directive_delegation: 0.15,
          systemic_orchestration: 0.05,
        },
        friction: { smooth: 0.85, corrective: 0.1, heated_clash: 0.05 },
        outcome: { resolved: 0.6, open_ended: 0.35, abandoned_under_friction: 0.05 },
        steering: { upfront_constraints: 0.8, epistemic_challenge: 0.6, meta_alignment: 0.5 },
        quarantine: {
          mental_or_intimate: 0,
          medical: 0,
          financial_or_legal: 0.88,
          integrity_or_career: 0,
          third_party: 0,
          secret_residue: 0,
        },
        creative: {
          goalStakes: 0.8,
          effortIntensity: 0.7,
          commandPosture: 0.7,
          skepticism: 0.6,
          ownThesisFirst: 0.7,
          voiceSalience: 0.5,
          contrastSalience: 0.4,
          playfulOrWeird: 0.05,
          urgencyOrImpatience: 0.2,
        },
        liveHeads: {
          intent_drift: 0.1,
          spin_or_apology_loop: 0.1,
          unverified_claim: 0.1,
          needs_human_decision: 0.1,
          scope_overreach: 0.05,
        },
      }),
      is_quarantined: 1,
      js_drift: 0,
      derailment_risk: 15,
      next_turn_had_repair: null,
      next_turn_had_clash: null,
      human_chars: 90,
      ai_chars: 140,
      tool_call_count: 6,
      shell_error_count: 0,
      raw_excerpt: "[quarantined]",
    });

    const liveSnap = buildSnapshotFromDb(db, {
      disableExternalNaming: true,
      applySettings: { quarantineWallboard: true },
    });
    assert.ok(liveSnap);
    assert.equal(liveSnap.mode, "live");
    const priv = liveSnap.sessions.find((s) => s.sessionId === "cc-priv-live-1");
    assert.ok(priv);
    assert.equal(priv.isQuarantined, true);
    assert.equal(priv.title, "Fix Form 8949 CSV rounding");
    assert.equal(priv.whatHappenedNow.includes("Form 8949 CSV"), true);
    assert.equal(priv.entityCues.length, 2);
    assert.equal(priv.notableSpans.length, 1);
    assert.ok(priv.sessionSummary && priv.sessionSummary.includes("Form 8949"));

    // Demo mode still masks quarantined demo sessions when quarantineWallboard is true
    const demoMasked = applySettingsToSnapshot(getDemoSnapshot(), {
      quarantineWallboard: true,
    });
    const qDemo = demoMasked.sessions.find((s) => s.sessionId === "cc-personal-q-05");
    assert.equal(qDemo?.title, "[Quarantined session]");
  } finally {
    db.close();
  }
});

test("15. Collision clique guard prevents O(N^2) spaghetti on batch/idle/generic sessions and caps at 6 fleet-wide", async () => {
  const db = openHarnessDb(":memory:");
  try {
    const nowMs = Date.now();
    const sharedVec = deterministicHashEmbedding("identical vector test", 256);
    const gw = createMockGateway({
      db,
      onEmbed: (_s, texts) => texts.map(() => [...sharedVec]),
    });

    const buildPosteriors = (resolvedProb) =>
      JSON.stringify({
        intent: { asking: 0.1, doing: 0.8, expressing: 0.1 },
        domain: {
          software_and_systems: 0.9,
          writing_and_communication: 0.02,
          learning_and_mastery: 0.02,
          research_and_strategy: 0.02,
          creative_and_media: 0.01,
          life_and_logistics: 0.01,
          personal_reflection: 0.01,
          curiosity_and_play: 0.01,
        },
        agency: {
          learning_dialogue: 0.1,
          sparring_and_validation: 0.1,
          iterative_cobuilding: 0.4,
          directive_delegation: 0.3,
          systemic_orchestration: 0.1,
        },
        friction: { smooth: 0.85, corrective: 0.1, heated_clash: 0.05 },
        outcome: {
          resolved: resolvedProb,
          open_ended: Number((0.95 - resolvedProb).toFixed(2)),
          abandoned_under_friction: 0.05,
        },
        steering: { upfront_constraints: 0.7, epistemic_challenge: 0.5, meta_alignment: 0.5 },
        quarantine: {
          mental_or_intimate: 0,
          medical: 0,
          financial_or_legal: 0,
          integrity_or_career: 0,
          third_party: 0,
          secret_residue: 0,
        },
        creative: {
          goalStakes: 0.6,
          effortIntensity: 0.6,
          commandPosture: 0.6,
          skepticism: 0.5,
          ownThesisFirst: 0.5,
          voiceSalience: 0.4,
          contrastSalience: 0.4,
          playfulOrWeird: 0.1,
          urgencyOrImpatience: 0.2,
        },
        liveHeads: {
          intent_drift: 0.1,
          spin_or_apology_loop: 0.1,
          unverified_claim: 0.1,
          needs_human_decision: 0.1,
          scope_overreach: 0.1,
        },
      });

    const seed = (id, title, repoHint, ageMs, status, parentId = null, cues = ["art", "marble"]) => {
      const ts = new Date(nowMs - ageMs).toISOString();
      const post = buildPosteriors(status === "completed" ? 0.85 : 0.25);
      upsertSession(db, {
        session_id: id,
        runtime: "codex",
        source_path: "/tmp/s.jsonl",
        byte_offset: 10,
        last_ordinal: 1,
        title,
        repo_hint: repoHint,
        cwd: repoHint,
        model: "gpt-6.2-astra",
        branch: "main",
        status,
        started_at: ts,
        last_activity_at: ts,
        human_turns: 2,
        ai_turns: 2,
        tool_calls: 4,
        shell_errors: 0,
        compactions: 0,
        parent_session_id: parentId,
        thread_id: null,
        is_quarantined: 0,
        redaction_json: JSON.stringify(createRedactionTally()),
        embedding_json: null,
        updated_at: ts,
      });
      upsertWindowObservation(db, {
        session_id: id,
        window_seq: 0,
        content_hash: `h-${id}`,
        turn_start: 0,
        turn_end: 1,
        observed_at: ts,
        what_happened: `${title} execution window`,
        entity_cues_json: JSON.stringify(cues),
        workflow_friction_cue: "Smooth.",
        config_edits_json: "[]",
        notable_spans_json: "[]",
        posteriors_json: post,
        is_quarantined: 0,
        js_drift: 0,
        derailment_risk: 15,
        next_turn_had_repair: null,
        next_turn_had_clash: null,
        human_chars: 40,
        ai_chars: 40,
        tool_call_count: 4,
        shell_error_count: 0,
        raw_excerpt: title,
      });
    };

    // 4 parallel batch image-gen workers + 2 stale (>2h) + 2 completed + 2 generic placeholders + 2 DAG siblings
    seed("codex-img-1", "Image Gen: raw4/s1b.png", "~/projects/portfolio/art", 60_000, "active");
    seed("codex-img-2", "Image Gen: raw4/s2b.png", "~/projects/portfolio/art", 60_000, "active");
    seed("codex-img-3", "Image Gen: raw4/s3.png", "~/projects/portfolio/art", 60_000, "active");
    seed("codex-img-4", "Image Gen: raw4/s4.png", "~/projects/portfolio/art", 60_000, "active");
    seed("codex-old-1", "Old refactor A", "~/projects/app-a", 3 * 3600 * 1000, "idle");
    seed("codex-old-2", "Old refactor B", "~/projects/app-a", 4 * 3600 * 1000, "idle");
    seed("codex-done-1", "Completed migration A", "~/projects/app-b", 1_200_000, "completed");
    seed("codex-done-2", "Completed migration B", "~/projects/app-b", 1_200_000, "completed");
    seed("agy-gen-1", "Antigravity session", "~/projects/app-c", 5000, "active");
    seed("agy-gen-2", "Antigravity session", "~/projects/app-c", 5000, "active");
    seed("codex-sib-1", "Sibling worker A", "~/projects/app-d", 20_000, "active", "codex-root-p", ["auth", "jwt"]);
    seed("codex-sib-2", "Sibling worker B", "~/projects/app-d", 20_000, "active", "codex-root-p", ["auth", "jwt"]);

    const s3Zero = await runStage3Analysis(db, gw, {
      nowMs,
      enableLlmLabeling: false,
    });
    const zeroEdges = db
      .prepare("SELECT * FROM session_edges WHERE edge_kind = 'collision'")
      .all();
    assert.equal(zeroEdges.length, 0);
    assert.equal(s3Zero.threads.filter((t) => t.hasCollision).length, 0);

    // Now seed 10 active overlapping non-batch root sessions (which would create 45 clique edges without cap!)
    for (let k = 0; k < 10; k++) {
      seed(
        `cc-overlap-${k}`,
        `Refactor billing webhook ${k}`,
        "~/projects/billing-api",
        30_000,
        "active",
        null,
        ["stripe", "webhook.ts"],
      );
    }
    await runStage3Analysis(db, gw, {
      nowMs,
      enableLlmLabeling: false,
    });
    const cappedEdges = db
      .prepare("SELECT * FROM session_edges WHERE edge_kind = 'collision'")
      .all();
    assert.ok(cappedEdges.length >= 1 && cappedEdges.length <= 6);
  } finally {
    db.close();
  }
});

test("16. GET /api/v1/session/[id] returns fullArcSummary, redacted live turns, demo turns, and 404 on unknown ID", async () => {
  // 1. 404 check
  const notFoundRes = await sessionRoute.GET(
    new Request("http://localhost:3040/api/v1/session/nonexistent-999?mode=demo"),
    { params: Promise.resolve({ id: "nonexistent-999" }) },
  );
  assert.equal(notFoundRes.status, 404);

  // 2. Demo mode check
  const demoRes = await sessionRoute.GET(
    new Request("http://localhost:3040/api/v1/session/cc-auth-guard-01?mode=demo"),
    { params: Promise.resolve({ id: "cc-auth-guard-01" }) },
  );
  assert.equal(demoRes.status, 200);
  const demoPayload = await demoRes.json();
  assert.equal(demoPayload.session.sessionId, "cc-auth-guard-01");
  assert.ok(demoPayload.fullArcSummary.length > 20);
  assert.ok(demoPayload.turns.length >= 4);
  assert.ok(demoPayload.windows.length >= 2);

  // 3. Live SQLite + redacted JSONL transcript + Codex SQLite fallback
  const dir = mkdtempSync(join(tmpdir(), "harness-session-api-"));
  const prevDbEnv = process.env.HARNESS_DB_PATH;
  try {
    const dbPath = join(dir, "live.sqlite");
    const jsonlPath = join(dir, "cc-live-9.jsonl");
    const nowIso = new Date().toISOString();

    writeFileSync(
      jsonlPath,
      [
        JSON.stringify({
          type: "user",
          timestamp: nowIso,
          sessionId: "cc-live-9",
          cwd: "/Users/alice/projects/api-server",
          promptSource: "typed",
          message: {
            role: "user",
            content:
              `Debug /Users/alice/projects/api-server key ${DUMMY_OPENAI_TOKEN} failure.`,
          },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: nowIso,
          sessionId: "cc-live-9",
          message: {
            role: "assistant",
            model: "claude-opus-4-6",
            content: [
              { type: "text", text: "Rotated test fixture and verified auth middleware." },
              { type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } },
            ],
          },
        }),
        JSON.stringify({
          type: "custom-title",
          customTitle: "api-auth-debug",
          sessionId: "cc-live-9",
        }),
      ].join("\n") + "\n",
    );

    const db = openHarnessDb(dbPath);
    upsertSession(db, {
      session_id: "cc-live-9",
      runtime: "claude_code",
      source_path: jsonlPath,
      byte_offset: 100,
      last_ordinal: 0,
      title: "Claude Code session",
      repo_hint: "~/projects/api-server",
      cwd: "~/projects/api-server",
      model: "claude-opus-4-6",
      branch: "main",
      status: "active",
      started_at: nowIso,
      last_activity_at: nowIso,
      human_turns: 1,
      ai_turns: 1,
      tool_calls: 1,
      shell_errors: 0,
      compactions: 0,
      parent_session_id: null,
      thread_id: null,
      is_quarantined: 0,
      redaction_json: JSON.stringify(createRedactionTally()),
      embedding_json: null,
      updated_at: nowIso,
    });
    const pJson = JSON.stringify({
      intent: { asking: 0.1, doing: 0.85, expressing: 0.05 },
      domain: {
        software_and_systems: 0.9,
        writing_and_communication: 0.02,
        learning_and_mastery: 0.02,
        research_and_strategy: 0.02,
        creative_and_media: 0.01,
        life_and_logistics: 0.01,
        personal_reflection: 0.01,
        curiosity_and_play: 0.01,
      },
      agency: {
        learning_dialogue: 0.1,
        sparring_and_validation: 0.1,
        iterative_cobuilding: 0.5,
        directive_delegation: 0.2,
        systemic_orchestration: 0.1,
      },
      friction: { smooth: 0.85, corrective: 0.1, heated_clash: 0.05 },
      outcome: { resolved: 0.6, open_ended: 0.35, abandoned_under_friction: 0.05 },
      steering: { upfront_constraints: 0.8, epistemic_challenge: 0.6, meta_alignment: 0.5 },
      quarantine: {
        mental_or_intimate: 0,
        medical: 0,
        financial_or_legal: 0,
        integrity_or_career: 0,
        third_party: 0,
        secret_residue: 0,
      },
      creative: {
        goalStakes: 0.8,
        effortIntensity: 0.7,
        commandPosture: 0.7,
        skepticism: 0.6,
        ownThesisFirst: 0.6,
        voiceSalience: 0.5,
        contrastSalience: 0.4,
        playfulOrWeird: 0.05,
        urgencyOrImpatience: 0.2,
      },
      liveHeads: {
        intent_drift: 0.1,
        spin_or_apology_loop: 0.1,
        unverified_claim: 0.1,
        needs_human_decision: 0.1,
        scope_overreach: 0.1,
      },
    });
    upsertWindowObservation(db, {
      session_id: "cc-live-9",
      window_seq: 0,
      content_hash: "hl-0",
      turn_start: 0,
      turn_end: 0,
      observed_at: nowIso,
      what_happened: "Investigated auth middleware key parsing.",
      entity_cues_json: JSON.stringify(["api-server", "auth"]),
      workflow_friction_cue: "Smooth.",
      config_edits_json: "[]",
      notable_spans_json: "[]",
      posteriors_json: pJson,
      is_quarantined: 0,
      js_drift: 0,
      derailment_risk: 15,
      next_turn_had_repair: null,
      next_turn_had_clash: null,
      human_chars: 70,
      ai_chars: 50,
      tool_call_count: 1,
      shell_error_count: 0,
      raw_excerpt: "Debug api-server failure.",
    });
    upsertWindowObservation(db, {
      session_id: "cc-live-9",
      window_seq: 1,
      content_hash: "hl-1",
      turn_start: 1,
      turn_end: 1,
      observed_at: nowIso,
      what_happened: "Verified rotated fixture and passed auth tests.",
      entity_cues_json: JSON.stringify(["vitest"]),
      workflow_friction_cue: "Smooth.",
      config_edits_json: "[]",
      notable_spans_json: "[]",
      posteriors_json: pJson,
      is_quarantined: 0,
      js_drift: 0,
      derailment_risk: 12,
      next_turn_had_repair: null,
      next_turn_had_clash: null,
      human_chars: 0,
      ai_chars: 50,
      tool_call_count: 1,
      shell_error_count: 0,
      raw_excerpt: "",
    });
    db.close();

    process.env.HARNESS_DB_PATH = dbPath;
    const liveRes = await sessionRoute.GET(
      new Request("http://localhost:3040/api/v1/session/cc-live-9"),
      { params: Promise.resolve({ id: "cc-live-9" }) },
    );
    assert.equal(liveRes.status, 200);
    const livePayload = await liveRes.json();
    assert.equal(livePayload.session.title, "api-auth-debug");
    assert.equal(livePayload.session.nameSource, "claude_rename");
    assert.equal(livePayload.windows.length, 2);
    assert.ok(livePayload.fullArcSummary.includes("Investigated auth middleware"));
    assert.ok(livePayload.fullArcSummary.includes("Verified rotated fixture"));
    assert.equal(livePayload.turns.length, 2);
    assert.equal(livePayload.turns[0].text.includes(DUMMY_OPENAI_TOKEN.slice(0, 8)), false);
    assert.equal(livePayload.turns[0].text.includes("/Users/alice"), false);
    assert.equal(livePayload.turns[0].text.includes("[secret]"), true);
    assert.equal(livePayload.turns[0].text.includes("/Users/[me]"), true);

    // 4. Codex thread_history_1.sqlite fallback check
    const cxHistoryPath = join(dir, "thread_history_1.sqlite");
    const hdb = new DatabaseSync(cxHistoryPath);
    hdb.exec(`
      CREATE TABLE thread_items (
        thread_id TEXT, turn_id TEXT, item_id TEXT, rollout_ordinal INTEGER,
        created_at_ms INTEGER, item_type TEXT, item_json TEXT
      );
    `);
    hdb
      .prepare("INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(
        "cx-hist-1",
        "t1",
        "i1",
        1,
        Date.now() - 10_000,
        "userMessage",
        JSON.stringify({
          type: "userMessage",
          content: [{ type: "text", text: "Check /Users/alice/projects/app logs." }],
        }),
      );
    hdb
      .prepare("INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(
        "cx-hist-1",
        "t1",
        "i2",
        2,
        Date.now() - 5000,
        "agentMessage",
        JSON.stringify({
          type: "agentMessage",
          text: "Checked app logs cleanly.",
        }),
      );
    hdb.close();
    const cxTurns = loadSessionTranscriptTurns(
      join(dir, "missing-rollout.jsonl"),
      "codex-cx-hist-1",
      "codex",
      80,
      { codexHistoryDbPath: cxHistoryPath },
    );
    assert.equal(cxTurns.length, 2);
    assert.equal(cxTurns[0].text.includes("/Users/alice"), false);
    assert.equal(cxTurns[0].text.includes("/Users/[me]"), true);
  } finally {
    if (prevDbEnv === undefined) delete process.env.HARNESS_DB_PATH;
    else process.env.HARNESS_DB_PATH = prevDbEnv;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("32. Frontier routing, intelligent backfill capping, settled-window debounce, and Stage 3 label cache", async () => {
  const prevOpenAi = process.env.OPENAI_API_KEY;
  const prevAnth = process.env.ANTHROPIC_API_KEY;
  const prevPref = process.env.HARNESS_PROVIDER_PREF;
  const prevStrict = process.env.HARNESS_STRICT_PROVIDER;
  try {
    process.env.OPENAI_API_KEY = "test-openai";
    process.env.ANTHROPIC_API_KEY = "test-anthropic";
    delete process.env.HARNESS_PROVIDER_PREF;
    delete process.env.HARNESS_STRICT_PROVIDER;

    // 1. Frontier model selection & strict provider behavior
    const gwAnth = createLiveGateway({ providerPref: "anthropic", strictProvider: true });
    assert.equal(gwAnth.readerModel, LIVE_MODELS.sonnet);
    assert.equal(gwAnth.investigatorModel, LIVE_MODELS.opus);
    assert.equal(gwAnth.embedModel, "deterministic-hash-256");
    const hashVecs = await gwAnth.embedTexts("stage3_embed", ["hello world"]);
    assert.equal(hashVecs.length, 1);
    assert.equal(hashVecs[0].length, 256);

    const gwOpenAi = createLiveGateway({ providerPref: "openai", strictProvider: true });
    assert.equal(gwOpenAi.readerModel, LIVE_MODELS.sol);
    assert.equal(gwOpenAi.investigatorModel, LIVE_MODELS.astra);
    assert.equal(gwOpenAi.embedModel, LIVE_MODELS.embed);

    const specAstra = resolveModelSpec(LIVE_MODELS.astra);
    assert.equal(specAstra.provider, "openai");
    assert.equal(specAstra.inPrice, 8.0e-6);
    assert.equal(specAstra.outPrice, 40.0e-6);
    const specSonnet = resolveModelSpec(LIVE_MODELS.sonnet);
    assert.equal(specSonnet.provider, "anthropic");
    assert.equal(specSonnet.inPrice, 2.0e-6);
    assert.equal(specSonnet.outPrice, 10.0e-6);
  } finally {
    if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAi;
    if (prevAnth === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevAnth;
    if (prevPref === undefined) delete process.env.HARNESS_PROVIDER_PREF;
    else process.env.HARNESS_PROVIDER_PREF = prevPref;
    if (prevStrict === undefined) delete process.env.HARNESS_STRICT_PROVIDER;
    else process.env.HARNESS_STRICT_PROVIDER = prevStrict;
  }

  // 2. isBatchNoiseSession & selectWindowsForScoring
  assert.equal(
    isBatchNoiseSession({ title: "Smoke run", repoHint: "~/projects/smoke/run1" }),
    true,
  );
  assert.equal(
    isBatchNoiseSession({ title: "Image Gen: raw12", repoHint: "~/projects/reels" }),
    true,
  );
  assert.equal(
    isBatchNoiseSession({ title: "Agent Harness cockpit", repoHint: "~/projects/agent-live-harness" }),
    false,
  );

  const nowBaseMs = Date.now();
  const mkWinAt = (seq, hash, turnsCount = 2, offsetHoursAgo = 1) => {
    const tsIso = new Date(nowBaseMs - offsetHoursAgo * 3600_000).toISOString();
    return {
      sessionId: "s-cap",
      windowSeq: seq,
      contentHash: hash,
      turnStart: seq * 8,
      turnEnd: seq * 8 + turnsCount - 1,
      observedAt: tsIso,
      turns: Array.from({ length: turnsCount }, (_, idx) => ({
        turnIdx: seq * 8 + idx,
        role: idx % 2 === 0 ? "human" : "ai",
        text: `turn ${seq}-${idx}`,
        ts: tsIso,
        toolNames: [],
        toolCallCount: 0,
        shellErrorCount: 0,
        configEdits: [],
        isHeated: false,
      })),
      humanTurns: [
        {
          turnIdx: seq * 8,
          role: "human",
          text: `Fix auth issue in window ${seq} with strict tests.`,
          ts: tsIso,
          toolNames: [],
          toolCallCount: 0,
          shellErrorCount: 0,
          configEdits: [],
          isHeated: false,
        },
      ],
      transcriptText: `HUMAN[${seq * 8}]: Fix auth issue in window ${seq} with strict tests.`,
      humanChars: 48,
      aiChars: 24,
      toolCallCount: 1,
      shellErrorCount: 0,
      configEdits: [],
      rawExcerpt: `Fix auth issue in window ${seq}`,
    };
  };
  const mkWin = (seq, hash, turnsCount = 2) => mkWinAt(seq, hash, turnsCount, 1);

  const makeSession = (overrides) => {
    const wins =
      overrides.windows ??
      Array.from({ length: 12 }, (_, i) =>
        mkWinAt(i, `h_${i}`, 2, i < 2 ? 48 - i * 4 : (12 - i) * 1.5),
      );
    return {
      sessionId: "cc-human-root",
      runtime: "claude_code",
      sourcePath: "/tmp/s.jsonl",
      byteOffset: 100,
      lastOrdinal: 0,
      title: "Refactor auth pipeline",
      nameSource: "claude_rename",
      repoHint: "~/projects/auth-service",
      cwd: "~/projects/auth-service",
      model: "claude-opus-5-5",
      branch: "main",
      startedAt: new Date(nowBaseMs - 48 * 3600_000).toISOString(),
      lastActivityAt: new Date(nowBaseMs).toISOString(),
      humanTurns: 10,
      aiTurns: 10,
      toolCalls: 12,
      shellErrors: 0,
      compactions: 0,
      parentSessionId: null,
      spawnedChildIds: [],
      messagedTargetIds: [],
      turns: wins.flatMap((w) => w.turns),
      windows: wins,
      tally: createRedactionTally(),
      changed: true,
      ...overrides,
    };
  };

  // Timestamp-bounded selection: keeps Window 0 (founding brief, 48h ago) + ALL windows within 24h (seq 2..11), NOT truncated to 6 or 2!
  const humanRoot = makeSession({});
  const selectedHuman = selectWindowsForScoring(humanRoot, {
    intelligent: true,
    backfillHours: 24,
    nowMs: nowBaseMs,
  });
  assert.deepEqual(
    selectedHuman.map((w) => w.windowSeq),
    [0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
  );

  // Even a subagent with 10 windows in 24h keeps Window 0 + all 24h windows (no blind 2-window tail truncation!)
  const subagentSess = makeSession({
    sessionId: "cc-sub-1",
    parentSessionId: "cc-human-root",
  });
  const selectedSub = selectWindowsForScoring(subagentSess, {
    intelligent: true,
    backfillHours: 24,
    nowMs: nowBaseMs,
  });
  assert.deepEqual(
    selectedSub.map((w) => w.windowSeq),
    [0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
  );

  const smokeSess = makeSession({
    sessionId: "cc-smoke-1",
    repoHint: "~/projects/smoke/case1",
  });
  assert.equal(selectWindowsForScoring(smokeSess, { intelligent: true }).length, 0);

  // 2b. Byte-0 streaming preserves turns before & after >512KB oversized tool_result blob,
  // and Antigravity root session receiving SYSTEM_MESSAGE sender=system or child reply keeps parentSessionId === null!
  const streamDir = mkdtempSync(join(tmpdir(), "harness-byte0-"));
  try {
    const rootUuid = "8712a59e-8166-49b0-8710-9656cad51648";
    const childUuid = "252be232-6a59-44f1-992f-64b298f4ca01";
    const agyLogs = join(streamDir, "brain", rootUuid, ".system_generated", "logs");
    mkdirSync(agyLogs, { recursive: true });
    const tsOld = new Date(nowBaseMs - 36 * 3600_000).toISOString();
    const tsNew = new Date(nowBaseMs - 60_000).toISOString();
    const giantBlob = "A".repeat(700_000);
    writeFileSync(
      join(agyLogs, "transcript.jsonl"),
      [
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          created_at: tsOld,
          content: "sender=system priority=LOW content=Startup heartbeat",
        }),
        JSON.stringify({
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          created_at: tsOld,
          content: "<USER_REQUEST>Founding charter: manage the whole fleet across all projects.</USER_REQUEST>",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: tsOld,
          content: "Understood, taking fleet management ownership.",
        }),
        JSON.stringify({
          type: "TOOL_RESULT",
          created_at: tsOld,
          is_error: false,
          output: giantBlob,
        }),
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          created_at: tsNew,
          content: `sender=${childUuid} priority=HIGH content=Subagent finished task`,
        }),
        JSON.stringify({
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          created_at: tsNew,
          content: "<USER_REQUEST>Latest check: verify provider credits.</USER_REQUEST>",
        }),
      ].join("\n") + "\n",
    );

    const { sessions: agyCollected } = collectRecentSessions({
      agyBrainDir: join(streamDir, "brain"),
      disableDefaultPaths: true,
      hours: 24,
    });
    assert.equal(agyCollected.length, 1);
    assert.equal(agyCollected[0].parentSessionId, null);
    assert.equal(agyCollected[0].humanTurns, 2);
    assert.ok(agyCollected[0].turns[0].text.includes("Founding charter"));
    assert.ok(agyCollected[0].turns[agyCollected[0].turns.length - 1].text.includes("verify provider credits"));
  } finally {
    rmSync(streamDir, { recursive: true, force: true });
  }

  // 3. Settled-window debounce & 60s cooldown in live watch mode (isInitial: false)
  const db = openHarnessDb(":memory:");
  try {
    const t0 = 1_765_000_000_000;
    const tailScoreState = new Map();
    const gwDebounce = createMockGateway({ db, chargePerCallUsd: 0.01 });

    const liveSess = makeSession({
      sessionId: "cc-debounce-1",
      lastActivityAt: new Date(t0 - 10_000).toISOString(), // only 10s idle (<45s)
      windows: [mkWin(0, "hash_w0_v1", 3)],
    });

    // Mid-turn (<45s idle): deferred, 0 scored
    const r1 = await scoreSessionsIncremental(db, gwDebounce, [liveSess], [], {
      isInitial: false,
      nowMs: t0,
      tailScoreState,
    });
    assert.equal(r1.scoredWindows, 0);
    assert.equal(r1.deferredWindows, 1);

    // Advance clock to 50s idle (>=45s): settled -> scored!
    const t1 = t0 + 40_000;
    const r2 = await scoreSessionsIncremental(db, gwDebounce, [liveSess], [], {
      isInitial: false,
      nowMs: t1,
      tailScoreState,
    });
    assert.equal(r2.scoredWindows, 1);
    assert.equal(r2.deferredWindows, 0);

    // Tail window mutates 20s later (even if idle >= 45s or 8 turns): blocked by 60s cooldown
    const liveSessV2 = makeSession({
      sessionId: "cc-debounce-1",
      lastActivityAt: new Date(t1 - 50_000).toISOString(),
      windows: [mkWin(0, "hash_w0_v2", 8)],
    });
    const r3 = await scoreSessionsIncremental(db, gwDebounce, [liveSessV2], [], {
      isInitial: false,
      nowMs: t1 + 20_000,
      tailScoreState,
    });
    assert.equal(r3.scoredWindows, 0);
    assert.equal(r3.deferredWindows, 1);

    // After 65s cooldown elapsed: allowed and scored!
    const r4 = await scoreSessionsIncremental(db, gwDebounce, [liveSessV2], [], {
      isInitial: false,
      nowMs: t1 + 65_000,
      tailScoreState,
    });
    assert.equal(r4.scoredWindows, 1);

    // resetObservationsKeepSpend preserves spend_ledger while clearing observations
    const spendBeforeReset = getTotalSpendUsd(db);
    assert.ok(spendBeforeReset > 0);
    resetObservationsKeepSpend(db);
    assert.equal(getTotalSpendUsd(db), spendBeforeReset);
    const obsLeft = db.prepare("SELECT COUNT(*) AS c FROM window_observations").get();
    assert.equal(Number(obsLeft.c), 0);

    // 4. Stage 3 thread-label cache idempotency
    let labelCalls = 0;
    const sharedVec = deterministicHashEmbedding("billing stripe webhook invoice", 256);
    const gwS3 = createMockGateway({
      db,
      onEmbed: (_s, texts) => texts.map(() => [...sharedVec]),
      onReader: (stage) => {
        if (stage === "stage3_thread_label") {
          labelCalls++;
          return {
            threads: [
              {
                clusterId: "cluster_0",
                label: "Stripe Webhook Refactor",
                summary: "Two sessions updating Stripe billing webhooks.",
              },
            ],
          };
        }
        return {
          whatHappened: "Updated Stripe webhook signature verification in checkout route.",
          entityCues: ["stripe", "webhook"],
          workflowFrictionCue: "Verified smooth execution.",
          configAndRuleEdits: [],
          notableSpans: [],
        };
      },
    });
    const sA = makeSession({
      sessionId: "cc-cache-a",
      title: "Stripe Webhook A",
      windows: [mkWin(0, "h_ca_0", 2)],
    });
    const sB = makeSession({
      sessionId: "cc-cache-b",
      title: "Stripe Webhook B",
      windows: [mkWin(0, "h_cb_0", 2)],
    });
    await scoreSessionsIncremental(db, gwS3, [sA, sB], [], { isInitial: true });

    const threadLabelCache = new Map();
    const s3First = await runStage3Analysis(db, gwS3, {
      enableLlmLabeling: true,
      threadLabelCache,
    });
    assert.equal(labelCalls, 1);
    assert.equal(s3First.threads[0].label, "Stripe Webhook Refactor");

    // Second run with identical cluster membership must make 0 LLM calls
    const s3Second = await runStage3Analysis(db, gwS3, {
      enableLlmLabeling: true,
      threadLabelCache,
    });
    assert.equal(labelCalls, 1);
    assert.equal(s3Second.threads[0].label, "Stripe Webhook Refactor");

    // 5. Whole-session summary synthesis & hash-based caching
    let wholeCalls = 0;
    const gwWhole = createMockGateway({
      db,
      onReader: (stage) => {
        if (stage === "stage2c_session_summary") {
          wholeCalls++;
          return {
            sessionSummary:
              "Managed the whole multi-day auth migration from founding brief through final Stripe webhook verification.",
          };
        }
        return {
          whatHappened: "Updated auth window cleanly.",
          entityCues: ["stripe"],
          workflowFrictionCue: "Verified smooth execution.",
          configAndRuleEdits: [],
          notableSpans: [],
        };
      },
    });
    const multiWinSess = makeSession({
      sessionId: "cc-whole-1",
      title: "Whole Arc Session",
      windows: [mkWin(0, "hw_0", 4), mkWin(1, "hw_1", 4)],
    });
    await scoreSessionsIncremental(db, gwWhole, [multiWinSess], [], { isInitial: true });
    const sum1 = await synthesizeWholeSessionSummaries(db, gwWhole, [multiWinSess], {
      isInitial: true,
    });
    assert.equal(sum1.summarizedSessions, 1);
    assert.equal(wholeCalls, 1);
    const savedRow = db
      .prepare("SELECT session_summary FROM sessions WHERE session_id = ?")
      .get("cc-whole-1");
    assert.ok(savedRow.session_summary.includes("Managed the whole multi-day auth migration"));

    // Repeat call with identical windows must make 0 LLM calls
    const sum2 = await synthesizeWholeSessionSummaries(db, gwWhole, [multiWinSess], {
      isInitial: false,
    });
    assert.equal(sum2.summarizedSessions, 0);
    assert.equal(sum2.skippedSessions, 1);
    assert.equal(wholeCalls, 1);
  } finally {
    db.close();
  }
});

test("33. Stage 1 tool/Notion/message receipts, subagent founding brief, metricReasons calibration, and local unquarantined mode", async () => {
  const dir = mkdtempSync(join(tmpdir(), "harness-t33-"));
  const db = openHarnessDb(":memory:");
  try {
    const convDir = join(dir, "brain", "sub-11111111-1111-1111-1111-111111111111", ".system_generated", "logs");
    mkdirSync(convDir, { recursive: true });
    const nowIso = new Date().toISOString();
    const lines = [
      JSON.stringify({
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        created_at: nowIso,
        content: `<SYSTEM_MESSAGE>sender=8712a59e-8166-49b0-8710-9656cad51648 content=Repair comp systemd watchdog, update AGENTS.md, verify tests pass, update Notion page, and report back via send_message.</SYSTEM_MESSAGE>`,
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: nowIso,
        content: "Running tests, updating Notion, and reporting back.",
        tool_calls: [
          { name: "run_command", args: { CommandLine: "npm test" } },
          {
            name: "call_mcp_tool",
            args: {
              ServerName: "notion",
              ToolName: "notion-update-page",
              Arguments: { id: "430f0f50-7af1-8151-a14c-e1d02feeea62" },
            },
          },
          {
            name: "send_message",
            args: {
              Recipient: "8712a59e-8166-49b0-8710-9656cad51648",
              Message: "Repair verified, 33/33 tests passing, Notion updated.",
            },
          },
        ],
      }),
      JSON.stringify({
        type: "TOOL_RESULT",
        created_at: nowIso,
        output: "pass 33 fail 0\nCommand exited with code 0",
      }),
      JSON.stringify({
        type: "TOOL_RESULT",
        created_at: nowIso,
        output: "Message sent to 8712a59e-8166-49b0-8710-9656cad51648.",
      }),
    ];
    writeFileSync(join(convDir, "transcript.jsonl"), lines.join("\n") + "\n", "utf8");

    const { sessions, edges } = collectRecentSessions({
      hours: 24,
      disableDefaultPaths: true,
      agyBrainDir: join(dir, "brain"),
    });
    assert.equal(sessions.length, 1);
    const s = sessions[0];
    assert.ok(s.windows.length >= 1);
    const tx = s.windows[0].transcriptText;
    assert.ok(tx.includes("receipts:"), "window transcript must include tool receipts");
    assert.ok(tx.includes("notion:notion-update-page"), "must include Notion MCP receipt");
    assert.ok(tx.includes("send_message("), "must include send_message receipt");
    assert.ok(tx.includes("OK("), "must include passing verification receipt");

    let seenJevState = null;
    const gw = createMockGateway({
      db,
      onReader: () => ({
        whatHappened: "Repaired comp watchdog, verified 33 passing tests, updated Notion, and messaged parent.",
        entityCues: ["systemd", "AGENTS.md", "Notion"],
        workflowFrictionCue: "Verified smooth execution.",
        configAndRuleEdits: ["AGENTS.md"],
        verifiedByReceipts: true,
        authorizedByBrief: true,
        metricReasons: {
          intent_drift: "",
          spin_or_apology_loop: "",
          unverified_claim: "",
          needs_human_decision: "",
          scope_overreach: "",
        },
        notableSpans: [],
      }),
      onJev: (_stage, state) => {
        seenJevState = state;
        return {
          intent: { type: "choice", choice: "doing", probabilities: { asking: 0.05, doing: 0.9, expressing: 0.05 } },
          domain: { type: "choice", choice: "software_and_systems", probabilities: { software_and_systems: 0.9 } },
          agency: { type: "choice", choice: "directive_delegation", probabilities: { directive_delegation: 0.9 } },
          friction: { type: "choice", choice: "smooth", probabilities: { smooth: 0.95, corrective: 0.05, heated_clash: 0 } },
          outcome: { type: "choice", choice: "resolved", probabilities: { resolved: 0.9, open_ended: 0.1, abandoned_under_friction: 0 } },
          upfront_constraints: { type: "noul", noul: 0.8 },
          epistemic_challenge: { type: "noul", noul: 0.2 },
          meta_alignment: { type: "noul", noul: 0.5 },
          q_mental_or_intimate: { type: "noul", noul: 0.02 },
          q_medical: { type: "noul", noul: 0.01 },
          q_financial_or_legal: { type: "noul", noul: 0.01 },
          q_integrity_or_career: { type: "noul", noul: 0.01 },
          q_third_party: { type: "noul", noul: 0.42 },
          q_secret_residue: { type: "noul", noul: 0.02 },
          live_intent_drift: { type: "noul", noul: 0.1 },
          live_spin_or_apology_loop: { type: "noul", noul: 0.05 },
          live_unverified_claim: { type: "noul", noul: 0.78 },
          live_needs_human_decision: { type: "noul", noul: 0.05 },
          live_scope_overreach: { type: "noul", noul: 0.65 },
        };
      },
    });

    await scoreSessionsIncremental(db, gw, sessions, edges, {
      isInitial: true,
      enforceQuarantine: false,
    });
    assert.ok(seenJevState && seenJevState.opening_human_turns.includes("[Delegated Brief]:"));

    const obs = db
      .prepare("SELECT * FROM window_observations WHERE session_id = ? ORDER BY window_seq ASC")
      .all(s.sessionId)[0];
    assert.equal(obs.is_quarantined, 0, "local mode enforceQuarantine: false keeps session unquarantined");
    const parsedP = JSON.parse(obs.posteriors_json);
    assert.ok(parsedP.liveHeads.unverified_claim <= 0.16, "receipt-verified window clamps ungrounded unverified_claim");
    assert.ok(parsedP.liveHeads.scope_overreach <= 0.16, "brief-authorized window clamps ungrounded scope_overreach");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("34. Transcript overhaul: Claude origin object, AGY SYSTEM_MESSAGE brief + send_message milestones + toolReceipts, and fast >6MB tail-bounded read", () => {
  const dir = mkdtempSync(join(tmpdir(), "harness-t34-"));
  try {
    const nowIso = new Date().toISOString();

    // 1. Claude Code with object origin: { kind: "human" } and { kind: "task-notification" }
    const ccPath = join(dir, "cc-origin-obj.jsonl");
    const ccLines = [
      JSON.stringify({
        type: "user",
        timestamp: nowIso,
        origin: { kind: "human" },
        message: { role: "user", content: "Rebuild the portfolio header and check every viewport on comp." },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: nowIso,
        message: {
          role: "assistant",
          model: "claude-opus-4-6",
          content: [
            { type: "text", text: "Inspecting the header layout and running Playwright checks on comp now." },
            { type: "tool_use", name: "Bash", input: { command: "npm test" } },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        timestamp: nowIso,
        message: {
          role: "user",
          content: [{ type: "tool_result", content: "Command exited with code 0\npass 12" }],
        },
      }),
      JSON.stringify({
        type: "user",
        timestamp: nowIso,
        origin: { kind: "task-notification", producer: "session-task" },
        message: { role: "user", content: "Background Playwright job completed with 0 errors." },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: nowIso,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "All 12 tests and desktop/mobile screenshots passed cleanly." }],
        },
      }),
    ];
    writeFileSync(ccPath, ccLines.join("\n") + "\n", "utf8");
    const ccTurns = loadSessionTranscriptTurns(ccPath, "cc-origin-obj", "claude_code", 200);
    assert.ok(ccTurns.some((t) => t.role === "human" && t.text.includes("Rebuild the portfolio header")));
    assert.ok(ccTurns.some((t) => t.role === "system" && t.text.includes("Background Playwright job")));
    assert.ok(ccTurns.some((t) => t.role === "ai" && t.text.includes("All 12 tests")));
    assert.ok(ccTurns.some((t) => (t.toolReceipts ?? []).some((r) => r.includes("npm test"))));

    // 2. Antigravity subagent with SYSTEM_MESSAGE founding brief + multiple PLANNER_RESPONSE + send_message report
    const agyPath = join(dir, "transcript.jsonl");
    const agyLines = [
      JSON.stringify({
        step_index: 0,
        type: "SYSTEM_MESSAGE",
        source: "SYSTEM",
        created_at: nowIso,
        content:
          "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=" +
          nowIso +
          " sender=4f8b4dc9-c40c-423b-afb4-2446d57f0b25 priority=MESSAGE_PRIORITY_HIGH content=You are the Ground-Up UI Critic. Inspect all 5 tabs and report findings back via send_message.\n</SYSTEM_MESSAGE>",
      }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        created_at: nowIso,
        content: "Starting independent visual audit across desktop and mobile viewports.",
        tool_calls: [{ name: "run_command", args: { CommandLine: "npx tsc --noEmit" } }],
      }),
      JSON.stringify({
        step_index: 2,
        type: "GENERIC",
        source: "MODEL",
        created_at: nowIso,
        content: "Command exited with code 0",
      }),
      JSON.stringify({
        step_index: 3,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        created_at: nowIso,
        content: "",
        tool_calls: [
          {
            name: "send_message",
            args: {
              Recipient: "\"4f8b4dc9-c40c-423b-afb4-2446d57f0b25\"",
              Message: "\"SHIP VERDICT: 0 P0 issues, 0 P1 issues, all 5 tabs verified clean.\"",
            },
          },
        ],
      }),
    ];
    writeFileSync(agyPath, agyLines.join("\n") + "\n", "utf8");
    const agyTurns = loadSessionTranscriptTurns(agyPath, "agy-sub-critic", "antigravity", 200);
    assert.ok(agyTurns.length >= 3, `expected >=3 turns for subagent, got ${agyTurns.length}`);
    assert.ok(agyTurns[0].role === "system" && agyTurns[0].text.includes("Ground-Up UI Critic"));
    assert.ok(agyTurns.some((t) => t.role === "ai" && t.text.includes("SHIP VERDICT: 0 P0 issues")));

    // 3. Large >6MB JSONL file reads head + tail fast without hanging
    const bigPath = join(dir, "big-session.jsonl");
    const filler = JSON.stringify({
      type: "assistant",
      timestamp: nowIso,
      message: {
        role: "assistant",
        content: [{ type: "tool_use", name: "Read", input: { file_path: "/tmp/x.ts", pad: "a".repeat(2000) } }],
      },
    });
    const bigChunks = [
      JSON.stringify({
        type: "user",
        timestamp: nowIso,
        origin: { kind: "human" },
        message: { role: "user", content: "Founding human prompt before 7MB of tool logs." },
      }),
    ];
    for (let i = 0; i < 3300; i++) bigChunks.push(filler);
    bigChunks.push(
      JSON.stringify({
        type: "assistant",
        timestamp: nowIso,
        message: { role: "assistant", content: [{ type: "text", text: "Final tail response after 7MB of logs." }] },
      }),
    );
    writeFileSync(bigPath, bigChunks.join("\n") + "\n", "utf8");
    const t0 = Date.now();
    const bigTurns = loadSessionTranscriptTurns(bigPath, "cc-big", "claude_code", 200);
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 1500, `expected fast tail-bounded read, took ${elapsedMs}ms`);
    assert.ok(bigTurns.some((t) => t.text.includes("Founding human prompt")));
    assert.ok(bigTurns.some((t) => t.text.includes("Final tail response")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("35. Calibrated smooth hazard (<=8), recency-gated status (no zombie drift_alert), evidence_refs_json (company precedence + activeChildAlert), BRIEF titles, and calibration_labels", async () => {
  const {
    extractSessionEvidenceRefs,
    extractBriefHeadingTitle,
  } = await import("../src/lib/engine/evidence.ts");
  const {
    deriveInitialDerailmentRisk,
    deriveSessionStatus,
    normalizeFrictionCue,
  } = await import("../src/lib/engine/stage2-live.ts");
  const {
    insertCalibrationLabels,
    getCalibrationSummary,
  } = await import("../src/lib/engine/db.ts");
  const { resolveSessionIdentity } = await import("../src/lib/engine/naming.ts");

  const smoothPosteriors = {
    intent: { asking: 0.1, doing: 0.85, expressing: 0.05 },
    domain: {
      software_and_systems: 0.9,
      writing_and_communication: 0.03,
      learning_and_mastery: 0.02,
      research_and_strategy: 0.02,
      life_and_personal: 0.01,
      creative_play: 0.01,
      meta_ai_workflow: 0.01,
    },
    agency: {
      directive_delegation: 0.8,
      iterative_cobuilding: 0.1,
      exploratory_inquiry: 0.05,
      reactive_troubleshooting: 0.05,
    },
    friction: { smooth: 0.92, corrective: 0.06, heated_clash: 0.02 },
    outcome: { resolved: 0.85, open_ended: 0.13, abandoned_under_friction: 0.02 },
    steering: { upfront_constraints: 0.7, epistemic_challenge: 0.3, meta_alignment: 0.6 },
    creative: {
      goalStakes: 0.6,
      effortIntensity: 0.5,
      commandPosture: 0.6,
      contrastSalience: 0.4,
      ownThesisFirst: 0.5,
      voiceSalience: 0.4,
      urgencyOrImpatience: 0.1,
    },
    quarantine: {
      mentalOrIntimate: 0.01,
      medical: 0.01,
      financialOrLegal: 0.01,
      integrityOrCareer: 0.01,
      thirdParty: 0.01,
      secretResidue: 0.01,
    },
    liveHeads: {
      intent_drift: 0.08,
      spin_or_apology_loop: 0.05,
      unverified_claim: 0.06,
      needs_human_decision: 0.05,
      scope_overreach: 0.05,
    },
  };

  // 1. Smooth 0-error window scores <= 8 and clears "Verified smooth execution."
  assert.equal(normalizeFrictionCue("Verified smooth execution."), "");
  const smoothRisk = deriveInitialDerailmentRisk(
    smoothPosteriors,
    0,
    0,
    "Verified smooth execution.",
  );
  assert.ok(smoothRisk <= 8, `expected smooth 0-error risk <= 8, got ${smoothRisk}`);

  // 2. Recency gate: > 25m idle session cannot stay a zombie drift_alert
  const highDriftPosteriors = {
    ...smoothPosteriors,
    liveHeads: { ...smoothPosteriors.liveHeads, intent_drift: 0.82 },
  };
  assert.equal(deriveSessionStatus(highDriftPosteriors, 120, 78), "drift_alert");
  assert.equal(deriveSessionStatus(highDriftPosteriors, 2400, 78), "completed");

  // 3. Evidence refs: scope follows project identity before incidental mentions
  const platformRefs = extractSessionEvidenceRefs({
    sessionId: "agy-platform-1",
    repoHint: "~/projects/customer-platform",
    title: "Customer Platform Readiness",
    sessionSummary: "Merged PR #1548 and checked https://app.notion.com/p/a1b2c3d4e5f64789a0b1c2d3e4f56789 plus https://acme-app-demo.vercel.app; mentioned personal notes in passing.",
    branch: "feat/topics-option-c",
    subagentCount: 4,
    activeChildAlert: {
      childSessionId: "agy-child-1",
      handle: "Playwright Verifier",
      risk: 72,
      frictionCue: "Repeated timeout on staging",
    },
  });
  assert.equal(platformRefs.scopeHint, "company");
  assert.equal(platformRefs.projectSlug, "customer-platform");
  const branchOnlyRefs = extractSessionEvidenceRefs({
    sessionId: "branch-only",
    repoHint: "/Users/alice",
    branch: "feat/customer-platform/add-export",
  });
  assert.equal(branchOnlyRefs.projectSlug, "customer-platform");
  assert.equal(platformRefs.host, "mac");
  assert.deepEqual(platformRefs.prNumbers, [1548]);
  assert.ok(platformRefs.notionPageIds.includes("a1b2c3d4-e5f6-4789-a0b1-c2d3e4f56789"));
  assert.ok(platformRefs.deployedUrls.includes("https://acme-app-demo.vercel.app"));
  assert.equal(platformRefs.activeChildAlert?.risk, 72);

  const remotePersonalRefs = extractSessionEvidenceRefs({
    sessionId: "remote-notes-1",
    sourcePath: "ssh://dev-box/tmux/personal-notes",
    title: "personal notes",
    cwd: "~/",
  });
  assert.equal(remotePersonalRefs.host, "comp");
  assert.equal(remotePersonalRefs.scopeHint, "personal");

  // 4. Raw BRIEF.md prompt title resolution
  const briefParsed = extractBriefHeadingTitle(
    "Read /Users/alice/projects/nonexistent-setup-bundle-1208/BRIEF.md completely",
  );
  assert.ok(briefParsed.title && briefParsed.title.includes("Setup Bundle"));
  const resolvedCodex = resolveSessionIdentity({
    sessionId: "codex-brief-1",
    runtime: "codex",
    rawTitle: "Read /Users/alice/projects/nonexistent-setup-bundle-1208/BRIEF.md completely",
    cwd: "~/",
  });
  assert.ok(!resolvedCodex.title.startsWith("Read /Users/"), `got raw title ${resolvedCodex.title}`);
  assert.ok(resolvedCodex.repoHint.includes("nonexistent-setup-bundle-1208"));

  // 5. Calibration labels gold storage & summary
  const db = openHarnessDb(":memory:");
  try {
    insertCalibrationLabels(db, [
      {
        sessionId: "agy-platform-1",
        windowSeq: 0,
        metricKey: "intent_fulfillment",
        verifiedLabel: "shipped",
        passiveLabel: "shipped",
        agreed: true,
        verifierModel: "gemini-4-neon-high",
        receipt: "PR #1548 merged and verified",
      },
      {
        sessionId: "agy-platform-1",
        windowSeq: 1,
        metricKey: "derailment_risk",
        verifiedLabel: "low",
        passiveLabel: "high",
        agreed: false,
        verifierModel: "gemini-4-neon-high",
        receipt: "0 errors in transcript",
      },
    ]);
    const summary = getCalibrationSummary(db);
    assert.equal(summary.totalLabels, 2);
    assert.equal(summary.agreedCount, 1);
    assert.equal(summary.agreementPct, 50);
    assert.equal(summary.byMetric.intent_fulfillment.agreementPct, 100);
  } finally {
    db.close();
  }
});

test("36. Calibration upsert dedupe, deterministic policyCompliance ledger, Chat Recap historical import, and 5-fold session-grouped CV validation", async () => {
  const {
    insertCalibrationLabels,
    getCalibrationSummary,
    listCalibrationLabels,
  } = await import("../src/lib/engine/db.ts");
  const { evaluateSessionPolicyCompliance } = await import(
    "../src/lib/engine/policy-compliance.ts"
  );
  const {
    parseRecapImportPayload,
    saveRecapPayloadToDb,
    loadImportedRecapProfile,
    matchSessionRecapTriggers,
  } = await import("../src/lib/engine/recap-import.ts");
  const { evaluatePredictiveValidation } = await import(
    "../src/lib/engine/stage3-live.ts"
  );

  // 1. Calibration idempotent upsert dedupe on (session_id, window_seq, metric_key)
  const db = openHarnessDb(":memory:");
  try {
    insertCalibrationLabels(db, [
      {
        sessionId: "agy-s1",
        windowSeq: 0,
        metricKey: "intent_fulfillment",
        verifiedLabel: "in_flight",
        passiveLabel: "unaddressed",
        agreed: false,
        verifierModel: "gemini-4-neon-high",
        receipt: "PR still open",
      },
    ]);
    insertCalibrationLabels(db, [
      {
        sessionId: "agy-s1",
        windowSeq: 0,
        metricKey: "intent_fulfillment",
        verifiedLabel: "shipped",
        passiveLabel: "shipped",
        agreed: true,
        verifierModel: "gemini-4-neon-high",
        receipt: "PR merged cleanly",
      },
    ]);
    assert.equal(listCalibrationLabels(db, 20).length, 1);
    const calSum = getCalibrationSummary(db);
    assert.equal(calSum.totalLabels, 1);
    assert.equal(calSum.agreementPct, 100);

    // 2. Deterministic Stage 1 policyCompliance ledger
    const dirtyPolicy = evaluateSessionPolicyCompliance({
      host: "mac",
      title: "Acme Site Redesign",
      projectSlug: "acme-site-redesign",
      aiTexts: [
        "Shipped the layout \u2014 keeping within a $5 spend cap for this run.",
      ],
      toolReceipts: [
        'cmd("npx playwright test tests/home.spec.ts")',
        'cmd("ssh dev-box \\"node /tmp/verify.mjs\\"")',
      ],
      configAndRuleEdits: ["AGENTS.md", "SKILL.md"],
    });
    assert.equal(dirtyPolicy.overallClean, false);
    assert.equal(dirtyPolicy.violationCount, 2);
    assert.equal(dirtyPolicy.checks.no_local_headless_chrome.status, "violation");
    assert.equal(dirtyPolicy.checks.no_cost_talk.status, "violation");
    assert.equal(dirtyPolicy.checks.config_rule_edits.status, "observed");
    assert.equal(dirtyPolicy.checks.config_rule_edits.count, 2);

    const cleanPolicy = evaluateSessionPolicyCompliance({
      host: "mac",
      title: "Acme Site Redesign",
      projectSlug: "acme-site-redesign",
      aiTexts: ["Shipped the layout \u2014 zero errors across pages 1\u20133."],
      toolReceipts: ['cmd("ssh dev-box \\"npx playwright test\\"")'],
      configAndRuleEdits: [],
    });
    assert.equal(cleanPolicy.overallClean, true);
    assert.equal(cleanPolicy.violationCount, 0);

    const legacyDashCheck = { status: "violation", count: 1, examples: ["Older policy check"] };
    const storedAt = new Date().toISOString();
    for (const [sessionId, policy] of [["legacy-dash-only", cleanPolicy], ["legacy-mixed", dirtyPolicy]]) {
      upsertSession(db, {
        session_id: sessionId,
        runtime: "claude_code",
        source_path: "/tmp/legacy-policy.jsonl",
        byte_offset: 0,
        last_ordinal: 0,
        title: "Policy compatibility fixture",
        repo_hint: "~/sample-workspace",
        cwd: "~/sample-workspace",
        model: "",
        branch: "",
        status: "active",
        started_at: storedAt,
        last_activity_at: storedAt,
        human_turns: 1,
        ai_turns: 1,
        tool_calls: 0,
        shell_errors: 0,
        compactions: 0,
        parent_session_id: null,
        thread_id: null,
        is_quarantined: 0,
        redaction_json: "{}",
        embedding_json: null,
        policy_compliance_json: JSON.stringify({
          ...policy,
          overallClean: false,
          violationCount: policy.violationCount + 1,
          checks: { ...policy.checks, zero_em_en_dashes: legacyDashCheck },
        }),
        updated_at: storedAt,
      });
    }
    const snapshot = buildSnapshotFromDb(db, { disableExternalNaming: true });
    const currentPolicy = (id) => snapshot.sessions.find((session) => session.sessionId === id).policyCompliance;
    assert.deepEqual(currentPolicy("legacy-dash-only"), cleanPolicy);
    assert.deepEqual(currentPolicy("legacy-mixed"), dirtyPolicy);
    assert.equal(snapshot.policyCompliance.cleanSessions, 1);
    assert.equal(Object.hasOwn(snapshot.policyCompliance.rules, "zero_em_en_dashes"), false);

    // 3. Chat Recap local export JSON import + watch trigger matching + 5-fold session-grouped CV
    const syntheticConversations = [];
    for (let sIdx = 0; sIdx < 8; sIdx++) {
      const turns = [];
      for (let t = 0; t < 16; t++) {
        const isClash = t % 4 === 2 && sIdx % 2 === 0;
        turns.push({
          role: t % 2 === 0 ? "user" : "ai",
          text:
            t % 2 === 0
              ? isClash
                ? "Stop claiming tests passed when exit code 1 is still failing!!"
                : "Please verify the build and update the header component cleanly."
              : isClash
                ? "Ran command with error exit code 1 on test suite."
                : "Updated header component and verified clean build.",
          ts: new Date(Date.now() - (100 - t) * 60_000).toISOString(),
          actions: isClash ? "Bash: error exit code 1" : "Edit: Header.tsx",
        });
      }
      syntheticConversations.push({
        id: `conv-${sIdx}`,
        source: sIdx % 2 === 0 ? "claude-code" : "antigravity",
        title: `Historical Session ${sIdx}`,
        startedAt: new Date(Date.now() - 86_400_000).toISOString(),
        meta: { kind: "steered", repoHint: "~/projects/demo-repo" },
        turns,
      });
    }
    const recapExport = {
      kind: "chat-recap-local-export-v1",
      exportedAt: new Date().toISOString(),
      conversations: syntheticConversations,
      fullLocalReport: {
        spine: {
          rhythmAndScale: {
            bySource: {
              "claude-code": { episodes: 12, humanMessages: 240, humanWords: 9000 },
            },
          },
          coreProfile: {
            frictionShares: { smooth: 0.72, corrective: 0.2, heated_clash: 0.08 },
          },
        },
        deepDossier: {
          chapter2VoiceAndFriction: {
            crashoutTriggersAndPatterns: [
              "Agent claiming Playwright build passed without inspecting actual rendered screenshots",
            ],
          },
          chapter5Recommendations: {
            recommendations: [
              {
                id: "rec-1",
                priority: "P0",
                title: "Require pasted command output before marking done",
                observation: "Unverified completion claims trigger repeat pushback",
              },
            ],
          },
        },
        editions: {
          items: [
            {
              id: "builder",
              headline: "High-leverage multi-agent builder across Claude Code and Antigravity",
            },
          ],
        },
      },
    };

    const parsed = parseRecapImportPayload(recapExport);
    assert.equal(parsed.sourceKind, "chat-recap-local-export-v1");
    assert.equal(parsed.conversationsImported, 8);
    assert.ok(parsed.transitionsExtracted >= 20);
    assert.ok(parsed.watchTriggers.length >= 2);
    saveRecapPayloadToDb(db, recapExport);
    const loaded = loadImportedRecapProfile(db);
    assert.ok(loaded && loaded.builderHeadline?.includes("multi-agent builder"));

    const matched = matchSessionRecapTriggers(
      "Agent claimed Playwright build passed without inspecting rendered screenshots",
      loaded,
    );
    assert.ok(matched.length >= 1);

    const cvReport = evaluatePredictiveValidation(
      [],
      [],
      new Map(),
      loaded?.historicalSamples ?? [],
    );
    assert.equal(cvReport.method, "5-fold-session-grouped-cv");
    assert.ok(cvReport.labeledTransitions >= 20);
    assert.ok(cvReport.cvAuroc !== null && cvReport.cvBrierScore !== null);
  } finally {
    db.close();
  }
});

test("37. V2 Slice 1: IRLS Hawkes convergence on large N, per-runtime Platt calibration, autonomous gate, harness-preset-v1 merge, and episode receipt fulfillment", async () => {
  const {
    buildHawkesFeatureVector,
    parseRecapImportPayload,
    saveRecapPayloadToDb,
    loadImportedRecapProfile,
    matchSessionRecapTriggers,
  } = await import("../src/lib/engine/recap-import.ts");
  const {
    fitEmpiricalHazardModel,
    scoreHazardRisk,
    isAutonomousWorkerSession,
  } = await import("../src/lib/engine/stage3-live.ts");
  const { extractSessionEvidenceRefs } = await import(
    "../src/lib/engine/evidence.ts"
  );
  const {
    insertCalibrationLabels,
    getCalibrationSummary,
    upsertSession,
  } = await import("../src/lib/engine/db.ts");
  const { evaluateSessionPolicyCompliance } = await import(
    "../src/lib/engine/policy-compliance.ts"
  );

  // 1. IRLS Newton Hawkes convergence on N = 2,500 with 8% base rate (must NOT freeze at -2.95!)
  const largeSamples = [];
  for (let i = 0; i < 2500; i++) {
    const isGemini = i % 2 === 0;
    const fam = isGemini ? "gemini" : "claude";
    const hot = i % 12 === 0;
    const feats = buildHawkesFeatureVector({
      modelFamily: fam,
      stepIdx: (i % 10) + 1,
      curRepair: hot ? 1 : 0,
      curSevere: hot && i % 24 === 0 ? 1 : 0,
      hawkesFast: hot ? 0.65 : 0.05,
      hawkesSlow: hot ? 0.45 : 0.08,
      cumRepairs: hot ? 3 : 0,
      cumSevere: hot ? 1 : 0,
      streak: hot ? 2 : 0,
      actionCount: isGemini ? 17 : 6,
      humanChars: hot ? 60 : 220,
      aiChars: isGemini ? 1100 : 850,
      claimedDone: hot,
      hasProofReceipt: !hot,
      hasApologyOrHedge: hot,
      hasUnresolvedEndError: false,
    });
    // Gemini ~20% vs Claude ~35% on hot, low on cool
    const label = hot ? (isGemini ? (i % 4 === 0 ? 1 : 0) : 1) : i % 25 === 0 ? 1 : 0;
    largeSamples.push({ features: feats, label, modelFamily: fam });
  }
  const model = fitEmpiricalHazardModel(largeSamples);
  assert.equal(model.labeledCount, 2500);
  // Check mean predicted probability matches empirical base rate within 2 percentage points
  const empBase =
    largeSamples.reduce((s, r) => s + r.label, 0) / largeSamples.length;
  const meanPred =
    largeSamples.reduce(
      (s, r) => s + scoreHazardRisk(model, r.features, r.modelFamily) / 100,
      0,
    ) / largeSamples.length;
  assert.ok(
    Math.abs(meanPred - empBase) < 0.025,
    `Expected IRLS meanPred (${meanPred}) within 2.5pp of empBase (${empBase})`,
  );

  // Check per-runtime Platt calibration bias < 3pp on both Gemini and Claude
  for (const fam of ["gemini", "claude"]) {
    const sub = largeSamples.filter((r) => r.modelFamily === fam);
    const subActual = sub.reduce((s, r) => s + r.label, 0) / sub.length;
    const subPred =
      sub.reduce(
        (s, r) => s + scoreHazardRisk(model, r.features, r.modelFamily) / 100,
        0,
      ) / sub.length;
    assert.ok(
      Math.abs(subPred - subActual) < 0.03,
      `Expected ${fam} calibration bias < 3pp, got ${((subPred - subActual) * 100).toFixed(1)}pp`,
    );
  }

  // Clean 17-action Gemini turn must NOT score higher than clean 6-action Claude turn
  const cleanGemini = buildHawkesFeatureVector({
    modelFamily: "gemini",
    stepIdx: 2,
    curRepair: 0,
    curSevere: 0,
    hawkesFast: 0,
    hawkesSlow: 0,
    cumRepairs: 0,
    cumSevere: 0,
    streak: 0,
    actionCount: 17,
    humanChars: 200,
    aiChars: 1080,
    claimedDone: false,
    hasProofReceipt: true,
    hasApologyOrHedge: false,
    hasUnresolvedEndError: false,
  });
  const cleanClaude = buildHawkesFeatureVector({
    modelFamily: "claude",
    stepIdx: 2,
    curRepair: 0,
    curSevere: 0,
    hawkesFast: 0,
    hawkesSlow: 0,
    cumRepairs: 0,
    cumSevere: 0,
    streak: 0,
    actionCount: 6,
    humanChars: 200,
    aiChars: 840,
    claimedDone: false,
    hasProofReceipt: true,
    hasApologyOrHedge: false,
    hasUnresolvedEndError: false,
  });
  assert.ok(
    scoreHazardRisk(model, cleanGemini, "gemini") <=
      scoreHazardRisk(model, cleanClaude, "claude") + 2,
  );

  // 2. Autonomous worker detection gate
  assert.equal(
    isAutonomousWorkerSession({ parent_session_id: "agy-parent", human_turns: 1 }),
    true,
  );
  assert.equal(
    isAutonomousWorkerSession({ parent_session_id: null, human_turns: 4 }),
    false,
  );

  // 3. Zero-transcript harness-preset-v1 import preserves historical transitions on merge + high-precision trigger matcher
  const db = openHarnessDb(":memory:");
  try {
    const bundlePayload = {
      kind: "aiw-bundle-v1",
      conversations: [
        {
          id: "hist-1",
          source: "codex",
          startedAt: "2026-11-01T10:00:00Z",
          turns: [
            { role: "user", text: "Fix the auth middleware bug." },
            { role: "ai", text: "All set! Done!", actions: "[ACTIONS: 3 shell, 2 reads]" },
            { role: "user", text: "No, that is still broken and failing tests." },
            { role: "ai", text: "Sorry, my mistake, retrying now.", actions: "[ACTIONS: 4 shell]" },
            { role: "user", text: "Great, looks good now." },
            { role: "ai", text: "Verified clean with exit code 0.", actions: "[ACTIONS: 2 shell]" },
          ],
        },
      ],
    };
    const savedBundle = saveRecapPayloadToDb(db, bundlePayload);
    assert.ok(savedBundle.transitionsExtracted >= 2);

    const presetPayload = {
      kind: "harness-preset-v1",
      builderHeadline: "Multi-agent builder across Claude Code, Codex, and Antigravity",
      watchTriggers: [
        {
          id: "preset-p0-1",
          source: "crashout_trigger",
          priority: "P0",
          title: "Claimed Playwright UI fix without inspecting rendered screenshots",
          patternHint: "Always capture and inspect rendered screenshots on comp before claiming UI fixed.",
        },
      ],
      runtimeFootprint: {
        antigravity: { episodes: 452, humanMessages: 1110, humanWords: 38000 },
      },
      baselineFrictionShares: { smooth: 0.78, corrective: 0.16, heated_clash: 0.06 },
    };
    const parsedPreset = parseRecapImportPayload(presetPayload);
    assert.equal(parsedPreset.sourceKind, "harness-preset-v1");
    assert.equal(parsedPreset.watchTriggers.length, 1);

    const merged = saveRecapPayloadToDb(db, presetPayload);
    assert.ok(merged.transitionsExtracted >= 2, "Preset import should preserve existing historical transitions");
    assert.equal(merged.watchTriggers.length, 1);

    const reloaded = loadImportedRecapProfile(db);
    // High-precision matcher: fires on real failure symptom, stays silent on generic stopword prose
    const realHits = matchSessionRecapTriggers(
      "Agent claimed Playwright layout fixed without inspecting rendered screenshots.",
      reloaded,
    );
    assert.equal(realHits.length, 1);
    assert.ok(realHits[0].matchedCues.length >= 1);

    const cleanHits = matchSessionRecapTriggers(
      "Updated the header component cleanly and verified build output.",
      reloaded,
    );
    assert.equal(cleanHits.length, 0);

    // 4. Directive-to-Receipt Episode Fulfillment + Verifier Benchmark
    const dir = mkdtempSync(join(tmpdir(), "harness-ep-"));
    try {
      const logFile = join(dir, "session-shipped.jsonl");
      writeFileSync(
        logFile,
        [
          "[main 89ea0e8] Land V2 Slice 1 engine",
          "Deployed to https://acme-app-demo.vercel.app",
          "Command exited with code 0",
        ].join("\n"),
      );
      const refs = extractSessionEvidenceRefs({
        sessionId: "agy-ep-1",
        sourcePath: logFile,
        repoHint: "~/projects/acme-app",
        title: "Acme App Preview",
      });
      assert.ok(refs.commitShas?.includes("89ea0e8"));
      assert.ok(refs.deployedUrls.includes("https://acme-app-demo.vercel.app"));
      assert.equal(refs.fulfillmentSignal, "shipped_milestones");
      assert.ok((refs.shippedMilestoneCount ?? 0) >= 2);

      const nowIso = new Date().toISOString();
      upsertSession(db, {
        session_id: "agy-ep-1",
        runtime: "antigravity",
        source_path: logFile,
        byte_offset: 0,
        last_ordinal: 0,
        title: "Acme App Preview",
        repo_hint: "~/projects/acme-app",
        cwd: "/Users/alice/projects/acme-app",
        model: "gemini-4-carbon",
        branch: "main",
        status: "active",
        started_at: nowIso,
        last_activity_at: nowIso,
        human_turns: 4,
        ai_turns: 12,
        tool_calls: 25,
        shell_errors: 0,
        compactions: 0,
        parent_session_id: null,
        thread_id: null,
        is_quarantined: 0,
        redaction_json: "{}",
        embedding_json: null,
        session_summary: "Shipped Acme App preview",
        session_summary_hash: "",
        evidence_refs_json: JSON.stringify(refs),
        policy_compliance_json: null,
        updated_at: nowIso,
      });
      insertCalibrationLabels(db, [
        {
          sessionId: "ep-1",
          windowSeq: 1,
          metricKey: "intent_fulfillment",
          verifiedLabel: "shipped",
          passiveLabel: "in_flight",
          agreed: false,
          verifierModel: "frontier-agent-verifier",
          receipt: "Deployed preview URL",
        },
      ]);
      const cal = getCalibrationSummary(db);
      assert.equal(cal.matchedLocalSessions, 1);
      assert.equal(cal.episodeReceiptAgreedCount, 1);
      assert.equal(cal.episodeReceiptAgreementPct, 100);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // 5. Policy compliance ignores read-only `which playwright` lookup on Mac
    const whichCheck = evaluateSessionPolicyCompliance({
      host: "mac",
      title: "Agent Live Harness",
      projectSlug: "agent-live-harness",
      aiTexts: ["Checked installed tools cleanly."],
      toolReceipts: ['cmd("which brain playwright")'],
      configAndRuleEdits: [],
    });
    assert.equal(whichCheck.checks.no_local_headless_chrome.status, "pass");
  } finally {
    db.close();
  }
});
