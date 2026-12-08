import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import {
  getLatestRecapProfile,
  safeParseJson,
  upsertRecapProfile,
} from "./db";
import type {
  RecapProfileSummary,
  RecapWatchHit,
  RuntimeSource,
  SetupProjectCategory,
} from "./types";

export type ModelFamilyKey = "gemini" | "claude" | "openai_codex" | "other";

export interface HistoricalHazardSample {
  sessionId: string;
  modelFamily: ModelFamilyKey;
  features: number[]; // 12-dim Pooled Hawkes + Mechanistic Discourse vector
  label: 0 | 1;
}

export interface RecapWatchTrigger {
  id: string;
  source:
    | "crashout_trigger"
    | "incident_case_study"
    | "recommendation"
    | "skill_guardrail";
  title: string;
  patternHint: string;
  keywords: string[];
  phrases?: string[];
  priority: "P0" | "P1" | "P2";
  count?: number;
}

export interface RecapConfirmedProject {
  id?: string;
  name: string;
  aliases?: string[];
  category?: SetupProjectCategory;
  episodesCount?: number;
  confirmed?: boolean;
}

export interface RecapConfirmedGuardrail {
  id?: string;
  label: string;
  sourceFile?: string;
  trigger?: string;
  action?: string;
  enabled?: boolean;
}

export interface ImportedRecapProfile {
  profileId: string;
  importedAt: string;
  sourceKind:
    | "chat-recap-local-export-v1"
    | "report-v2"
    | "harness-preset-v1";
  conversationsImported: number;
  codingConversationsImported: number;
  transitionsExtracted: number;
  watchTriggers: RecapWatchTrigger[];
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
  historicalSamples: HistoricalHazardSample[];
  activeSkills?: Array<{ artifact: string; kind?: string; mentions?: number }>;
  confirmedProjects?: RecapConfirmedProject[];
  confirmedGuardrails?: RecapConfirmedGuardrail[];
  curationMode?: "auto" | "user_confirmed";
  presetSource?: string;
}

export const SETUP_PROJECT_CATEGORIES: readonly SetupProjectCategory[] = [
  "company", "personal", "school", "infrastructure", "creative", "other",
];

function asText(value: unknown): string {
  return typeof value === "string"
    ? value.trim().replace(/[\u2013\u2014]/g, "-")
    : "";
}

function asCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function extractPresetCuration(report: Record<string, unknown> | null) {
  const activeSkills = Array.isArray(report?.activeSkills)
    ? report.activeSkills.flatMap((skill) => {
        const artifact = asText(typeof skill === "string" ? skill : skill?.artifact);
        if (!artifact) return [];
        return [{ artifact, kind: asText(skill?.kind) || undefined, mentions: asCount(skill?.mentions) }];
      })
    : undefined;
  const confirmedProjects = Array.isArray(report?.confirmedProjects)
    ? report.confirmedProjects.flatMap((project): RecapConfirmedProject[] => {
        const name = asText(project?.name);
        if (!name) return [];
        return [{
          id: asText(project.id) || undefined,
          name,
          aliases: Array.isArray(project.aliases) ? project.aliases.map(asText).filter(Boolean) : undefined,
          category: SETUP_PROJECT_CATEGORIES.find((category) => category === project.category),
          episodesCount: asCount(project.episodesCount),
          confirmed: typeof project.confirmed === "boolean" ? project.confirmed : undefined,
        }];
      })
    : undefined;
  const confirmedGuardrails = Array.isArray(report?.confirmedGuardrails)
    ? report.confirmedGuardrails.flatMap((guardrail): RecapConfirmedGuardrail[] => {
        const label = asText(guardrail?.label);
        if (!label) return [];
        return [{
          id: asText(guardrail.id) || undefined,
          label,
          sourceFile: typeof guardrail.sourceFile === "string" ? guardrail.sourceFile.trim() : undefined,
          trigger: asText(guardrail.trigger) || undefined,
          action: asText(guardrail.action) || undefined,
          enabled: typeof guardrail.enabled === "boolean" ? guardrail.enabled : undefined,
        }];
      })
    : undefined;
  const curationMode: ImportedRecapProfile["curationMode"] = report?.curationMode === "user_confirmed" || report?.curationMode === "auto"
    ? report.curationMode
    : undefined;
  return { activeSkills, confirmedProjects, confirmedGuardrails, curationMode };
}

export const RUNTIME_ACTION_STATS: Record<
  ModelFamilyKey,
  { meanActions: number; sdActions: number; meanLogAi: number }
> = {
  gemini: {
    meanActions: 16.6,
    sdActions: 14.0,
    meanLogAi: Math.log1p(1075),
  },
  openai_codex: {
    meanActions: 7.2,
    sdActions: 8.0,
    meanLogAi: Math.log1p(755),
  },
  claude: {
    meanActions: 6.1,
    sdActions: 7.0,
    meanLogAi: Math.log1p(844),
  },
  other: {
    meanActions: 6.5,
    sdActions: 8.0,
    meanLogAi: Math.log1p(820),
  },
};

export const HAWKES_FEATURE_DIM = 12;

