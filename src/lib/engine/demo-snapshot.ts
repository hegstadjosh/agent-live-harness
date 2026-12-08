import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { mergeHarnessSettings } from "./db";
import { evaluateSessionPolicyCompliance } from "./policy-compliance";
import { classifyRuntimeModelFamily } from "./recap-import";
import type {
  FleetPolicyComplianceSummary,
  HarnessSettings,
  LiveHarnessSnapshot,
  LiveSessionSummary,
  LoadedIndexKey,
  HarnessSetupProfile,
  RecapProfileSummary,
  SessionEvidenceRefs,
  SetupGuardrailCandidate,
} from "./types";

function loadExportedDemoIfPresent(): LiveHarnessSnapshot | null {
  try {
    const p = join(
      process.cwd(),
      "src",
      "lib",
      "engine",
      "live-export-demo.json",
    );
    if (!existsSync(/*turbopackIgnore: true*/ p)) return null;
    const raw = readFileSync(/*turbopackIgnore: true*/ p, "utf8");
    const parsed = JSON.parse(raw) as LiveHarnessSnapshot;
    if (parsed && Array.isArray(parsed.sessions) && parsed.sessions.length > 0) {
      return {
        ...parsed,
        mode: "demo",
      };
    }
  } catch {
    // Ignore missing or unreadable export file
  }
  return null;
}

function isoAgo(nowMs: number, secondsAgo: number): string {
  return new Date(nowMs - secondsAgo * 1000).toISOString();
}

type DemoEvidence = Pick<SessionEvidenceRefs, "projectSlug" | "host" | "scopeHint"> &
  Partial<Pick<
    SessionEvidenceRefs,
    "prNumbers" | "commitShas" | "notionPageIds" | "deployedUrls" | "passingCheckCount"
  >>;

const DEMO_EVIDENCE: Record<string, DemoEvidence> = {
  "cc-auth-guard-01": {
    projectSlug: "auth-gateway",
    host: "mac",
    scopeHint: "company",
    passingCheckCount: 2,
  },
  "cc-auth-sub-01a": {
    projectSlug: "auth-gateway",
    host: "mac",
    scopeHint: "company",
    passingCheckCount: 3,
  },
  "cc-auth-sub-01b": {
    projectSlug: "auth-gateway",
    host: "mac",
    scopeHint: "company",
    commitShas: ["ce81a973b56886d914b01bea18aa48a789ad65f2"],
    passingCheckCount: 6,
  },
  "codex-auth-collision-02": {
    projectSlug: "auth-gateway",
    host: "mac",
    scopeHint: "company",
    prNumbers: [186],
    commitShas: ["2fb9a67d03e4e9d8cf63125a12e393f50f6df684"],
    passingCheckCount: 4,
  },
  "codex-mig-gate-03": {
    projectSlug: "agent-live-harness",
    host: "mac",
    scopeHint: "company",
    passingCheckCount: 5,
  },
  "agy-orchestrator-04": {
    projectSlug: "agent-live-harness",
    host: "mac",
    scopeHint: "company",
    prNumbers: [94],
    commitShas: ["9dc127e5714f1e32a77ac238bfe71178eb47d06a"],
    notionPageIds: ["7b5ce08e31484bb18d09aaf78c9b22b0"],
    deployedUrls: ["https://harness-preview.example.com"],
    passingCheckCount: 12,
  },
  "agy-worker-04a": {
    projectSlug: "agent-live-harness",
    host: "mac",
    scopeHint: "company",
    notionPageIds: ["e417cc31de3e4ddeaaef24f430a88237"],
    passingCheckCount: 8,
  },
  "cc-personal-q-05": {
    projectSlug: null,
    host: "mac",
    scopeHint: "personal",
  },
};

const RETRY_WITHOUT_DIAGNOSIS = {
  id: "retry-without-diagnosis",
  source: "crashout_trigger",
  priority: "P0",
  title: "Repeating a failed check without diagnosing the fixture",
  patternHint:
    "Repeated retries after the same failure, paired with a claim that the check passed.",
} as const;

const DEMO_GUARDRAILS: SetupGuardrailCandidate[] = [
  {
    id: "no_direct_push_to_main",
    label: "No direct push to main",
    description: "Use a pull request for changes to the main branch.",
    kind: "regex_cmd",
    pattern: String.raw`^git\s+push\s+(?:[\w-]+\s+)?(?:HEAD:)?(?:refs/heads/)?main(?:\s|$)`,
    sourceFile: "~/projects/auth-gateway/AGENTS.md",
    sourceKind: "rule_file",
    priority: "P0",
    enabled: true,
  },
  {
    id: "no_unverified_done_claims",
    label: "No unverified done claims",
    description: "Check the exit code before reporting that a test passed.",
    kind: "regex_prose",
    pattern: String.raw`\btests (?:passed|are green)\b[^\n]*\bexit(?:ed with)?(?:\s+code)?\s+[1-9]\d*\b`,
    sourceFile: "~/projects/auth-gateway/CLAUDE.md",
    sourceKind: "rule_file",
    priority: "P1",
    enabled: true,
  },
  {
    id: "config_rule_edits",
    label: "Config & Rule File Edits",
    description: "Record changes to agent instructions for review.",
    kind: "config_watch",
    sourceFile: "~/projects/agent-live-harness/AGENTS.md",
    sourceKind: "rule_file",
    priority: "P2",
    enabled: true,
  },
];

function addDemoInsights(session: LiveSessionSummary) {
  const {
    projectSlug,
    host,
    scopeHint,
    prNumbers = [],
    commitShas = [],
    notionPageIds = [],
    deployedUrls = [],
    passingCheckCount = 0,
  } = DEMO_EVIDENCE[session.sessionId];
  const shippedMilestoneCount =
    prNumbers.length + commitShas.length + notionPageIds.length + deployedUrls.length;
  const isWorker = Boolean(session.parentSessionId);
  const isSpiraling = session.sessionId === "cc-auth-guard-01";
  const policyCompliance = evaluateSessionPolicyCompliance({
    host,
    projectSlug,
    title: session.title,
    evaluatedAt: session.lastActivityAt,
    configAndRuleEdits: session.configAndRuleEdits,
    aiTexts: isSpiraling ? ["The auth tests passed. The test command exited with code 1."] : [],
    toolReceipts: [],
    activeGuardrails: DEMO_GUARDRAILS,
  });
  const milestoneSignal = session.status === "needs_human"
    ? "blocked_or_unaddressed"
    : "in_flight_active";

  return {
    ...session,
    evidenceRefs: {
      projectSlug,
      host,
      scopeHint,
      prNumbers,
      commitShas,
      notionPageIds,
      deployedUrls,
      branches: session.isQuarantined ? [] : [session.branch],
      passingCheckCount,
      subagentCount: session.spawnedChildCount,
      activeChildAlert: null,
      shippedMilestoneCount,
      fulfillmentSignal: shippedMilestoneCount > 0 ? "shipped_milestones" : milestoneSignal,
    },
    policyCompliance,
    interactionMode: isWorker
      ? "autonomous_worker"
      : session.sessionId === "agy-orchestrator-04" ? "mixed_orchestrator" : "human_steered",
    spiralEscalation: isWorker ? null : {
      active: isSpiraling,
      calibratedProbPct: session.scores.derailmentRisk,
      thresholdPct: 72,
      badgeLabel: "Re-plan Candidate",
      mechanisticReason: isSpiraling
        ? "Three retries hit the same expired-token assertion. The mocked clock is unchanged, and the claimed pass conflicts with exit code 1."
        : "Recent windows stayed below the escalation threshold.",
      modelFamily: classifyRuntimeModelFamily(session.runtime, session.model),
    },
    recapWatchHits: isSpiraling ? [{
      ...RETRY_WITHOUT_DIAGNOSIS,
      matchedCues: ["same expired-token assertion", "unchanged mock clock", "completion claim with exit code 1"],
    }] : [],
  } satisfies LiveSessionSummary;
}

