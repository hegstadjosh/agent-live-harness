#!/usr/bin/env node
/**
 * Agent Live Harness Daemon:
 * 24h backfill + 2s incremental delta tailer across Claude Code, Codex, and
 * Antigravity, SQLite medallion pipeline (Stage 1 -> Stage 4), atomic
 * .data/pane-pulse.json writer, SSE stream, Prometheus /metrics, and loopback API.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseEnv } from "node:util";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function loadLocalEnvFiles(dirs) {
  for (const name of [".env.local", ".env"]) {
    for (const dir of new Set(dirs.map((dir) => resolve(dir)))) {
      let entries;
      try {
        entries = Object.entries(parseEnv(readFileSync(join(dir, name), "utf8")));
      } catch (error) {
        if (error.code === "ENOENT") continue;
        throw new Error(`Could not load ${name}. Check its permissions and KEY=VALUE syntax.`);
      }
      for (const [key, value] of entries) {
        if (process.env[key] === undefined || process.env[key] === "") process.env[key] = value;
      }
    }
  }
}

loadLocalEnvFiles([process.cwd(), REPO_ROOT]);

// Resolve extensionless TypeScript imports and @/ aliases under Node ESM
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
  getCalibrationSummary,
  getDefaultDbPath,
  getHarnessSettings,
  getLatestBriefing,
  getSessionOffsets,
  getSetupProfile,
  insertCalibrationLabels,
  listCalibrationLabels,
  listWindowObservations,
  openHarnessDb,
  resetObservationsKeepSpend,
  safeParseJson,
  saveHarnessSettings,
  saveSetupProfile,
} = await import("../src/lib/engine/db.ts");
const { probeCompRemoteSessions, upsertCompRemoteSessions } = await import(
  "../src/lib/engine/comp-probe.ts"
);
const { getDemoSnapshot } = await import(
  "../src/lib/engine/demo-snapshot.ts"
);
const { createLiveGateway, createMockGateway, SpendCapError } = await import(
  "../src/lib/engine/gateway.ts"
);
const { collectRecentSessions, loadSessionTranscriptTurns } = await import(
  "../src/lib/engine/ingest.ts"
);
const { renderPrometheusMetrics } = await import(
  "../src/lib/engine/metrics.ts"
);
const {
  scoreSessionsIncremental,
  synthesizeWholeSessionSummaries,
  scrubFloatsInNarrative,
} = await import("../src/lib/engine/stage2-live.ts");
const { runStage3Analysis } = await import(
  "../src/lib/engine/stage3-live.ts"
);
const { runStage4Briefing } = await import(
  "../src/lib/engine/stage4-live.ts"
);
const { buildPanePulse, buildSnapshotFromDb, getSnapshotSetup } = await import(
  "../src/lib/engine/store.ts"
);
const {
  importRecapFileIntoDb,
  loadImportedRecapProfile,
  parseRecapImportPayload,
  saveRecapPayloadToDb,
} = await import("../src/lib/engine/recap-import.ts");
const { harvestLocalSetup, mergeSetupSelections, parseCuratedSetup, readSetup } = await import(
  "../src/lib/engine/setup-harvest.ts"
);

function parseCliArgs(argv) {
  const opts = {
    hours: 24,
    port: 4318,
    maxSessions: 100,
    once: false,
    setup: false,
    dryRun: false,
    mock: false,
    rebackfill: false,
    uncapped: false,
    providerPref: undefined,
    strictProvider: false,
    readerModel: undefined,
    investigatorModel: undefined,
    skipBriefing: false,
    enforceQuarantine: false,
    exportSanitizedPath: null,
    importRecapPath: null,
    dbPath: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--once") opts.once = true;
    else if (a === "--setup") opts.setup = true;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--mock") opts.mock = true;
    else if (a === "--rebackfill") opts.rebackfill = true;
    else if (a === "--uncapped") opts.uncapped = true;
    else if (a === "--strict-provider") opts.strictProvider = true;
    else if (a === "--no-briefing") opts.skipBriefing = true;
    else if (a === "--enforce-quarantine") opts.enforceQuarantine = true;
    else if (a === "--provider" && argv[i + 1]) {
      opts.providerPref = argv[++i];
    } else if (a === "--reader-model" && argv[i + 1]) {
      opts.readerModel = argv[++i];
    } else if (a === "--investigator-model" && argv[i + 1]) {
      opts.investigatorModel = argv[++i];
    } else if (a === "--hours" && argv[i + 1]) {
      opts.hours = Math.max(1, Math.min(168, Number(argv[++i]) || 24));
    } else if (a === "--port" && argv[i + 1]) {
      opts.port = Math.max(1024, Math.min(65535, Number(argv[++i]) || 4318));
    } else if (a === "--max-sessions" && argv[i + 1]) {
      opts.maxSessions = Math.max(1, Math.min(200, Number(argv[++i]) || 90));
    } else if (a === "--export-sanitized" && argv[i + 1]) {
      opts.exportSanitizedPath = resolve(argv[++i]);
    } else if ((a === "--import-recap" || a === "--recap-report") && argv[i + 1]) {
      const rawP = argv[++i];
      opts.importRecapPath = rawP.startsWith("~/")
        ? join(process.env.HOME || "", rawP.slice(2))
        : resolve(rawP);
    } else if (a === "--db" && argv[i + 1]) {
      const path = argv[++i];
      opts.dbPath = path === ":memory:" ? path : resolve(path);
    }
  }
  return opts;
}

function writeJsonAtomic(filePath, data) {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(tmp, filePath);
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Best effort
  }
}

function sanitizeSnapshotForPublicExport(snapshot) {
  const safeSessions = snapshot.sessions.map((s) => {
    const base = {
      ...s,
      ...(snapshot.setupProfile ? { policyCompliance: undefined } : {}),
      cwd: s.repoHint ? s.repoHint.replace(/^~\/[^/]+\//, "~/workspace/") : "~/workspace",
      whatHappenedNow: scrubFloatsInNarrative(s.whatHappenedNow),
      workflowFrictionCue: scrubFloatsInNarrative(s.workflowFrictionCue),
    };
    if (s.isQuarantined) {
      return {
        ...base,
        title: "[Quarantined session]",
        repoHint: "~/workspace/private",
        cwd: "~/workspace/private",
        branch: "",
        whatHappenedNow: "[Hidden by privacy quarantine]",
        workflowFrictionCue: "[Quarantined]",
        entityCues: [],
        configAndRuleEdits: [],
        notableSpans: [],
        recentWindows: [],
      };
    }
    return base;
  });

  return {
    ...snapshot,
    setupProfile: undefined,
    ...(snapshot.setupProfile ? { policyCompliance: undefined } : {}),
    mode: "demo",
    hostLabel: "exported-snapshot",
    daemonOnline: false,
    sessions: safeSessions,
    briefing: snapshot.briefing
      ? {
          ...snapshot.briefing,
          executiveSummary: scrubFloatsInNarrative(
            snapshot.briefing.executiveSummary,
          ),
        }
      : null,
  };
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Allow-Private-Network": "true",
  "Cache-Control": "no-store",
};

function runSetup(cli, dbPath) {
  const db = cli.dryRun
    ? existsSync(dbPath) ? openHarnessDb(dbPath, { readOnly: true }) : openHarnessDb(":memory:")
    : openHarnessDb(dbPath);
  try {
    const preset = !cli.importRecapPath ? loadImportedRecapProfile(db)
      : cli.dryRun ? parseRecapImportPayload(JSON.parse(readFileSync(cli.importRecapPath, "utf8")))
      : importRecapFileIntoDb(db, cli.importRecapPath);
    const { sessions } = collectRecentSessions({ hours: cli.hours, maxSessions: cli.maxSessions });
    const localSessions = sessions.map((session) => ({
      session_id: session.sessionId,
      runtime: session.runtime,
      repo_hint: session.repoHint,
      cwd: session.cwd,
      source_path: session.sourcePath,
      last_activity_at: session.lastActivityAt,
    }));
    const fresh = harvestLocalSetup({
      db, maxSessions: cli.maxSessions, preset, localSessions,
    });
    const saved = cli.dryRun ? getSetupProfile(db) : saveSetupProfile(db, fresh);
    const profile = mergeSetupSelections(fresh, saved);
    console.log(`Setup discovery (hosts: ${profile.discoveredHosts.join(", ")})`);
    console.log("Projects");
    console.table(profile.projects.map((p) => ({
      Project: p.name, Category: p.category, Sessions: p.sessionCount, Enabled: p.enabled,
    })));
    console.log("Rule files");
    for (const path of profile.ruleFilesScanned) console.log(`  ${path}`);
    if (!profile.ruleFilesScanned.length) console.log("  None found");
    console.log("Guardrails");
    console.table(profile.guardrails.map((rule) => ({
      Guardrail: rule.label, Kind: rule.kind, Priority: rule.priority, Enabled: rule.enabled,
    })));
    console.log(cli.dryRun ? "Dry run. Setup profile was not saved."
      : saved?.curationMode === "user_confirmed" ? "Existing setup selections are still active."
      : "Setup profile saved.");
  } finally {
    db.close();
  }
}

async function run() {
  const cli = parseCliArgs(process.argv.slice(2));
  const dbPath = cli.dbPath || getDefaultDbPath();
  if (cli.setup) {
    runSetup(cli, dbPath);
    return;
  }
  const db = openHarnessDb(dbPath);
  const pulsePath = join(dirname(dbPath), "pane-pulse.json");

  const gateway = cli.mock
    ? createMockGateway({ db, capUsd: 9.5 })
    : createLiveGateway({
        db,
        capUsd: 9.5,
        providerPref: cli.providerPref,
        strictProvider: cli.strictProvider,
        readerModel: cli.readerModel,
        investigatorModel: cli.investigatorModel,
      });

  if (cli.rebackfill) {
    resetObservationsKeepSpend(db);
    console.log(
      "[harness-daemon] cleared prior window observations, threads, and briefings (spend_ledger preserved)",
    );
  }

  if (cli.importRecapPath) {
    try {
      const imported = importRecapFileIntoDb(db, cli.importRecapPath);
      console.log(
        `[harness-daemon] imported Chat Recap (${imported.sourceKind}): ${imported.conversationsImported} conversations, ${imported.transitionsExtracted} historical transitions, ${imported.watchTriggers.length} watch triggers`,
      );
    } catch (e) {
      console.warn(
        "[harness-daemon] Chat Recap import skipped:",
        e instanceof Error ? e.message : String(e),
      );
    }
  }

  const jsonFileCache = new Map();
  const tailScoreState = new Map();
  const threadLabelCache = new Map();
  let currentSnapshot = null;
  let currentPulse = null;
  let isPolling = false;
  let lastStage3Hash = "";
  let lastCompProbeMs = 0;
  let compProbeInFlight = false;
  const sseClients = new Set();
  let policyEvidence = new Map();

  function triggerCompProbeIfDue(force = false) {
    if (!process.env.HARNESS_SSH_HOST?.trim() || cli.mock || cli.once || compProbeInFlight) return;
    const now = Date.now();
    if (!force && now - lastCompProbeMs < 60_000) return;
    compProbeInFlight = true;
    lastCompProbeMs = now;
    void probeCompRemoteSessions({ timeoutMs: 6000 })
      .then((records) => {
        if (records.length > 0) {
          upsertCompRemoteSessions(db, records, Date.now());
          refreshSnapshotInMemory();
          broadcastSse();
        }
      })
      .catch(() => {
        // Non-fatal if the configured host is offline
      })
      .finally(() => {
        compProbeInFlight = false;
      });
  }

  function refreshSnapshotInMemory() {
    const built = buildSnapshotFromDb(db, {
      daemonOnline: true,
      persistSetup: true,
      policyEvidence,
      readerModel: gateway.readerModel,
      classifierModel: gateway.classifierModel,
      embedModel: gateway.embedModel,
      investigatorModel: gateway.investigatorModel,
    });
    currentSnapshot = built ?? {
      ...getDemoSnapshot(getHarnessSettings(db)),
      setupProfile: getSnapshotSetup(db),
    };
    currentPulse = buildPanePulse(currentSnapshot);
    writeJsonAtomic(pulsePath, currentPulse);
  }

  function broadcastSse() {
    if (!currentSnapshot || sseClients.size === 0) return;
    const payload = `event: snapshot\ndata: ${JSON.stringify(currentSnapshot)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  async function runCycle(isInitial = false) {
    if (isPolling) return;
    isPolling = true;
    try {
      const settings = getHarnessSettings(db);
      const effectiveHours = cli.hours || settings.backfillHours || 24;
      const previousState = getSessionOffsets(db);

      const { sessions, edges } = collectRecentSessions({
        hours: effectiveHours,
        maxSessions: cli.maxSessions,
        previousState,
        jsonFileCache,
        excludeBatchNoise: !cli.uncapped,
      });

      const stage2Res = await scoreSessionsIncremental(
        db,
        gateway,
        sessions,
        edges,
        {
          concurrency: 6,
          isInitial,
          intelligentBackfill: !cli.uncapped,
          backfillHours: effectiveHours,
          tailScoreState,
          enforceQuarantine: Boolean(
            cli.enforceQuarantine || cli.exportSanitizedPath,
          ),
        },
      );
      policyEvidence = new Map(sessions.map((session) => [session.sessionId, {
        aiTexts: session.turns.filter((turn) => turn.role === "ai").map((turn) => turn.text),
        toolReceipts: session.turns.flatMap((turn) => turn.toolReceipts ?? []),
        configAndRuleEdits: session.turns.flatMap((turn) => turn.configEdits ?? []),
      }]));

      if (isInitial || stage2Res.scoredWindows > 0) {
        await synthesizeWholeSessionSummaries(db, gateway, sessions, {
          concurrency: 6,
          isInitial,
        });
      }

      const stateSig = `${sessions.length}:${stage2Res.scoredWindows}`;
      if (
        isInitial ||
        stage2Res.scoredWindows > 0 ||
        stateSig !== lastStage3Hash
      ) {
        await runStage3Analysis(db, gateway, {
          enableLlmLabeling: stage2Res.scoredWindows > 0 || isInitial,
          threadLabelCache,
        });
        lastStage3Hash = stateSig;
      }

      if (!cli.skipBriefing) {
        const latestBr = getLatestBriefing(db);
        const cadenceMs = (settings.briefingCadenceMin || 15) * 60_000;
        const brAgeMs = latestBr
          ? Date.now() - (Date.parse(latestBr.generatedAt) || 0)
          : Infinity;
        if (
          sessions.length > 0 &&
          (!latestBr ||
            cli.rebackfill && isInitial ||
            (stage2Res.scoredWindows > 0 && brAgeMs >= cadenceMs))
        ) {
          try {
            await runStage4Briefing(db, gateway);
          } catch (e) {
            if (!(e instanceof SpendCapError)) {
              console.warn(
                "[harness-daemon] Stage 4 briefing skipped:",
                e instanceof Error ? e.message : String(e),
              );
            }
          }
        }
      }

      refreshSnapshotInMemory();
      if (stage2Res.scoredWindows > 0 || isInitial) {
        broadcastSse();
      }
      triggerCompProbeIfDue(isInitial);
    } catch (e) {
      console.error(
        "[harness-daemon] cycle error:",
        e instanceof Error ? e.message : String(e),
      );
      refreshSnapshotInMemory();
    } finally {
      isPolling = false;
    }
  }

  console.log(
    `[harness-daemon] starting backfill (hours=${cli.hours}, maxSessions=${cli.maxSessions}, db=${dbPath})`,
  );
  await runCycle(true);

  if (cli.exportSanitizedPath && currentSnapshot) {
    const exported = sanitizeSnapshotForPublicExport(currentSnapshot);
    writeJsonAtomic(cli.exportSanitizedPath, exported);
    console.log(
      `[harness-daemon] exported sanitized snapshot to ${cli.exportSanitizedPath}`,
    );
  }

  if (cli.once) {
    console.log(
      `[harness-daemon] single pass complete (sessions=${currentSnapshot?.fleetCounts.totalSessions ?? 0}, spend=${Math.round((currentSnapshot?.spend.totalUsd ?? 0) * 100)} cents)`,
    );
    db.close();
    return;
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://127.0.0.1:${cli.port}`);
    if (url.pathname === "/api/setup" || url.pathname === "/api/v1/setup") {
      const send = (status, value) => {
        res.writeHead(status, {
          "Cache-Control": "no-store",
          "Content-Type": "application/json; charset=utf-8",
        });
        res.end(JSON.stringify(value));
      };
      const origin = req.headers.origin;
      if (origin && origin !== `http://${req.headers.host}`) {
        send(403, { ok: false, error: "Setup requests must use the same origin" });
        return;
      }
      if (req.method === "GET") {
        try {
          send(200, readSetup(db, url.searchParams.get("harvest") === "1"));
        } catch {
          send(500, { ok: false, error: "Could not read setup profile" });
        }
        return;
      }
      if (req.method === "POST") {
        let body = "";
        let profile;
        try {
          for await (const chunk of req) {
            body += chunk;
            if (body.length > 2 * 1024 * 1024) {
              send(413, { ok: false, error: "Setup payload is too large" });
              return;
            }
          }
          profile = parseCuratedSetup(JSON.parse(body));
        } catch {
          send(400, { ok: false, error: "Invalid JSON body" });
          return;
        }
        if (!profile) {
          send(400, { ok: false, error: "Invalid setup profile" });
          return;
        }
        try {
          saveSetupProfile(db, profile);
        } catch {
          send(500, { ok: false, error: "Could not save setup profile" });
          return;
        }
        currentSnapshot = null;
        send(200, { ok: true, profile });
        return;
      }
      send(405, { ok: false, error: "Method not allowed" });
      return;
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }

    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(200, {
        ...CORS_HEADERS,
        "Content-Type": "application/json; charset=utf-8",
      });
      res.end(
        JSON.stringify({
          ok: true,
          service: "agent-live-harness",
          mode: currentSnapshot?.mode ?? "demo",
          spendUsd: currentSnapshot?.spend.totalUsd ?? 0,
          spendCapUsd: currentSnapshot?.spend.capUsd ?? 9.5,
          totalSessions: currentSnapshot?.fleetCounts.totalSessions ?? 0,
          updatedAt: currentSnapshot?.generatedAt ?? new Date().toISOString(),
        }),
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/live") {
      const savedSetup = getSetupProfile(db);
      if (!currentSnapshot || (savedSetup && savedSetup.updatedAt !== currentSnapshot.setupProfile?.updatedAt)) {
        refreshSnapshotInMemory();
      }
      res.writeHead(200, {
        ...CORS_HEADERS,
        "Content-Type": "application/json; charset=utf-8",
      });
      res.end(JSON.stringify(currentSnapshot));
      return;
    }

    if (req.method === "GET" && url.pathname.startsWith("/api/v1/session/")) {
      if (!currentSnapshot) refreshSnapshotInMemory();
      const rawId = decodeURIComponent(
        url.pathname.slice("/api/v1/session/".length),
      ).trim();
      const session = currentSnapshot.sessions.find(
        (s) => s.sessionId === rawId,
      );
      if (!session) {
        res.writeHead(404, {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
        });
        res.end(JSON.stringify({ error: "Session not found" }));
        return;
      }
      const row = db
        .prepare(
          "SELECT source_path, session_summary FROM sessions WHERE session_id = ? LIMIT 1",
        )
        .get(rawId);
      const winRows = listWindowObservations(db, rawId);
      const turns = loadSessionTranscriptTurns(
        String(row?.source_path ?? ""),
        rawId,
        session.runtime,
        400,
      );
      const windows = winRows.map((w) => {
        const wp = safeParseJson(w.posteriors_json, {
          friction: { smooth: 1, corrective: 0, heated_clash: 0 },
          liveHeads: {},
        });
        return {
          windowSeq: w.window_seq,
          observedAt: w.observed_at,
          whatHappened: scrubFloatsInNarrative(w.what_happened),
          workflowFrictionCue: scrubFloatsInNarrative(w.workflow_friction_cue),
          entityCues: safeParseJson(w.entity_cues_json, []),
          friction:
            (wp.friction?.heated_clash ?? 0) >= 40 / 100
              ? "heated_clash"
              : (wp.friction?.corrective ?? 0) >= 40 / 100
                ? "corrective"
                : "smooth",
          intentDrift: Math.round((wp.liveHeads?.intent_drift ?? 0) * 100),
          spinOrApologyLoop: Math.round(
            (wp.liveHeads?.spin_or_apology_loop ?? 0) * 100,
          ),
          unverifiedClaim: Math.round(
            (wp.liveHeads?.unverified_claim ?? 0) * 100,
          ),
          needsHumanDecision: Math.round(
            (wp.liveHeads?.needs_human_decision ?? 0) * 100,
          ),
          derailmentRisk: w.derailment_risk,
          heatScore: Math.round(
            Math.min(
              1,
              (wp.friction?.corrective ?? 0) * (55 / 100) +
                (wp.friction?.heated_clash ?? 0),
            ) * 100,
          ),
          toolCallCount: w.tool_call_count,
          shellErrorCount: w.shell_error_count,
        };
      });
      res.writeHead(200, {
        ...CORS_HEADERS,
        "Content-Type": "application/json; charset=utf-8",
      });
      res.end(
        JSON.stringify({
          session,
          fullArcSummary: row?.session_summary
            ? scrubFloatsInNarrative(row.session_summary)
            : session.sessionSummary || session.whatHappenedNow || session.title,
          turns,
          windows,
        }),
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/v1/calibration") {
      const limit = Number(url.searchParams.get("limit") || "100") || 100;
      res.writeHead(200, {
        ...CORS_HEADERS,
        "Content-Type": "application/json; charset=utf-8",
      });
      res.end(
        JSON.stringify({
          ok: true,
          summary: getCalibrationSummary(db),
          labels: listCalibrationLabels(db, limit),
        }),
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/v1/calibration") {
      let bodyStr = "";
      req.on("data", (chunk) => {
        bodyStr += chunk;
        if (bodyStr.length > 512_000) req.destroy();
      });
      req.on("end", () => {
        try {
          const parsed = bodyStr ? JSON.parse(bodyStr) : null;
          const items = Array.isArray(parsed)
            ? parsed
            : Array.isArray(parsed?.labels)
              ? parsed.labels
              : parsed && typeof parsed === "object" && "sessionId" in parsed
                ? [parsed]
                : [];
          if (!items.length) {
            res.writeHead(400, {
              ...CORS_HEADERS,
              "Content-Type": "application/json; charset=utf-8",
            });
            res.end(
              JSON.stringify({
                ok: false,
                error: "Provide a calibration label object or { labels: [...] } array.",
              }),
            );
            return;
          }
          const inserted = insertCalibrationLabels(db, items);
          const summary = getCalibrationSummary(db);
          refreshSnapshotInMemory();
          broadcastSse();
          res.writeHead(200, {
            ...CORS_HEADERS,
            "Content-Type": "application/json; charset=utf-8",
          });
          res.end(
            JSON.stringify({
              ok: true,
              insertedCount: inserted.length,
              inserted,
              summary,
            }),
          );
        } catch (e) {
          res.writeHead(400, {
            ...CORS_HEADERS,
            "Content-Type": "application/json; charset=utf-8",
          });
          res.end(
            JSON.stringify({
              ok: false,
              error: e instanceof Error ? e.message : "Invalid calibration JSON",
            }),
          );
        }
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/v1/policy-compliance") {
      if (!currentSnapshot) refreshSnapshotInMemory();
      const perSession = (currentSnapshot?.sessions ?? []).map((s) => ({
        sessionId: s.sessionId,
        title: s.title,
        runtime: s.runtime,
        lastActivityAt: s.lastActivityAt,
        host: s.evidenceRefs?.host ?? "mac",
        scopeHint: s.evidenceRefs?.scopeHint ?? "company",
        policyCompliance: s.policyCompliance ?? null,
      }));
      res.writeHead(200, {
        ...CORS_HEADERS,
        "Content-Type": "application/json; charset=utf-8",
      });
      res.end(
        JSON.stringify({
          ok: true,
          mode: currentSnapshot?.mode ?? "demo",
          generatedAt: currentSnapshot?.generatedAt ?? new Date().toISOString(),
          summary: currentSnapshot?.policyCompliance ?? null,
          predictiveValidation: currentSnapshot?.predictiveValidation ?? null,
          sessions: perSession,
        }),
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/v1/recap-import") {
      const profile = loadImportedRecapProfile(db);
      res.writeHead(200, {
        ...CORS_HEADERS,
        "Content-Type": "application/json; charset=utf-8",
      });
      if (!profile) {
        res.end(JSON.stringify({ ok: true, imported: false, profile: null }));
        return;
      }
      const { historicalSamples, ...summary } = profile;
      res.end(
        JSON.stringify({
          ok: true,
          imported: true,
          profile: {
            ...summary,
            historicalSamplesCount: historicalSamples.length,
          },
        }),
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/v1/recap-import") {
      let bodyStr = "";
      req.on("data", (chunk) => {
        bodyStr += chunk;
        if (bodyStr.length > 20 * 1024 * 1024) req.destroy();
      });
      req.on("end", () => {
        try {
          const parsed = bodyStr ? JSON.parse(bodyStr) : null;
          const profile =
            typeof parsed?.filePath === "string" && parsed.filePath.trim()
              ? importRecapFileIntoDb(db, parsed.filePath.trim())
              : saveRecapPayloadToDb(db, parsed);
          refreshSnapshotInMemory();
          broadcastSse();
          const { historicalSamples, ...summary } = profile;
          res.writeHead(200, {
            ...CORS_HEADERS,
            "Content-Type": "application/json; charset=utf-8",
          });
          res.end(
            JSON.stringify({
              ok: true,
              imported: true,
              profile: {
                ...summary,
                historicalSamplesCount: historicalSamples.length,
              },
            }),
          );
        } catch (e) {
          res.writeHead(400, {
            ...CORS_HEADERS,
            "Content-Type": "application/json; charset=utf-8",
          });
          res.end(
            JSON.stringify({
              ok: false,
              error: e instanceof Error ? e.message : "Invalid Recap import payload",
            }),
          );
        }
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/pulse") {
      if (!currentPulse) refreshSnapshotInMemory();
      res.writeHead(200, {
        ...CORS_HEADERS,
        "Content-Type": "application/json; charset=utf-8",
      });
      res.end(JSON.stringify(currentPulse));
      return;
    }

    if (req.method === "GET" && url.pathname === "/metrics") {
      if (!currentSnapshot) refreshSnapshotInMemory();
      res.writeHead(200, {
        ...CORS_HEADERS,
        "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
      });
      res.end(renderPrometheusMetrics(currentSnapshot));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/stream") {
      res.writeHead(200, {
        ...CORS_HEADERS,
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      sseClients.add(res);
      if (currentSnapshot) {
        res.write(
          `event: snapshot\ndata: ${JSON.stringify(currentSnapshot)}\n\n`,
        );
      }
      req.on("close", () => {
        sseClients.delete(res);
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/briefing") {
      try {
        const briefing = await runStage4Briefing(db, gateway);
        refreshSnapshotInMemory();
        broadcastSse();
        res.writeHead(200, {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
        });
        res.end(JSON.stringify({ ok: true, briefing }));
      } catch (e) {
        res.writeHead(e instanceof SpendCapError ? 402 : 500, {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
        });
        res.end(
          JSON.stringify({
            ok: false,
            error: e instanceof Error ? e.message : String(e),
          }),
        );
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/settings") {
      let bodyStr = "";
      req.on("data", (chunk) => {
        bodyStr += chunk;
        if (bodyStr.length > 65_536) req.destroy();
      });
      req.on("end", () => {
        try {
          const parsed = bodyStr ? JSON.parse(bodyStr) : {};
          const saved = saveHarnessSettings(db, parsed);
          refreshSnapshotInMemory();
          broadcastSse();
          res.writeHead(200, {
            ...CORS_HEADERS,
            "Content-Type": "application/json; charset=utf-8",
          });
          res.end(JSON.stringify({ ok: true, settings: saved }));
        } catch (e) {
          res.writeHead(400, {
            ...CORS_HEADERS,
            "Content-Type": "application/json; charset=utf-8",
          });
          res.end(
            JSON.stringify({
              ok: false,
              error: e instanceof Error ? e.message : "Invalid settings JSON",
            }),
          );
        }
      });
      return;
    }

    res.writeHead(404, {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
    });
    res.end(JSON.stringify({ ok: false, error: "Not found" }));
  });

  server.listen(cli.port, "127.0.0.1", () => {
    console.log(
      `[harness-daemon] listening on http://127.0.0.1:${cli.port} (polling every 2000ms)`,
    );
  });

  const pollTimer = setInterval(() => {
    void runCycle(false);
  }, 2000);

  const sseHeartbeat = setInterval(() => {
    broadcastSse();
  }, 2000);

  const shutdown = () => {
    clearInterval(pollTimer);
    clearInterval(sseHeartbeat);
    for (const c of sseClients) {
      try {
        c.end();
      } catch {
        // ignore
      }
    }
    server.close(() => {
      try {
        db.close();
      } catch {
        // ignore
      }
      process.exit(0);
    });
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

run().catch((err) => {
  console.error("[harness-daemon] fatal error:", err);
  process.exit(1);
});