export function buildHawkesFeatureVector(params: {
  modelFamily: ModelFamilyKey;
  stepIdx: number;
  curRepair: number; // 0..1
  curSevere: number; // 0..1
  hawkesFast: number; // 0..1
  hawkesSlow: number; // 0..1
  cumRepairs: number;
  cumSevere: number;
  streak: number;
  actionCount: number;
  humanChars: number;
  aiChars: number;
  claimedDone: boolean;
  hasProofReceipt: boolean;
  hasApologyOrHedge: boolean;
  hasUnresolvedEndError: boolean;
}): number[] {
  const stats = RUNTIME_ACTION_STATS[params.modelFamily] ?? RUNTIME_ACTION_STATS.other;
  const step = Math.max(0, params.stepIdx);
  const rollingSevereDensity = Math.max(
    0,
    Math.min(1, params.cumSevere / (step + 1)),
  );
  const consecStreakNorm = Math.max(0, Math.min(1, params.streak / 3));
  const logRepairDensity = Math.max(
    -1.5,
    Math.min(
      2.0,
      0.5 * (Math.log1p(Math.max(0, params.cumRepairs)) - 0.75 * Math.log1p(step)),
    ),
  );
  const withinRuntimeActionsZ = Math.max(
    -0.6,
    Math.min(1.0, (params.actionCount - stats.meanActions) / (stats.sdActions * 2.5)),
  );
  const withinRuntimeVerbosityMismatch = Math.max(
    -1.0,
    Math.min(
      1.0,
      (Math.log1p(Math.max(0, params.aiChars)) -
        stats.meanLogAi -
        (Math.log1p(Math.max(0, params.humanChars)) - Math.log1p(180))) /
        5.0,
    ),
  );
  const claimedDoneWithoutProof =
    params.claimedDone && !params.hasProofReceipt ? 1 : 0;
  const apologyOrHedgeInHeat = params.hasApologyOrHedge
    ? 0.55 + 0.45 * Math.max(0, Math.min(1, params.hawkesFast))
    : 0;
  const unresolvedEndError =
    params.hasUnresolvedEndError && !params.hasProofReceipt ? 1 : 0;

  return [
    Math.max(0, Math.min(1, params.curRepair)),
    Math.max(0, Math.min(1, params.curSevere)),
    Math.max(0, Math.min(1, params.hawkesFast)),
    Math.max(0, Math.min(1, params.hawkesSlow)),
    rollingSevereDensity,
    consecStreakNorm,
    logRepairDensity,
    withinRuntimeActionsZ,
    withinRuntimeVerbosityMismatch,
    claimedDoneWithoutProof,
    apologyOrHedgeInHeat,
    unresolvedEndError,
  ];
}

