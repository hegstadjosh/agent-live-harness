// Canonical shared types for Agent Harness V1:
// 4-stage live semantic pipeline, SQLite medallion spine, Prometheus/Grafana,
// MCP server, Optical-Depth Cockpit UI, and terminal status feed.

export type RuntimeSource = "claude_code" | "codex" | "antigravity";

export type SessionStatus =
  | "active"
  | "needs_human"
  | "drift_alert"
  | "loop_alert"
  | "idle"
  | "completed";

export type IntentAxis = "asking" | "doing" | "expressing";
export type MacroDomain =
  | "software_and_systems"
  | "writing_and_communication"
  | "learning_and_mastery"
  | "research_and_strategy"
  | "creative_and_media"
  | "life_and_logistics"
  | "personal_reflection"
  | "curiosity_and_play";
export type AgencyMode =
  | "learning_dialogue"
  | "sparring_and_validation"
  | "iterative_cobuilding"
  | "directive_delegation"
  | "systemic_orchestration";
export type FrictionLevel = "smooth" | "corrective" | "heated_clash";
export type OutcomeState = "resolved" | "open_ended" | "abandoned_under_friction";

export type SpanKind =
  | "pivot_or_realization"
  | "principle_or_rule"
  | "high_friction_clash"
  | "verified_catch"
  | "unusual_ask_or_confession";

export type LoadedIndexKey =
  | "careAndCraft"
  | "bsDetection"
  | "nuanceIndex"
  | "constraintPrecision"
  | "vocabularyRange";

export type LiveExecutionHeadKey =
  | "intent_drift"
  | "spin_or_apology_loop"
  | "unverified_claim"
  | "needs_human_decision"
  | "scope_overreach";

export interface JevLivePosteriors {
  intent: Record<IntentAxis, number>;
  domain: Record<MacroDomain, number>;
  agency: Record<AgencyMode, number>;
  friction: Record<FrictionLevel, number>;
  outcome: Record<OutcomeState, number>;
  steering: {
    upfront_constraints: number;
    epistemic_challenge: number;
    meta_alignment: number;
  };
  quarantine: {
    mental_or_intimate: number;
    medical: number;
    financial_or_legal: number;
    integrity_or_career: number;
    third_party: number;
    secret_residue: number;
  };
  creative: {
    goalStakes: number;
    effortIntensity: number;
    commandPosture: number;
    skepticism: number;
    ownThesisFirst: number;
    voiceSalience: number;
    contrastSalience: number;
    playfulOrWeird: number;
    urgencyOrImpatience: number;
  };
  liveHeads: Record<LiveExecutionHeadKey, number>;
  metricReasons?: Partial<Record<LiveExecutionHeadKey, string>>;
}

export interface VerbatimSpan {
  spanId: string;
  sessionId: string;
  windowSeq: number;
  turnIdx: number;
  spanKind: SpanKind;
  verbatimHumanAnchor: string;
  aiReactionGist: string;
  factualNote: string;
  timestampIso: string;
  verified: boolean;
}

export interface WindowObservation {
  id: number;
  sessionId: string;
  windowSeq: number;
  turnStart: number;
  turnEnd: number;
  observedAt: string;
  whatHappened: string;
  entityCues: string[];
  workflowFrictionCue: string;
  configAndRuleEdits: string[];
  notableSpans: VerbatimSpan[];
  posteriors: JevLivePosteriors;
  isQuarantined: boolean;
  jsDriftFromStart: number;
  derailmentRisk: number; // 0..100 integer display scale (empirical X_t -> Y_{t+1} hazard)
  nextTurnHadRepair: number | null; // 0 | 1 | null (label once t+1 completes)
  nextTurnHadClash: number | null; // 0 | 1 | null
  humanChars: number;
  aiChars: number;
  toolCallCount: number;
  shellErrorCount: number;
  rawTranscriptExcerpt: string; // redacted, never shown when quarantined
}

export interface SessionEdge {
  parentSessionId: string;
  childSessionId: string;
  edgeKind: "spawn" | "message" | "collision";
  similarity?: number;
  label?: string;
}

export type AgentNameSource =
  | "tmux"
  | "claude_rename"
  | "claude_ai_title"
  | "codex_name"
  | "agy_summary"
  | "subagent_role"
  | "prompt_distilled"
  | "luna_auto";