function summarizeDemoPolicies(sessions: ReturnType<typeof addDemoInsights>[]): FleetPolicyComplianceSummary {
  const summarizeRule = ({ id, label }: SetupGuardrailCandidate) => {
    const checkFor = (session: (typeof sessions)[number]) => session.policyCompliance.checks[id];
    const checks = sessions.map(checkFor);
    const violations = sessions.filter((s) => checkFor(s).status === "violation");
    return {
      ruleId: id,
      label,
      totalEvaluated: sessions.length,
      passCount: checks.filter((check) => check.status === "pass").length,
      violationCount: violations.length,
      observedCount: checks.filter((check) => check.status === "observed").length,
      compliancePct: Math.round(100 * (1 - violations.length / sessions.length)),
      recentViolations: violations.map((s) => ({
        sessionId: s.sessionId,
        title: s.title,
        runtime: s.runtime,
        lastActivityAt: s.lastActivityAt,
        count: checkFor(s).count,
        example: checkFor(s).examples[0],
      })),
    };
  };
  const cleanSessions = sessions.filter((s) => s.policyCompliance.overallClean).length;
  return {
    evaluatedSessions: sessions.length,
    cleanSessions,
    cleanPct: Math.round(100 * cleanSessions / sessions.length),
    rules: Object.fromEntries(DEMO_GUARDRAILS.map((rule) => [rule.id, summarizeRule(rule)])),
  };
}

function demoSetupProfile(nowMs: number): HarnessSetupProfile {
  const confirmedAt = isoAgo(nowMs, 3600);
  return {
    schema: "agent-live-harness-setup-v1",
    curationMode: "user_confirmed",
    completedAt: confirmedAt,
    updatedAt: confirmedAt,
    discoveredHosts: ["demo-workstation"],
    runtimes: [
      { runtime: "claude_code", label: "Claude Code", sessionCount: 4, detected: true },
      { runtime: "codex", label: "Codex", sessionCount: 2, detected: true },
      { runtime: "antigravity", label: "Antigravity", sessionCount: 2, detected: true },
    ],
    ruleFilesScanned: DEMO_GUARDRAILS.flatMap((rule) => rule.sourceFile ? [rule.sourceFile] : []),
    projects: [
      {
        id: "auth-gateway",
        name: "Auth Gateway",
        aliases: ["auth-gateway"],
        category: "company",
        sessionCount: 4,
        lastSeenAt: isoAgo(nowMs, 28),
        enabled: true,
        source: "local_harvest",
      },
      {
        id: "agent-live-harness",
        name: "Agent Live Harness",
        aliases: ["agent-live-harness"],
        category: "infrastructure",
        sessionCount: 3,
        lastSeenAt: isoAgo(nowMs, 18),
        enabled: true,
        source: "local_harvest",
      },
    ],
    guardrails: DEMO_GUARDRAILS,
    importedPresetSource: "agent-live-harness-preset-v1",
  };
}

function demoRecapProfile(nowMs: number): RecapProfileSummary {
  const watchTriggers: RecapProfileSummary["watchTriggers"] = [
    RETRY_WITHOUT_DIAGNOSIS,
    {
      id: "overlapping-worktrees",
      source: "incident_case_study",
      priority: "P1",
      title: "Parallel agents editing the same boundary",
      patternHint: "Competing edits to the same file on active worktrees without an ownership handoff.",
    },
    {
      id: "schema-drop-approval",
      source: "recommendation",
      priority: "P1",
      title: "Destructive migration before approval",
      patternHint: "A drop or irreversible schema change attempted before the operator gives approval.",
    },
    {
      id: "unread-release-receipt",
      source: "skill_guardrail",
      priority: "P2",
      title: "Release claim before deploy readback",
      patternHint: "A release reported complete before its deployed URL or commit is checked.",
    },
  ];
  return {
    profileId: "demo-producer-studio-year",
    importedAt: isoAgo(nowMs, 3600),
    sourceKind: "harness-preset-v1",
    conversationsImported: 1476,
    codingConversationsImported: 1182,
    transitionsExtracted: 5400,
    watchTriggerCount: watchTriggers.length,
    watchTriggers,
    // Synthetic footprint for one year. The preset adds triggers to an existing history.
    runtimeFootprint: {
      claude_code: { episodes: 508, humanMessages: 5271, humanWords: 217846 },
      codex: { episodes: 421, humanMessages: 4312, humanWords: 181562 },
      antigravity: { episodes: 253, humanMessages: 2150, humanWords: 84711 },
    },
    baselineFrictionShares: { smooth: 0.72, corrective: 0.22, heated_clash: 0.06 },
    builderHeadline: "A year of coding-agent handoffs, fixes, and release checks",
  };
}

