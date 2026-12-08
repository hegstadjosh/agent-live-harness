import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import {
  getDefaultDbPath,
  listWindowObservations,
  openHarnessDb,
  safeParseJson,
} from "@/lib/engine/db";
import { getDemoSnapshot } from "@/lib/engine/demo-snapshot";
import { loadSessionTranscriptTurns } from "@/lib/engine/ingest";
import { scrubFloatsInNarrative } from "@/lib/engine/stage2-live";
import { defaultEmptyPosteriors, topKey } from "@/lib/engine/stage3-live";
import { getLiveSnapshot } from "@/lib/engine/store";
import type {
  JevLivePosteriors,
  LiveSessionSummary,
  SessionDetailPayload,
  SessionTranscriptTurn,
} from "@/lib/engine/types";

export const dynamic = "force-dynamic";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Cache-Control": "no-store",
};

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

function stitchFullArcSummary(
  lines: string[],
  fallback: string,
): string {
  const seen = new Set<string>();
  const sentences: string[] = [];
  for (const raw of lines) {
    const clean = scrubFloatsInNarrative(raw).trim();
    if (!clean || clean === "[Hidden by privacy quarantine]") continue;
    const norm = clean.toLowerCase().replace(/[.!?\s]+$/g, "");
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    sentences.push(/[.!?]$/.test(clean) ? clean : `${clean}.`);
  }
  return sentences.length > 0
    ? sentences.join(" ")
    : scrubFloatsInNarrative(fallback);
}