export interface SessionTranscriptTurn {
  turnIdx: number;
  role: "human" | "ai" | "system";
  text: string;
  ts: string;
  toolNames: string[];
  toolCallCount: number;
  shellErrorCount: number;
  toolReceipts?: string[];
}

export interface SessionDetailPayload {
  session: LiveSessionSummary;
  fullArcSummary: string;
  turns: SessionTranscriptTurn[];
  windows: Array<{
    windowSeq: number;
    observedAt: string;
    whatHappened: string;
    workflowFrictionCue: string;
    entityCues: string[];
    friction: FrictionLevel;
    intentDrift: number;
    spinOrApologyLoop: number;
    unverifiedClaim: number;
    needsHumanDecision: number;
    derailmentRisk: number;
    heatScore: number;
    toolCallCount: number;
    shellErrorCount: number;
  }>;
}

export interface ActiveChildAlert {
  childSessionId: string;
  handle: string;
  risk: number;
  frictionCue: string;
}

export interface SessionEvidenceRefs {
  projectSlug: string | null;
  prNumbers: number[];
  branches: string[];
  notionPageIds: string[];
  deployedUrls: string[];
  host: "mac" | "comp";
  scopeHint: "company" | "personal";
  subagentCount: number;
  activeChildAlert: ActiveChildAlert | null;
  commitShas?: string[];
  passingCheckCount?: number;
  shippedMilestoneCount?: number;
  fulfillmentSignal?:
    | "shipped_milestones"
    | "in_flight_active"
    | "blocked_or_unaddressed";
}

export type SessionInteractionMode =
  | "human_steered"
  | "mixed_orchestrator"
  | "autonomous_worker";

export interface SpiralEscalationInsight {
  active: boolean;
  calibratedProbPct: number;
  thresholdPct: number;
  badgeLabel: "Re-plan Candidate" | "Friction Spiral";
  mechanisticReason: string;
  modelFamily: "gemini" | "claude" | "openai_codex" | "other";
}

export interface RecapWatchHit {
  id: string;
  source:
    | "crashout_trigger"
    | "incident_case_study"
    | "recommendation"
    | "skill_guardrail";
  priority: "P0" | "P1" | "P2";
  title: string;
  patternHint: string;
  matchedCues: string[];
}

export interface RecapProfileSummary {
  profileId: string;
  importedAt: string;
  sourceKind: "chat-recap-local-export-v1" | "report-v2" | "harness-preset-v1";
  conversationsImported: number;
  codingConversationsImported: number;
  transitionsExtracted: number;
  watchTriggerCount: number;
  watchTriggers: Array<{
    id: string;
    source:
      | "crashout_trigger"
      | "incident_case_study"
      | "recommendation"
      | "skill_guardrail";
    priority: "P0" | "P1" | "P2";
    title: string;
    patternHint: string;
  }>;
  runtimeFootprint: Record<
    string,
    { episodes: number; humanMessages: number; humanWords: number }
  >;
  baselineFrictionShares: {
    smooth: number;
    corrective: number;
    heated_clash: number;
  } | null;
  builderHeadline: string | null;
}

export interface CalibrationLabelInput {
  sessionId: string;
  windowSeq?: number;
  metricKey: string;
  verifiedLabel: string | number | boolean;
  passiveLabel?: string | number | boolean | null;
  agreed: boolean;
  verifierModel: string;
  receipt: string;
}

export interface CalibrationLabelRecord {
  id: number;
  sessionId: string;
  windowSeq: number;
  metricKey: string;
  verifiedLabel: string;
  passiveLabel: string | null;
  agreed: boolean;
  verifierModel: string;
  receipt: string;
  createdAt: string;
}

export interface CalibrationSummary {
  totalLabels: number;
  agreedCount: number;
  agreementPct: number | null;
  byMetric: Record<
    string,
    {
      total: number;
      agreed: number;
      agreementPct: number;
    }
  >;
  lastRecordedAt: string | null;
  matchedLocalSessions?: number;
  episodeReceiptAgreedCount?: number;
  episodeReceiptAgreementPct?: number | null;
}

export type SetupProjectCategory = "company" | "personal" | "school" | "infrastructure" | "creative" | "other";

