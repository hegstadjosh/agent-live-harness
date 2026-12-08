import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  listSessions,
  listThreads,
  listWindowObservations,
  safeParseJson,
  saveBriefing,
  type SessionRow,
  type WindowObservationRow,
} from "./db";
import { SpendCapError, type LiveModelGateway } from "./gateway";
import { scrubFloatsInNarrative } from "./stage2-live";
import { defaultEmptyPosteriors } from "./stage3-live";
import type {
  FleetBriefingRisk,
  JevLivePosteriors,
  RulePrescription,
  RuntimeSource,
  Stage4FleetBriefing,
  VerbatimSpan,
} from "./types";

const STAGE4_INVESTIGATOR_SYSTEM = `You are a blunt, grounded systems investigator writing an actionable fleet briefing across live coding agent sessions.

Strict Style and Evidence Rules:
1. ZERO raw 0.xx decimal floats in any narrative field. Only cite integer percentages (0 to 100%) or plain counts.
2. ZERO corporate job-title metaphors (never use Architect, Director, Foreman, Strategist, Orchestrator, Manager, Curator, Specialist, Auditor).
3. Every "verbatimQuote" and "evidenceQuote" MUST be copied character-for-character from the "humanExcerpts" or "verifiedSpans" provided for that exact sessionId. If no exact human quote fits, leave the quote string empty "". Never invent or paraphrase a quote.
4. Keep executiveSummary to 2 or 3 crisp sentences explaining what is actively happening, what is drifting or looping, and what needs operator steering now.
5. Emit up to 4 "topRisks", up to 4 "steeringInsights", and up to 4 concrete "rulePrescriptions" targeting CLAUDE.md, AGENTS.md, SKILL.md, or hooks.

Return ONLY valid JSON:
{
  "executiveSummary": "2 to 3 crisp sentences, zero 0.xx floats",
  "topRisks": [
    {
      "title": "short 4 to 8 word risk title",
      "severity": "critical" | "high" | "watch",
      "sessionId": "<exact sessionId>",
      "runtime": "claude_code" | "codex" | "antigravity",
      "summary": "1 to 2 crisp sentences stating what failed or drifted",
      "verbatimQuote": "<exact substring from that session's humanExcerpts or verifiedSpans, or empty string>",
      "recommendedAction": "1 concrete operator steer"
    }
  ],
  "steeringInsights": [
    "1 crisp sentence grounded in observed patterns across the inspected windows"
  ],
  "rulePrescriptions": [
    {
      "id": "rx_1",
      "targetFile": "CLAUDE.md" | "AGENTS.md" | "SKILL.md" | "hook",
      "title": "short concrete rule title",
      "rationale": "1 sentence grounded in the failure pattern",
      "evidenceQuote": "<exact substring from that session's humanExcerpts or verifiedSpans, or empty string>",
      "sessionId": "<exact sessionId>",
      "snippet": "exact drop-in rule snippet ready to paste into targetFile"
    }
  ]
}`;

interface InspectedWindowPacket {
  sessionId: string;
  runtime: RuntimeSource;
  title: string;
  repoHint: string;
  windowSeq: number;
  observedAt: string;
  whatHappened: string;
  workflowFrictionCue: string;
  derailmentRisk: number;
  intentDriftPct: number;
  apologyLoopPct: number;
  unverifiedClaimPct: number;
  needsHumanPct: number;
  shellErrorCount: number;
  configEdits: string[];
  collisionNote: string;
  humanExcerpts: string;
  verifiedSpans: string[];
  rawSearchCorpus: string[];
  priorityScore: number;
}

interface RawInvestigatorResponse {
  executiveSummary?: string;
  topRisks?: Array<{
    title?: string;
    severity?: string;
    sessionId?: string;
    runtime?: string;
    summary?: string;
    verbatimQuote?: string;
    recommendedAction?: string;
  }>;
  steeringInsights?: string[];
  rulePrescriptions?: Array<{
    id?: string;
    targetFile?: string;
    title?: string;
    rationale?: string;
    evidenceQuote?: string;
    sessionId?: string;
    snippet?: string;
  }>;
}

