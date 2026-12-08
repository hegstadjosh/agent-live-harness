import { existsSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  cloneDefaultSettings,
  getCalibrationSummary,
  getDefaultDbPath,
  getHarnessDbLocation,
  getHarnessSettings,
  getLatestBriefing,
  getSetupProfile,
  getSpendSummary,
  listSessionEdges,
  listSessions,
  listThreads,
  listWindowObservations,
  openHarnessDb,
  safeParseJson,
  saveHarnessSettings,
  saveSetupProfile,
  type SessionRow,
  type WindowObservationRow,
} from "./db";
import { applySettingsToSnapshot, getDemoSnapshot } from "./demo-snapshot";
import { extractSessionEvidenceRefs } from "./evidence";
import { loadSessionTranscriptTurns } from "./ingest";
import { evaluateSessionPolicyCompliance } from "./policy-compliance";
import {
  classifyRuntimeModelFamily,
  loadImportedRecapProfile,
  matchSessionRecapTriggers,
  summarizeRecapProfile,
} from "./recap-import";
import { harvestLocalSetup } from "./setup-harvest";
import {
  extractBareSessionId,
  isGenericPlaceholderTitle,
  loadAgySummaries,
  loadClaudeLiveSessions,
  loadCodexThreadMeta,
  loadTmuxPaneNames,
  resolveSessionIdentity,
  scanAgySubagentRoles,
  scanClaudeJsonlMeta,
} from "./naming";
import {
  computeLoadedIndices,
  deriveSessionStatus,
  normalizeFrictionCue,
  scrubFloatsInNarrative,
} from "./stage2-live";
import {
  areParallelBatchWorkers,
  computeHeatTimeline,
  computeRuntimeBenchmarks,
  computeStakesEffortPoints,
  defaultEmptyPosteriors,
  evaluatePredictiveValidation,
  fitEmpiricalHazardModel,
  topKey,
} from "./stage3-live";
import type {
  ActiveChildAlert,
  FleetPolicyComplianceSummary,
  HarnessSettings,
  HarnessSetupProfile,
  JevLivePosteriors,
  LiveHarnessSnapshot,
  LiveSessionSummary,
  LoadedIndexKey,
  PanePulsePayload,
  RedactionSummary,
  SessionEvidenceRefs,
  SessionPolicyCompliance,
  SessionEdge,
  SessionStatus,
  VerbatimSpan,
  WorkThreadCluster,
} from "./types";

declare global {
  var __agentLiveHarnessMemorySettings: HarnessSettings | undefined;
}

function sanitizeHostLabel(raw: string): string {
  return String(raw || "local-host")
    .replace(/(?:\/Users|\/home)\/[A-Za-z0-9._-]+/g, "/Users/[me]")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]")
    .slice(0, 64);
}

function isDaemonOnline(dbPath: string): boolean {
  const pulsePath = join(dirname(dbPath), "pane-pulse.json");
  try {
    if (existsSync(/*turbopackIgnore: true*/ pulsePath)) {
      const s = statSync(/*turbopackIgnore: true*/ pulsePath);
      if (Date.now() - s.mtimeMs <= 20_000) return true;
    }
  } catch {
    // ignore
  }
  try {
    if (existsSync(/*turbopackIgnore: true*/ dbPath)) {
      const s = statSync(/*turbopackIgnore: true*/ dbPath);
      if (Date.now() - s.mtimeMs <= 15_000) return true;
    }
  } catch {
    // ignore
  }
  return false;
}

function buildSessionArcSummary(
  wins: WindowObservationRow[],
  fallbackTitle: string,
): string {
  if (!wins.length) {
    return scrubFloatsInNarrative(fallbackTitle || "Session observed.");
  }
  const idxSet = new Set<number>();
  idxSet.add(0);
  idxSet.add(Math.floor(wins.length / 2));
  for (let i = Math.max(0, wins.length - 3); i < wins.length; i++) {
    idxSet.add(i);
  }
  const indices = [...idxSet].sort((a, b) => a - b);
  const seen = new Set<string>();
  const sentences: string[] = [];

  for (const idx of indices) {
    const raw = scrubFloatsInNarrative(wins[idx]?.what_happened ?? "").trim();
    if (!raw || raw === "[Hidden by privacy quarantine]") continue;
    const norm = raw.toLowerCase().replace(/[.!?\s]+$/g, "");
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    const punctuated = /[.!?]$/.test(raw) ? raw : `${raw}.`;
    sentences.push(punctuated);
    if (sentences.length >= 4) break;
  }

  return sentences.length > 0
    ? sentences.join(" ")
    : scrubFloatsInNarrative(fallbackTitle || "Session observed.");
}

function areStoreSessionsDagRelated(
  aId: string,
  bId: string,
  parentByChild: Map<string, string>,
): boolean {
  const ancA = new Set<string>();
  let cur: string | undefined = aId;
  for (let step = 0; step < 12 && cur; step++) {
    ancA.add(cur);
    cur = parentByChild.get(cur);
  }
  let curB: string | undefined = bId;
  for (let step = 0; step < 12 && curB; step++) {
    if (ancA.has(curB)) return true;
    curB = parentByChild.get(curB);
  }
  return false;
}

const setupPreviewCache = new Map<string, HarnessSetupProfile>();
const memorySetupPreviewCache = new WeakMap<DatabaseSync, HarnessSetupProfile>();

export function getSnapshotSetup(db: DatabaseSync, persist = false): HarnessSetupProfile {
  const saved = getSetupProfile(db);
  if (saved?.curationMode === "user_confirmed") return saved;
  const preset = loadImportedRecapProfile(db);
  const location = getHarnessDbLocation(db);
  const cached = saved ?? (location ? setupPreviewCache.get(location) : memorySetupPreviewCache.get(db));
  const hasNewSessions = cached?.runtimes.every((runtime) => !runtime.detected) &&
    Boolean(db.prepare("SELECT 1 FROM sessions LIMIT 1").get());
  if (cached && !hasNewSessions && (!preset || cached.updatedAt >= preset.importedAt)) {
    if (persist && !saved) return saveSetupProfile(db, cached);
    return cached;
  }
  const profile = harvestLocalSetup({ db, preset });
  if (persist) return saveSetupProfile(db, profile);
  if (location) setupPreviewCache.set(location, profile);
  else memorySetupPreviewCache.set(db, profile);
  return profile;
}