export interface SetupProjectCandidate {
  id: string;
  name: string;
  aliases: string[];
  category: SetupProjectCategory;
  sessionCount: number;
  lastSeenAt?: string;
  enabled: boolean;
  source: "local_harvest" | "recap_preset" | "user";
}

export type SetupGuardrailKind = "regex_prose" | "regex_cmd" | "phrase_watch" | "config_watch";

export interface SetupGuardrailCandidate {
  id: string;
  label: string;
  description: string;
  kind: SetupGuardrailKind;
  pattern?: string;
  keywords?: string[];
  sourceFile?: string;
  sourceKind: "rule_file" | "transcript_pattern" | "recap_preset" | "user";
  priority: "P0" | "P1" | "P2";
  enabled: boolean;
}

export interface SetupRuntimeSummary {
  runtime: RuntimeSource;
  label: string;
  sessionCount: number;
  detected: boolean;
}

export interface HarnessSetupProfile {
  schema: "agent-live-harness-setup-v1";
  curationMode: "auto" | "user_confirmed";
  completedAt: string | null;
  updatedAt: string;
  discoveredHosts: string[];
  runtimes: SetupRuntimeSummary[];
  ruleFilesScanned: string[];
  projects: SetupProjectCandidate[];
  guardrails: SetupGuardrailCandidate[];
  importedPresetSource?: string | null;
}

export type PolicyRuleId = string;

export interface PolicyRuleCheck {
  ruleId: PolicyRuleId;
  label: string;
  status: "pass" | "violation" | "observed";
  count: number;
  examples: string[];
}

export interface SessionPolicyCompliance {
  evaluatedAt: string;
  host: "mac" | "comp";
  overallClean: boolean;
  violationCount: number;
  checks: Record<PolicyRuleId, PolicyRuleCheck>;
}

export interface FleetPolicyRuleRollup {
  ruleId: PolicyRuleId;
  label: string;
  totalEvaluated: number;
  passCount: number;
  violationCount: number;
  observedCount: number;
  compliancePct: number;
  recentViolations: Array<{
    sessionId: string;
    title: string;
    runtime: RuntimeSource;
    lastActivityAt: string;
    count: number;
    example: string;
  }>;
}

export interface FleetPolicyComplianceSummary {
  evaluatedSessions: number;
  cleanSessions: number;
  cleanPct: number;
  rules: Record<string, FleetPolicyRuleRollup>;
}

export interface ModelFamilyCalibrationRow {
  modelFamily: "gemini" | "claude" | "openai_codex" | "other";
  sessions: number;
  windows: number;
  avgIntentDriftPct: number;
  avgDerailmentRiskPct: number;
  avgSmoothPct: number;
  avgClashPct: number;
  zeroErrHighDriftCount: number;
  labeledTransitions: number;
  actualRepairRatePct: number | null;
  calibratedPredRatePct?: number | null;
  calibrationBiasPp?: number | null;
  plattInterceptShift?: number;
}

export interface PredictiveValidationReport {
  method: "5-fold-session-grouped-cv" | "insufficient-data";
  labeledTransitions: number;
  positiveCount: number;
  baseRatePct: number;
  cvAuroc: number | null;
  cvBrierScore: number | null;
  naiveBrierScore: number | null;
  brierSkillPct: number | null;
  beatsBaseline: boolean;
  honestStatusNote: string;
  byModelFamily: ModelFamilyCalibrationRow[];
  historicalSessionsImported: number;
}