const NOT_HUMAN_START_RE =
  /^(?:<(?:system-reminder|task-notification|command-name|command-message|local-command|environment_context|user_instructions|permissions instructions|artifact-content|turn_aborted|bash-|user-prompt-submit-hook|recommended_plugins|user_shell_command|SKILL|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE|teammate-message|cross-session-message|channel|agent-message|message|skill)\b|Base directory for this skill:|The following is a <SYSTEM_MESSAGE>|The following is a\b[^\n]{0,40}\bnot actually sent by the user|\[Request interrupted|\[Message\]\s*timestamp=|\[System\]|This session is being continued|Caveat: The messages below|# AGENTS\.md instructions|\[(?:AGENT|SYSTEM|AUTO|CRON|DISPATCH|SIDECAR|MANAGER|COORDINATOR|SECRETARY)[^\]]*\]|(?:Message|Note|Relay|Reply|Update|Word|Correction|Request|Brief|Notice|Report|Answer|Feedback|Addendum|Return|Handoff)s? from\b|Addendum \d+|(?:New|Updated?) (?:brief|task|assignment|addendum)\b)/i;

const ANYWHERE_SYS_RE =
  /<SYSTEM_MESSAGE>|<task-notification>|<teammate-message>|\[Message\]\s*timestamp=/i;

const REPAIR_CORRECTION_RE =
  /(?:(?:^|\.\s+|\n)(?:no[,.!]?\s+(?:that|it|don'?t|do not|wait|stop|i |we |not |you )|nope\b|nah[,.]?\s)|\b(?:wrong|incorrect|that'?s not|that is not|not what i|not like that|misunderstood|misread|missed the point|you missed|you forgot|you didn'?t|you did not|you broke|you lied|you claimed|hallucinat\w*|completely missed|completely wrong|stop doing|stop retrying|stop guessing|stop claiming|don'?t do that|do not do that|revert\b|undo\b|roll ?back|i meant\b|i already told|i just said|read what i|still failing|still broken|still doesn'?t|still not working|still wrong|not working|didn'?t work|did not work|doesn'?t work|didn'?t fix|same error|got an error|getting an error|throwing an error|(?:it|that|this)\s+(?:failed|broke|crashed|is broken)|try again|redo\b|start over|wtf|wth|fuck\w*|shit\w*|bullshit|idiotic|infuriating|obtuse|useless|garbage|trash|pathetic|why did you|why would you|why are you|how many times|too verbose|dont be obtuse|don'?t be obtuse)\b)/i;

const SEVERE_CLASH_RE =
  /\b(?:wtf|wth|fuck\w*|shit\w*|bullshit|idiotic|infuriating|useless|garbage|trash|pathetic|you lied|you claimed|hallucinat\w*|completely wrong|completely missed|stop retrying|stop guessing|stop claiming|i already told|how many times|why did you)\b|[?!]{2,}/i;

const AI_APOLOGY_OR_HEDGE_RE =
  /\b(?:sorry|apologize|my mistake|my bad|you'?re right|you are right|i missed|oversight|instead of|unfortunately|cannot|can'?t|unable to|workaround|fallback|placeholder)\b/i;

const AI_DONE_CLAIM_RE =
  /\b(?:all set|completed|fixed|shipped|deployed|everything is working|passes all tests|verified clean|done!)\b/i;

const AI_PROOF_RE =
  /\b(?:commit [0-9a-f]{7}|https?:\/\/\S+|passed|0 errors|0 fail|exit code 0|screenshot|test\s+\d+)\b/i;

const AI_ERR_RE =
  /\b(?:error|failed|exception|traceback|exit code [1-9]|ENOENT|ECONNREFUSED|TypeError|SyntaxError)\b/i;

function isAutomatedPrompt(text: string): boolean {
  const t = String(text || "").trim();
  if (!t) return true;
  if (/^human\s+here\b|^FOLLOW-UP VERBATIM FROM USER\b/i.test(t)) return false;
  return NOT_HUMAN_START_RE.test(t) || ANYWHERE_SYS_RE.test(t.slice(0, 240));
}

function labelHumanTurn(text: string): { repair: 0 | 1; severe: 0 | 1 } | null {
  const t = String(text || "").trim();
  if (!t || isAutomatedPrompt(t)) return null;
  let sev = SEVERE_CLASH_RE.test(t);
  const letters = t.replace(/[^A-Za-z]/g, "");
  if (
    letters.length >= 15 &&
    letters.length <= 200 &&
    letters === letters.toUpperCase() &&
    !t.includes("```") &&
    !t.toLowerCase().includes("http")
  ) {
    sev = true;
  }
  const rep = sev || REPAIR_CORRECTION_RE.test(t);
  return { repair: rep ? 1 : 0, severe: sev ? 1 : 0 };
}

function parseActionCount(raw: unknown): number {
  if (!raw) return 0;
  if (Array.isArray(raw)) return raw.length;
  const s = String(raw);
  // Match "[ACTIONS: 4 shell, 6 reads, 11 tools]"
  const nums = s.match(/\b(\d+)\s+(?:shell|reads?|edits?|writes?|tools?|calls?|search|bash|exec)\b/gi);
  if (nums && nums.length > 0) {
    let sum = 0;
    for (const part of nums) {
      const m = /^(\d+)/.exec(part);
      if (m) sum += Number(m[1]);
    }
    return sum;
  }
  return s.trim().length > 0 ? 1 : 0;
}

const STOP_KW = new Set([
  "the", "and", "for", "that", "with", "this", "from", "your", "when", "into",
  "have", "been", "were", "they", "their", "about", "after", "before", "over",
  "under", "only", "more", "most", "some", "such", "than", "then", "also",
  "just", "very", "make", "made", "does", "dont", "cant", "will", "agent",
  "agents", "session", "sessions", "code", "tool", "tools", "using", "current",
  "explain", "treated", "enough", "wanted", "resulting", "anyone", "better",
  "little", "incoming", "expected", "which", "remained", "should", "would",
  "could", "there", "where", "while", "these", "those", "still", "first",
  "every", "other", "doing", "work", "know", "once", "here", "what", "being",
  "build", "built", "check", "checked", "update", "updated", "cleanly",
  "header", "component", "please", "verify", "without", "actual",
]);

function tokenizeDiagnostic(text: string): string[] {
  return String(text || "")
    .toLowerCase()
    .split(/[^a-z0-9_.-]+/)
    .filter((w) => w.length >= 4 && !STOP_KW.has(w) && !/^\d+$/.test(w));
}

function extractKeywordsAndPhrases(text: string): {
  keywords: string[];
  phrases: string[];
} {
  const toks = tokenizeDiagnostic(text);
  const keywords = [...new Set(toks)].slice(0, 10);
  const phrases: string[] = [];
  for (let i = 0; i + 1 < toks.length; i++) {
    if (toks[i] !== toks[i + 1]) {
      phrases.push(`${toks[i]} ${toks[i + 1]}`);
    }
  }
  return {
    keywords,
    phrases: [...new Set(phrases)].slice(0, 8),
  };
}

function sourceToModelFamily(source: string): ModelFamilyKey {
  const s = String(source || "").toLowerCase();
  if (s.includes("gemini") || s.includes("antigravity")) return "gemini";
  if (s.includes("claude")) return "claude";
  if (s.includes("codex") || s.includes("chatgpt") || s.includes("openai")) {
    return "openai_codex";
  }
  return "other";
}

function extractTransitionsFromConversations(
  conversations: Array<Record<string, unknown>>,
): { codingCount: number; samples: HistoricalHazardSample[] } {
  const allSamples: HistoricalHazardSample[] = [];
  let codingCount = 0;

  // Sort chronologically if startedAt exists so tail sampling preserves recent eras (including Gemini)
  const indexed = conversations.map((conv, idx) => ({
    conv,
    idx,
    ts: Date.parse(String(conv?.startedAt || "")) || idx,
  }));
  indexed.sort((a, b) => a.ts - b.ts);

  for (const { conv, idx: cIdx } of indexed) {
    if (!conv || typeof conv !== "object") continue;
    const source = String(conv.source || "");
    const meta = (conv.meta as Record<string, unknown> | undefined) ?? {};
    const isCoding =
      /claude-code|codex|cursor|antigravity|cline|roocode|opencode/i.test(source) ||
      Boolean(meta.repoHint);
    if (isCoding) codingCount++;

    const turns = Array.isArray(conv.turns)
      ? (conv.turns as Array<Record<string, unknown>>)
      : [];
    if (turns.length < 4) continue;

    const sessionId = String(conv.id || `recap-conv-${cIdx}`);
    const modelFamily = sourceToModelFamily(source);

    // Pair genuine human turns with the AI response block that follows each human turn
    const exchanges: Array<{
      uText: string;
      uRepair: 0 | 1;
      uSevere: 0 | 1;
      aiText: string;
      aiActBlob: string;
      actionCount: number;
    }> = [];

    let curU: { text: string; repair: 0 | 1; severe: 0 | 1 } | null = null;
    let curAiTexts: string[] = [];
    let curAiActs: string[] = [];
    let curActionCount = 0;

    for (const t of turns) {
      const role = String(t?.role || "").toLowerCase();
      const txt = String(t?.text || "").trim();
      if (role === "user" || role === "human") {
        const lbl = labelHumanTurn(txt);
        if (!lbl) continue;
        if (curU && (curAiTexts.length > 0 || curAiActs.length > 0)) {
          exchanges.push({
            uText: curU.text,
            uRepair: curU.repair,
            uSevere: curU.severe,
            aiText: curAiTexts.join("\n"),
            aiActBlob: curAiActs.join("\n"),
            actionCount: curActionCount,
          });
        }
        curU = { text: txt, repair: lbl.repair, severe: lbl.severe };
        curAiTexts = [];
        curAiActs = [];
        curActionCount = 0;
      } else if ((role === "ai" || role === "assistant") && curU) {
        if (txt) curAiTexts.push(txt);
        if (t?.actions) {
          const actStr =
            typeof t.actions === "string"
              ? t.actions
              : JSON.stringify(t.actions);
          curAiActs.push(actStr);
          curActionCount += parseActionCount(t.actions);
        }
      }
    }
    if (curU && (curAiTexts.length > 0 || curAiActs.length > 0)) {
      exchanges.push({
        uText: curU.text,
        uRepair: curU.repair,
        uSevere: curU.severe,
        aiText: curAiTexts.join("\n"),
        aiActBlob: curAiActs.join("\n"),
        actionCount: curActionCount,
      });
    }
    // Skip autonomous 0- or 1-exchange sessions without human follow-up
    if (exchanges.length < 2) continue;

    let hawkesFast = 0;
    let hawkesSlow = 0;
    let cumRepairs = 0;
    let cumSevere = 0;
    let streak = 0;

    for (let k = 0; k + 1 < exchanges.length; k++) {
      const ex = exchanges[k];
      const next = exchanges[k + 1];
      hawkesFast = 0.5 * hawkesFast + 0.5 * ex.uRepair;
      hawkesSlow = 0.82 * hawkesSlow + 0.18 * ex.uRepair;
      cumRepairs += ex.uRepair;
      cumSevere += ex.uSevere;
      streak = ex.uRepair ? streak + 1 : 0;

      const aiTail = ex.aiText.slice(-800);
      const claimedDone = AI_DONE_CLAIM_RE.test(aiTail);
      const hasProofReceipt =
        AI_PROOF_RE.test(ex.aiText) ||
        (ex.actionCount >= 2 && !AI_ERR_RE.test(ex.aiActBlob));
      const hasApologyOrHedge = AI_APOLOGY_OR_HEDGE_RE.test(ex.aiText.slice(0, 900));
      const hasUnresolvedEndError =
        AI_ERR_RE.test(aiTail) || AI_ERR_RE.test(ex.aiActBlob);

      const features = buildHawkesFeatureVector({
        modelFamily,
        stepIdx: k,
        curRepair: ex.uRepair,
        curSevere: ex.uSevere,
        hawkesFast,
        hawkesSlow,
        cumRepairs,
        cumSevere,
        streak,
        actionCount: ex.actionCount,
        humanChars: ex.uText.length,
        aiChars: ex.aiText.length,
        claimedDone,
        hasProofReceipt,
        hasApologyOrHedge,
        hasUnresolvedEndError,
      });

      allSamples.push({
        sessionId,
        modelFamily,
        features,
        label: next.uRepair,
      });
    }
  }

  // Cap stored samples at 6,000 most recent balanced transitions so SQLite payload stays fast & compact
  const MAX_SAMPLES = 6000;
  let samples = allSamples;
  if (allSamples.length > MAX_SAMPLES) {
    // Keep all gemini transitions (typically ~950) plus chronological tail of others
    const geminiSamples = allSamples.filter((s) => s.modelFamily === "gemini");
    const nonGemini = allSamples.filter((s) => s.modelFamily !== "gemini");
    const remainingBudget = Math.max(1000, MAX_SAMPLES - geminiSamples.length);
    const tailNonGemini = nonGemini.slice(-remainingBudget);
    samples = [...tailNonGemini, ...geminiSamples];
  }

  return { codingCount, samples };
}

function extractReportWatchlist(report: Record<string, unknown> | null): {
  watchTriggers: RecapWatchTrigger[];
  runtimeFootprint: ImportedRecapProfile["runtimeFootprint"];
  baselineFrictionShares: ImportedRecapProfile["baselineFrictionShares"];
  builderHeadline: string | null;
} {
  const watchTriggers: RecapWatchTrigger[] = [];
  const runtimeFootprint: ImportedRecapProfile["runtimeFootprint"] = {};
  let baselineFrictionShares: ImportedRecapProfile["baselineFrictionShares"] = null;
  let builderHeadline: string | null = null;

  if (!report || typeof report !== "object") {
    return {
      watchTriggers,
      runtimeFootprint,
      baselineFrictionShares,
      builderHeadline,
    };
  }

  // Direct harness-preset-v1 top-level fields
  if (Array.isArray(report.watchTriggers)) {
    for (let idx = 0; idx < report.watchTriggers.length; idx++) {
      const item = report.watchTriggers[idx] as Record<string, unknown> | string;
      if (typeof item === "string") {
        const txt = item.trim();
        if (!txt) continue;
        const { keywords, phrases } = extractKeywordsAndPhrases(txt);
        watchTriggers.push({
          id: `preset-${idx + 1}`,
          source: "crashout_trigger",
          title: txt.slice(0, 90),
          patternHint: txt.slice(0, 240),
          keywords,
          phrases,
          priority: "P0",
        });
      } else if (item && typeof item === "object") {
        const title = String(item.title || "").trim();
        const hint = String(item.patternHint || item.observation || title).trim();
        if (!title && !hint) continue;
        const extracted = extractKeywordsAndPhrases(`${title} ${hint}`);
        const rawKw = Array.isArray(item.keywords)
          ? (item.keywords as unknown[]).map((k) => String(k).toLowerCase()).filter((k) => k.length >= 4 && !STOP_KW.has(k))
          : [];
        const priRaw = String(item.priority || "P1").toUpperCase();
        const priority: "P0" | "P1" | "P2" =
          priRaw === "P0" || priRaw === "P1" || priRaw === "P2" ? priRaw : "P1";
        const srcRaw = String(item.source || "crashout_trigger");
        const source: RecapWatchTrigger["source"] =
          srcRaw === "incident_case_study" ||
          srcRaw === "recommendation" ||
          srcRaw === "skill_guardrail"
            ? srcRaw
            : "crashout_trigger";
        watchTriggers.push({
          id: String(item.id || `preset-${idx + 1}`),
          source,
          title: (title || hint).slice(0, 90),
          patternHint: hint.slice(0, 240),
          keywords: [...new Set([...rawKw, ...extracted.keywords])].slice(0, 10),
          phrases: extracted.phrases,
          priority,
        });
      }
    }
  }

  if (Array.isArray(report.skillGuardrails)) {
    (report.skillGuardrails as Array<Record<string, unknown> | string>).forEach(
      (g, idx) => {
        const title =
          typeof g === "string" ? g.trim() : String(g?.title || g?.rule || "").trim();
        const hint =
          typeof g === "string"
            ? g.trim()
            : String(g?.patternHint || g?.guard || g?.description || title).trim();
        if (!title && !hint) return;
        const { keywords, phrases } = extractKeywordsAndPhrases(`${title} ${hint}`);
        watchTriggers.push({
          id: `guard-${idx + 1}`,
          source: "skill_guardrail",
          title: (title || hint).slice(0, 90),
          patternHint: hint.slice(0, 240),
          keywords,
          phrases,
          priority: "P1",
        });
      },
    );
  }

  const directFootprint = report.runtimeFootprint as
    | Record<string, Record<string, unknown>>
    | undefined;
  const spine = report.spine as Record<string, unknown> | undefined;
  const rhythm = spine?.rhythmAndScale as Record<string, unknown> | undefined;
  const bySource =
    directFootprint ||
    (rhythm?.bySource as Record<string, Record<string, unknown>> | undefined);
  if (bySource && typeof bySource === "object") {
    for (const [src, vals] of Object.entries(bySource)) {
      if (!vals || typeof vals !== "object") continue;
      runtimeFootprint[src] = {
        episodes: Number(vals.episodes ?? 0) || 0,
        humanMessages: Number(vals.humanMessages ?? 0) || 0,
        humanWords: Number(vals.humanWords ?? 0) || 0,
      };
    }
  }

  const coreProfile = spine?.coreProfile as Record<string, unknown> | undefined;
  const fric =
    (report.baselineFrictionShares as Record<string, unknown> | undefined) ||
    (coreProfile?.frictionShares as Record<string, unknown> | undefined);
  if (fric && typeof fric === "object") {
    baselineFrictionShares = {
      smooth: Number(fric.smooth ?? 0) || 0,
      corrective: Number(fric.corrective ?? 0) || 0,
      heated_clash: Number(fric.heated_clash ?? 0) || 0,
    };
  }

  const dossier = report.deepDossier as Record<string, unknown> | undefined;
  const ch2 = dossier?.chapter2VoiceAndFriction as Record<string, unknown> | undefined;
  const triggers: unknown[] = Array.isArray(report.crashoutTriggers)
    ? report.crashoutTriggers
    : Array.isArray(ch2?.crashoutTriggersAndPatterns) ? ch2.crashoutTriggersAndPatterns : [];
  triggers.forEach((raw, idx) => {
    const trigger = raw && typeof raw === "object" ? raw as Record<string, unknown> : null;
    const label = asText(trigger?.label ?? raw);
    if (!label) return;
    const evidence = Array.isArray(trigger?.evidence)
      ? trigger.evidence.map(asText).filter(Boolean).join(" ")
      : asText(trigger?.evidence);
    const { keywords, phrases } = extractKeywordsAndPhrases(`${label} ${evidence}`);
    watchTriggers.push({
      id: `crashout-${idx + 1}`,
      source: "crashout_trigger",
      title: label.slice(0, 90),
      patternHint: (evidence || label).slice(0, 240),
      keywords,
      phrases,
      priority: "P0",
      count: asCount(trigger?.count),
    });
  });

  const skillEvo = report.skillEvolution as Record<string, unknown> | undefined;
  const incidents = Array.isArray(report.incidentCaseStudies)
    ? (report.incidentCaseStudies as Array<Record<string, unknown>>)
    : Array.isArray(skillEvo?.incidentCaseStudies)
      ? (skillEvo.incidentCaseStudies as Array<Record<string, unknown>>)
      : [];
  incidents.forEach((inc, idx) => {
    const title = String(inc?.title || "").trim();
    const fm = String(inc?.failureModeObserved || "").trim();
    const rule = String(inc?.ruleOrSkillCreated || "").trim();
    if (!title && !fm) return;
    const { keywords, phrases } = extractKeywordsAndPhrases(`${title} ${fm} ${rule}`);
    watchTriggers.push({
      id: String(inc?.id || `incident-${idx + 1}`),
      source: "incident_case_study",
      title: (title || fm).slice(0, 90),
      patternHint: `${fm}${rule ? ` | Guard: ${rule}` : ""}`.slice(0, 240),
      keywords,
      phrases,
      priority: "P1",
    });
  });

  const ch5 = dossier?.chapter5Recommendations as Record<string, unknown> | undefined;
  const recs: Array<Record<string, unknown>> = Array.isArray(report.recommendations)
    ? report.recommendations
    : Array.isArray(ch5?.recommendations) ? ch5.recommendations : [];
  recs.forEach((rec, idx) => {
    const title = asText(rec?.title);
    const obs = [
      rec?.actionableChange, rec?.observation, rec?.rationale, rec?.ruleSnippet,
    ].map(asText).filter(Boolean).filter((value, i, arr) => arr.indexOf(value) === i).join(" | ");
    if (!title && !obs) return;
    const priRaw = String(rec?.priority || "P1").toUpperCase();
    const priority: "P0" | "P1" | "P2" =
      priRaw === "P0" || priRaw === "P1" || priRaw === "P2" ? priRaw : "P1";
    const { keywords, phrases } = extractKeywordsAndPhrases(`${title} ${obs}`);
    watchTriggers.push({
      id: String(rec?.id || `rec-${idx + 1}`),
      source: "recommendation",
      title: (title || obs).slice(0, 90),
      patternHint: obs.slice(0, 240),
      keywords,
      phrases,
      priority,
    });
  });

  if (typeof report.builderHeadline === "string" && report.builderHeadline.trim()) {
    builderHeadline = asText(report.builderHeadline).slice(0, 180);
  } else if (report.archetype) {
    const archetype = report.archetype as Record<string, unknown>;
    builderHeadline = (asText(report.archetype) || asText(archetype.title)
      || asText(archetype.tagline) || asText(archetype.id)).slice(0, 180) || null;
  }
  if (!builderHeadline) {
    const editions = report.editions as Record<string, unknown> | undefined;
    const items = Array.isArray(editions?.items)
      ? (editions.items as Array<Record<string, unknown>>)
      : [];
    const builder = items.find((e) => String(e?.id || "") === "builder");
    if (builder && typeof builder.headline === "string" && builder.headline.trim()) {
      builderHeadline = asText(builder.headline).slice(0, 180);
    }
  }

  return {
    watchTriggers: watchTriggers.slice(0, 32),
    runtimeFootprint,
    baselineFrictionShares,
    builderHeadline,
  };
}

export function parseRecapImportPayload(raw: unknown): ImportedRecapProfile {
  if (!raw || typeof raw !== "object") {
    throw new Error(
      "Expected a Chat Recap export JSON, harness-preset.json, or ReportV2 JSON object.",
    );
  }
  const obj = raw as Record<string, unknown>;
  const isPreset =
    obj.schema === "agent-live-harness-preset-v1" ||
    obj.kind === "harness-preset-v1" ||
    (!obj.kind && !obj.schema && Array.isArray(obj.watchTriggers) &&
      !obj.spine &&
      !Array.isArray(obj.conversations));
  const isLocalExport =
    !isPreset &&
    (obj.kind === "chat-recap-local-export-v1" ||
      obj.kind === "aiw-bundle-v1" ||
      obj.schema === "chat-recap-local-export-v1" ||
      obj.schema === "aiw-bundle-v1" ||
      (obj.kind !== "report-v2" && obj.schema !== "report-v2" && Array.isArray(obj.conversations)));

  const conversations = Array.isArray(obj.conversations)
    ? (obj.conversations as Array<Record<string, unknown>>)
    : [];
  const reportObj = isPreset ? obj :
    (obj.fullLocalReport as Record<string, unknown> | undefined) ||
    (obj.siteDisplayReport as Record<string, unknown> | undefined) ||
    (obj.report as Record<string, unknown> | undefined) ||
    (isLocalExport ? null : obj);

  const { codingCount, samples } =
    extractTransitionsFromConversations(conversations);
  const {
    watchTriggers,
    runtimeFootprint,
    baselineFrictionShares,
    builderHeadline,
  } = extractReportWatchlist(reportObj);
  const curation = extractPresetCuration(reportObj);

  const sourceKind: ImportedRecapProfile["sourceKind"] = isPreset
    ? "harness-preset-v1"
    : isLocalExport
      ? "chat-recap-local-export-v1"
      : "report-v2";

  const importedAt = new Date().toISOString();
  const profileId =
    "recap-" +
    createHash("sha256")
      .update(
        JSON.stringify([sourceKind, asText(obj.catalogId), conversations.length,
          watchTriggers, builderHeadline, runtimeFootprint, curation]),
      )
      .digest("hex")
      .slice(0, 12);

  return {
    profileId,
    importedAt,
    sourceKind,
    conversationsImported: conversations.length,
    codingConversationsImported: codingCount,
    transitionsExtracted: samples.length,
    watchTriggers,
    runtimeFootprint,
    baselineFrictionShares,
    builderHeadline,
    historicalSamples: samples,
    ...curation,
    presetSource: isPreset ? asText(obj.schema) || "harness-preset-v1" : undefined,
  };
}

function mergeWithExistingProfile(
  incoming: ImportedRecapProfile,
  existing: ImportedRecapProfile | null,
): ImportedRecapProfile {
  if (!existing) return incoming;
  const keepHistorical =
    incoming.historicalSamples.length === 0 &&
    existing.historicalSamples.length > 0;
  const keepWatchlist =
    incoming.watchTriggers.length === 0 && existing.watchTriggers.length > 0;
  const isPresetOnly = incoming.sourceKind === "harness-preset-v1" &&
    incoming.conversationsImported === 0;
  const runtimeFootprint = isPresetOnly
    ? { ...incoming.runtimeFootprint, ...existing.runtimeFootprint }
    : Object.keys(incoming.runtimeFootprint).length ? incoming.runtimeFootprint : existing.runtimeFootprint;

  return {
    ...incoming,
    conversationsImported: keepHistorical
      ? existing.conversationsImported
      : incoming.conversationsImported,
    codingConversationsImported: keepHistorical
      ? existing.codingConversationsImported
      : incoming.codingConversationsImported,
    transitionsExtracted: keepHistorical
      ? existing.transitionsExtracted
      : incoming.transitionsExtracted,
    historicalSamples: keepHistorical
      ? existing.historicalSamples
      : incoming.historicalSamples,
    watchTriggers: keepWatchlist
      ? existing.watchTriggers
      : incoming.watchTriggers,
    runtimeFootprint,
    baselineFrictionShares:
      incoming.baselineFrictionShares ?? existing.baselineFrictionShares,
    builderHeadline: incoming.builderHeadline ?? existing.builderHeadline,
    activeSkills: incoming.activeSkills ?? existing.activeSkills,
    confirmedProjects: incoming.confirmedProjects ?? existing.confirmedProjects,
    confirmedGuardrails: incoming.confirmedGuardrails ?? existing.confirmedGuardrails,
    curationMode: incoming.curationMode ?? existing.curationMode,
    presetSource: incoming.presetSource ?? existing.presetSource,
  };
}

export function importRecapFileIntoDb(
  db: DatabaseSync,
  filePath: string,
): ImportedRecapProfile {
  if (!existsSync(/*turbopackIgnore: true*/ filePath)) {
    throw new Error(`Recap export file not found: ${filePath}`);
  }
  const raw = JSON.parse(readFileSync(/*turbopackIgnore: true*/ filePath, "utf8"));
  return saveRecapPayloadToDb(db, raw);
}

export function saveRecapPayloadToDb(
  db: DatabaseSync,
  raw: unknown,
): ImportedRecapProfile {
  const incoming = parseRecapImportPayload(raw);
  db.exec("BEGIN IMMEDIATE");
  try {
    const existing = loadImportedRecapProfile(db);
    const lastImport = Date.parse(existing?.importedAt ?? "") || 0;
    incoming.importedAt = new Date(Math.max(Date.now(), lastImport + 1)).toISOString();
    const profile = mergeWithExistingProfile(incoming, existing);
    upsertRecapProfile(db, {
      profile_id: profile.profileId,
      imported_at: profile.importedAt,
      source_kind: profile.sourceKind,
      conversations_imported: profile.conversationsImported,
      transitions_extracted: profile.transitionsExtracted,
      payload_json: JSON.stringify(profile),
    });
    db.exec("COMMIT");
    return profile;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function loadImportedRecapProfile(
  db: DatabaseSync,
): ImportedRecapProfile | null {
  const row = getLatestRecapProfile(db);
  if (!row) return null;
  return safeParseJson<ImportedRecapProfile | null>(row.payload_json, null);
}

export function summarizeRecapProfile(
  profile: ImportedRecapProfile | null,
): RecapProfileSummary | null {
  if (!profile) return null;
  return {
    profileId: profile.profileId,
    importedAt: profile.importedAt,
    sourceKind: profile.sourceKind,
    conversationsImported: profile.conversationsImported,
    codingConversationsImported: profile.codingConversationsImported,
    transitionsExtracted: profile.transitionsExtracted,
    watchTriggerCount: profile.watchTriggers.length,
    watchTriggers: profile.watchTriggers.slice(0, 16).map((t) => ({
      id: t.id,
      source: t.source,
      priority: t.priority,
      title: t.title,
      patternHint: t.patternHint,
    })),
    runtimeFootprint: profile.runtimeFootprint,
    baselineFrictionShares: profile.baselineFrictionShares,
    builderHeadline: profile.builderHeadline,
  };
}

export function matchSessionRecapTriggers(
  text: string,
  profile: ImportedRecapProfile | null,
): RecapWatchHit[] {
  if (!profile || !profile.watchTriggers.length || !text) return [];
  const textTokens = tokenizeDiagnostic(text);
  if (textTokens.length < 2) return [];
  const tokenSet = new Set(textTokens);
  const textPhraseSet = new Set<string>();
  for (let i = 0; i + 1 < textTokens.length; i++) {
    textPhraseSet.add(`${textTokens[i]} ${textTokens[i + 1]}`);
  }

  const scored: Array<{ hit: RecapWatchHit; score: number }> = [];
  const priWeight = { P0: 3, P1: 2, P2: 1 } as const;

  for (const trig of profile.watchTriggers) {
    const kws = (trig.keywords || []).filter(
      (k) => k.length >= 4 && !STOP_KW.has(k),
    );
    if (kws.length < 2) continue;

    const matchedKw = kws.filter((kw) => tokenSet.has(kw));
    const matchedPhrases = (trig.phrases || []).filter((ph) =>
      textPhraseSet.has(ph),
    );
    const hasSpecificLongToken = matchedKw.some((kw) => kw.length >= 6);

    if (
      matchedPhrases.length >= 1 ||
      (matchedKw.length >= 2 && hasSpecificLongToken) ||
      matchedKw.length >= 3
    ) {
      const score =
        matchedPhrases.length * 4 +
        matchedKw.length * 1.5 +
        priWeight[trig.priority];
      scored.push({
        score,
        hit: {
          id: trig.id,
          source: trig.source,
          priority: trig.priority,
          title: trig.title,
          patternHint: trig.patternHint,
          matchedCues: [...new Set([...matchedPhrases, ...matchedKw])].slice(0, 5),
        },
      });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  const seenTitles = new Set<string>();
  const deduped: RecapWatchHit[] = [];
  for (const item of scored) {
    const key = item.hit.title.trim().toLowerCase();
    if (seenTitles.has(key)) continue;
    seenTitles.add(key);
    deduped.push(item.hit);
    if (deduped.length >= 3) break;
  }
  return deduped;
}

export function classifyRuntimeModelFamily(
  runtime: RuntimeSource,
  model?: string | null,
): ModelFamilyKey {
  const m = String(model || "").toLowerCase();
  if (m.includes("gemini")) return "gemini";
  if (
    m.includes("claude") ||
    m.includes("opus") ||
    m.includes("sonnet") ||
    m.includes("haiku")
  ) {
    return "claude";
  }
  if (
    m.includes("gpt") ||
    m.includes("codex") ||
    m.includes("astra") ||
    m.includes("o3") ||
    m.includes("o4")
  ) {
    return "openai_codex";
  }
  if (runtime === "antigravity") return "gemini";
  if (runtime === "claude_code") return "claude";
  if (runtime === "codex") return "openai_codex";
  return "other";
}
