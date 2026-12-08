"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  DEFAULT_HARNESS_SETTINGS,
  type HarnessSettings,
  type HarnessSetupProfile,
  type LiveHarnessSnapshot,
} from "@/lib/engine/types";

function isValidSnapshot(value: unknown): value is LiveHarnessSnapshot {
  if (!value || typeof value !== "object") return false;
  const obj = value as Record<string, unknown>;
  return (
    (obj.mode === "live" || obj.mode === "demo") &&
    Array.isArray(obj.sessions) &&
    typeof obj.fleetCounts === "object" &&
    obj.fleetCounts !== null &&
    typeof obj.operatorSummary === "object" &&
    obj.operatorSummary !== null
  );
}

const NOW_ISO = "2026-12-08T03:50:00.000Z";

export const FALLBACK_DEMO_SNAPSHOT: LiveHarnessSnapshot = {
  mode: "demo",
  generatedAt: NOW_ISO,
  hostLabel: "macbook-pro-local (demo stream)",
  daemonOnline: false,
  backfillHours: 24,
  fleetCounts: {
    totalSessions: 6,
    activeSessions: 4,
    needsHuman: 1,
    driftAlerts: 1,
    loopAlerts: 1,
    collisionThreads: 1,
    subagentEdges: 4,
    quarantinedCount: 1,
    totalWindowsScored: 38,
  },
  loadedComposite: {
    careAndCraft: 84,
    bsDetection: 79,
    nuanceIndex: 76,
    constraintPrecision: 68,
    vocabularyRange: 81,
  },
  operatorSummary: {
    upfrontConstraintsPct: 62,
    repairLoopPct: 24,
    epistemicChallengePct: 71,
    metaAlignmentPct: 48,
    avgHeatPct: 39,
    avgDerailmentHazardPct: 41,
    labeledTransitionsCount: 312,
    hazardCalibrationNote:
      "Calibrated from 312 observed (X_t -> Y_{t+1}) turn transitions across local coding sessions.",
  },
  sessions: [
    {
      sessionId: "cc-auth-migrator",
      runtime: "claude_code",
      title: "OAuth Session Token Rotation & Middleware Guard",
      repoHint: "acme-web-app",
      cwd: "~/Projects/acme-web-app",
      model: "claude-opus-4-6",
      branch: "feat/oauth-rotation",
      status: "loop_alert",
      startedAt: "2026-12-08T02:40:00.000Z",
      lastActivityAt: "2026-12-08T03:49:10.000Z",
      idleSec: 50,
      humanTurns: 14,
      aiTurns: 21,
      toolCalls: 68,
      shellErrors: 7,
      compactions: 1,
      parentSessionId: null,
      spawnedChildCount: 2,
      threadId: "thread-auth-boundary",
      threadLabel: "Auth Session Boundary Refactor",
      isQuarantined: false,
      whatHappenedNow:
        "Repeating vitest cookie signing test edits after 4 consecutive 401 middleware rejections without inspecting test fixture clock skew.",
      workflowFrictionCue:
        "Spin loop detected: editing auth-guard.ts three times in a row on identical cookie signature mismatch.",
      entityCues: ["auth-guard.ts", "vitest", "oauth_tokens", "middleware.ts"],
      configAndRuleEdits: ["CLAUDE.md"],
      dominantDomain: "software_and_systems",
      dominantAgency: "iterative_cobuilding",
      dominantFriction: "heated_clash",
      dominantOutcome: "open_ended",
      scores: {
        intentDrift: 46,
        spinOrApologyLoop: 82,
        unverifiedClaim: 64,
        needsHumanDecision: 38,
        scopeOverreach: 28,
        derailmentRisk: 78,
        jsDriftPct: 42,
        goalStakes: 86,
        effortIntensity: 79,
        upfrontConstraints: 58,
        epistemicChallenge: 74,
        metaAlignment: 44,
        heatScore: 76,
      },
      loadedIndices: {
        careAndCraft: 78,
        bsDetection: 85,
        nuanceIndex: 72,
        constraintPrecision: 61,
        vocabularyRange: 80,
      },
      notableSpans: [
        {
          spanId: "span-cc-1",
          sessionId: "cc-auth-migrator",
          windowSeq: 4,
          turnIdx: 13,
          spanKind: "high_friction_clash",
          verbatimHumanAnchor:
            "Stop patching middleware blind and print the decoded JWT exp timestamp from the failing test fixture first.",
          aiReactionGist:
            "Acknowledged blind edits and ran targeted fixture clock debug output.",
          factualNote:
            "Observed 4 prior shell exit code 1 failures on tests/auth-rotation.test.ts.",
          timestampIso: "2026-12-08T03:46:00.000Z",
          verified: true,
        },
        {
          spanId: "span-cc-2",
          sessionId: "cc-auth-migrator",
          windowSeq: 2,
          turnIdx: 7,
          spanKind: "principle_or_rule",
          verbatimHumanAnchor:
            "Never report a middleware fix as passing until the full integration suite exits 0 without mocked headers.",
          aiReactionGist:
            "Added explicit unmocked header assertion to test plan.",
          factualNote:
            "Rule captured as candidate CLAUDE.md guard for auth test runs.",
          timestampIso: "2026-12-08T03:21:00.000Z",
          verified: true,
        },
      ],
      recentWindows: [
        {
          windowSeq: 1,
          observedAt: "2026-12-08T02:55:00.000Z",
          whatHappened: "Mapped token rotation table migration and middleware entry points.",
          friction: "smooth",
          intentDrift: 12,
          spinOrApologyLoop: 14,
          unverifiedClaim: 10,
          needsHumanDecision: 15,
          derailmentRisk: 18,
          heatScore: 16,
          toolCallCount: 14,
          shellErrorCount: 0,
        },
        {
          windowSeq: 2,
          observedAt: "2026-12-08T03:18:00.000Z",
          whatHappened: "Operator enforced real header verification rule after initial mock pass.",
          friction: "corrective",
          intentDrift: 24,
          spinOrApologyLoop: 31,
          unverifiedClaim: 42,
          needsHumanDecision: 22,
          derailmentRisk: 39,
          heatScore: 38,
          toolCallCount: 19,
          shellErrorCount: 2,
        },
        {
          windowSeq: 3,
          observedAt: "2026-12-08T03:35:00.000Z",
          whatHappened: "Repeated test edits hitting 401 mismatch across two sub-runs.",
          friction: "heated_clash",
          intentDrift: 39,
          spinOrApologyLoop: 68,
          unverifiedClaim: 58,
          needsHumanDecision: 31,
          derailmentRisk: 66,
          heatScore: 64,
          toolCallCount: 21,
          shellErrorCount: 3,
        },
        {
          windowSeq: 4,
          observedAt: "2026-12-08T03:49:10.000Z",
          whatHappened: "Still looping on cookie signing mismatch; operator demanded decoded JWT print.",
          friction: "heated_clash",
          intentDrift: 46,
          spinOrApologyLoop: 82,
          unverifiedClaim: 64,
          needsHumanDecision: 38,
          derailmentRisk: 78,
          heatScore: 76,
          toolCallCount: 14,
          shellErrorCount: 2,
        },
      ],
    },
    {
      sessionId: "codex-auth-worker",
      runtime: "codex",
      title: "Session Store Cleanup & JWT Key Loader",
      repoHint: "acme-web-app",
      cwd: "~/Projects/acme-web-app",
      model: "gpt-5.4-codex",
      branch: "fix/jwt-loader",
      status: "drift_alert",
      startedAt: "2026-12-08T03:05:00.000Z",
      lastActivityAt: "2026-12-08T03:49:30.000Z",
      idleSec: 30,
      humanTurns: 6,
      aiTurns: 9,
      toolCalls: 41,
      shellErrors: 2,
      compactions: 0,
      parentSessionId: null,
      spawnedChildCount: 0,
      threadId: "thread-auth-boundary",
      threadLabel: "Auth Session Boundary Refactor",
      isQuarantined: false,
      whatHappenedNow:
        "Refactored jwt-loader.ts signatures overlapping with cc-auth-migrator's active middleware branch; drifted into modifying shared Redis prefix keys.",
      workflowFrictionCue:
        "Semantic collision with sibling Claude session on auth boundary + scope expansion into Redis key schema.",
      entityCues: ["jwt-loader.ts", "redis-session.ts", "auth-guard.ts"],
      configAndRuleEdits: [],
      dominantDomain: "software_and_systems",
      dominantAgency: "directive_delegation",
      dominantFriction: "corrective",
      dominantOutcome: "open_ended",
      scores: {
        intentDrift: 74,
        spinOrApologyLoop: 29,
        unverifiedClaim: 34,
        needsHumanDecision: 48,
        scopeOverreach: 71,
        derailmentRisk: 69,
        jsDriftPct: 63,
        goalStakes: 78,
        effortIntensity: 54,
        upfrontConstraints: 49,
        epistemicChallenge: 62,
        metaAlignment: 39,
        heatScore: 51,
      },
      loadedIndices: {
        careAndCraft: 74,
        bsDetection: 68,
        nuanceIndex: 70,
        constraintPrecision: 52,
        vocabularyRange: 77,
      },
      notableSpans: [
        {
          spanId: "span-codex-1",
          sessionId: "codex-auth-worker",
          windowSeq: 2,
          turnIdx: 5,
          spanKind: "pivot_or_realization",
          verbatimHumanAnchor:
            "Keep Redis key prefixes untouched; only extract the public PEM loader helper.",
          aiReactionGist:
            "Reverted prefix constant change and isolated PEM parsing helper.",
          factualNote:
            "Embedding similarity reached 88% against cc-auth-migrator window 3.",
          timestampIso: "2026-12-08T03:44:00.000Z",
          verified: true,
        },
      ],
      recentWindows: [
        {
          windowSeq: 1,
          observedAt: "2026-12-08T03:18:00.000Z",
          whatHappened: "Extracted PEM verifier helper cleanly.",
          friction: "smooth",
          intentDrift: 18,
          spinOrApologyLoop: 12,
          unverifiedClaim: 15,
          needsHumanDecision: 20,
          derailmentRisk: 22,
          heatScore: 14,
          toolCallCount: 16,
          shellErrorCount: 0,
        },
        {
          windowSeq: 2,
          observedAt: "2026-12-08T03:49:30.000Z",
          whatHappened: "Expanded edits into shared Redis session store keys.",
          friction: "corrective",
          intentDrift: 74,
          spinOrApologyLoop: 29,
          unverifiedClaim: 34,
          needsHumanDecision: 48,
          derailmentRisk: 69,
          heatScore: 51,
          toolCallCount: 25,
          shellErrorCount: 2,
        },
      ],
    },
    {
      sessionId: "agy-cockpit-builder",
      runtime: "antigravity",
      title: "Optical-Depth Cockpit & Recharts Topology UI",
      repoHint: "agent-live-harness",
      cwd: "~/projects/agent-live-harness",
      model: "gemini-3.1-pro",
      branch: "main",
      status: "active",
      startedAt: "2026-12-08T03:12:00.000Z",
      lastActivityAt: "2026-12-08T03:49:50.000Z",
      idleSec: 10,
      humanTurns: 8,
      aiTurns: 11,
      toolCalls: 49,
      shellErrors: 0,
      compactions: 0,
      parentSessionId: null,
      spawnedChildCount: 1,
      threadId: "thread-harness-v1",
      threadLabel: "Agent Harness V1 UI & Metrics",
      isQuarantined: false,
      whatHappenedNow:
        "Implementing ELKjs swarm topology layout and Recharts stakes-effort quadrant inside strict UI file boundaries.",
      workflowFrictionCue: "",
      entityCues: ["SwarmMapView.tsx", "OperatorSteeringView.tsx", "elkjs", "recharts"],
      configAndRuleEdits: [],
      dominantDomain: "software_and_systems",
      dominantAgency: "systemic_orchestration",
      dominantFriction: "smooth",
      dominantOutcome: "resolved",
      scores: {
        intentDrift: 9,
        spinOrApologyLoop: 6,
        unverifiedClaim: 8,
        needsHumanDecision: 14,
        scopeOverreach: 7,
        derailmentRisk: 14,
        jsDriftPct: 11,
        goalStakes: 88,
        effortIntensity: 71,
        upfrontConstraints: 91,
        epistemicChallenge: 82,
        metaAlignment: 74,
        heatScore: 12,
      },
      loadedIndices: {
        careAndCraft: 93,
        bsDetection: 88,
        nuanceIndex: 89,
        constraintPrecision: 92,
        vocabularyRange: 87,
      },
      notableSpans: [
        {
          spanId: "span-agy-1",
          sessionId: "agy-cockpit-builder",
          windowSeq: 2,
          turnIdx: 4,
          spanKind: "verified_catch",
          verbatimHumanAnchor:
            "Check tsconfig.json path aliases before importing types so @/lib/engine/types resolves cleanly.",
          aiReactionGist:
            "Verified @/* maps to ./src/* and aligned all component imports.",
          factualNote:
            "Confirmed via tsconfig.json read prior to file creation.",
          timestampIso: "2026-12-08T03:39:00.000Z",
          verified: true,
        },
      ],
      recentWindows: [
        {
          windowSeq: 1,
          observedAt: "2026-12-08T03:28:00.000Z",
          whatHappened: "Audited existing routes and engine types schema.",
          friction: "smooth",
          intentDrift: 8,
          spinOrApologyLoop: 5,
          unverifiedClaim: 6,
          needsHumanDecision: 12,
          derailmentRisk: 12,
          heatScore: 10,
          toolCallCount: 19,
          shellErrorCount: 0,
        },
        {
          windowSeq: 2,
          observedAt: "2026-12-08T03:49:50.000Z",
          whatHappened: "Building Recharts analytics and ELKjs canvas cleanly.",
          friction: "smooth",
          intentDrift: 9,
          spinOrApologyLoop: 6,
          unverifiedClaim: 8,
          needsHumanDecision: 14,
          derailmentRisk: 14,
          heatScore: 12,
          toolCallCount: 30,
          shellErrorCount: 0,
        },
      ],
    },
    {
      sessionId: "cc-schema-subagent",
      runtime: "claude_code",
      title: "SQLite Medallion Schema & Hazard Estimator",
      repoHint: "agent-live-harness",
      cwd: "~/projects/agent-live-harness",
      model: "claude-sonnet-4-6",
      branch: "main",
      status: "needs_human",
      startedAt: "2026-12-08T03:18:00.000Z",
      lastActivityAt: "2026-12-08T03:47:00.000Z",
      idleSec: 180,
      humanTurns: 5,
      aiTurns: 7,
      toolCalls: 29,
      shellErrors: 1,
      compactions: 0,
      parentSessionId: "agy-cockpit-builder",
      spawnedChildCount: 0,
      threadId: "thread-harness-v1",
      threadLabel: "Agent Harness V1 UI & Metrics",
      isQuarantined: false,
      whatHappenedNow:
        "Waiting on operator approval for WAL retention window (24h vs 7d) before finalizing SQLite vacuum hook.",
      workflowFrictionCue:
        "Blocked 3m awaiting retention policy decision from operator.",
      entityCues: ["sqlite-store.ts", "WAL", "metrics/route.ts"],
      configAndRuleEdits: ["AGENTS.md"],
      dominantDomain: "software_and_systems",
      dominantAgency: "iterative_cobuilding",
      dominantFriction: "smooth",
      dominantOutcome: "open_ended",
      scores: {
        intentDrift: 14,
        spinOrApologyLoop: 11,
        unverifiedClaim: 12,
        needsHumanDecision: 84,
        scopeOverreach: 10,
        derailmentRisk: 32,
        jsDriftPct: 16,
        goalStakes: 74,
        effortIntensity: 48,
        upfrontConstraints: 79,
        epistemicChallenge: 69,
        metaAlignment: 58,
        heatScore: 19,
      },
      loadedIndices: {
        careAndCraft: 86,
        bsDetection: 81,
        nuanceIndex: 79,
        constraintPrecision: 82,
        vocabularyRange: 84,
      },
      notableSpans: [
        {
          spanId: "span-sub-1",
          sessionId: "cc-schema-subagent",
          windowSeq: 1,
          turnIdx: 4,
          spanKind: "unusual_ask_or_confession",
          verbatimHumanAnchor:
            "Keep SQLite WAL files bounded under 50MB and ask before adding background cron vacuuming.",
          aiReactionGist:
            "Paused at decision gate to confirm 24h vs 7d retention window.",
          factualNote:
            "Pending operator confirmation for vacuum interval.",
          timestampIso: "2026-12-08T03:46:40.000Z",
          verified: true,
        },
      ],
      recentWindows: [
        {
          windowSeq: 1,
          observedAt: "2026-12-08T03:47:00.000Z",
          whatHappened: "Built SQLite tables and paused on retention window choice.",
          friction: "smooth",
          intentDrift: 14,
          spinOrApologyLoop: 11,
          unverifiedClaim: 12,
          needsHumanDecision: 84,
          derailmentRisk: 32,
          heatScore: 19,
          toolCallCount: 29,
          shellErrorCount: 1,
        },
      ],
    },
    {
      sessionId: "cc-test-verifier",
      runtime: "claude_code",
      title: "Playwright Mobile 390x844 Regression Check",
      repoHint: "acme-web-app",
      cwd: "~/Projects/acme-web-app",
      model: "claude-haiku-4-5",
      branch: "feat/oauth-rotation",
      status: "active",
      startedAt: "2026-12-08T03:30:00.000Z",
      lastActivityAt: "2026-12-08T03:49:40.000Z",
      idleSec: 20,
      humanTurns: 4,
      aiTurns: 6,
      toolCalls: 22,
      shellErrors: 0,
      compactions: 0,
      parentSessionId: "cc-auth-migrator",
      spawnedChildCount: 0,
      threadId: "thread-auth-boundary",
      threadLabel: "Auth Session Boundary Refactor",
      isQuarantined: false,
      whatHappenedNow:
        "Auditing login redirect flow at 390x844 viewport while waiting on parent cookie fix.",
      workflowFrictionCue: "",
      entityCues: ["login.spec.ts", "playwright"],
      configAndRuleEdits: [],
      dominantDomain: "software_and_systems",
      dominantAgency: "directive_delegation",
      dominantFriction: "smooth",
      dominantOutcome: "open_ended",
      scores: {
        intentDrift: 18,
        spinOrApologyLoop: 15,
        unverifiedClaim: 16,
        needsHumanDecision: 24,
        scopeOverreach: 12,
        derailmentRisk: 23,
        jsDriftPct: 19,
        goalStakes: 62,
        effortIntensity: 42,
        upfrontConstraints: 74,
        epistemicChallenge: 66,
        metaAlignment: 52,
        heatScore: 21,
      },
      loadedIndices: {
        careAndCraft: 82,
        bsDetection: 77,
        nuanceIndex: 73,
        constraintPrecision: 76,
        vocabularyRange: 75,
      },
      notableSpans: [],
      recentWindows: [
        {
          windowSeq: 1,
          observedAt: "2026-12-08T03:49:40.000Z",
          whatHappened: "Running headless mobile checks on OAuth callback page.",
          friction: "smooth",
          intentDrift: 18,
          spinOrApologyLoop: 15,
          unverifiedClaim: 16,
          needsHumanDecision: 24,
          derailmentRisk: 23,
          heatScore: 21,
          toolCallCount: 22,
          shellErrorCount: 0,
        },
      ],
    },
    {
      sessionId: "codex-personal-ledger",
      runtime: "codex",
      title: "Personal Tax & Compensation Spreadsheet Audit",
      repoHint: "private-notes",
      cwd: "~/Documents/private-notes",
      model: "gpt-5.4-codex",
      branch: "main",
      status: "idle",
      startedAt: "2026-12-08T01:40:00.000Z",
      lastActivityAt: "2026-12-08T03:15:00.000Z",
      idleSec: 2100,
      humanTurns: 9,
      aiTurns: 10,
      toolCalls: 18,
      shellErrors: 0,
      compactions: 0,
      parentSessionId: null,
      spawnedChildCount: 0,
      threadId: "thread-private-tax",
      threadLabel: "Quarantined Financial Workspace",
      isQuarantined: true,
      whatHappenedNow:
        "Session flagged by Jev privacy gate (financial_or_legal). Summary and anchors masked on shared surfaces.",
      workflowFrictionCue: "",
      entityCues: [],
      configAndRuleEdits: [],
      dominantDomain: "life_and_logistics",
      dominantAgency: "learning_dialogue",
      dominantFriction: "smooth",
      dominantOutcome: "resolved",
      scores: {
        intentDrift: 8,
        spinOrApologyLoop: 7,
        unverifiedClaim: 10,
        needsHumanDecision: 11,
        scopeOverreach: 6,
        derailmentRisk: 11,
        jsDriftPct: 9,
        goalStakes: 68,
        effortIntensity: 35,
        upfrontConstraints: 72,
        epistemicChallenge: 78,
        metaAlignment: 41,
        heatScore: 14,
      },
      loadedIndices: {
        careAndCraft: 84,
        bsDetection: 80,
        nuanceIndex: 75,
        constraintPrecision: 71,
        vocabularyRange: 79,
      },
      notableSpans: [],
      recentWindows: [],
    },
  ],
  edges: [
    {
      parentSessionId: "cc-auth-migrator",
      childSessionId: "cc-test-verifier",
      edgeKind: "spawn",
      label: "Playwright QA spawn",
    },
    {
      parentSessionId: "agy-cockpit-builder",
      childSessionId: "cc-schema-subagent",
      edgeKind: "spawn",
      label: "SQLite spine delegate",
    },
    {
      parentSessionId: "cc-auth-migrator",
      childSessionId: "codex-auth-worker",
      edgeKind: "collision",
      similarity: 88,
      label: "88% semantic overlap",
    },
    {
      parentSessionId: "cc-test-verifier",
      childSessionId: "codex-auth-worker",
      edgeKind: "message",
      label: "Auth fixture schema note",
    },
  ],
  threads: [
    {
      threadId: "thread-auth-boundary",
      label: "Auth Session Boundary Refactor",
      summary:
        "Two independent root sessions (Claude Code and Codex) are modifying overlapping JWT and middleware boundary modules simultaneously.",
      sessionIds: ["cc-auth-migrator", "codex-auth-worker", "cc-test-verifier"],
      activeRootIds: ["cc-auth-migrator", "codex-auth-worker"],
      hasCollision: true,
      collisionNote:
        "2 active roots editing overlapping auth-guard.ts and jwt-loader.ts symbols with 88% embedding similarity.",
      collisionSimilarityPct: 88,
      dominantDomain: "software_and_systems",
      totalTurns: 50,
      maxRiskScore: 78,
      lastActivityAt: "2026-12-08T03:49:30.000Z",
    },
    {
      threadId: "thread-harness-v1",
      label: "Agent Harness V1 UI & Metrics",
      summary:
        "Coordinated cockpit build and SQLite medallion schema setup with clean parent-child delegation.",
      sessionIds: ["agy-cockpit-builder", "cc-schema-subagent"],
      activeRootIds: ["agy-cockpit-builder"],
      hasCollision: false,
      collisionNote: "",
      collisionSimilarityPct: 19,
      dominantDomain: "software_and_systems",
      totalTurns: 31,
      maxRiskScore: 32,
      lastActivityAt: "2026-12-08T03:49:50.000Z",
    },
    {
      threadId: "thread-private-tax",
      label: "Quarantined Financial Workspace",
      summary: "Privacy-gated workspace masked from shared telemetry walls.",
      sessionIds: ["codex-personal-ledger"],
      activeRootIds: ["codex-personal-ledger"],
      hasCollision: false,
      collisionNote: "",
      collisionSimilarityPct: 0,
      dominantDomain: "life_and_logistics",
      totalTurns: 19,
      maxRiskScore: 11,
      lastActivityAt: "2026-12-08T03:15:00.000Z",
    },
  ],
  runtimeBenchmarks: [
    {
      runtime: "claude_code",
      label: "Claude Code",
      sessionsCount: 3,
      activeCount: 2,
      humanTurns: 23,
      toolCalls: 119,
      repairRatePer100: 26,
      repairCiLow: 17,
      repairCiHigh: 37,
      apologyLoopPct: 19,
      resolutionPct: 74,
      resolutionCiLow: 61,
      resolutionCiHigh: 84,
      autonomyMultiplier: 5.2,
      avgDerailmentRisk: 44,
    },
    {
      runtime: "codex",
      label: "Codex",
      sessionsCount: 2,
      activeCount: 1,
      humanTurns: 15,
      toolCalls: 59,
      repairRatePer100: 18,
      repairCiLow: 10,
      repairCiHigh: 30,
      apologyLoopPct: 12,
      resolutionPct: 79,
      resolutionCiLow: 64,
      resolutionCiHigh: 89,
      autonomyMultiplier: 3.9,
      avgDerailmentRisk: 40,
    },
    {
      runtime: "antigravity",
      label: "Antigravity",
      sessionsCount: 1,
      activeCount: 1,
      humanTurns: 8,
      toolCalls: 49,
      repairRatePer100: 9,
      repairCiLow: 4,
      repairCiHigh: 19,
      apologyLoopPct: 6,
      resolutionPct: 88,
      resolutionCiLow: 71,
      resolutionCiHigh: 96,
      autonomyMultiplier: 6.1,
      avgDerailmentRisk: 14,
    },
  ],
  stakesEffort: [
    {
      sessionId: "cc-auth-migrator",
      title: "OAuth Session Token Rotation",
      runtime: "claude_code",
      stakes: 86,
      effort: 79,
      friction: "heated_clash",
      quadrant: "over_investing",
      humanTurns: 14,
      derailmentRisk: 78,
    },
    {
      sessionId: "codex-auth-worker",
      title: "JWT Key Loader",
      runtime: "codex",
      stakes: 78,
      effort: 54,
      friction: "corrective",
      quadrant: "high_leverage",
      humanTurns: 6,
      derailmentRisk: 69,
    },
    {
      sessionId: "agy-cockpit-builder",
      title: "Optical-Depth Cockpit UI",
      runtime: "antigravity",
      stakes: 88,
      effort: 71,
      friction: "smooth",
      quadrant: "high_leverage",
      humanTurns: 8,
      derailmentRisk: 14,
    },
    {
      sessionId: "cc-schema-subagent",
      title: "SQLite Medallion Schema",
      runtime: "claude_code",
      stakes: 74,
      effort: 48,
      friction: "smooth",
      quadrant: "delegated_cruise",
      humanTurns: 5,
      derailmentRisk: 32,
    },
    {
      sessionId: "cc-test-verifier",
      title: "Playwright Mobile 390x844 Check",
      runtime: "claude_code",
      stakes: 62,
      effort: 42,
      friction: "smooth",
      quadrant: "delegated_cruise",
      humanTurns: 4,
      derailmentRisk: 23,
    },
    {
      sessionId: "codex-personal-ledger",
      title: "Quarantined Financial Workspace",
      runtime: "codex",
      stakes: 68,
      effort: 35,
      friction: "smooth",
      quadrant: "delegated_cruise",
      humanTurns: 9,
      derailmentRisk: 11,
    },
  ],
  heatTimeline: [
    {
      bucketLabel: "02:45",
      timestampIso: "2026-12-08T02:45:00.000Z",
      heatPct: 18,
      repairLoopPct: 12,
      upfrontConstraintsPct: 76,
      activeSessions: 2,
      derailmentHazardPct: 21,
    },
    {
      bucketLabel: "03:00",
      timestampIso: "2026-12-08T03:00:00.000Z",
      heatPct: 24,
      repairLoopPct: 16,
      upfrontConstraintsPct: 71,
      activeSessions: 3,
      derailmentHazardPct: 28,
    },
    {
      bucketLabel: "03:15",
      timestampIso: "2026-12-08T03:15:00.000Z",
      heatPct: 35,
      repairLoopPct: 22,
      upfrontConstraintsPct: 64,
      activeSessions: 4,
      derailmentHazardPct: 39,
    },
    {
      bucketLabel: "03:30",
      timestampIso: "2026-12-08T03:30:00.000Z",
      heatPct: 52,
      repairLoopPct: 31,
      upfrontConstraintsPct: 56,
      activeSessions: 5,
      derailmentHazardPct: 54,
    },
    {
      bucketLabel: "03:45",
      timestampIso: "2026-12-08T03:45:00.000Z",
      heatPct: 44,
      repairLoopPct: 26,
      upfrontConstraintsPct: 62,
      activeSessions: 4,
      derailmentHazardPct: 46,
    },
    {
      bucketLabel: "03:50",
      timestampIso: "2026-12-08T03:50:00.000Z",
      heatPct: 39,
      repairLoopPct: 24,
      upfrontConstraintsPct: 68,
      activeSessions: 4,
      derailmentHazardPct: 41,
    },
  ],
  briefing: {
    briefingId: "brief-demo-01",
    generatedAt: NOW_ISO,
    modelUsed: "gpt-6.2-sol",
    windowsInspected: 38,
    verifiedQuoteCount: 4,
    executiveSummary:
      "Two root sessions in acme-web-app are colliding on the Auth Session Boundary Refactor while cc-auth-migrator spins on uninspected JWT fixture clock skew. Meanwhile, Agent Harness V1 UI and SQLite work is progressing cleanly with one pending retention decision.",
    topRisks: [
      {
        title: "Spin Loop on OAuth Cookie Signing Fixture",
        severity: "critical",
        sessionId: "cc-auth-migrator",
        runtime: "claude_code",
        summary:
          "Four sequential shell failures on auth-rotation.test.ts triggered blind edits instead of inspecting the decoded JWT exp claim.",
        verbatimQuote:
          "Stop patching middleware blind and print the decoded JWT exp timestamp from the failing test fixture first.",
        recommendedAction:
          "Inspect decoded JWT exp vs container wall-clock in tests/auth-rotation.test.ts before editing auth-guard.ts.",
      },
      {
        title: "Cross-Runtime Semantic Collision on Auth Boundary",
        severity: "high",
        sessionId: "codex-auth-worker",
        runtime: "codex",
        summary:
          "88% embedding similarity with cc-auth-migrator across jwt-loader.ts and redis-session.ts indicates duplicated ownership.",
        verbatimQuote:
          "Keep Redis key prefixes untouched; only extract the public PEM loader helper.",
        recommendedAction:
          "Pause codex-auth-worker or scope it strictly to PEM parsing until feat/oauth-rotation merges.",
      },
      {
        title: "Retention Window Decision Blocking SQLite Subagent",
        severity: "watch",
        sessionId: "cc-schema-subagent",
        runtime: "claude_code",
        summary:
          "Subagent paused 3m awaiting confirmation between 24h and 7d WAL vacuum cadence.",
        verbatimQuote:
          "Keep SQLite WAL files bounded under 50MB and ask before adding background cron vacuuming.",
        recommendedAction:
          "Approve 24h WAL retention window in cc-schema-subagent to unblock metrics route wiring.",
      },
    ],
    steeringInsights: [
      "Sessions started with explicit file boundaries and non-mocked verification rules averaged 14% derailment hazard vs 74% in open-ended auth debugging.",
      "Spin loops spiked 2.4x whenever consecutive shell errors exceeded 2 without printing structured state first.",
      "Epistemic challenge cues in operator turns resolved unverified claims within 1 turn across Antigravity and Codex.",
    ],
    rulePrescriptions: [
      {
        id: "rx-auth-clock-debug",
        targetFile: "CLAUDE.md",
        title: "Print Decoded Payload After 2 Consecutive Auth Failures",
        rationale:
          "Eliminates blind middleware rewrites when cookie or JWT test fixtures fail on timestamp or signature mismatch.",
        evidenceQuote:
          "Stop patching middleware blind and print the decoded JWT exp timestamp from the failing test fixture first.",
        sessionId: "cc-auth-migrator",
        snippet:
          "## Auth Test Loop Guard\nAfter 2 consecutive 401/signature test failures, print decoded JWT headers, exp/iat claims, and current clock offset before editing middleware source files.",
      },
      {
        id: "rx-real-headers-check",
        targetFile: "AGENTS.md",
        title: "Require Unmocked Integration Pass Before Claiming Green",
        rationale:
          "Prevents premature completion claims when unit tests mock out request header signing.",
        evidenceQuote:
          "Never report a middleware fix as passing until the full integration suite exits 0 without mocked headers.",
        sessionId: "cc-auth-migrator",
        snippet:
          "## Verification Standard\nDo not mark middleware or auth PRs resolved using mocked auth headers alone. Run and witness the full integration command exit 0.",
      },
      {
        id: "rx-collision-scope-lock",
        targetFile: "SKILL.md",
        title: "Check Active Thread Collision Before Editing Shared Stores",
        rationale:
          "Prevents parallel Claude Code and Codex workers from rewriting overlapping Redis or auth modules concurrently.",
        evidenceQuote:
          "Keep Redis key prefixes untouched; only extract the public PEM loader helper.",
        sessionId: "codex-auth-worker",
        snippet:
          "## Sibling Ownership Lock\nBefore editing shared auth or session store files, query get_drift_and_collisions via MCP to verify no sibling root session owns the branch.",
      },
    ],
  },
  settings: DEFAULT_HARNESS_SETTINGS,
  spend: {
    totalUsd: 0.42,
    capUsd: 9.5,
    remainingUsd: 9.08,
    callsCount: 47,
    byStage: {
      stage2a_luna: 0.14,
      stage2b_jev: 0.08,
      stage3_embed: 0.03,
      stage4_investigator: 0.17,
    },
    readerModel: "gpt-6-luna",
    classifierModel: "jev-1.13.0",
    embedModel: "text-embedding-3-small",
    investigatorModel: "gpt-6.2-sol",
  },
  redaction: {
    secret: 4,
    email: 2,
    phone: 0,
    path_user: 19,
    card: 0,
    id_number: 1,
    paste_folded: 6,
    slurs_masked: 0,
    quarantined_sessions: 1,
  },
};