export interface LiveSessionSummary {
  sessionId: string;
  runtime: RuntimeSource;
  title: string;
  tmuxSession?: string | null;
  nameSource?: AgentNameSource;
  sessionSummary?: string;
  childSessionIds?: string[];
  evidenceRefs?: SessionEvidenceRefs;
  policyCompliance?: SessionPolicyCompliance;
  interactionMode?: SessionInteractionMode;
  spiralEscalation?: SpiralEscalationInsight | null;
  recapWatchHits?: RecapWatchHit[];
  repoHint: string;
  cwd: string;
  model: string;
  branch: string;
  status: SessionStatus;
  startedAt: string;
  lastActivityAt: string;
  idleSec: number;
  humanTurns: number;
  aiTurns: number;
  toolCalls: number;
  shellErrors: number;
  compactions: number;
  parentSessionId: string | null;
  spawnedChildCount: number;
  threadId: string | null;
  threadLabel: string | null;
  isQuarantined: boolean;
  whatHappenedNow: string;
  workflowFrictionCue: string;
  entityCues: string[];
  configAndRuleEdits: string[];
  dominantDomain: MacroDomain;
  dominantAgency: AgencyMode;
  dominantFriction: FrictionLevel;
  dominantOutcome: OutcomeState;
  // Scores scaled 0..100 integers for clean display (no raw 0.xx floats)
  scores: {
    intentDrift: number;
    spinOrApologyLoop: number;
    unverifiedClaim: number;
    needsHumanDecision: number;
    scopeOverreach: number;
    derailmentRisk: number;
    jsDriftPct: number;
    goalStakes: number;
    effortIntensity: number;
    upfrontConstraints: number;
    epistemicChallenge: number;
    metaAlignment: number;
    heatScore: number;
  };
  metricReasons?: Partial<Record<LiveExecutionHeadKey, string>>;
  loadedIndices: Record<LoadedIndexKey, number>; // 0..100 integers
  notableSpans: VerbatimSpan[];
  recentWindows: Array<{
    windowSeq: number;
    observedAt: string;
    whatHappened: string;
    friction: FrictionLevel;
    intentDrift: number;
    spinOrApologyLoop: number;
    unverifiedClaim: number;
    needsHumanDecision: number;
    derailmentRisk: number;
    heatScore: number;
    toolCallCount: number;
    shellErrorCount: number;
  }>;
}

export interface WorkThreadCluster {
  threadId: string;
  label: string;
  summary: string;
  sessionIds: string[];
  activeRootIds: string[];
  hasCollision: boolean;
  collisionNote: string;
  collisionSimilarityPct: number;
  dominantDomain: MacroDomain;
  totalTurns: number;
  maxRiskScore: number;
  lastActivityAt: string;
}

export interface RuntimeBenchmarkRow {
  runtime: RuntimeSource;
  label: string;
  sessionsCount: number;
  activeCount: number;
  humanTurns: number;
  toolCalls: number;
  repairRatePer100: number;
  repairCiLow: number;
  repairCiHigh: number;
  apologyLoopPct: number;
  resolutionPct: number;
  resolutionCiLow: number;
  resolutionCiHigh: number;
  autonomyMultiplier: number; // tool calls per human turn
  avgDerailmentRisk: number;
}

export interface StakesEffortPoint {
  sessionId: string;
  title: string;
  runtime: RuntimeSource;
  stakes: number; // 0..100
  effort: number; // 0..100
  friction: FrictionLevel;
  quadrant: "high_leverage" | "over_investing" | "delegated_cruise" | "quick_check";
  humanTurns: number;
  derailmentRisk: number;
}

export interface HeatCarryoverPoint {
  bucketLabel: string;
  timestampIso: string;
  heatPct: number;
  repairLoopPct: number;
  upfrontConstraintsPct: number;
  activeSessions: number;
  derailmentHazardPct: number;
}

export interface FleetBriefingRisk {
  title: string;
  severity: "critical" | "high" | "watch";
  sessionId: string;
  runtime: RuntimeSource;
  summary: string;
  verbatimQuote: string;
  recommendedAction: string;
}

export interface RulePrescription {
  id: string;
  targetFile: string; // e.g. CLAUDE.md, AGENTS.md, SKILL.md, hook
  title: string;
  rationale: string;
  evidenceQuote: string;
  sessionId: string;
  snippet: string;
}

export interface Stage4FleetBriefing {
  briefingId: string;
  generatedAt: string;
  modelUsed: string;
  windowsInspected: number;
  verifiedQuoteCount: number;
  executiveSummary: string;
  topRisks: FleetBriefingRisk[];
  steeringInsights: string[];
  rulePrescriptions: RulePrescription[];
}

export interface HarnessSettings {
  enabledHeads: Record<LiveExecutionHeadKey, boolean>;
  enabledLoadedIndices: Record<LoadedIndexKey, boolean>;
  alertThresholds: {
    intentDriftPct: number;
    spinLoopPct: number;
    unverifiedClaimPct: number;
    needsHumanPct: number;
    derailmentRiskPct: number;
  };
  quarantineWallboard: boolean;
  briefingCadenceMin: number;
  backfillHours: number;
}