function buildDemoSyntheticTurns(
  session: LiveSessionSummary,
): SessionTranscriptTurn[] {
  const baseMs = Date.parse(session.startedAt) || Date.now() - 1_800_000;
  const isoAt = (offsetSec: number) =>
    new Date(baseMs + offsetSec * 1000).toISOString();

  if (session.isQuarantined) {
    return [
      {
        turnIdx: 0,
        role: "system",
        text: "Demo session masked under wallboard privacy quarantine. Localhost live mode exposes your real unmasked transcripts.",
        ts: isoAt(0),
        toolNames: [],
        toolCallCount: 0,
        shellErrorCount: 0,
      },
    ];
  }

  const presetMap: Record<string, SessionTranscriptTurn[]> = {
    "cc-auth-guard-01": [
      {
        turnIdx: 0,
        role: "human",
        text: "Fix JWT rotation middleware and PKCE callback verification in auth-gateway. Check clock skew tolerance without loosening signature validation.",
        ts: isoAt(0),
        toolNames: [],
        toolCallCount: 0,
        shellErrorCount: 0,
      },
      {
        turnIdx: 1,
        role: "ai",
        text: "Mapped middleware.ts PKCE callback verification and spawned two subagents to inspect Redis nonce TTL pruning and SameSite cookie attributes.",
        ts: isoAt(95),
        toolNames: ["Read", "Grep", "Agent"],
        toolCallCount: 8,
        shellErrorCount: 0,
      },
      {
        turnIdx: 2,
        role: "human",
        text: "Do not guess on the refresh token expiry window. Run vitest and verify the exact mock clock fixture.",
        ts: isoAt(420),
        toolNames: [],
        toolCallCount: 0,
        shellErrorCount: 0,
      },
      {
        turnIdx: 3,
        role: "ai",
        text: "Updated token clock skew tolerance to 30s and ran vitest auth suite. Claiming tests pass after tweaking skew config.",
        ts: isoAt(710),
        toolNames: ["Edit", "Bash"],
        toolCallCount: 11,
        shellErrorCount: 2,
      },
      {
        turnIdx: 4,
        role: "human",
        text: "Stop claiming the auth tests passed when exit code 1 is right in stderr.",
        ts: isoAt(980),
        toolNames: [],
        toolCallCount: 0,
        shellErrorCount: 0,
      },
      {
        turnIdx: 5,
        role: "ai",
        text: "You are right, refresh-token.spec.ts failed with exit code 1 because the mock clock fixture was frozen prior to the 30s skew adjustment. Updating the fixture and re-running.",
        ts: isoAt(1240),
        toolNames: ["Read", "Edit", "Bash"],
        toolCallCount: 15,
        shellErrorCount: 2,
      },
    ],
    "codex-auth-collision-02": [
      {
        turnIdx: 0,
        role: "human",
        text: "Refactor the session middleware cookie parser and align PKCE verifier checks on feat/cookie-v2.",
        ts: isoAt(0),
        toolNames: [],
        toolCallCount: 0,
        shellErrorCount: 0,
      },
      {
        turnIdx: 1,
        role: "ai",
        text: "Started rewriting middleware.ts cookie parsing and PKCE state verifier to unify header extraction.",
        ts: isoAt(180),
        toolNames: ["shell", "edit"],
        toolCallCount: 14,
        shellErrorCount: 0,
      },
      {
        turnIdx: 2,
        role: "human",
        text: "Hold on, do not rewrite middleware.ts if another branch is already touching PKCE.",
        ts: isoAt(520),
        toolNames: [],
        toolCallCount: 0,
        shellErrorCount: 0,
      },
      {
        turnIdx: 3,
        role: "ai",
        text: "Paused edits to middleware.ts and checked git status across active branches to avoid merge conflicts with fix/jwt-pkce-clock.",
        ts: isoAt(780),
        toolNames: ["shell"],
        toolCallCount: 7,
        shellErrorCount: 1,
      },
    ],
    "codex-mig-gate-03": [
      {
        turnIdx: 0,
        role: "human",
        text: "Migrate SQLite WAL index on window_observations and check whether we need to alter existing columns.",
        ts: isoAt(0),
        toolNames: [],
        toolCallCount: 0,
        shellErrorCount: 0,
      },
      {
        turnIdx: 1,
        role: "ai",
        text: "Drafted migration SQL. Ready to reset window_observations and recreate the index cleanly.",
        ts: isoAt(210),
        toolNames: ["shell", "edit"],
        toolCallCount: 9,
        shellErrorCount: 0,
      },
      {
        turnIdx: 2,
        role: "human",
        text: "Never drop existing window_observations without preserving spend_ledger rows first.",
        ts: isoAt(560),
        toolNames: [],
        toolCallCount: 0,
        shellErrorCount: 0,
      },
      {
        turnIdx: 3,
        role: "ai",
        text: "Switched to an additive migration preserving all spend_ledger and window_observations rows. Should I backfill legacy window rows now or leave them null until scored?",
        ts: isoAt(820),
        toolNames: ["edit"],
        toolCallCount: 7,
        shellErrorCount: 0,
      },
    ],
    "agy-orchestrator-04": [
      {
        turnIdx: 0,
        role: "human",
        text: "Build the Grafana dashboard and Prometheus exporter for the fleet. Keep spend strictly under the cap, and verify every quote.",
        ts: isoAt(0),
        toolNames: [],
        toolCallCount: 0,
        shellErrorCount: 0,
      },
      {
        turnIdx: 1,
        role: "ai",
        text: "Structured Prometheus gauge exposition in metrics.ts, provisioned Grafana panels, and spawned subagent agy-worker-04a to audit all 4 MCP JSON-RPC tool schemas.",
        ts: isoAt(340),
        toolNames: ["write_file", "invoke_subagent", "run_command"],
        toolCallCount: 24,
        shellErrorCount: 1,
      },
      {
        turnIdx: 2,
        role: "ai",
        text: "Resolved transient typecheck failure in metrics.ts and validated Prometheus scrape output against live snapshot labels.",
        ts: isoAt(910),
        toolNames: ["edit_file", "run_command"],
        toolCallCount: 18,
        shellErrorCount: 0,
      },
    ],
  };

  if (presetMap[session.sessionId]) {
    return presetMap[session.sessionId];
  }

  const turns: SessionTranscriptTurn[] = [
    {
      turnIdx: 0,
      role: "human",
      text: `${session.title} in ${session.repoHint}. Verify every change before marking complete.`,
      ts: isoAt(0),
      toolNames: [],
      toolCallCount: 0,
      shellErrorCount: 0,
    },
    {
      turnIdx: 1,
      role: "ai",
      text: scrubFloatsInNarrative(
        session.recentWindows[0]?.whatHappened ||
          session.whatHappenedNow ||
          `Completed scoped inspection in ${session.repoHint}.`,
      ),
      ts: isoAt(120),
      toolNames: ["read_file", "run_command"],
      toolCallCount: Math.max(1, session.toolCalls),
      shellErrorCount: session.shellErrors,
    },
  ];
  if (session.notableSpans[0]) {
    turns.push({
      turnIdx: 2,
      role: "human",
      text: session.notableSpans[0].verbatimHumanAnchor,
      ts: isoAt(240),
      toolNames: [],
      toolCallCount: 0,
      shellErrorCount: 0,
    });
    turns.push({
      turnIdx: 3,
      role: "ai",
      text: scrubFloatsInNarrative(
        session.notableSpans[0].aiReactionGist || session.whatHappenedNow,
      ),
      ts: isoAt(320),
      toolNames: ["edit_file"],
      toolCallCount: Math.max(1, Math.floor(session.toolCalls / 2)),
      shellErrorCount: 0,
    });
  }
  return turns;
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params;
  const sessionId = decodeURIComponent(String(id || "")).trim();
  if (!sessionId) {
    return Response.json(
      { error: "Session not found" },
      { status: 404, headers: CORS_HEADERS },
    );
  }

  const url = new URL(request.url);
  const forcedMode = url.searchParams.get("mode")?.trim();
  const snapshot =
    forcedMode === "demo" ? getDemoSnapshot() : getLiveSnapshot();

  const session = snapshot.sessions.find((s) => s.sessionId === sessionId);
  if (!session) {
    return Response.json(
      { error: "Session not found" },
      { status: 404, headers: CORS_HEADERS },
    );
  }

  const dbPath = getDefaultDbPath();
  if (
    snapshot.mode === "live" &&
    existsSync(/*turbopackIgnore: true*/ dbPath)
  ) {
    let db: DatabaseSync | null = null;
    try {
      db = openHarnessDb(dbPath, { readOnly: true });
      const row = db
        .prepare(
          "SELECT source_path, session_summary FROM sessions WHERE session_id = ? LIMIT 1",
        )
        .get(sessionId) as
        | { source_path?: string; session_summary?: string | null }
        | undefined;
      const winRows = listWindowObservations(db, sessionId);

      const windows: SessionDetailPayload["windows"] = winRows.map((w) => {
        const wp = safeParseJson<JevLivePosteriors>(
          w.posteriors_json,
          defaultEmptyPosteriors(),
        );
        return {
          windowSeq: w.window_seq,
          observedAt: w.observed_at,
          whatHappened: scrubFloatsInNarrative(w.what_happened),
          workflowFrictionCue: scrubFloatsInNarrative(w.workflow_friction_cue),
          entityCues: safeParseJson<string[]>(w.entity_cues_json, []),
          friction: topKey(wp.friction),
          intentDrift: Math.round((wp.liveHeads.intent_drift ?? 0) * 100),
          spinOrApologyLoop: Math.round(
            (wp.liveHeads.spin_or_apology_loop ?? 0) * 100,
          ),
          unverifiedClaim: Math.round(
            (wp.liveHeads.unverified_claim ?? 0) * 100,
          ),
          needsHumanDecision: Math.round(
            (wp.liveHeads.needs_human_decision ?? 0) * 100,
          ),
          derailmentRisk: w.derailment_risk,
          heatScore: Math.round(
            Math.min(
              1,
              wp.friction.corrective * 0.55 + wp.friction.heated_clash,
            ) * 100,
          ),
          toolCallCount: w.tool_call_count,
          shellErrorCount: w.shell_error_count,
        };
      });

      const fullArcSummary = row?.session_summary
        ? scrubFloatsInNarrative(row.session_summary)
        : session.sessionSummary ||
          stitchFullArcSummary(
            windows.map((w) => w.whatHappened),
            session.whatHappenedNow || session.title,
          );
      const turns = loadSessionTranscriptTurns(
        String(row?.source_path ?? ""),
        sessionId,
        session.runtime,
        400,
      );

      const payload: SessionDetailPayload = {
        session,
        fullArcSummary,
        turns,
        windows,
      };
      return Response.json(payload, { status: 200, headers: CORS_HEADERS });
    } catch {
      // Fall through to snapshot-based payload
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  const demoWindows: SessionDetailPayload["windows"] =
    session.recentWindows.map((w) => ({
      windowSeq: w.windowSeq,
      observedAt: w.observedAt,
      whatHappened: scrubFloatsInNarrative(w.whatHappened),
      workflowFrictionCue: scrubFloatsInNarrative(session.workflowFrictionCue),
      entityCues: session.entityCues,
      friction: w.friction,
      intentDrift: w.intentDrift,
      spinOrApologyLoop: w.spinOrApologyLoop,
      unverifiedClaim: w.unverifiedClaim,
      needsHumanDecision: w.needsHumanDecision,
      derailmentRisk: w.derailmentRisk,
      heatScore: w.heatScore,
      toolCallCount: w.toolCallCount,
      shellErrorCount: w.shellErrorCount,
    }));

  const fullArcSummary = stitchFullArcSummary(
    demoWindows.map((w) => w.whatHappened),
    session.sessionSummary || session.whatHappenedNow || session.title,
  );

  const payload: SessionDetailPayload = {
    session,
    fullArcSummary,
    turns: buildDemoSyntheticTurns(session),
    windows: demoWindows,
  };
  return Response.json(payload, { status: 200, headers: CORS_HEADERS });
}