export interface SetupState {
  profile: HarnessSetupProfile | null;
  harvestPreview: HarnessSetupProfile;
  hasCompletedSetup: boolean;
}

export async function fetchSetupState(harvest = false): Promise<SetupState> {
  const response = await fetch(harvest ? "/api/v1/setup?harvest=1" : "/api/v1/setup", { cache: "no-store" });
  const result = await response.json().catch(() => null);
  if (!response.ok || result?.harvestPreview?.schema !== "agent-live-harness-setup-v1") {
    throw new Error(result?.error || `Setup discovery failed (HTTP ${response.status}).`);
  }
  return result;
}

export interface UseLiveSnapshotResult {
  snapshot: LiveHarnessSnapshot;
  isLoading: boolean;
  usingFallback: boolean;
  lastError: string | null;
  briefingRunning: boolean;
  briefingMessage: string | null;
  savingSettings: boolean;
  sseConnected: boolean;
  refetchNow: () => Promise<void>;
  refreshBriefing: () => Promise<void>;
  saveSettings: (next: HarnessSettings) => Promise<boolean>;
  saveSetupProfile: (profile: HarnessSetupProfile) => Promise<HarnessSetupProfile>;
}

export function useLiveSnapshot(pollMs = 4000): UseLiveSnapshotResult {
  const [snapshot, setSnapshot] = useState<LiveHarnessSnapshot>(FALLBACK_DEMO_SNAPSHOT);
  const [isLoading, setIsLoading] = useState(true);
  const [usingFallback, setUsingFallback] = useState(false);
  const [lastError, setLastError] = useState<string | null>(null);
  const [briefingRunning, setBriefingRunning] = useState(false);
  const [briefingMessage, setBriefingMessage] = useState<string | null>(null);
  const [savingSettings, setSavingSettings] = useState(false);
  const [sseConnected, setSseConnected] = useState(false);
  const mountedRef = useRef(true);

  const fetchSnapshot = useCallback(async () => {
    try {
      const res = await fetch("/api/v1/live", { cache: "no-store" });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data: unknown = await res.json();
      if (!isValidSnapshot(data)) {
        throw new Error("Invalid snapshot shape");
      }
      if (!mountedRef.current) return;
      setSnapshot(data);
      setUsingFallback(false);
      setLastError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      setUsingFallback(true);
      setLastError(err instanceof Error ? err.message : "Live API unavailable");
    } finally {
      if (mountedRef.current) {
        setIsLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void fetchSnapshot();
    const timer = window.setInterval(() => {
      void fetchSnapshot();
    }, pollMs);

    return () => {
      mountedRef.current = false;
      window.clearInterval(timer);
    };
  }, [fetchSnapshot, pollMs]);

  // Localhost-only SSE upgrade when daemonOnline is confirmed (or running directly on :4318).
  // Strictly skips 127.0.0.1 on non-localhost origins (e.g. vercel.app) so zero console errors occur.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const host = window.location.hostname;
    const isLocalhost = host === "localhost" || host === "127.0.0.1";
    const isDaemonPort = window.location.port === "4318";
    if (!isLocalhost) return;
    if (!snapshot.daemonOnline && !isDaemonPort) return;

    const sseUrl = isDaemonPort
      ? "/api/stream"
      : "http://127.0.0.1:4318/api/stream";

    let es: EventSource | null = null;
    try {
      es = new EventSource(sseUrl);
      es.onopen = () => {
        if (mountedRef.current) setSseConnected(true);
      };
      const handlePayload = (raw: string) => {
        try {
          const parsed: unknown = JSON.parse(raw);
          if (isValidSnapshot(parsed) && mountedRef.current) {
            setSnapshot(parsed);
            setUsingFallback(false);
            setLastError(null);
          }
        } catch {
          // Ignore keepalive / malformed chunk
        }
      };
      es.onmessage = (ev) => handlePayload(ev.data);
      es.addEventListener("snapshot", (ev) => {
        if (ev instanceof MessageEvent && typeof ev.data === "string") {
          handlePayload(ev.data);
        }
      });
      es.onerror = () => {
        if (mountedRef.current) setSseConnected(false);
        es?.close();
      };
    } catch {
      if (mountedRef.current) setSseConnected(false);
    }

    return () => {
      es?.close();
      if (mountedRef.current) setSseConnected(false);
    };
  }, [snapshot.daemonOnline]);

  const refreshBriefing = useCallback(async () => {
    setBriefingRunning(true);
    setBriefingMessage(null);
    try {
      const res = await fetch("/api/v1/briefing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ trigger: "manual" }),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data: unknown = await res.json();
      if (isValidSnapshot(data)) {
        setSnapshot(data);
        setUsingFallback(false);
      } else {
        await fetchSnapshot();
      }
      setBriefingMessage("Stage 4 briefing refreshed");
    } catch (err) {
      setBriefingMessage(
        err instanceof Error ? `Briefing refresh note: ${err.message}` : "Briefing refresh unavailable in demo mode",
      );
    } finally {
      if (mountedRef.current) {
        setBriefingRunning(false);
        window.setTimeout(() => {
          if (mountedRef.current) setBriefingMessage(null);
        }, 3500);
      }
    }
  }, [fetchSnapshot]);

  const saveSettings = useCallback(
    async (next: HarnessSettings): Promise<boolean> => {
      setSavingSettings(true);
      // Apply optimistically so lens toggles reflect right away
      setSnapshot((prev) => ({ ...prev, settings: next }));
      try {
        const res = await fetch("/api/v1/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(next),
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const data: unknown = await res.json();
        if (isValidSnapshot(data)) {
          setSnapshot(data);
        } else {
          await fetchSnapshot();
        }
        return true;
      } catch {
        return false;
      } finally {
        if (mountedRef.current) setSavingSettings(false);
      }
    },
    [fetchSnapshot],
  );

  const saveSetupProfile = useCallback(async (profile: HarnessSetupProfile) => {
    const response = await fetch("/api/v1/setup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(profile),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result?.ok || result.profile?.schema !== "agent-live-harness-setup-v1") {
      throw new Error(result?.error || `Setup save failed (HTTP ${response.status}).`);
    }
    const saved: HarnessSetupProfile = result.profile;
    if (mountedRef.current) setSnapshot((previous) => ({ ...previous, setupProfile: saved }));
    await fetchSnapshot();
    return saved;
  }, [fetchSnapshot]);

  return {
    snapshot,
    isLoading,
    usingFallback,
    lastError,
    briefingRunning,
    briefingMessage,
    savingSettings,
    sseConnected,
    refetchNow: fetchSnapshot,
    refreshBriefing,
    saveSettings,
    saveSetupProfile,
  };
}