type PolicyEvidence = Pick<Parameters<typeof evaluateSessionPolicyCompliance>[0], "aiTexts" | "toolReceipts" | "configAndRuleEdits">;

const sessionPolicyCache = new Map<string, { version: string; policy: SessionPolicyCompliance }>();

function evaluateSnapshotPolicy(
  session: LiveSessionSummary,
  row: SessionRow | undefined,
  profile: HarnessSetupProfile,
  guardrailVersion: string,
  collectedEvidence?: PolicyEvidence,
): SessionPolicyCompliance {
  const path = row?.source_path ?? "";
  const key = `${path}\0${session.sessionId}`;
  const version = JSON.stringify([
    guardrailVersion, row?.byte_offset, row?.last_ordinal, session.lastActivityAt,
    session.sessionSummary, session.whatHappenedNow, session.configAndRuleEdits,
    Boolean(collectedEvidence),
  ]);
  const cached = sessionPolicyCache.get(key);
  if (cached?.version === version) return cached.policy;

  const hasEnabledRules = profile.guardrails.some((rule) => rule.enabled);
  const turns = hasEnabledRules && !collectedEvidence && path && !path.startsWith("ssh://")
    ? loadSessionTranscriptTurns(path, session.sessionId, session.runtime, 600)
    : [];
  const aiTexts = collectedEvidence?.aiTexts ?? turns.filter((turn) => turn.role === "ai").map((turn) => turn.text);
  const policy = evaluateSessionPolicyCompliance({
    host: session.evidenceRefs?.host ?? "mac",
    isLocalMac: process.platform === "darwin" && !path.startsWith("ssh://"),
    title: session.title,
    projectSlug: session.evidenceRefs?.projectSlug,
    aiTexts: aiTexts.length ? aiTexts : [session.sessionSummary ?? "", session.whatHappenedNow],
    toolReceipts: collectedEvidence?.toolReceipts ?? turns.flatMap((turn) => turn.toolReceipts ?? []),
    configAndRuleEdits: [...session.configAndRuleEdits, ...(collectedEvidence?.configAndRuleEdits ?? [])],
    evaluatedAt: session.lastActivityAt,
    activeGuardrails: profile.guardrails,
  });
  for (const check of Object.values(policy.checks)) {
    check.examples = check.examples.map((example) => scrubFloatsInNarrative(example)
      .replace(/\u2013/g, "U+2013").replace(/\u2014/g, "U+2014"));
  }
  if (sessionPolicyCache.size >= 2048) {
    const oldest = sessionPolicyCache.keys().next().value;
    if (oldest !== undefined) sessionPolicyCache.delete(oldest);
  }
  sessionPolicyCache.set(key, { version, policy });
  return policy;
}

