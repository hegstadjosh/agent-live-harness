import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { createServer } from "node:net";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
registerHooks({
  resolve(specifier, context, nextResolve) {
    const base = specifier.startsWith("@/") ? join(root, "src", specifier.slice(2))
      : specifier.startsWith(".") && context.parentURL?.startsWith("file:")
        ? resolve(dirname(fileURLToPath(context.parentURL)), specifier)
        : null;
    const candidate = base && `${base}.ts`;
    return nextResolve(candidate && existsSync(candidate) ? pathToFileURL(candidate).href : specifier, context);
  },
});

const { getSetupProfile, openHarnessDb, upsertSession } = await import("../src/lib/engine/db.ts");
const { parseRecapImportPayload, saveRecapPayloadToDb } = await import("../src/lib/engine/recap-import.ts");
const { harvestLocalSetup } = await import("../src/lib/engine/setup-harvest.ts");
const { evaluateSessionPolicyCompliance } = await import("../src/lib/engine/policy-compliance.ts");
const { buildSnapshotFromDb } = await import("../src/lib/engine/store.ts");
const setupRoute = await import("../app/api/v1/setup/route.ts");

async function freePort() {
  const server = createServer();
  await new Promise((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", done);
  });
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}

test("38. Canonical Recap presets, isolated local harvest, dynamic policy, and setup API persistence", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "harness-setup-")));
  const dbPath = join(dir, "setup.sqlite");
  const mirrorPath = join(dir, "harness-profile.json");
  const oldDbPath = process.env.HARNESS_DB_PATH;
  const oldHome = process.env.HOME;
  const homeDir = join(dir, "home");
  const cwd = join(homeDir, "workspaces", "integration-toolkit-prod");
  const ruleFile = join(cwd, "CLAUDE.md");
  process.env.HARNESS_DB_PATH = dbPath;
  process.env.HOME = homeDir;
  mkdirSync(cwd, { recursive: true });
  const db = openHarnessDb(dbPath);
  try {
    const currentPreset = {
      schema: "agent-live-harness-preset-v1",
      catalogId: "studio-export",
      archetype: "The Systems Builder",
      crashoutTriggers: ["Repeated unrelated refactors"],
      recommendations: [{ id: "repro", title: "Record a reproduction", actionableChange: "Save the failing request" }],
      activeSkills: ["debugging", { artifact: "test-plans", kind: "skill", mentions: 3 }],
    };
    const current = parseRecapImportPayload(currentPreset);
    assert.equal(current.sourceKind, "harness-preset-v1");
    assert.equal(current.builderHeadline, "The Systems Builder");
    assert.deepEqual(current.watchTriggers.map(({ title, priority, patternHint }) => [title, priority, patternHint]), [
      ["Repeated unrelated refactors", "P0", "Repeated unrelated refactors"],
      ["Record a reproduction", "P1", "Save the failing request"],
    ]);
    assert.equal(current.activeSkills[0].artifact, "debugging");
    assert.deepEqual(current.activeSkills[1], { artifact: "test-plans", kind: "skill", mentions: 3 });

    const history = saveRecapPayloadToDb(db, {
      kind: "aiw-bundle-v1",
      conversations: [{
        id: "historical-codex",
        source: "codex",
        turns: [
          { role: "human", text: "Run the integration tests." },
          { role: "assistant", text: "The tests passed." },
          { role: "human", text: "No, that is the wrong test suite." },
          { role: "assistant", text: "The integration suite passed." },
        ],
      }],
      report: { runtimeFootprint: { codex: { episodes: 5, humanMessages: 20, humanWords: 200 } } },
    });
    assert.equal(history.transitionsExtracted, 1);
    const curatedPreset = {
      schema: currentPreset.schema,
      archetype: { id: "debugger", title: "The Careful Debugger", tagline: "One fix at a time" },
      crashoutTriggers: [{ label: "Unrelated refactors", evidence: "Added a second migration", count: 7 }],
      confirmedProjects: [{
        id: "toolkit", name: "Integration Toolkit", aliases: ["integration-toolkit-prod"],
        category: "infrastructure", episodesCount: 6, confirmed: true,
      }, {
        id: "future", name: "Future Workspace", confirmed: false,
      }],
      confirmedGuardrails: [{
        id: "migrations", label: "One migration at a time", trigger: "second migration",
        action: "Review the existing migration first", sourceFile: "/sample/AGENTS.md", enabled: false,
      }],
      curationMode: "user_confirmed",
      runtimeFootprint: { codex: { episodes: 0 } },
    };
    const curated = saveRecapPayloadToDb(db, curatedPreset);
    assert.equal(curated.builderHeadline, "The Careful Debugger");
    assert.equal(curated.watchTriggers[0].priority, "P0");
    assert.equal(curated.watchTriggers[0].count, 7);
    assert.equal(curated.watchTriggers[0].patternHint, "Added a second migration");
    assert.deepEqual(curated.historicalSamples, history.historicalSamples);
    assert.deepEqual(curated.runtimeFootprint, history.runtimeFootprint);
    assert.equal(curated.confirmedProjects[0].confirmed, true);
    assert.equal(curated.confirmedProjects[1].confirmed, false);
    assert.equal(curated.confirmedGuardrails[0].enabled, false);
    assert.equal(curated.curationMode, "user_confirmed");

    const blank = harvestLocalSetup({ db, cwd, homeDir });
    assert.deepEqual(blank.guardrails.map(({ id }) => id), ["config_rule_edits"]);
    assert.deepEqual(blank.discoveredHosts, [hostname().replace(/\.local$/i, "") || "local-host"]);

    writeFileSync(ruleFile, "- Never use mock timers in integration tests\n- Zero em dashes\n");
    const transcript = join(dir, "session.jsonl");
    const startedAt = new Date().toISOString();
    writeFileSync(transcript, [
      { type: "user", uuid: "u1", sessionId: "rule-session", cwd, timestamp: startedAt,
        message: { role: "user", content: "Run integration tests." } },
      { type: "assistant", uuid: "a1", sessionId: "rule-session", cwd, timestamp: startedAt,
        message: { role: "assistant", content: [{ type: "text", text: "I used mock timers." }] } },
    ].map((turn) => JSON.stringify(turn)).join("\n") + "\n");
    const row = {
      session_id: "claude-rule-session", runtime: "claude_code", source_path: transcript,
      byte_offset: 0, last_ordinal: 0, title: "Integration checks", repo_hint: cwd, cwd,
      model: "claude", branch: "", status: "active", started_at: startedAt, last_activity_at: startedAt,
      human_turns: 1, ai_turns: 1, tool_calls: 0, shell_errors: 0, compactions: 0,
      parent_session_id: null, thread_id: null, is_quarantined: 0, redaction_json: "{}", embedding_json: null,
    };
    upsertSession(db, row);
    upsertSession(db, {
      ...row, session_id: "remote-codex", source_path: "ssh://lab-node/sessions/remote.jsonl",
      runtime: "codex", repo_hint: "/workspaces/integration-toolkit-v2", cwd: "/workspaces/integration-toolkit-v2",
    });
    const harvested = harvestLocalSetup({ db, cwd, homeDir });
    assert.deepEqual(harvested.ruleFilesScanned, [ruleFile]);
    assert.ok(harvested.discoveredHosts.includes("lab-node"));
    assert.equal(harvested.runtimes.find(({ runtime }) => runtime === "codex").sessionCount, 1);
    assert.deepEqual(harvested.projects.map(({ id, sessionCount, enabled }) => [id, sessionCount, enabled]), [
      ["integration-toolkit", 2, true],
    ]);

    const mocks = harvested.guardrails.find((rule) => rule.kind === "phrase_watch");
    const dash = harvested.guardrails.find((rule) => rule.kind === "regex_prose");
    assert.equal(mocks.sourceFile, ruleFile);
    assert.deepEqual(mocks.keywords, ["mock timers"]);
    const policyInput = {
      host: "mac",
      aiTexts: ["I used mock timers `for timing`.", "It's fine \u2014 really.", "`\u2014`", "mock timersheet", "A $5 spend cap"],
      toolReceipts: ['cmd("npx playwright test")', "edit(.cursorrules)", "read(AGENTS.md)"],
      configAndRuleEdits: ["CLAUDE.md", "README.md"],
    };
    const policy = evaluateSessionPolicyCompliance({ ...policyInput, activeGuardrails: harvested.guardrails });
    assert.equal(policy.violationCount, 2);
    assert.equal(policy.checks[mocks.id].count, 1);
    assert.equal(policy.checks[dash.id].count, 1);
    assert.equal(policy.checks.config_rule_edits.count, 2);
    assert.equal(policy.checks.config_rule_edits.status, "observed");
    assert.equal(Object.hasOwn(policy.checks, "no_local_headless_chrome"), false);
    assert.equal(Object.hasOwn(policy.checks, "no_cost_talk"), false);

    const commandRules = [
      { ...dash, id: "browser", kind: "regex_cmd", pattern: "\\bplaywright\\b" },
      { ...mocks, id: "malformed", kind: "regex_prose", pattern: "[" },
    ];
    const commandPolicy = evaluateSessionPolicyCompliance({
      ...policyInput, activeGuardrails: commandRules,
      toolReceipts: [
        'cmd("rg playwright")',
        'cmd("/bin/bash -lc \'which playwright\'")',
        'cmd("ssh lab-node \'npx playwright test && pwd\'")',
        'cmd("rg playwright && npx playwright test")',
        "edit(playwright.config.ts)",
      ],
    });
    assert.equal(commandPolicy.checks.browser.count, 1);
    assert.equal(commandPolicy.checks.malformed.count, 1);

    const previewWithPreset = harvestLocalSetup({ db, cwd, homeDir, preset: curated });
    assert.equal(previewWithPreset.projects.find(({ id }) => id === "toolkit").sessionCount, 6);
    assert.equal(previewWithPreset.projects.find(({ id }) => id === "future").enabled, false);
    assert.equal(previewWithPreset.guardrails.find(({ id }) => id === "migrations").enabled, false);
    assert.ok(previewWithPreset.guardrails.some(({ label, priority }) => label === "Unrelated refactors" && priority === "P0"));

    const setupUrl = "http://localhost:3040/api/v1/setup";
    const initialGet = await setupRoute.GET(new Request(setupUrl));
    assert.equal(initialGet.status, 200);
    const initial = await initialGet.json();
    assert.equal(initial.profile, null);
    assert.equal(initial.hasCompletedSetup, false);
    assert.ok(initial.harvestPreview.guardrails.some(({ id }) => id === mocks.id));

    const post = (profile) => setupRoute.POST(new Request(setupUrl, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(profile),
    }));
    assert.equal((await post({ schema: "agent-live-harness-setup-v1" })).status, 400);
    const saveResponse = await post({
      ...previewWithPreset,
      guardrails: [
        { ...mocks, enabled: false },
        { ...dash, enabled: false },
        { ...mocks, id: "custom-tool", label: "Timer Watch", sourceKind: "user", enabled: true },
      ],
    });
    assert.equal(saveResponse.status, 200);
    const saved = await saveResponse.json();
    assert.equal(saved.ok, true);
    assert.equal(saved.profile.curationMode, "user_confirmed");
    assert.ok(saved.profile.completedAt);
    assert.deepEqual(getSetupProfile(db), saved.profile);
    assert.deepEqual(JSON.parse(readFileSync(mirrorPath, "utf8")), saved.profile);

    const getResponse = await setupRoute.GET(new Request(`${setupUrl}?harvest=1`));
    const confirmed = await getResponse.json();
    assert.equal(confirmed.hasCompletedSetup, true);
    assert.deepEqual(confirmed.profile, saved.profile);
    assert.equal(confirmed.harvestPreview.guardrails.find(({ id }) => id === mocks.id).enabled, false);

    const snapshot = buildSnapshotFromDb(db, { disableExternalNaming: true });
    assert.equal(snapshot.setupProfile.curationMode, "user_confirmed");
    assert.deepEqual(Object.keys(snapshot.policyCompliance.rules), ["custom-tool"]);
    assert.equal(snapshot.policyCompliance.rules["custom-tool"].violationCount, 1);

    const dryRunDb = join(dir, "missing", "harness.sqlite");
    const output = execFileSync(process.execPath, [
      "--experimental-strip-types", join(root, "scripts", "harness-daemon.mjs"),
      "--setup", "--dry-run", "--db", dryRunDb, "--max-sessions", "2",
    ], { cwd, env: { ...process.env, HOME: homeDir }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    assert.match(output, /Config & Rule File Edits/);
    assert.match(output, /Dry run/);
    assert.equal(existsSync(dirname(dryRunDb)), false);

    const port = await freePort();
    const daemon = spawn(process.execPath, [
      "--experimental-strip-types", join(root, "scripts", "harness-daemon.mjs"),
      "--mock", "--no-briefing", "--db", dbPath, "--port", String(port),
    ], { cwd, env: { ...process.env, HOME: homeDir, CODEX_HOME: join(homeDir, ".codex") } });
    const stopped = new Promise((done) => daemon.once("close", done));
    try {
      await new Promise((done, reject) => {
        const timer = setTimeout(() => reject(new Error("Setup daemon did not start")), 10_000);
        daemon.once("error", (error) => { clearTimeout(timer); reject(error); });
        daemon.once("exit", (code) => { clearTimeout(timer); reject(new Error(`Setup daemon exited with code ${code}`)); });
        daemon.stdout.on("data", (chunk) => {
          if (String(chunk).includes("listening on")) {
            clearTimeout(timer);
            done();
          }
        });
        daemon.stderr.resume();
      });
      const base = `http://127.0.0.1:${port}`;
      const daemonGet = await fetch(`${base}/api/setup`);
      assert.deepEqual((await daemonGet.json()).profile, saved.profile);
      const daemonPost = await fetch(`${base}/api/setup`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...saved.profile, guardrails: [] }),
      });
      assert.equal(daemonPost.status, 200);
      const daemonProfile = (await daemonPost.json()).profile;
      assert.deepEqual(getSetupProfile(db), daemonProfile);
      const nextSnapshot = await (await fetch(`${base}/api/live`)).json();
      assert.deepEqual(nextSnapshot.setupProfile, daemonProfile);
      assert.deepEqual(nextSnapshot.policyCompliance.rules, {});
    } finally {
      daemon.kill("SIGTERM");
      await stopped;
    }
  } finally {
    db.close();
    if (oldDbPath === undefined) delete process.env.HARNESS_DB_PATH;
    else process.env.HARNESS_DB_PATH = oldDbPath;
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    rmSync(dir, { recursive: true, force: true });
  }
});