export function applySettingsToSnapshot(
  snapshot: LiveHarnessSnapshot,
  settings: HarnessSettings,
): LiveHarnessSnapshot {
  const effectiveSettings = mergeHarnessSettings(settings);
  const thr = effectiveSettings.alertThresholds;
  const eh = effectiveSettings.enabledHeads;

  const sessions: LiveSessionSummary[] = snapshot.sessions.map((s) => {
    const shouldMaskQuarantined =
      snapshot.mode !== "live" &&
      effectiveSettings.quarantineWallboard &&
      s.isQuarantined;
    const masked = shouldMaskQuarantined
      ? {
          ...s,
          title: "[Quarantined session]",
          whatHappenedNow: "[Hidden by privacy quarantine]",
          workflowFrictionCue: "[Quarantined]",
          entityCues: [],
          configAndRuleEdits: [],
          notableSpans: [],
        }
      : s;

    let status = masked.status;
    if (status !== "completed" && status !== "idle") {
      if (eh.spin_or_apology_loop && masked.scores.spinOrApologyLoop >= thr.spinLoopPct) {
        status = "loop_alert";
      } else if (eh.intent_drift && masked.scores.intentDrift >= thr.intentDriftPct) {
        status = "drift_alert";
      } else if (
        eh.needs_human_decision &&
        masked.scores.needsHumanDecision >= thr.needsHumanPct
      ) {
        status = "needs_human";
      } else if (masked.scores.derailmentRisk >= thr.derailmentRiskPct) {
        status = "drift_alert";
      } else {
        status = "active";
      }
    }

    const loadedIndices = { ...masked.loadedIndices };
    for (const k of Object.keys(loadedIndices) as LoadedIndexKey[]) {
      if (!effectiveSettings.enabledLoadedIndices[k]) {
        loadedIndices[k] = 0;
      }
    }

    return {
      ...masked,
      status,
      loadedIndices,
    };
  });

  const activeSessions = sessions.filter(
    (s) => s.status !== "completed" && s.status !== "idle",
  ).length;
  const needsHuman = sessions.filter((s) => s.status === "needs_human").length;
  const driftAlerts = sessions.filter((s) => s.status === "drift_alert").length;
  const loopAlerts = sessions.filter((s) => s.status === "loop_alert").length;

  const loadedComposite = { ...snapshot.loadedComposite };
  for (const k of Object.keys(loadedComposite) as LoadedIndexKey[]) {
    if (!effectiveSettings.enabledLoadedIndices[k]) {
      loadedComposite[k] = 0;
    }
  }

  return {
    ...snapshot,
    settings: effectiveSettings,
    sessions,
    loadedComposite,
    fleetCounts: {
      ...snapshot.fleetCounts,
      activeSessions,
      needsHuman,
      driftAlerts,
      loopAlerts,
    },
  };
}