function normText(s: string): string {
  return String(s ?? "")
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

export function verifyBriefingQuote(
  quote: string,
  allowedCorpusStrings: string[],
): boolean {
  const nq = normText(quote);
  const words = nq.split(/\s+/).filter((w) => /[a-z0-9]/i.test(w));
  if (!nq || (nq.length < 12 && words.length < 3)) return false;
  for (const corpus of allowedCorpusStrings) {
    if (normText(corpus).includes(nq)) return true;
  }
  return false;
}

export function selectHighSignalSafeWindows(
  sessions: SessionRow[],
  windows: WindowObservationRow[],
  collisionSessionIds: Set<string>,
  collisionNotesBySession: Map<string, string>,
  maxWindows = 8,
): InspectedWindowPacket[] {
  const sessionMap = new Map(sessions.map((s) => [s.session_id, s]));
  const packets: InspectedWindowPacket[] = [];

  for (const w of windows) {
    const s = sessionMap.get(w.session_id);
    if (!s) continue;
    // STRICT QUARANTINE GUARD: never pass quarantined windows or sessions to Stage 4
    if (s.is_quarantined || w.is_quarantined) continue;

    const p = safeParseJson<JevLivePosteriors>(
      w.posteriors_json,
      defaultEmptyPosteriors(),
    );
    const configEdits = safeParseJson<string[]>(w.config_edits_json, []);
    const spans = safeParseJson<VerbatimSpan[]>(w.notable_spans_json, []);
    const verifiedSpans = spans
      .filter((sp) => sp.verified && sp.verbatimHumanAnchor)
      .map((sp) => sp.verbatimHumanAnchor);

    const intentDriftPct = Math.round((p.liveHeads.intent_drift ?? 0) * 100);
    const apologyLoopPct = Math.round(
      (p.liveHeads.spin_or_apology_loop ?? 0) * 100,
    );
    const unverifiedClaimPct = Math.round(
      (p.liveHeads.unverified_claim ?? 0) * 100,
    );
    const needsHumanPct = Math.round(
      (p.liveHeads.needs_human_decision ?? 0) * 100,
    );
    const hasCollision = collisionSessionIds.has(s.session_id);

    const priorityScore =
      w.derailment_risk * 1.1 +
      apologyLoopPct * 0.65 +
      intentDriftPct * 0.6 +
      unverifiedClaimPct * 0.5 +
      needsHumanPct * 0.35 +
      w.shell_error_count * 6 +
      (configEdits.length > 0 ? 15 : 0) +
      (hasCollision ? 18 : 0);

    const rawExcerpt =
      w.raw_excerpt && w.raw_excerpt !== "[quarantined]" ? w.raw_excerpt : "";

    packets.push({
      sessionId: s.session_id,
      runtime: s.runtime,
      title: s.title,
      repoHint: s.repo_hint,
      windowSeq: w.window_seq,
      observedAt: w.observed_at,
      whatHappened: scrubFloatsInNarrative(w.what_happened),
      workflowFrictionCue: scrubFloatsInNarrative(w.workflow_friction_cue),
      derailmentRisk: w.derailment_risk,
      intentDriftPct,
      apologyLoopPct,
      unverifiedClaimPct,
      needsHumanPct,
      shellErrorCount: w.shell_error_count,
      configEdits,
      collisionNote: collisionNotesBySession.get(s.session_id) ?? "",
      humanExcerpts: rawExcerpt,
      verifiedSpans,
      rawSearchCorpus: [rawExcerpt, ...verifiedSpans].filter(Boolean),
      priorityScore,
    });
  }

  // Keep highest-signal windows, preferring at most 2 per session for breadth
  packets.sort((a, b) => b.priorityScore - a.priorityScore);
  const selected: InspectedWindowPacket[] = [];
  const perSession = new Map<string, number>();

  for (const pkt of packets) {
    if (selected.length >= maxWindows) break;
    const count = perSession.get(pkt.sessionId) ?? 0;
    if (count >= 2) continue;
    perSession.set(pkt.sessionId, count + 1);
    selected.push(pkt);
  }
  return selected;
}

export async function runStage4Briefing(
  db: DatabaseSync,
  gateway: LiveModelGateway,
  opts: { maxWindows?: number } = {},
): Promise<Stage4FleetBriefing | null> {
  const sessions = listSessions(db);
  const windows = listWindowObservations(db);
  const threads = listThreads(db);

  const collisionSessionIds = new Set<string>();
  const collisionNotesBySession = new Map<string, string>();
  for (const t of threads) {
    if (!t.hasCollision) continue;
    for (const sid of t.sessionIds) {
      collisionSessionIds.add(sid);
      if (!collisionNotesBySession.has(sid)) {
        collisionNotesBySession.set(sid, t.collisionNote);
      }
    }
  }

  const packets = selectHighSignalSafeWindows(
    sessions,
    windows,
    collisionSessionIds,
    collisionNotesBySession,
    opts.maxWindows ?? 8,
  );
  if (!packets.length) return null;

  const corpusBySession = new Map<string, string[]>();
  const allSafeCorpus: string[] = [];
  const sessionById = new Map(sessions.map((s) => [s.session_id, s]));

  for (const pkt of packets) {
    const prev = corpusBySession.get(pkt.sessionId) ?? [];
    prev.push(...pkt.rawSearchCorpus);
    corpusBySession.set(pkt.sessionId, prev);
    allSafeCorpus.push(...pkt.rawSearchCorpus);
  }

  let rawResp: RawInvestigatorResponse;
  try {
    const payload = {
      fleetStats: {
        totalSessions: sessions.length,
        quarantinedExcluded: sessions.filter((s) => s.is_quarantined).length,
        collisionThreads: threads.filter((t) => t.hasCollision).length,
      },
      inspectedWindows: packets.map((p) => ({
        sessionId: p.sessionId,
        runtime: p.runtime,
        title: p.title,
        repoHint: p.repoHint,
        windowSeq: p.windowSeq,
        derailmentRiskPct: p.derailmentRisk,
        intentDriftPct: p.intentDriftPct,
        apologyLoopPct: p.apologyLoopPct,
        unverifiedClaimPct: p.unverifiedClaimPct,
        needsHumanPct: p.needsHumanPct,
        shellErrorCount: p.shellErrorCount,
        whatHappened: p.whatHappened,
        workflowFrictionCue: p.workflowFrictionCue,
        configEdits: p.configEdits,
        collisionNote: p.collisionNote,
        humanExcerpts: p.humanExcerpts,
        verifiedSpans: p.verifiedSpans,
      })),
    };

    rawResp = await gateway.askInvestigatorJson<RawInvestigatorResponse>(
      "stage4_investigator",
      STAGE4_INVESTIGATOR_SYSTEM,
      JSON.stringify(payload),
      3200,
    );
  } catch (e) {
    if (e instanceof SpendCapError) throw e;
    rawResp = buildDeterministicFallbackBriefing(packets);
  }

  let verifiedQuoteCount = 0;

  const topRisks: FleetBriefingRisk[] = (rawResp.topRisks ?? [])
    .slice(0, 5)
    .map((r) => {
      const sid = String(r.sessionId ?? "").trim();
      const sRow = sessionById.get(sid);
      const validRuntime: RuntimeSource =
        r.runtime === "claude_code" ||
        r.runtime === "codex" ||
        r.runtime === "antigravity"
          ? r.runtime
          : sRow?.runtime ?? packets[0].runtime;
      const targetCorpus = corpusBySession.get(sid) ?? allSafeCorpus;
      const candQuote = String(r.verbatimQuote ?? "").trim();
      let verifiedQuote = "";
      if (candQuote && verifyBriefingQuote(candQuote, targetCorpus)) {
        verifiedQuote = candQuote;
        verifiedQuoteCount++;
      } else {
        const fallbackAnchor = (corpusBySession.get(sid) ?? [])[0] ?? "";
        if (
          fallbackAnchor &&
          verifyBriefingQuote(fallbackAnchor, targetCorpus)
        ) {
          verifiedQuote = fallbackAnchor.slice(0, 180);
          verifiedQuoteCount++;
        }
      }

      const sev =
        r.severity === "critical" ||
        r.severity === "high" ||
        r.severity === "watch"
          ? r.severity
          : "high";

      return {
        title: scrubFloatsInNarrative(
          String(r.title || "Session drift or loop signal").slice(0, 90),
        ),
        severity: sev,
        sessionId: sid || packets[0].sessionId,
        runtime: validRuntime,
        summary: scrubFloatsInNarrative(
          String(r.summary || "Elevated risk signal detected in window.").slice(
            0,
            260,
          ),
        ),
        verbatimQuote: verifiedQuote,
        recommendedAction: scrubFloatsInNarrative(
          String(
            r.recommendedAction || "Inspect session stderr and clarify scope.",
          ).slice(0, 200),
        ),
      };
    });

  const steeringInsights = (rawResp.steeringInsights ?? [])
    .slice(0, 5)
    .map((ins) => scrubFloatsInNarrative(String(ins || "").trim()))
    .filter(Boolean);

  const rulePrescriptions: RulePrescription[] = (
    rawResp.rulePrescriptions ?? []
  )
    .slice(0, 5)
    .map((rx, idx) => {
      const sid = String(rx.sessionId ?? "").trim() || packets[0].sessionId;
      const targetCorpus = corpusBySession.get(sid) ?? allSafeCorpus;
      const candQuote = String(rx.evidenceQuote ?? "").trim();
      let verifiedEvidence = "";
      if (candQuote && verifyBriefingQuote(candQuote, targetCorpus)) {
        verifiedEvidence = candQuote;
        verifiedQuoteCount++;
      } else {
        const fallbackAnchor = (corpusBySession.get(sid) ?? [])[0] ?? "";
        if (
          fallbackAnchor &&
          verifyBriefingQuote(fallbackAnchor, targetCorpus)
        ) {
          verifiedEvidence = fallbackAnchor.slice(0, 180);
          verifiedQuoteCount++;
        }
      }

      return {
        id: String(rx.id || `rx_${idx + 1}`),
        targetFile: String(rx.targetFile || "CLAUDE.md").slice(0, 40),
        title: scrubFloatsInNarrative(
          String(rx.title || "Enforce concrete verification check").slice(
            0,
            90,
          ),
        ),
        rationale: scrubFloatsInNarrative(
          String(
            rx.rationale ||
              "Prevents unverified completion claims and repeated retry loops.",
          ).slice(0, 240),
        ),
        evidenceQuote: verifiedEvidence,
        sessionId: sid,
        snippet: scrubFloatsInNarrative(
          String(
            rx.snippet ||
              "Run the targeted test suite after edits and report the exact pass/fail counts.",
          ).slice(0, 420),
        ),
      };
    });

  const executiveSummary = scrubFloatsInNarrative(
    String(
      rawResp.executiveSummary ||
        `Inspected ${packets.length} high-signal windows across ${sessions.length} tracked sessions.`,
    ).trim(),
  );

  const briefing: Stage4FleetBriefing = {
    briefingId: `br_${randomUUID().slice(0, 8)}`,
    generatedAt: new Date().toISOString(),
    modelUsed: gateway.investigatorModel,
    windowsInspected: packets.length,
    verifiedQuoteCount,
    executiveSummary,
    topRisks,
    steeringInsights:
      steeringInsights.length > 0
        ? steeringInsights
        : [
            "Sessions with upfront constraints showed lower next-turn repair rates.",
          ],
    rulePrescriptions,
  };

  saveBriefing(db, briefing);
  return briefing;
}

function buildDeterministicFallbackBriefing(
  packets: InspectedWindowPacket[],
): RawInvestigatorResponse {
  const top = packets[0];
  return {
    executiveSummary: `Inspected ${packets.length} high-signal windows. Top risk session ${top.title} sits at ${top.derailmentRisk}% derailment risk with ${top.shellErrorCount} shell errors.`,
    topRisks: packets.slice(0, 3).map((p) => ({
      title: `${p.title.slice(0, 36)} (${p.derailmentRisk}% risk)`,
      severity:
        p.derailmentRisk >= 70
          ? "critical"
          : p.derailmentRisk >= 50
            ? "high"
            : "watch",
      sessionId: p.sessionId,
      runtime: p.runtime,
      summary: p.workflowFrictionCue || p.whatHappened,
      verbatimQuote: p.verifiedSpans[0] || p.humanExcerpts.slice(0, 140),
      recommendedAction:
        p.apologyLoopPct >= 50
          ? "Halt retry cycle, inspect full stderr, and write one failing test first."
          : "Confirm constraints and scope before the next autonomous burst.",
    })),
    steeringInsights: [
      `Highest risk window (${top.sessionId}) logged ${top.apologyLoopPct}% loop signal and ${top.intentDriftPct}% drift signal.`,
    ],
    rulePrescriptions: [
      {
        id: "rx_1",
        targetFile: "CLAUDE.md",
        title: "Require exact exit codes after verification commands",
        rationale:
          "Eliminates unverified completion claims when multi-file edits land.",
        evidenceQuote: top.verifiedSpans[0] || top.humanExcerpts.slice(0, 140),
        sessionId: top.sessionId,
        snippet:
          "Before reporting any task finished, run the targeted test or typecheck command and quote its exit status and exact pass/fail counts.",
      },
    ],
  };
}