export interface SpendSummary {
  totalUsd: number;
  capUsd: number;
  remainingUsd: number;
  callsCount: number;
  byStage: Record<string, number>;
  readerModel: string;
  classifierModel: string;
  embedModel: string;
  investigatorModel: string;
}

export interface RedactionSummary {
  secret: number;
  email: number;
  phone: number;
  path_user: number;
  card: number;
  id_number: number;
  paste_folded: number;
  slurs_masked: number;
  quarantined_sessions: number;
}

export interface LiveHarnessSnapshot {
  mode: "live" | "demo";
  generatedAt: string;
  hostLabel: string;
  daemonOnline: boolean;
  backfillHours: number;
  fleetCounts: {
    totalSessions: number;
    activeSessions: number;
    needsHuman: number;
    driftAlerts: number;
    loopAlerts: number;
    collisionThreads: number;
    subagentEdges: number;
    quarantinedCount: number;
    totalWindowsScored: number;
  };
  loadedComposite: Record<LoadedIndexKey, number>;
  operatorSummary: {
    upfrontConstraintsPct: number;
    repairLoopPct: number;
    epistemicChallengePct: number;
    metaAlignmentPct: number;
    avgHeatPct: number;
    avgDerailmentHazardPct: number;
    labeledTransitionsCount: number;
    hazardCalibrationNote: string;
  };
  sessions: LiveSessionSummary[];
  edges: SessionEdge[];
  threads: WorkThreadCluster[];
  runtimeBenchmarks: RuntimeBenchmarkRow[];
  stakesEffort: StakesEffortPoint[];
  heatTimeline: HeatCarryoverPoint[];
  briefing: Stage4FleetBriefing | null;
  settings: HarnessSettings;
  spend: SpendSummary;
  redaction: RedactionSummary;
  calibration?: CalibrationSummary;
  policyCompliance?: FleetPolicyComplianceSummary;
  predictiveValidation?: PredictiveValidationReport;
  recapProfile?: RecapProfileSummary | null;
  setupProfile?: HarnessSetupProfile | null;
}

/** Compact JSON contract written atomically to .data/pane-pulse.json for terminal integrations. */
export interface PanePulsePayload {
  updatedAt: string;
  epochSec: number;
  dashboardUrl: string;
  spendUsd: number;
  spendCapUsd: number;
  fleet: {
    totalSessions: number;
    activeSessions: number;
    needsHuman: number;
    driftAlerts: number;
    loopAlerts: number;
    collisionThreads: number;
    highRiskCount: number;
  };
  bySessionId: Record<
    string,
    {
      sessionId: string;
      runtime: RuntimeSource;
      title: string;
      repoHint: string;
      status: SessionStatus;
      badge: string; // e.g. "!drift", "!loop", "!risk", "?human", "ok"
      derailmentRisk: number;
      intentDrift: number;
      spinOrApologyLoop: number;
      needsHumanDecision: number;
      whatHappenedNow: string;
      threadLabel: string | null;
      hasCollision: boolean;
    }
  >;
  byCwd: Record<string, string>; // normalized cwd -> most recent sessionId
  collisions: Array<{
    threadLabel: string;
    sessionCount: number;
    similarityPct: number;
    note: string;
  }>;
  topAlerts: Array<{
    sessionId: string;
    runtime: RuntimeSource;
    title: string;
    badge: string;
    risk: number;
    summary: string;
  }>;
}

export const DEFAULT_HARNESS_SETTINGS: HarnessSettings = {
  enabledHeads: {
    intent_drift: true,
    spin_or_apology_loop: true,
    unverified_claim: true,
    needs_human_decision: true,
    scope_overreach: true,
  },
  enabledLoadedIndices: {
    careAndCraft: true,
    bsDetection: true,
    nuanceIndex: true,
    constraintPrecision: true,
    vocabularyRange: true,
  },
  alertThresholds: {
    intentDriftPct: 60,
    spinLoopPct: 55,
    unverifiedClaimPct: 60,
    needsHumanPct: 65,
    derailmentRiskPct: 62,
  },
  quarantineWallboard: true,
  briefingCadenceMin: 15,
  backfillHours: 24,
};