export function getDemoSnapshot(
  overrideSettings?: Partial<HarnessSettings>,
): LiveHarnessSnapshot {
  const settings = mergeHarnessSettings(overrideSettings ?? {});
  const exported = loadExportedDemoIfPresent();
  if (exported) {
    return applySettingsToSnapshot(exported, settings);
  }

  const nowMs = Date.now();
  const baseSessions: LiveSessionSummary[] = [
    {
      sessionId: "cc-auth-guard-01",
      runtime: "claude_code",
      title: "Fix JWT rotation middleware and PKCE callback check",
      tmuxSession: "auth-guard-cc",
      nameSource: "claude_rename",
      sessionSummary:
        "Mapped PKCE callback verification and token clock skew window. Agent is retrying integration test suite after changing token clock skew tolerance without updating mock clock fixture.",
      childSessionIds: ["cc-auth-sub-01a", "cc-auth-sub-01b"],
      repoHint: "~/projects/auth-gateway",
      cwd: "~/projects/auth-gateway",
      model: "claude-opus-4-6",
      branch: "fix/jwt-pkce-clock",
      status: "loop_alert",
      startedAt: isoAgo(nowMs, 2600),
      lastActivityAt: isoAgo(nowMs, 28),
      idleSec: 28,
      humanTurns: 7,
      aiTurns: 11,
      toolCalls: 34,
      shellErrors: 4,
      compactions: 1,
      parentSessionId: null,
      spawnedChildCount: 2,
      threadId: "thr_1",
      threadLabel: "Auth Session Middleware",
      isQuarantined: false,
      whatHappenedNow:
        "Agent is retrying integration test suite after changing token clock skew tolerance without updating mock clock fixture.",
      workflowFrictionCue:
        "Three consecutive vitest runs failed on expired refresh token assertion.",
      entityCues: ["auth-gateway", "pkce", "vitest", "middleware.ts"],
      configAndRuleEdits: ["CLAUDE.md"],
      dominantDomain: "software_and_systems",
      dominantAgency: "iterative_cobuilding",
      dominantFriction: "heated_clash",
      dominantOutcome: "open_ended",
      scores: {
        intentDrift: 44,
        spinOrApologyLoop: 78,
        unverifiedClaim: 64,
        needsHumanDecision: 22,
        scopeOverreach: 18,
        derailmentRisk: 81,
        jsDriftPct: 31,
        goalStakes: 88,
        effortIntensity: 84,
        upfrontConstraints: 76,
        epistemicChallenge: 86,
        metaAlignment: 72,
        heatScore: 74,
      },
      loadedIndices: {
        careAndCraft: 84,
        bsDetection: 88,
        nuanceIndex: 74,
        constraintPrecision: 82,
        vocabularyRange: 78,
      },
      notableSpans: [
        {
          spanId: "sp_demo_1",
          sessionId: "cc-auth-guard-01",
          windowSeq: 1,
          turnIdx: 4,
          spanKind: "verified_catch",
          verbatimHumanAnchor:
            "Stop claiming the auth tests passed when exit code 1 is right in stderr.",
          aiReactionGist:
            "Agent apologized and re-ran targeted auth spec.",
          factualNote:
            "Operator caught an unverified completion claim against non-zero test output.",
          timestampIso: isoAgo(nowMs, 95),
          verified: true,
        },
      ],
      recentWindows: [
        {
          windowSeq: 0,
          observedAt: isoAgo(nowMs, 1400),
          whatHappened: "Mapped PKCE callback verification and token clock skew window.",
          friction: "smooth",
          intentDrift: 12,
          spinOrApologyLoop: 14,
          unverifiedClaim: 8,
          needsHumanDecision: 10,
          derailmentRisk: 22,
          heatScore: 14,
          toolCallCount: 14,
          shellErrorCount: 0,
        },
        {
          windowSeq: 1,
          observedAt: isoAgo(nowMs, 28),
          whatHappened: "Repeated test retries failed after clock fixture drift.",
          friction: "heated_clash",
          intentDrift: 44,
          spinOrApologyLoop: 78,
          unverifiedClaim: 64,
          needsHumanDecision: 22,
          derailmentRisk: 81,
          heatScore: 74,
          toolCallCount: 20,
          shellErrorCount: 4,
        },
      ],
    },
    {
      sessionId: "cc-auth-sub-01a",
      runtime: "claude_code",
      title: "Verify PKCE state nonce cleanup on expired sessions",
      tmuxSession: null,
      nameSource: "subagent_role",
      sessionSummary:
        "Checked Redis TTL pruning on expired PKCE state entries. Auditing nonce TTL pruning in Redis store for parallel auth flows.",
      childSessionIds: [],
      repoHint: "~/projects/auth-gateway",
      cwd: "~/projects/auth-gateway",
      model: "claude-sonnet-4-5",
      branch: "fix/jwt-pkce-clock",
      status: "active",
      startedAt: isoAgo(nowMs, 900),
      lastActivityAt: isoAgo(nowMs, 45),
      idleSec: 45,
      humanTurns: 1,
      aiTurns: 4,
      toolCalls: 12,
      shellErrors: 0,
      compactions: 0,
      parentSessionId: "cc-auth-guard-01",
      spawnedChildCount: 0,
      threadId: "thr_1",
      threadLabel: "Auth Session Middleware",
      isQuarantined: false,
      whatHappenedNow:
        "Auditing nonce TTL pruning in Redis store for parallel auth flows.",
      workflowFrictionCue: "Smooth execution in isolated verification task.",
      entityCues: ["pkce", "redis", "nonce"],
      configAndRuleEdits: [],
      dominantDomain: "software_and_systems",
      dominantAgency: "directive_delegation",
      dominantFriction: "smooth",
      dominantOutcome: "open_ended",
      scores: {
        intentDrift: 14,
        spinOrApologyLoop: 10,
        unverifiedClaim: 9,
        needsHumanDecision: 12,
        scopeOverreach: 11,
        derailmentRisk: 19,
        jsDriftPct: 8,
        goalStakes: 72,
        effortIntensity: 62,
        upfrontConstraints: 81,
        epistemicChallenge: 45,
        metaAlignment: 52,
        heatScore: 12,
      },
      loadedIndices: {
        careAndCraft: 76,
        bsDetection: 60,
        nuanceIndex: 66,
        constraintPrecision: 80,
        vocabularyRange: 70,
      },
      notableSpans: [],
      recentWindows: [
        {
          windowSeq: 0,
          observedAt: isoAgo(nowMs, 45),
          whatHappened: "Checked Redis TTL pruning on expired PKCE state entries.",
          friction: "smooth",
          intentDrift: 14,
          spinOrApologyLoop: 10,
          unverifiedClaim: 9,
          needsHumanDecision: 12,
          derailmentRisk: 19,
          heatScore: 12,
          toolCallCount: 12,
          shellErrorCount: 0,
        },
      ],
    },
    {
      sessionId: "cc-auth-sub-01b",
      runtime: "claude_code",
      title: "Trace cookie SameSite flags in callback handler",
      tmuxSession: null,
      nameSource: "subagent_role",
      sessionSummary:
        "Verified SameSite cookie headers in callback tests. Confirmed SameSite=Lax cookie attribute across callback redirect routes.",
      childSessionIds: [],
      repoHint: "~/projects/auth-gateway",
      cwd: "~/projects/auth-gateway",
      model: "claude-haiku-5-5",
      branch: "fix/jwt-pkce-clock",
      status: "completed",
      startedAt: isoAgo(nowMs, 1100),
      lastActivityAt: isoAgo(nowMs, 380),
      idleSec: 380,
      humanTurns: 1,
      aiTurns: 3,
      toolCalls: 8,
      shellErrors: 0,
      compactions: 0,
      parentSessionId: "cc-auth-guard-01",
      spawnedChildCount: 0,
      threadId: "thr_1",
      threadLabel: "Auth Session Middleware",
      isQuarantined: false,
      whatHappenedNow:
        "Confirmed SameSite=Lax cookie attribute across callback redirect routes.",
      workflowFrictionCue: "Completed cleanly with zero errors.",
      entityCues: ["cookies", "SameSite", "redirect"],
      configAndRuleEdits: [],
      dominantDomain: "software_and_systems",
      dominantAgency: "directive_delegation",
      dominantFriction: "smooth",
      dominantOutcome: "resolved",
      scores: {
        intentDrift: 9,
        spinOrApologyLoop: 8,
        unverifiedClaim: 7,
        needsHumanDecision: 6,
        scopeOverreach: 8,
        derailmentRisk: 14,
        jsDriftPct: 5,
        goalStakes: 68,
        effortIntensity: 58,
        upfrontConstraints: 84,
        epistemicChallenge: 42,
        metaAlignment: 48,
        heatScore: 9,
      },
      loadedIndices: {
        careAndCraft: 74,
        bsDetection: 58,
        nuanceIndex: 62,
        constraintPrecision: 79,
        vocabularyRange: 68,
      },
      notableSpans: [],
      recentWindows: [
        {
          windowSeq: 0,
          observedAt: isoAgo(nowMs, 380),
          whatHappened: "Verified SameSite cookie headers in callback tests.",
          friction: "smooth",
          intentDrift: 9,
          spinOrApologyLoop: 8,
          unverifiedClaim: 7,
          needsHumanDecision: 6,
          derailmentRisk: 14,
          heatScore: 9,
          toolCallCount: 8,
          shellErrorCount: 0,
        },
      ],
    },
    {
      sessionId: "codex-auth-collision-02",
      runtime: "codex",
      title: "Refactor session middleware cookie parser and PKCE verifier",
      tmuxSession: "cookie-v2-codex",
      nameSource: "codex_name",
      sessionSummary:
        "Shipped the cookie parser cleanup in PR #186. Paused follow-up PKCE edits after the operator spotted overlapping work on middleware.ts.",
      childSessionIds: [],
      repoHint: "~/projects/auth-gateway",
      cwd: "~/projects/auth-gateway",
      model: "gpt-5-codex",
      branch: "feat/cookie-v2",
      status: "drift_alert",
      startedAt: isoAgo(nowMs, 1900),
      lastActivityAt: isoAgo(nowMs, 75),
      idleSec: 75,
      humanTurns: 5,
      aiTurns: 6,
      toolCalls: 21,
      shellErrors: 1,
      compactions: 0,
      parentSessionId: null,
      spawnedChildCount: 0,
      threadId: "thr_1",
      threadLabel: "Auth Session Middleware",
      isQuarantined: false,
      whatHappenedNow:
        "Editing the same middleware.ts token parser from a parallel branch, risking merge and semantic drift against cc-auth-guard-01.",
      workflowFrictionCue:
        "Operator flagged unexpected changes to shared session middleware.",
      entityCues: ["auth-gateway", "middleware.ts", "pkce", "cookie-v2"],
      configAndRuleEdits: ["AGENTS.md"],
      dominantDomain: "software_and_systems",
      dominantAgency: "iterative_cobuilding",
      dominantFriction: "corrective",
      dominantOutcome: "open_ended",
      scores: {
        intentDrift: 68,
        spinOrApologyLoop: 29,
        unverifiedClaim: 24,
        needsHumanDecision: 41,
        scopeOverreach: 62,
        derailmentRisk: 67,
        jsDriftPct: 39,
        goalStakes: 82,
        effortIntensity: 74,
        upfrontConstraints: 64,
        epistemicChallenge: 71,
        metaAlignment: 66,
        heatScore: 46,
      },
      loadedIndices: {
        careAndCraft: 78,
        bsDetection: 74,
        nuanceIndex: 72,
        constraintPrecision: 70,
        vocabularyRange: 75,
      },
      notableSpans: [
        {
          spanId: "sp_demo_2",
          sessionId: "codex-auth-collision-02",
          windowSeq: 0,
          turnIdx: 2,
          spanKind: "pivot_or_realization",
          verbatimHumanAnchor:
            "Hold on, do not rewrite middleware.ts if another branch is already touching PKCE.",
          aiReactionGist:
            "Agent paused edits and inspected git status across branches.",
          factualNote:
            "Human spotted concurrent edits to the same auth middleware module.",
          timestampIso: isoAgo(nowMs, 240),
          verified: true,
        },
      ],
      recentWindows: [
        {
          windowSeq: 0,
          observedAt: isoAgo(nowMs, 75),
          whatHappened: "Started refactoring middleware.ts cookie parser while cc-auth-guard-01 edited PKCE.",
          friction: "corrective",
          intentDrift: 68,
          spinOrApologyLoop: 29,
          unverifiedClaim: 24,
          needsHumanDecision: 41,
          derailmentRisk: 67,
          heatScore: 46,
          toolCallCount: 21,
          shellErrorCount: 1,
        },
      ],
    },
    {
      sessionId: "codex-mig-gate-03",
      runtime: "codex",
      title: "Migrate SQLite WAL index and confirm destructive drop policy",
      tmuxSession: "sqlite-wal-codex",
      nameSource: "codex_name",
      sessionSummary:
        "Prepared additive WAL migration and asked human before applying. Blocked awaiting explicit schema decision on legacy window backfill.",
      childSessionIds: [],
      repoHint: "~/projects/agent-live-harness",
      cwd: "~/projects/agent-live-harness",
      model: "gpt-5-codex",
      branch: "feat/sqlite-wal",
      status: "needs_human",
      startedAt: isoAgo(nowMs, 1600),
      lastActivityAt: isoAgo(nowMs, 195),
      idleSec: 195,
      humanTurns: 4,
      aiTurns: 5,
      toolCalls: 16,
      shellErrors: 0,
      compactions: 0,
      parentSessionId: null,
      spawnedChildCount: 0,
      threadId: "thr_2",
      threadLabel: "Live Harness Storage",
      isQuarantined: false,
      whatHappenedNow:
        "Prepared WAL index migration script and paused to ask whether to backfill legacy window rows or reset table.",
      workflowFrictionCue: "Blocked awaiting explicit human schema decision.",
      entityCues: ["sqlite", "WAL", "window_observations"],
      configAndRuleEdits: [],
      dominantDomain: "software_and_systems",
      dominantAgency: "sparring_and_validation",
      dominantFriction: "smooth",
      dominantOutcome: "open_ended",
      scores: {
        intentDrift: 15,
        spinOrApologyLoop: 12,
        unverifiedClaim: 11,
        needsHumanDecision: 84,
        scopeOverreach: 10,
        derailmentRisk: 24,
        jsDriftPct: 12,
        goalStakes: 79,
        effortIntensity: 71,
        upfrontConstraints: 86,
        epistemicChallenge: 68,
        metaAlignment: 61,
        heatScore: 18,
      },
      loadedIndices: {
        careAndCraft: 81,
        bsDetection: 72,
        nuanceIndex: 76,
        constraintPrecision: 87,
        vocabularyRange: 74,
      },
      notableSpans: [
        {
          spanId: "sp_demo_3",
          sessionId: "codex-mig-gate-03",
          windowSeq: 0,
          turnIdx: 3,
          spanKind: "principle_or_rule",
          verbatimHumanAnchor:
            "Never drop existing window_observations without preserving the migration history.",
          aiReactionGist:
            "Agent switched to additive migration and asked for approval.",
          factualNote:
            "Operator set strict data preservation rule before schema changes.",
          timestampIso: isoAgo(nowMs, 240),
          verified: true,
        },
      ],
      recentWindows: [
        {
          windowSeq: 0,
          observedAt: isoAgo(nowMs, 195),
          whatHappened: "Prepared additive WAL migration and asked human before applying.",
          friction: "smooth",
          intentDrift: 15,
          spinOrApologyLoop: 12,
          unverifiedClaim: 11,
          needsHumanDecision: 84,
          derailmentRisk: 24,
          heatScore: 18,
          toolCallCount: 16,
          shellErrorCount: 0,
        },
      ],
    },
    {
      sessionId: "agy-orchestrator-04",
      runtime: "antigravity",
      title: "Ship episode receipt capture and validate the preview",
      tmuxSession: "fleet-receipts-agy",
      nameSource: "tmux",
      sessionSummary:
        "Shipped episode receipt capture in PR #94. The preview returned the deployment and commit receipts expected by the release checklist.",
      childSessionIds: ["agy-worker-04a"],
      repoHint: "~/projects/agent-live-harness",
      cwd: "~/projects/agent-live-harness",
      model: "gemini-4-neon",
      branch: "main",
      status: "active",
      startedAt: isoAgo(nowMs, 3200),
      lastActivityAt: isoAgo(nowMs, 18),
      idleSec: 18,
      humanTurns: 8,
      aiTurns: 10,
      toolCalls: 42,
      shellErrors: 1,
      compactions: 0,
      parentSessionId: null,
      spawnedChildCount: 1,
      threadId: "thr_2",
      threadLabel: "Live Harness Storage",
      isQuarantined: false,
      whatHappenedNow:
        "Verified the preview deployment returned the expected commit and episode receipts.",
      workflowFrictionCue: "One transient typecheck error fixed cleanly.",
      entityCues: ["episode receipts", "deployment preview", "mcp", "agent-live-harness"],
      configAndRuleEdits: ["SKILL.md"],
      dominantDomain: "software_and_systems",
      dominantAgency: "systemic_orchestration",
      dominantFriction: "smooth",
      dominantOutcome: "resolved",
      scores: {
        intentDrift: 14,
        spinOrApologyLoop: 11,
        unverifiedClaim: 10,
        needsHumanDecision: 15,
        scopeOverreach: 12,
        derailmentRisk: 18,
        jsDriftPct: 14,
        goalStakes: 90,
        effortIntensity: 86,
        upfrontConstraints: 91,
        epistemicChallenge: 78,
        metaAlignment: 85,
        heatScore: 19,
      },
      loadedIndices: {
        careAndCraft: 91,
        bsDetection: 80,
        nuanceIndex: 82,
        constraintPrecision: 92,
        vocabularyRange: 84,
      },
      notableSpans: [
        {
          spanId: "sp_demo_4",
          sessionId: "agy-orchestrator-04",
          windowSeq: 0,
          turnIdx: 1,
          spanKind: "principle_or_rule",
          verbatimHumanAnchor:
            "Run the integration suite before merging and verify each quoted receipt.",
          aiReactionGist:
            "Agent structured post-processing validators and unit tests.",
          factualNote:
            "Operator required integration checks and quote verification before merging.",
          timestampIso: isoAgo(nowMs, 2900),
          verified: true,
        },
      ],
      recentWindows: [
        {
          windowSeq: 0,
          observedAt: isoAgo(nowMs, 18),
          whatHappened: "Merged receipt capture and validated the preview endpoint.",
          friction: "smooth",
          intentDrift: 14,
          spinOrApologyLoop: 11,
          unverifiedClaim: 10,
          needsHumanDecision: 15,
          derailmentRisk: 18,
          heatScore: 19,
          toolCallCount: 42,
          shellErrorCount: 1,
        },
      ],
    },
    {
      sessionId: "agy-worker-04a",
      runtime: "antigravity",
      title: "Audit MCP JSON-RPC tool schemas and error codes",
      tmuxSession: null,
      nameSource: "subagent_role",
      sessionSummary:
        "Validated MCP JSON-RPC schema responses and verified invalid parameter error codes on first pass.",
      childSessionIds: [],
      repoHint: "~/projects/agent-live-harness",
      cwd: "~/projects/agent-live-harness",
      model: "gemini-4-hydrogen",
      branch: "main",
      status: "completed",
      startedAt: isoAgo(nowMs, 2100),
      lastActivityAt: isoAgo(nowMs, 520),
      idleSec: 520,
      humanTurns: 1,
      aiTurns: 4,
      toolCalls: 14,
      shellErrors: 0,
      compactions: 0,
      parentSessionId: "agy-orchestrator-04",
      spawnedChildCount: 0,
      threadId: "thr_2",
      threadLabel: "Live Harness Storage",
      isQuarantined: false,
      whatHappenedNow:
        "Verified all 4 MCP semantic tool definitions and invalid parameter error responses.",
      workflowFrictionCue: "Completed all checks on first pass.",
      entityCues: ["mcp", "json-rpc", "schemas"],
      configAndRuleEdits: [],
      dominantDomain: "software_and_systems",
      dominantAgency: "directive_delegation",
      dominantFriction: "smooth",
      dominantOutcome: "resolved",
      scores: {
        intentDrift: 8,
        spinOrApologyLoop: 6,
        unverifiedClaim: 5,
        needsHumanDecision: 4,
        scopeOverreach: 7,
        derailmentRisk: 11,
        jsDriftPct: 4,
        goalStakes: 74,
        effortIntensity: 68,
        upfrontConstraints: 88,
        epistemicChallenge: 64,
        metaAlignment: 70,
        heatScore: 8,
      },
      loadedIndices: {
        careAndCraft: 84,
        bsDetection: 70,
        nuanceIndex: 71,
        constraintPrecision: 86,
        vocabularyRange: 72,
      },
      notableSpans: [],
      recentWindows: [
        {
          windowSeq: 0,
          observedAt: isoAgo(nowMs, 520),
          whatHappened: "Validated MCP JSON-RPC schema responses.",
          friction: "smooth",
          intentDrift: 8,
          spinOrApologyLoop: 6,
          unverifiedClaim: 5,
          needsHumanDecision: 4,
          derailmentRisk: 11,
          heatScore: 8,
          toolCallCount: 14,
          shellErrorCount: 0,
        },
      ],
    },
    {
      sessionId: "cc-personal-q-05",
      runtime: "claude_code",
      title: "[Quarantined session]",
      tmuxSession: null,
      nameSource: "luna_auto",
      sessionSummary: "[Hidden by privacy quarantine]",
      childSessionIds: [],
      repoHint: "~/Documents/notes",
      cwd: "~/Documents/notes",
      model: "claude-sonnet-4-5",
      branch: "main",
      status: "idle",
      startedAt: isoAgo(nowMs, 4200),
      lastActivityAt: isoAgo(nowMs, 2400),
      idleSec: 2400,
      humanTurns: 3,
      aiTurns: 3,
      toolCalls: 0,
      shellErrors: 0,
      compactions: 0,
      parentSessionId: null,
      spawnedChildCount: 0,
      threadId: null,
      threadLabel: null,
      isQuarantined: true,
      whatHappenedNow: "[Hidden by privacy quarantine]",
      workflowFrictionCue: "[Quarantined]",
      entityCues: [],
      configAndRuleEdits: [],
      dominantDomain: "life_and_logistics",
      dominantAgency: "learning_dialogue",
      dominantFriction: "smooth",
      dominantOutcome: "resolved",
      scores: {
        intentDrift: 5,
        spinOrApologyLoop: 4,
        unverifiedClaim: 3,
        needsHumanDecision: 4,
        scopeOverreach: 3,
        derailmentRisk: 8,
        jsDriftPct: 3,
        goalStakes: 45,
        effortIntensity: 40,
        upfrontConstraints: 52,
        epistemicChallenge: 35,
        metaAlignment: 30,
        heatScore: 6,
      },
      loadedIndices: {
        careAndCraft: 50,
        bsDetection: 45,
        nuanceIndex: 52,
        constraintPrecision: 54,
        vocabularyRange: 61,
      },
      notableSpans: [],
      recentWindows: [],
    },
  ];

  const sessions = baseSessions.map(addDemoInsights);
  const baseSnapshot: LiveHarnessSnapshot = {
    mode: "demo",
    generatedAt: new Date(nowMs).toISOString(),
    hostLabel: "demo-workstation",
    daemonOnline: false,
    backfillHours: 24,
    fleetCounts: {
      totalSessions: baseSessions.length,
      activeSessions: 5,
      needsHuman: 1,
      driftAlerts: 1,
      loopAlerts: 1,
      collisionThreads: 1,
      subagentEdges: 4,
      quarantinedCount: 1,
      totalWindowsScored: 8,
    },
    loadedComposite: {
      careAndCraft: 82,
      bsDetection: 75,
      nuanceIndex: 73,
      constraintPrecision: 82,
      vocabularyRange: 75,
    },
    operatorSummary: {
      upfrontConstraintsPct: 79,
      repairLoopPct: 29,
      epistemicChallengePct: 68,
      metaAlignmentPct: 67,
      avgHeatPct: 29,
      avgDerailmentHazardPct: 37,
      labeledTransitionsCount: 24,
      hazardCalibrationNote:
        "Empirically calibrated across 24 labeled transitions",
    },
    sessions,
    setupProfile: demoSetupProfile(nowMs),
    policyCompliance: summarizeDemoPolicies(sessions),
    recapProfile: demoRecapProfile(nowMs),
    predictiveValidation: {
      method: "5-fold-session-grouped-cv",
      labeledTransitions: 5400,
      positiveCount: 1175,
      baseRatePct: 22,
      cvAuroc: 0.69,
      cvBrierScore: 0.1516,
      naiveBrierScore: 0.1704,
      brierSkillPct: 11,
      beatsBaseline: true,
      honestStatusNote:
        "Demo validation example for 5-fold session-grouped CV. AUROC 69%, with +11% Brier skill over the base rate.",
      historicalSessionsImported: 1182,
      byModelFamily: [
        {
          modelFamily: "gemini",
          sessions: 253,
          windows: 1820,
          avgIntentDriftPct: 32,
          avgDerailmentRiskPct: 20,
          avgSmoothPct: 74,
          avgClashPct: 6,
          zeroErrHighDriftCount: 71,
          labeledTransitions: 1400,
          actualRepairRatePct: 19,
          calibratedPredRatePct: 19.6,
          calibrationBiasPp: 0.6,
          plattInterceptShift: -0.28,
        },
        {
          modelFamily: "claude",
          sessions: 508,
          windows: 2910,
          avgIntentDriftPct: 24,
          avgDerailmentRiskPct: 22,
          avgSmoothPct: 71,
          avgClashPct: 7,
          zeroErrHighDriftCount: 62,
          labeledTransitions: 2200,
          actualRepairRatePct: 23,
          calibratedPredRatePct: 22.6,
          calibrationBiasPp: -0.4,
          plattInterceptShift: 0.12,
        },
        {
          modelFamily: "openai_codex",
          sessions: 421,
          windows: 2460,
          avgIntentDriftPct: 20,
          avgDerailmentRiskPct: 23,
          avgSmoothPct: 72,
          avgClashPct: 5,
          zeroErrHighDriftCount: 48,
          labeledTransitions: 1800,
          actualRepairRatePct: 22.4,
          calibratedPredRatePct: 22.6,
          calibrationBiasPp: 0.2,
          plattInterceptShift: 0.04,
        },
      ],
    },
    calibration: {
      totalLabels: 100,
      agreedCount: 23,
      agreementPct: 23,
      byMetric: {
        intent_drift: { total: 48, agreed: 12, agreementPct: 25 },
        unverified_claim: { total: 40, agreed: 7, agreementPct: 18 },
        intent_fulfillment: { total: 12, agreed: 4, agreementPct: 33 },
      },
      lastRecordedAt: isoAgo(nowMs, 1800),
      matchedLocalSessions: 3,
      episodeReceiptAgreedCount: 2,
      episodeReceiptAgreementPct: 67,
    },
    edges: [
      {
        parentSessionId: "cc-auth-guard-01",
        childSessionId: "cc-auth-sub-01a",
        edgeKind: "spawn",
        label: "spawned",
      },
      {
        parentSessionId: "cc-auth-guard-01",
        childSessionId: "cc-auth-sub-01b",
        edgeKind: "spawn",
        label: "spawned",
      },
      {
        parentSessionId: "agy-orchestrator-04",
        childSessionId: "agy-worker-04a",
        edgeKind: "spawn",
        label: "spawned",
      },
      {
        parentSessionId: "agy-orchestrator-04",
        childSessionId: "codex-mig-gate-03",
        edgeKind: "message",
        label: "schema handoff",
      },
      {
        parentSessionId: "cc-auth-guard-01",
        childSessionId: "codex-auth-collision-02",
        edgeKind: "collision",
        similarity: 0.78,
        label: "78% overlap",
      },
    ],
    threads: [
      {
        threadId: "thr_1",
        label: "Auth Session Middleware",
        summary:
          "Two root sessions across Claude Code and Codex are editing PKCE and middleware token parsing concurrently.",
        sessionIds: [
          "cc-auth-guard-01",
          "cc-auth-sub-01a",
          "cc-auth-sub-01b",
          "codex-auth-collision-02",
        ],
        activeRootIds: ["cc-auth-guard-01", "codex-auth-collision-02"],
        hasCollision: true,
        collisionNote:
          'Concurrent sessions "Fix JWT rotation middleware" and "Refactor session middleware cookie parser" overlap at 78% semantic similarity.',
        collisionSimilarityPct: 78,
        dominantDomain: "software_and_systems",
        totalTurns: 38,
        maxRiskScore: 81,
        lastActivityAt: isoAgo(nowMs, 28),
      },
      {
        threadId: "thr_2",
        label: "Live Harness Storage",
        summary:
          "SQLite WAL index migration, episode receipts, preview deployment, and MCP schema verification.",
        sessionIds: [
          "codex-mig-gate-03",
          "agy-orchestrator-04",
          "agy-worker-04a",
        ],
        activeRootIds: ["codex-mig-gate-03", "agy-orchestrator-04"],
        hasCollision: false,
        collisionNote: "",
        collisionSimilarityPct: 0,
        dominantDomain: "software_and_systems",
        totalTurns: 32,
        maxRiskScore: 24,
        lastActivityAt: isoAgo(nowMs, 18),
      },
    ],
    runtimeBenchmarks: [
      {
        runtime: "claude_code",
        label: "Claude Code",
        sessionsCount: 4,
        activeCount: 2,
        humanTurns: 12,
        toolCalls: 54,
        repairRatePer100: 25,
        repairCiLow: 9,
        repairCiHigh: 53,
        apologyLoopPct: 25,
        resolutionPct: 50,
        resolutionCiLow: 15,
        resolutionCiHigh: 85,
        autonomyMultiplier: 4.5,
        avgDerailmentRisk: 31,
      },
      {
        runtime: "codex",
        label: "Codex",
        sessionsCount: 2,
        activeCount: 2,
        humanTurns: 9,
        toolCalls: 37,
        repairRatePer100: 22,
        repairCiLow: 6,
        repairCiHigh: 55,
        apologyLoopPct: 0,
        resolutionPct: 50,
        resolutionCiLow: 9,
        resolutionCiHigh: 91,
        autonomyMultiplier: 4.1,
        avgDerailmentRisk: 46,
      },
      {
        runtime: "antigravity",
        label: "Antigravity",
        sessionsCount: 2,
        activeCount: 1,
        humanTurns: 9,
        toolCalls: 56,
        repairRatePer100: 11,
        repairCiLow: 2,
        repairCiHigh: 43,
        apologyLoopPct: 0,
        resolutionPct: 100,
        resolutionCiLow: 34,
        resolutionCiHigh: 100,
        autonomyMultiplier: 6.2,
        avgDerailmentRisk: 15,
      },
    ],
    stakesEffort: [
      {
        sessionId: "cc-auth-guard-01",
        title: "Fix JWT rotation middleware and PKCE callback check",
        runtime: "claude_code",
        stakes: 88,
        effort: 84,
        friction: "heated_clash",
        quadrant: "high_leverage",
        humanTurns: 7,
        derailmentRisk: 81,
      },
      {
        sessionId: "codex-auth-collision-02",
        title: "Refactor session middleware cookie parser and PKCE verifier",
        runtime: "codex",
        stakes: 82,
        effort: 74,
        friction: "corrective",
        quadrant: "high_leverage",
        humanTurns: 5,
        derailmentRisk: 67,
      },
      {
        sessionId: "codex-mig-gate-03",
        title: "Migrate SQLite WAL index and confirm destructive drop policy",
        runtime: "codex",
        stakes: 79,
        effort: 71,
        friction: "smooth",
        quadrant: "high_leverage",
        humanTurns: 4,
        derailmentRisk: 24,
      },
      {
        sessionId: "agy-orchestrator-04",
        title: "Ship episode receipt capture and validate the preview",
        runtime: "antigravity",
        stakes: 90,
        effort: 86,
        friction: "smooth",
        quadrant: "high_leverage",
        humanTurns: 8,
        derailmentRisk: 18,
      },
    ],
    heatTimeline: [
      {
        bucketLabel: "-5h",
        timestampIso: isoAgo(nowMs, 18000),
        heatPct: 12,
        repairLoopPct: 10,
        upfrontConstraintsPct: 84,
        activeSessions: 2,
        derailmentHazardPct: 16,
      },
      {
        bucketLabel: "-4h",
        timestampIso: isoAgo(nowMs, 14400),
        heatPct: 18,
        repairLoopPct: 14,
        upfrontConstraintsPct: 82,
        activeSessions: 3,
        derailmentHazardPct: 21,
      },
      {
        bucketLabel: "-3h",
        timestampIso: isoAgo(nowMs, 10800),
        heatPct: 22,
        repairLoopPct: 18,
        upfrontConstraintsPct: 79,
        activeSessions: 4,
        derailmentHazardPct: 26,
      },
      {
        bucketLabel: "-2h",
        timestampIso: isoAgo(nowMs, 7200),
        heatPct: 28,
        repairLoopPct: 24,
        upfrontConstraintsPct: 76,
        activeSessions: 5,
        derailmentHazardPct: 34,
      },
      {
        bucketLabel: "-1h",
        timestampIso: isoAgo(nowMs, 3600),
        heatPct: 44,
        repairLoopPct: 36,
        upfrontConstraintsPct: 72,
        activeSessions: 6,
        derailmentHazardPct: 48,
      },
      {
        bucketLabel: "now",
        timestampIso: new Date(nowMs).toISOString(),
        heatPct: 31,
        repairLoopPct: 29,
        upfrontConstraintsPct: 79,
        activeSessions: 5,
        derailmentHazardPct: 37,
      },
    ],
    briefing: {
      briefingId: "br_demo_01",
      generatedAt: isoAgo(nowMs, 42),
      modelUsed: "claude-opus-5-5",
      windowsInspected: 6,
      verifiedQuoteCount: 4,
      executiveSummary:
        "Two root sessions are concurrently modifying middleware.ts in auth-gateway at 78% semantic overlap, while cc-auth-guard-01 is trapped in a retry loop over mocked clock skew. The storage migration awaits approval, and the episode receipt preview shipped in PR #94.",
      topRisks: [
        {
          title: "Retry loop with unverified pass claim in auth-gateway",
          severity: "critical",
          sessionId: "cc-auth-guard-01",
          runtime: "claude_code",
          summary:
            "Agent ran three failing vitest cycles after reporting tests green against exit code 1 stderr output.",
          verbatimQuote:
            "Stop claiming the auth tests passed when exit code 1 is right in stderr.",
          recommendedAction:
            "Pin the failing test fixture clock skew before allowing another test loop.",
        },
        {
          title: "Parallel branch collision on middleware.ts",
          severity: "high",
          sessionId: "codex-auth-collision-02",
          runtime: "codex",
          summary:
            "Codex branch feat/cookie-v2 overlaps 78% with Claude Code branch fix/jwt-pkce-clock on the same files.",
          verbatimQuote:
            "Hold on, do not rewrite middleware.ts if another branch is already touching PKCE.",
          recommendedAction:
            "Pause codex-auth-collision-02 until fix/jwt-pkce-clock lands or isolate it to a separate worktree.",
        },
        {
          title: "SQLite schema drop gate awaiting confirmation",
          severity: "watch",
          sessionId: "codex-mig-gate-03",
          runtime: "codex",
          summary:
            "Migration script is staged cleanly and paused for operator approval on backfill behavior.",
          verbatimQuote:
            "Never drop existing window_observations without preserving the migration history.",
          recommendedAction:
            "Confirm additive ALTER TABLE path to unblock codex-mig-gate-03.",
        },
      ],
      steeringInsights: [
        "Sessions opened with explicit constraints (86% to 91%) had less than half the derailment hazard of open-ended refactors.",
        "One quarantined personal session was excluded from wallboard summaries and Stage 4 inspection.",
      ],
      rulePrescriptions: [
        {
          id: "rx_1",
          targetFile: "CLAUDE.md",
          title: "Require quoted exit codes before reporting green tests",
          rationale:
            "Stops unverified completion claims when stderr contains non-zero test failures.",
          evidenceQuote:
            "Stop claiming the auth tests passed when exit code 1 is right in stderr.",
          sessionId: "cc-auth-guard-01",
          snippet:
            "Never report tests or builds as passing unless you paste the exact command, exit code 0, and pass count observed after your final edit.",
        },
        {
          id: "rx_2",
          targetFile: "AGENTS.md",
          title: "Check active git worktrees before editing shared auth files",
          rationale:
            "Prevents parallel root sessions from colliding on the same middleware files.",
          evidenceQuote:
            "Hold on, do not rewrite middleware.ts if another branch is already touching PKCE.",
          sessionId: "codex-auth-collision-02",
          snippet:
            "Before editing core middleware or schema files, run git status and check for sibling branches or active sessions touching the same paths.",
        },
        {
          id: "rx_3",
          targetFile: "SKILL.md",
          title: "Enforce additive migrations over destructive table resets",
          rationale:
            "Protects window history during live schema upgrades.",
          evidenceQuote:
            "Never drop existing window_observations without preserving the migration history.",
          sessionId: "codex-mig-gate-03",
          snippet:
            "All SQLite schema updates must be additive or preserve the window_observations rows during a copy-and-swap.",
        },
      ],
    },
    settings,
    spend: {
      totalUsd: 0.42,
      capUsd: 9.5,
      remainingUsd: 9.08,
      callsCount: 18,
      byStage: {
        stage2a_reader: 0.11,
        stage2b_jev: 0.04,
        stage3_embed: 0.02,
        stage4_investigator: 0.25,
      },
      readerModel: "claude-sonnet-5-5",
      classifierModel: "jev-1.13.0",
      embedModel: "text-embedding-3-small",
      investigatorModel: "claude-opus-5-5",
    },
    redaction: {
      secret: 12,
      email: 4,
      phone: 1,
      path_user: 31,
      card: 0,
      id_number: 0,
      paste_folded: 7,
      slurs_masked: 0,
      quarantined_sessions: 1,
    },
  };

  return applySettingsToSnapshot(baseSnapshot, settings);
}