export function buildSnapshotFromDb(
  db: DatabaseSync,
  opts: {
    nowMs?: number;
    daemonOnline?: boolean;
    applySettings?: Partial<HarnessSettings>;
    readerModel?: string;
    classifierModel?: string;
    embedModel?: string;
    investigatorModel?: string;
    disableExternalNaming?: boolean;
    persistSetup?: boolean;
    policyEvidence?: ReadonlyMap<string, PolicyEvidence>;
  } = {},
): LiveHarnessSnapshot | null {
  const rawSessions = listSessions(db);
  if (!rawSessions.length) return null;

  const rawSessionIds = new Set(rawSessions.map((r) => r.session_id));
  const sessions = rawSessions.filter((s) => {
    if (/[\\/]logs[\\/]chunks[\\/]/i.test(s.source_path || "")) {
      return false;
    }
    if (s.session_id.startsWith("codex-rollout-")) {
      const bare = extractBareSessionId(s.session_id);
      if (bare && rawSessionIds.has(`codex-${bare}`)) {
        return false;
      }
    }
    return true;
  });
  if (!sessions.length) return null;

  // Callers opting out of external sources can still evaluate a stored profile.
  const setupProfile = opts.disableExternalNaming ? getSetupProfile(db) : getSnapshotSetup(db, opts.persistSetup);
  const guardrailVersion = setupProfile ? JSON.stringify(setupProfile.guardrails) : "";

  const nowMs = opts.nowMs ?? Date.now();
  const storedSettings = getHarnessSettings(db);
  const settings = opts.applySettings
    ? { ...storedSettings, ...opts.applySettings }
    : storedSettings;

  const allWindows = listWindowObservations(db);
  const rawEdges = listSessionEdges(db);
  const rawThreads = listThreads(db);
  const briefing = getLatestBriefing(db);
  const spend = getSpendSummary(db, {
    readerModel: opts.readerModel,
    classifierModel: opts.classifierModel,
    embedModel: opts.embedModel,
    investigatorModel: opts.investigatorModel,
  });

  const windowsBySession = new Map<string, WindowObservationRow[]>();
  for (const w of allWindows) {
    const arr = windowsBySession.get(w.session_id) ?? [];
    arr.push(w);
    windowsBySession.set(w.session_id, arr);
  }

  const tmuxMap = opts.disableExternalNaming ? new Map() : loadTmuxPaneNames();
  const agySummaries = opts.disableExternalNaming
    ? new Map()
    : loadAgySummaries();
  const claudeLive = opts.disableExternalNaming
    ? new Map()
    : loadClaudeLiveSessions();
  const codexMeta = opts.disableExternalNaming
    ? new Map()
    : loadCodexThreadMeta();

  // Recover parent invoke_subagent Role -> child conversationId bindings for stored Antigravity sessions
  const spawnedRolesByChild = new Map<string, string>();
  if (!opts.disableExternalNaming) {
    const agyParentIds = new Set<string>();
    for (const s of sessions) {
      if (s.parent_session_id && s.parent_session_id.startsWith("agy-")) {
        agyParentIds.add(s.parent_session_id);
      }
      const agy = agySummaries.get(extractBareSessionId(s.session_id));
      if (agy?.parentId) {
        agyParentIds.add(
          agy.parentId.startsWith("agy-") ? agy.parentId : `agy-${agy.parentId}`,
        );
      }
    }
    for (const e of rawEdges) {
      if (e.edgeKind === "spawn" && e.parentSessionId.startsWith("agy-")) {
        agyParentIds.add(e.parentSessionId);
      }
    }
    for (const s of sessions) {
      if (
        s.runtime === "antigravity" &&
        agyParentIds.has(s.session_id) &&
        s.source_path &&
        existsSync(/*turbopackIgnore: true*/ s.source_path)
      ) {
        const childRoles = scanAgySubagentRoles(s.source_path);
        for (const [cid, role] of childRoles.entries()) {
          if (role && !spawnedRolesByChild.has(cid)) {
            spawnedRolesByChild.set(cid, role);
          }
        }
      }
    }
  }

  const validSessionIdSet = new Set(sessions.map((s) => s.session_id));
  const sessionRowById = new Map(sessions.map((s) => [s.session_id, s]));
  const isValidSpawnEdge = (parentId: string, childId: string): boolean => {
    const parent = sessionRowById.get(parentId);
    const child = sessionRowById.get(childId);
    if (!parent || !child || parentId === childId) return false;
    if (child.human_turns >= 2 && !child.parent_session_id) return false;
    const pStart = Date.parse(parent.started_at);
    const cStart = Date.parse(child.started_at);
    if (Number.isFinite(pStart) && Number.isFinite(cStart) && cStart < pStart - 10_000) {
      return false;
    }
    return true;
  };
  const parentByChild = new Map<string, string>();
  for (const s of sessions) {
    const agy = agySummaries.get(extractBareSessionId(s.session_id));
    const effectiveParent =
      s.parent_session_id ||
      (agy?.parentId
        ? agy.parentId.startsWith("agy-")
          ? agy.parentId
          : `agy-${agy.parentId}`
        : null);
    if (effectiveParent && validSessionIdSet.has(effectiveParent)) {
      parentByChild.set(s.session_id, effectiveParent);
    }
  }
  for (const e of rawEdges) {
    if (
      e.edgeKind === "spawn" &&
      validSessionIdSet.has(e.parentSessionId) &&
      validSessionIdSet.has(e.childSessionId) &&
      !parentByChild.has(e.childSessionId) &&
      isValidSpawnEdge(e.parentSessionId, e.childSessionId)
    ) {
      parentByChild.set(e.childSessionId, e.parentSessionId);
    }
  }

  const childIdsByParent = new Map<string, Set<string>>();
  for (const [childId, parentId] of parentByChild.entries()) {
    const set = childIdsByParent.get(parentId) ?? new Set<string>();
    set.add(childId);
    childIdsByParent.set(parentId, set);
  }
  for (const e of rawEdges) {
    if (
      e.edgeKind === "spawn" &&
      validSessionIdSet.has(e.parentSessionId) &&
      validSessionIdSet.has(e.childSessionId) &&
      isValidSpawnEdge(e.parentSessionId, e.childSessionId)
    ) {
      const set = childIdsByParent.get(e.parentSessionId) ?? new Set<string>();
      set.add(e.childSessionId);
      childIdsByParent.set(e.parentSessionId, set);
    }
  }

  const threadById = new Map(rawThreads.map((t) => [t.threadId, t]));
  const posteriorsMap = new Map<string, JevLivePosteriors>();
  const latestBySession = new Map<string, WindowObservationRow>();
  const labeledSamples: Array<{ features: number[]; label: number }> = [];

  for (const w of allWindows) {
    if (!validSessionIdSet.has(w.session_id)) continue;
    const p = safeParseJson<JevLivePosteriors>(
      w.posteriors_json,
      defaultEmptyPosteriors(),
    );
    posteriorsMap.set(`${w.session_id}::${w.window_seq}`, p);
    if (w.next_turn_had_repair !== null && w.next_turn_had_repair !== undefined) {
      labeledSamples.push({ features: [], label: w.next_turn_had_repair });
    }
  }

  const redaction: RedactionSummary = {
    secret: 0,
    email: 0,
    phone: 0,
    path_user: 0,
    card: 0,
    id_number: 0,
    paste_folded: 0,
    slurs_masked: 0,
    quarantined_sessions: 0,
  };

  const summaries: LiveSessionSummary[] = [];
  const resolvedRows: SessionRow[] = [];
  let sumConstraints = 0;
  let sumChallenge = 0;
  let sumMeta = 0;
  let sumHeat = 0;
  let sumHazard = 0;
  let repairLoopSessions = 0;

  const loadedSums: Record<LoadedIndexKey, number> = {
    careAndCraft: 0,
    bsDetection: 0,
    nuanceIndex: 0,
    constraintPrecision: 0,
    vocabularyRange: 0,
  };
  let safeCountForLoaded = 0;

  for (const s of sessions) {
    const tally = safeParseJson<Partial<RedactionSummary>>(
      s.redaction_json,
      {},
    );
    redaction.secret += Number(tally.secret ?? 0);
    redaction.email += Number(tally.email ?? 0);
    redaction.phone += Number(tally.phone ?? 0);
    redaction.path_user += Number(tally.path_user ?? 0);
    redaction.card += Number(tally.card ?? 0);
    redaction.id_number += Number(tally.id_number ?? 0);
    redaction.paste_folded += Number(tally.paste_folded ?? 0);
    redaction.slurs_masked += Number(tally.slurs_masked ?? 0);

    const wins = windowsBySession.get(s.session_id) ?? [];
    const latest = wins[wins.length - 1];
    if (latest) latestBySession.set(s.session_id, latest);

    const isQuarantined =
      Boolean(s.is_quarantined) || wins.some((w) => Boolean(w.is_quarantined));
    if (isQuarantined) redaction.quarantined_sessions += 1;

    const p = latest
      ? posteriorsMap.get(`${latest.session_id}::${latest.window_seq}`) ??
        defaultEmptyPosteriors()
      : defaultEmptyPosteriors();

    const lastMs = Date.parse(s.last_activity_at) || nowMs;
    const idleSec = Math.max(0, Math.round((nowMs - lastMs) / 1000));
    const derailmentRisk = latest?.derailment_risk ?? 0;
    const status: SessionStatus = deriveSessionStatus(p, idleSec, derailmentRisk);

    const heatScore = Math.round(
      Math.min(
        1,
        p.friction.corrective * 0.55 +
          p.friction.heated_clash +
          p.creative.urgencyOrImpatience * 0.2,
      ) * 100,
    );

    const humanExcerpts = wins
      .filter((w) => !w.is_quarantined && w.raw_excerpt !== "[quarantined]")
      .map((w) => w.raw_excerpt)
      .filter(Boolean);
    const loadedIndices = computeLoadedIndices(p, humanExcerpts);

    if (!isQuarantined) {
      safeCountForLoaded++;
      for (const k of Object.keys(loadedSums) as LoadedIndexKey[]) {
        loadedSums[k] += loadedIndices[k];
      }
      sumConstraints += Math.round(p.steering.upfront_constraints * 100);
      sumChallenge += Math.round(p.steering.epistemic_challenge * 100);
      sumMeta += Math.round(p.steering.meta_alignment * 100);
      sumHeat += heatScore;
      sumHazard += derailmentRisk;
      if (
        p.liveHeads.spin_or_apology_loop >= 0.45 ||
        topKey(p.friction) !== "smooth"
      ) {
        repairLoopSessions++;
      }
    }

    const claudeMeta =
      !opts.disableExternalNaming &&
      s.runtime === "claude_code" &&
      s.source_path &&
      s.source_path.endsWith(".jsonl") &&
      existsSync(/*turbopackIgnore: true*/ s.source_path)
        ? scanClaudeJsonlMeta(s.source_path)
        : null;

    const resolvedIdentity = resolveSessionIdentity({
      sessionId: s.session_id,
      runtime: s.runtime,
      rawTitle: s.title,
      cwd: claudeMeta?.cwd || s.cwd,
      repoHint: claudeMeta?.cwd || s.repo_hint,
      whatHappened: latest?.what_happened || wins[0]?.what_happened || "",
      spawnedRole: spawnedRolesByChild.get(s.session_id) || null,
      claudeCustomTitle: claudeMeta?.customTitle,
      claudeAiTitle: claudeMeta?.aiTitle,
      claudeSummary: claudeMeta?.summary,
      tmuxMap,
      agySummaries,
      claudeLive,
      codexMeta,
    });

    const cleanTitle = resolvedIdentity.title;
    const effectiveParentId =
      parentByChild.get(s.session_id) ??
      (resolvedIdentity.parentSessionId &&
      validSessionIdSet.has(resolvedIdentity.parentSessionId)
        ? resolvedIdentity.parentSessionId
        : null);
    const childSessionIds = [...(childIdsByParent.get(s.session_id) ?? [])];
    const sessionSummary = s.session_summary
      ? scrubFloatsInNarrative(s.session_summary)
      : buildSessionArcSummary(wins, cleanTitle);

    const entityCues = [
      ...new Set(
        wins.flatMap((w) => safeParseJson<string[]>(w.entity_cues_json, [])),
      ),
    ].slice(0, 8);
    const configAndRuleEdits = [
      ...new Set(
        wins.flatMap((w) => safeParseJson<string[]>(w.config_edits_json, [])),
      ),
    ].slice(0, 8);
    const notableSpans = wins
      .flatMap((w) =>
        safeParseJson<VerbatimSpan[]>(w.notable_spans_json, []),
      )
      .filter((sp) => sp.verified)
      .slice(-6);

    const threadObj = s.thread_id ? threadById.get(s.thread_id) : undefined;
    const whatHappenedNow = scrubFloatsInNarrative(
      latest?.what_happened || cleanTitle || "Session observed.",
    );

    resolvedRows.push({
      ...s,
      title: cleanTitle,
      repo_hint: resolvedIdentity.repoHint,
      cwd: resolvedIdentity.cwd || s.cwd || "",
      branch: claudeMeta?.branch || s.branch || "",
      parent_session_id: effectiveParentId,
      status,
    });

    const normalizedLatestCue = normalizeFrictionCue(latest?.workflow_friction_cue);
    const latestSmoothClean =
      (latest?.shell_error_count ?? s.shell_errors) === 0 &&
      (p.friction.smooth ?? 0) >= 0.72 &&
      (p.friction.heated_clash ?? 0) < 0.15 &&
      !normalizedLatestCue &&
      !p.metricReasons?.intent_drift;
    const calibratedIntentDriftPct = latestSmoothClean
      ? Math.min(18, Math.round((p.liveHeads.intent_drift ?? 0) * 100))
      : Math.round((p.liveHeads.intent_drift ?? 0) * 100);

    summaries.push({
      sessionId: s.session_id,
      runtime: s.runtime,
      title: cleanTitle,
      tmuxSession: resolvedIdentity.tmuxSession,
      nameSource: resolvedIdentity.nameSource,
      sessionSummary,
      childSessionIds,
      repoHint: resolvedIdentity.repoHint,
      cwd: resolvedIdentity.cwd || s.cwd || "",
      model: s.model || "unknown",
      branch: claudeMeta?.branch || s.branch || "",
      status,
      startedAt: s.started_at,
      lastActivityAt: s.last_activity_at,
      idleSec,
      humanTurns: s.human_turns,
      aiTurns: s.ai_turns,
      toolCalls: s.tool_calls,
      shellErrors: s.shell_errors,
      compactions: s.compactions,
      parentSessionId: effectiveParentId,
      spawnedChildCount: childSessionIds.length,
      threadId: s.thread_id,
      threadLabel: threadObj?.label ?? null,
      isQuarantined,
      whatHappenedNow,
      workflowFrictionCue: normalizedLatestCue,
      entityCues,
      configAndRuleEdits,
      dominantDomain: topKey(p.domain),
      dominantAgency: topKey(p.agency),
      dominantFriction: topKey(p.friction),
      dominantOutcome: topKey(p.outcome),
      scores: {
        intentDrift: calibratedIntentDriftPct,
        spinOrApologyLoop: Math.round(
          (p.liveHeads.spin_or_apology_loop ?? 0) * 100,
        ),
        unverifiedClaim: Math.round((p.liveHeads.unverified_claim ?? 0) * 100),
        needsHumanDecision: Math.round(
          (p.liveHeads.needs_human_decision ?? 0) * 100,
        ),
        scopeOverreach: Math.round((p.liveHeads.scope_overreach ?? 0) * 100),
        derailmentRisk,
        jsDriftPct: Math.round((latest?.js_drift ?? 0) * 100),
        goalStakes: Math.round((p.creative.goalStakes ?? 0.5) * 100),
        effortIntensity: Math.round((p.creative.effortIntensity ?? 0.5) * 100),
        upfrontConstraints: Math.round(p.steering.upfront_constraints * 100),
        epistemicChallenge: Math.round(p.steering.epistemic_challenge * 100),
        metaAlignment: Math.round(p.steering.meta_alignment * 100),
        heatScore,
      },
      ...(p.metricReasons && Object.keys(p.metricReasons).length > 0
        ? { metricReasons: p.metricReasons }
        : {}),
      loadedIndices,
      notableSpans,
      recentWindows: wins.slice(-6).map((w) => {
        const wp =
          posteriorsMap.get(`${w.session_id}::${w.window_seq}`) ??
          defaultEmptyPosteriors();
        return {
          windowSeq: w.window_seq,
          observedAt: w.observed_at,
          whatHappened: scrubFloatsInNarrative(w.what_happened),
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
      }),
    });
  }

  // Reconcile edges & cap any legacy collision spaghetti on read
  const summaryById = new Map(summaries.map((s) => [s.sessionId, s]));
  const nonCollisionEdges: SessionEdge[] = [];
  const edgeDedup = new Set<string>();
  const addNonCollisionEdge = (e: SessionEdge) => {
    if (
      e.parentSessionId === e.childSessionId ||
      !validSessionIdSet.has(e.parentSessionId) ||
      !validSessionIdSet.has(e.childSessionId)
    ) {
      return;
    }
    const k = `${e.parentSessionId}->${e.childSessionId}::${e.edgeKind}`;
    if (edgeDedup.has(k)) return;
    edgeDedup.add(k);
    nonCollisionEdges.push(e);
  };

  for (const e of rawEdges) {
    if (e.edgeKind === "collision") continue;
    if (e.edgeKind === "spawn" && !isValidSpawnEdge(e.parentSessionId, e.childSessionId)) {
      continue;
    }
    addNonCollisionEdge(e);
  }
  for (const [childId, parentId] of parentByChild.entries()) {
    addNonCollisionEdge({
      parentSessionId: parentId,
      childSessionId: childId,
      edgeKind: "spawn",
      label: "spawned",
    });
  }

  const collisionCandidates = rawEdges
    .filter((e) => {
      if (e.edgeKind !== "collision") return false;
      const a = summaryById.get(e.parentSessionId);
      const b = summaryById.get(e.childSessionId);
      if (!a || !b) return false;
      if (a.status === "completed" || b.status === "completed") return false;
      if (a.idleSec > 2 * 3600 || b.idleSec > 2 * 3600) return false;
      if (
        isGenericPlaceholderTitle(a.title) ||
        isGenericPlaceholderTitle(b.title)
      ) {
        return false;
      }
      if (areStoreSessionsDagRelated(a.sessionId, b.sessionId, parentByChild)) {
        return false;
      }
      if (
        areParallelBatchWorkers(
          {
            repoHint: a.repoHint,
            cwd: a.cwd,
            title: a.title,
            whatHappened: a.whatHappenedNow,
          },
          {
            repoHint: b.repoHint,
            cwd: b.cwd,
            title: b.title,
            whatHappened: b.whatHappenedNow,
          },
        )
      ) {
        return false;
      }
      if ((e.similarity ?? 0) < 0.82) return false;
      return true;
    })
    .sort((a, b) => (b.similarity ?? 0) - (a.similarity ?? 0))
    .slice(0, 6);

  const edges: SessionEdge[] = [...nonCollisionEdges, ...collisionCandidates];

  const threads: WorkThreadCluster[] = rawThreads
    .map((t) => {
      const validIds = t.sessionIds.filter((sid) => validSessionIdSet.has(sid));
      if (!validIds.length) return null;
      const memberSet = new Set(validIds);
      const activeCollision = collisionCandidates.find(
        (e) => memberSet.has(e.parentSessionId) && memberSet.has(e.childSessionId),
      );
      const hasCollision = Boolean(activeCollision);
      const collisionSimilarityPct = activeCollision
        ? Math.min(99, Math.round((activeCollision.similarity ?? 0.82) * 100))
        : 0;
      const titleA = summaryById.get(activeCollision?.parentSessionId ?? "")?.title ?? "";
      const titleB = summaryById.get(activeCollision?.childSessionId ?? "")?.title ?? "";
      return {
        ...t,
        sessionIds: validIds,
        activeRootIds: t.activeRootIds.filter((sid) => validSessionIdSet.has(sid)),
        hasCollision,
        collisionSimilarityPct,
        collisionNote:
          hasCollision && titleA && titleB
            ? scrubFloatsInNarrative(
                `Concurrent sessions "${titleA.slice(0, 38)}" and "${titleB.slice(0, 38)}" overlap at ${collisionSimilarityPct}% semantic similarity.`,
              )
            : "",
      };
    })
    .filter((t): t is WorkThreadCluster => Boolean(t));

  const safeDenom = Math.max(1, safeCountForLoaded);
  const loadedComposite: Record<LoadedIndexKey, number> = {
    careAndCraft: Math.round(loadedSums.careAndCraft / safeDenom),
    bsDetection: Math.round(loadedSums.bsDetection / safeDenom),
    nuanceIndex: Math.round(loadedSums.nuanceIndex / safeDenom),
    constraintPrecision: Math.round(loadedSums.constraintPrecision / safeDenom),
    vocabularyRange: Math.round(loadedSums.vocabularyRange / safeDenom),
  };

  const importedRecap = loadImportedRecapProfile(db);

  // Attach deterministic evidenceRefs (including commit/episode fulfillment receipts),
  // interactionMode, policyCompliance, Recap watch hits, and top-decile spiralEscalation
  for (const s of summaries) {
    const row = sessionRowById.get(s.sessionId);
    const isAutoWorker =
      s.humanTurns <= 0 || (Boolean(s.parentSessionId) && s.humanTurns <= 1);
    s.interactionMode = isAutoWorker
      ? "autonomous_worker"
      : (s.childSessionIds?.length ?? 0) > 0
        ? "mixed_orchestrator"
        : "human_steered";

    let activeChildAlert: ActiveChildAlert | null = null;
    for (const cid of s.childSessionIds ?? []) {
      const child = summaryById.get(cid);
      if (!child || child.idleSec > 1500) continue;
      const childCue = normalizeFrictionCue(child.workflowFrictionCue);
      const childRisk = child.scores.derailmentRisk;
      if (childRisk < 45 && !childCue) continue;
      if (!activeChildAlert || childRisk > activeChildAlert.risk) {
        activeChildAlert = {
          childSessionId: child.sessionId,
          handle: child.title,
          risk: childRisk,
          frictionCue: childCue || `Elevated risk (${childRisk}%) on active child`,
        };
      }
    }
    const storedRefs = safeParseJson<Partial<SessionEvidenceRefs> | null>(
      row?.evidence_refs_json,
      null,
    );
    const computedRefs = extractSessionEvidenceRefs({
      sessionId: s.sessionId,
      sourcePath: row?.source_path,
      repoHint: s.repoHint,
      cwd: s.cwd,
      branch: s.branch,
      tmuxSession: s.tmuxSession,
      title: s.title,
      whatHappened: s.whatHappenedNow,
      sessionSummary: s.sessionSummary,
      entityCues: s.entityCues,
      subagentCount: s.childSessionIds?.length ?? 0,
      activeChildAlert,
    });
    const mergedCommits = [
      ...new Set([
        ...(storedRefs?.commitShas ?? []),
        ...(computedRefs.commitShas ?? []),
      ]),
    ].slice(0, 12);
    const mergedPrs = [
      ...new Set([
        ...(storedRefs?.prNumbers ?? []),
        ...computedRefs.prNumbers,
      ]),
    ].slice(0, 12);
    const mergedNotion = [
      ...new Set([
        ...(storedRefs?.notionPageIds ?? []),
        ...computedRefs.notionPageIds,
      ]),
    ].slice(0, 12);
    const mergedUrls = [
      ...new Set([
        ...(storedRefs?.deployedUrls ?? []),
        ...computedRefs.deployedUrls,
      ]),
    ].slice(0, 8);
    const shippedMilestoneCount =
      mergedCommits.length +
      mergedPrs.length +
      mergedUrls.length +
      mergedNotion.length;
    s.evidenceRefs = {
      projectSlug: computedRefs.projectSlug ?? storedRefs?.projectSlug ?? null,
      prNumbers: mergedPrs,
      branches: [
        ...new Set([
          ...(storedRefs?.branches ?? []),
          ...computedRefs.branches,
        ]),
      ].slice(0, 8),
      notionPageIds: mergedNotion,
      deployedUrls: mergedUrls,
      host: computedRefs.host,
      scopeHint: computedRefs.scopeHint,
      subagentCount: s.childSessionIds?.length ?? 0,
      activeChildAlert,
      commitShas: mergedCommits,
      passingCheckCount: computedRefs.passingCheckCount ?? 0,
      shippedMilestoneCount,
      fulfillmentSignal:
        shippedMilestoneCount >= 1
          ? "shipped_milestones"
          : computedRefs.fulfillmentSignal ?? "in_flight_active",
    };
    const storedPolicy = safeParseJson<SessionPolicyCompliance | null>(
      row?.policy_compliance_json,
      null,
    );
    if (setupProfile) {
      s.policyCompliance = evaluateSnapshotPolicy(s, row, setupProfile, guardrailVersion, opts.policyEvidence?.get(s.sessionId));
    } else if (storedPolicy) {
      const checks = Object.fromEntries(
        ["no_local_headless_chrome", "no_cost_talk", "config_rule_edits"].flatMap((id) =>
          storedPolicy.checks[id] ? [[id, storedPolicy.checks[id]]] : []),
      );
      const violationCount = Object.values(checks).filter((check) => check.status === "violation").length;
      s.policyCompliance = {
        ...storedPolicy,
        checks,
        violationCount,
        overallClean: violationCount === 0,
      };
    } else {
      s.policyCompliance = evaluateSessionPolicyCompliance({
        host: computedRefs.host,
        title: s.title,
        projectSlug: s.evidenceRefs.projectSlug,
        aiTexts: [s.sessionSummary || "", s.whatHappenedNow || ""].filter(Boolean),
        toolReceipts: [],
        configAndRuleEdits: s.configAndRuleEdits,
        evaluatedAt: s.lastActivityAt,
      });
    }

    // High-precision Recap failure-prototype trigger matching (skip clean smooth 0-error runs)
    const isCleanSmooth =
      s.dominantFriction === "smooth" &&
      s.shellErrors === 0 &&
      !s.workflowFrictionCue &&
      (!s.metricReasons || Object.keys(s.metricReasons).length === 0);
    if (importedRecap && !isCleanSmooth) {
      const symptomText = [
        s.workflowFrictionCue,
        Object.values(s.metricReasons ?? {}).join(" "),
        s.notableSpans.map((sp) => `${sp.verbatimHumanAnchor} ${sp.factualNote}`).join(" "),
        s.whatHappenedNow,
      ]
        .filter(Boolean)
        .join(" ");
      s.recapWatchHits = matchSessionRecapTriggers(symptomText, importedRecap);
    } else {
      s.recapWatchHits = [];
    }
  }

  // Dynamic calibrated top-decile spiral escalation badge (steered & mixed roots only; null on autonomous workers)
  const steeredRisks = summaries
    .filter(
      (s) =>
        s.interactionMode !== "autonomous_worker" &&
        s.status !== "completed" &&
        s.idleSec <= 1500,
    )
    .map((s) => s.scores.derailmentRisk)
    .sort((a, b) => a - b);
  const p90Risk =
    steeredRisks.length >= 4
      ? steeredRisks[Math.min(steeredRisks.length - 1, Math.floor(steeredRisks.length * 0.9))]
      : 55;
  const spiralThresholdPct = Math.max(52, Math.min(72, p90Risk));

  for (const s of summaries) {
    if (s.interactionMode === "autonomous_worker") {
      s.spiralEscalation = null;
      continue;
    }
    const probPct = s.scores.derailmentRisk;
    const isRecent = s.idleSec <= 1500 && s.status !== "completed";
    const active = isRecent && probPct >= spiralThresholdPct;
    const reasonParts: string[] = [];
    const repairWins = s.recentWindows.filter((w) => w.friction !== "smooth").length;
    if (repairWins >= 2) {
      reasonParts.push(`${repairWins} friction windows in recent trajectory`);
    } else if (s.dominantFriction === "heated_clash") {
      reasonParts.push("active heated clash in latest window");
    }
    if (s.scores.unverifiedClaim >= 50) {
      reasonParts.push("completion claim without verified receipt");
    }
    if (s.scores.spinOrApologyLoop >= 50) {
      reasonParts.push("repeated retry or apology cycle");
    }
    if (s.workflowFrictionCue) {
      reasonParts.push(s.workflowFrictionCue.slice(0, 90));
    }
    const modelFamily = classifyRuntimeModelFamily(s.runtime, s.model);
    s.spiralEscalation = {
      active,
      calibratedProbPct: probPct,
      thresholdPct: spiralThresholdPct,
      badgeLabel: probPct >= 65 ? "Re-plan Candidate" : "Friction Spiral",
      mechanisticReason:
        reasonParts.slice(0, 2).join("; ") ||
        `Calibrated session heat (${probPct}%) crossed top-decile threshold (${spiralThresholdPct}%)`,
      modelFamily,
    };
  }

  // Fleet-wide policy compliance rollup
  const ruleLabels = new Map<string, string>();
  for (const session of summaries) {
    for (const check of Object.values(session.policyCompliance?.checks ?? {})) {
      ruleLabels.set(check.ruleId, check.label);
    }
  }
  const policyRules: FleetPolicyComplianceSummary["rules"] = Object.create(null);
  for (const [rid, label] of ruleLabels) {
    let passCount = 0;
    let violationCount = 0;
    let observedCount = 0;
    const recentViolations: FleetPolicyComplianceSummary["rules"][string]["recentViolations"] = [];
    for (const s of summaries) {
      const checks = s.policyCompliance?.checks;
      const chk = checks && Object.hasOwn(checks, rid) ? checks[rid] : undefined;
      if (!chk) continue;
      if (chk.status === "pass") passCount++;
      else if (chk.status === "violation") {
        violationCount++;
        recentViolations.push({
          sessionId: s.sessionId,
          title: s.title,
          runtime: s.runtime,
          lastActivityAt: s.lastActivityAt,
          count: chk.count,
          example: chk.examples[0] ?? "",
        });
      } else {
        observedCount++;
      }
    }
    const totalEval = passCount + violationCount + observedCount;
    recentViolations.sort(
      (a, b) => (Date.parse(b.lastActivityAt) || 0) - (Date.parse(a.lastActivityAt) || 0),
    );
    policyRules[rid] = {
      ruleId: rid,
      label,
      totalEvaluated: totalEval,
      passCount,
      violationCount,
      observedCount,
      compliancePct:
        totalEval > 0
          ? Math.round(((totalEval - violationCount) / totalEval) * 100)
          : 100,
      recentViolations: recentViolations.slice(0, 8),
    };
  }
  const cleanPolicyCount = summaries.filter(
    (s) => s.policyCompliance?.overallClean !== false,
  ).length;
  const policyCompliance: FleetPolicyComplianceSummary = {
    evaluatedSessions: summaries.length,
    cleanSessions: cleanPolicyCount,
    cleanPct:
      summaries.length > 0
        ? Math.round((cleanPolicyCount / summaries.length) * 100)
        : 100,
    rules: { ...policyRules },
  };

  const predictiveValidation = evaluatePredictiveValidation(
    resolvedRows,
    allWindows.filter((w) => validSessionIdSet.has(w.session_id)),
    posteriorsMap,
    importedRecap?.historicalSamples ?? [],
  );

  const calibration = getCalibrationSummary(db);
  const hazardMeta = fitEmpiricalHazardModel(
    importedRecap?.historicalSamples?.length
      ? importedRecap.historicalSamples
      : labeledSamples,
  );
  if (calibration.totalLabels > 0 && calibration.agreementPct !== null) {
    const epNote =
      calibration.episodeReceiptAgreementPct !== null &&
      calibration.episodeReceiptAgreementPct !== undefined
        ? `, episode receipt agreement ${calibration.episodeReceiptAgreementPct}%`
        : "";
    hazardMeta.calibrationNote = `${hazardMeta.calibrationNote} | Verifier gold agreement ${calibration.agreementPct}% (${calibration.agreedCount}/${calibration.totalLabels}${epNote})`;
  }
  const runtimeBenchmarks = computeRuntimeBenchmarks(
    resolvedRows,
    windowsBySession,
    posteriorsMap,
    nowMs,
  );
  const stakesEffort = computeStakesEffortPoints(
    resolvedRows,
    latestBySession,
    posteriorsMap,
  );
  const heatTimeline = computeHeatTimeline(
    allWindows.filter((w) => validSessionIdSet.has(w.session_id)),
    posteriorsMap,
  );

  const rawHost = hostname().replace(/\.local$/, "") || "local-host";
  const hostLabel = sanitizeHostLabel(rawHost);

  const snapshot: LiveHarnessSnapshot = {
    mode: "live",
    generatedAt: new Date(nowMs).toISOString(),
    hostLabel,
    daemonOnline: opts.daemonOnline ?? false,
    backfillHours: settings.backfillHours,
    fleetCounts: {
      totalSessions: summaries.length,
      activeSessions: summaries.filter(
        (s) => s.status !== "completed" && s.status !== "idle",
      ).length,
      needsHuman: summaries.filter((s) => s.status === "needs_human").length,
      driftAlerts: summaries.filter((s) => s.status === "drift_alert").length,
      loopAlerts: summaries.filter((s) => s.status === "loop_alert").length,
      collisionThreads: threads.filter((t) => t.hasCollision).length,
      subagentEdges: edges.filter((e) => e.edgeKind === "spawn").length,
      quarantinedCount: redaction.quarantined_sessions,
      totalWindowsScored: allWindows.filter((w) =>
        validSessionIdSet.has(w.session_id),
      ).length,
    },
    loadedComposite,
    operatorSummary: {
      upfrontConstraintsPct: Math.round(sumConstraints / safeDenom),
      repairLoopPct: Math.round((repairLoopSessions / safeDenom) * 100),
      epistemicChallengePct: Math.round(sumChallenge / safeDenom),
      metaAlignmentPct: Math.round(sumMeta / safeDenom),
      avgHeatPct: Math.round(sumHeat / safeDenom),
      avgDerailmentHazardPct: Math.round(sumHazard / safeDenom),
      labeledTransitionsCount: hazardMeta.labeledCount,
      hazardCalibrationNote: hazardMeta.calibrationNote,
    },
    sessions: summaries,
    edges,
    threads,
    runtimeBenchmarks,
    stakesEffort,
    heatTimeline,
    briefing,
    settings,
    spend,
    redaction,
    calibration,
    policyCompliance,
    predictiveValidation,
    recapProfile: summarizeRecapProfile(importedRecap),
    setupProfile,
  };

  return applySettingsToSnapshot(snapshot, settings);
}

export function getLiveSnapshot(
  opts: { dbPath?: string; applySettings?: Partial<HarnessSettings> } = {},
): LiveHarnessSnapshot {
  const dbPath = opts.dbPath ?? getDefaultDbPath();
  let setupProfile;
  if (existsSync(/*turbopackIgnore: true*/ dbPath)) {
    let db: DatabaseSync | null = null;
    try {
      db = openHarnessDb(dbPath, { readOnly: true });
      const snap = buildSnapshotFromDb(db, {
        daemonOnline: isDaemonOnline(dbPath),
        applySettings: opts.applySettings,
      });
      if (snap && snap.sessions.length > 0) {
        return snap;
      }
      setupProfile = getSnapshotSetup(db);
    } catch {
      // Fall back to demo snapshot if DB is empty or unreadable
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  const fallbackSettings =
    opts.applySettings ?? globalThis.__agentLiveHarnessMemorySettings;
  if (!setupProfile) {
    setupProfile = setupPreviewCache.get(dbPath);
    if (!setupProfile) {
      const empty = openHarnessDb(":memory:");
      try {
        setupProfile = getSnapshotSetup(empty);
        setupPreviewCache.set(dbPath, setupProfile);
      } finally {
        empty.close();
      }
    }
  }
  return { ...getDemoSnapshot(fallbackSettings), setupProfile };
}

export function getSettingsFromStore(dbPath?: string): HarnessSettings {
  const p = dbPath ?? getDefaultDbPath();
  if (existsSync(/*turbopackIgnore: true*/ p)) {
    let db: DatabaseSync | null = null;
    try {
      db = openHarnessDb(p, { readOnly: true });
      return getHarnessSettings(db);
    } catch {
      // ignore
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }
  return globalThis.__agentLiveHarnessMemorySettings ?? cloneDefaultSettings();
}

export function saveSettingsToStore(
  incoming: Partial<HarnessSettings>,
  dbPath?: string,
): HarnessSettings {
  const p = dbPath ?? getDefaultDbPath();
  let db: DatabaseSync | null = null;
  try {
    db = openHarnessDb(p);
    const saved = saveHarnessSettings(db, incoming);
    globalThis.__agentLiveHarnessMemorySettings = saved;
    return saved;
  } catch {
    const base =
      globalThis.__agentLiveHarnessMemorySettings ?? cloneDefaultSettings();
    const merged: HarnessSettings = {
      ...base,
      ...incoming,
      enabledHeads: { ...base.enabledHeads, ...(incoming.enabledHeads ?? {}) },
      enabledLoadedIndices: {
        ...base.enabledLoadedIndices,
        ...(incoming.enabledLoadedIndices ?? {}),
      },
      alertThresholds: {
        ...base.alertThresholds,
        ...(incoming.alertThresholds ?? {}),
      },
    };
    globalThis.__agentLiveHarnessMemorySettings = merged;
    return merged;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

export function buildPanePulse(
  snapshot: LiveHarnessSnapshot,
  dashboardUrl = "http://localhost:3040/live",
): PanePulsePayload {
  const collisionThreadIds = new Set(
    snapshot.threads.filter((t) => t.hasCollision).map((t) => t.threadId),
  );
  const bySessionId: PanePulsePayload["bySessionId"] = {};
  const byCwd: Record<string, string> = {};

  const badgeFor = (s: LiveSessionSummary): string => {
    if (s.status === "loop_alert") return "!loop";
    if (s.status === "drift_alert") return "!drift";
    if (s.status === "needs_human") return "?human";
    if (s.scores.derailmentRisk >= snapshot.settings.alertThresholds.derailmentRiskPct) {
      return "!risk";
    }
    return "ok";
  };

  for (const s of snapshot.sessions) {
    const hasCollision = Boolean(
      s.threadId && collisionThreadIds.has(s.threadId),
    );
    const badge = badgeFor(s);
    bySessionId[s.sessionId] = {
      sessionId: s.sessionId,
      runtime: s.runtime,
      title: s.title,
      repoHint: s.repoHint,
      status: s.status,
      badge,
      derailmentRisk: s.scores.derailmentRisk,
      intentDrift: s.scores.intentDrift,
      spinOrApologyLoop: s.scores.spinOrApologyLoop,
      needsHumanDecision: s.scores.needsHumanDecision,
      whatHappenedNow: s.whatHappenedNow,
      threadLabel: s.threadLabel,
      hasCollision,
    };
    if (s.cwd && !byCwd[s.cwd]) {
      byCwd[s.cwd] = s.sessionId;
    }
  }

  const collisions = snapshot.threads
    .filter((t) => t.hasCollision)
    .map((t) => ({
      threadLabel: t.label,
      sessionCount: t.activeRootIds.length || t.sessionIds.length,
      similarityPct: t.collisionSimilarityPct,
      note: t.collisionNote,
    }));

  const topAlerts = snapshot.sessions
    .filter(
      (s) =>
        s.status === "loop_alert" ||
        s.status === "drift_alert" ||
        s.status === "needs_human" ||
        s.scores.derailmentRisk >= snapshot.settings.alertThresholds.derailmentRiskPct,
    )
    .sort((a, b) => b.scores.derailmentRisk - a.scores.derailmentRisk)
    .slice(0, 6)
    .map((s) => ({
      sessionId: s.sessionId,
      runtime: s.runtime,
      title: s.title,
      badge: badgeFor(s),
      risk: s.scores.derailmentRisk,
      summary: s.workflowFrictionCue || s.whatHappenedNow,
    }));

  return {
    updatedAt: snapshot.generatedAt,
    epochSec: Math.floor(Date.parse(snapshot.generatedAt) / 1000) || Math.floor(Date.now() / 1000),
    dashboardUrl,
    spendUsd: snapshot.spend.totalUsd,
    spendCapUsd: snapshot.spend.capUsd,
    fleet: {
      totalSessions: snapshot.fleetCounts.totalSessions,
      activeSessions: snapshot.fleetCounts.activeSessions,
      needsHuman: snapshot.fleetCounts.needsHuman,
      driftAlerts: snapshot.fleetCounts.driftAlerts,
      loopAlerts: snapshot.fleetCounts.loopAlerts,
      collisionThreads: snapshot.fleetCounts.collisionThreads,
      highRiskCount: snapshot.sessions.filter(
        (s) =>
          s.scores.derailmentRisk >=
          snapshot.settings.alertThresholds.derailmentRiskPct,
      ).length,
    },
    bySessionId,
    byCwd,
    collisions,
    topAlerts,
  };
}
