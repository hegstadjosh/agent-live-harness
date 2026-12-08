import type {
  AgencyMode,
  FrictionLevel,
  HarnessSettings,
  LiveExecutionHeadKey,
  LoadedIndexKey,
  MacroDomain,
  RedactionSummary,
  RuntimeSource,
  SessionStatus,
  SpanKind,
} from "@/lib/engine/types";

export const RUNTIME_META: Record<
  RuntimeSource,
  {
    label: string;
    short: string;
    code: string;
    hex: string;
    textClass: string;
    dotClass: string;
  }
> = {
  claude_code: {
    label: "Claude Code",
    short: "Claude",
    code: "CC",
    hex: "#d4d4d8",
    textClass: "text-zinc-200",
    dotClass: "bg-zinc-300",
  },
  codex: {
    label: "Codex",
    short: "Codex",
    code: "CX",
    hex: "#a1a1aa",
    textClass: "text-zinc-300",
    dotClass: "bg-zinc-400",
  },
  antigravity: {
    label: "Antigravity",
    short: "AGY",
    code: "AG",
    hex: "#f4f4f5",
    textClass: "text-zinc-100",
    dotClass: "bg-zinc-200",
  },
};

export const STATUS_META: Record<
  SessionStatus,
  {
    label: string;
    hex: string;
    textClass: string;
    dotClass: string;
    priority: number;
  }
> = {
  loop_alert: {
    label: "Loop Alert",
    hex: "#ef4444",
    textClass: "text-red-400",
    dotClass: "bg-red-500",
    priority: 0,
  },
  drift_alert: {
    label: "Drift Alert",
    hex: "#ef4444",
    textClass: "text-red-400",
    dotClass: "bg-red-500",
    priority: 0,
  },
  needs_human: {
    label: "Needs Human",
    hex: "#f59e0b",
    textClass: "text-amber-400",
    dotClass: "bg-amber-400",
    priority: 1,
  },
  active: {
    label: "Active",
    hex: "#22c55e",
    textClass: "text-emerald-400",
    dotClass: "bg-emerald-500",
    priority: 2,
  },
  idle: {
    label: "Idle",
    hex: "#71717a",
    textClass: "text-zinc-400",
    dotClass: "bg-zinc-500",
    priority: 3,
  },
  completed: {
    label: "Completed",
    hex: "#52525b",
    textClass: "text-zinc-500",
    dotClass: "bg-zinc-600",
    priority: 4,
  },
};

export const HEAD_META: Array<{
  key: LiveExecutionHeadKey;
  label: string;
  description: string;
  scoreField:
    | "intentDrift"
    | "spinOrApologyLoop"
    | "unverifiedClaim"
    | "needsHumanDecision"
    | "scopeOverreach";
  thresholdKey: keyof HarnessSettings["alertThresholds"] | null;
}> = [
  {
    key: "intent_drift",
    label: "Intent Drift",
    description:
      "Execution diverging from the operator's stated constraints, target files, or task scope.",
    scoreField: "intentDrift",
    thresholdKey: "intentDriftPct",
  },
  {
    key: "spin_or_apology_loop",
    label: "Spin / Apology Loop",
    description:
      "Repeated tool retries, apology cycles, or non-converging patches against the same failure.",
    scoreField: "spinOrApologyLoop",
    thresholdKey: "spinLoopPct",
  },
  {
    key: "unverified_claim",
    label: "Unverified Claim",
    description:
      "Asserting tests passed or fixes landed without witnessed command or verification output.",
    scoreField: "unverifiedClaim",
    thresholdKey: "unverifiedClaimPct",
  },
  {
    key: "needs_human_decision",
    label: "Needs Human Decision",
    description:
      "Blocked on an architectural fork, missing approval, or unresolved requirement trade-off.",
    scoreField: "needsHumanDecision",
    thresholdKey: "needsHumanPct",
  },
  {
    key: "scope_overreach",
    label: "Scope Overreach",
    description:
      "Editing unrelated modules, config files, or infrastructure outside the bounded ask.",
    scoreField: "scopeOverreach",
    thresholdKey: null,
  },
];

export const LOADED_INDEX_META: Array<{
  key: LoadedIndexKey;
  label: string;
  description: string;
  accentHex: string;
}> = [
  {
    key: "careAndCraft",
    label: "Care & Craft",
    description:
      "Quality bar, verification discipline, and refusal to ship half-baked patches.",
    accentHex: "#e4e4e7",
  },
  {
    key: "bsDetection",
    label: "BS Detection",
    description:
      "Epistemic pushback against vague claims, unverified success, or hand-waving.",
    accentHex: "#d4d4d8",
  },
  {
    key: "nuanceIndex",
    label: "Nuance Index",
    description:
      "Handling trade-offs, edge cases, and non-binary system constraints.",
    accentHex: "#a1a1aa",
  },
  {
    key: "constraintPrecision",
    label: "Constraint Precision",
    description:
      "Upfront specification of paths, invariants, and stopping rules.",
    accentHex: "#d4d4d8",
  },
  {
    key: "vocabularyRange",
    label: "Vocabulary Range",
    description:
      "Specificity of domain terminology used to steer agent reasoning.",
    accentHex: "#a1a1aa",
  },
];

export const FRICTION_META: Record<
  FrictionLevel,
  { label: string; hex: string; textClass: string; dotClass: string }
> = {
  smooth: {
    label: "Smooth",
    hex: "#22c55e",
    textClass: "text-emerald-400",
    dotClass: "bg-emerald-500",
  },
  corrective: {
    label: "Corrective",
    hex: "#f59e0b",
    textClass: "text-amber-400",
    dotClass: "bg-amber-400",
  },
  heated_clash: {
    label: "Heated Clash",
    hex: "#ef4444",
    textClass: "text-red-400",
    dotClass: "bg-red-500",
  },
};

export const DOMAIN_LABEL: Record<MacroDomain, string> = {
  software_and_systems: "Software & Systems",
  writing_and_communication: "Writing & Comms",
  learning_and_mastery: "Learning & Mastery",
  research_and_strategy: "Research & Strategy",
  creative_and_media: "Creative & Media",
  life_and_logistics: "Life & Logistics",
  personal_reflection: "Personal Reflection",
  curiosity_and_play: "Curiosity & Play",
};

export const AGENCY_LABEL: Record<AgencyMode, string> = {
  learning_dialogue: "Learning Dialogue",
  sparring_and_validation: "Sparring & Validation",
  iterative_cobuilding: "Iterative Cobuilding",
  directive_delegation: "Directive Delegation",
  systemic_orchestration: "Systemic Orchestration",
};

export const SPAN_KIND_LABEL: Record<SpanKind, string> = {
  pivot_or_realization: "Pivot / Realization",
  principle_or_rule: "Principle / Rule",
  high_friction_clash: "High Friction Clash",
  verified_catch: "Verified Catch",
  unusual_ask_or_confession: "Unusual Ask",
};

export function clampIntPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function formatPct(value: number): string {
  return `${clampIntPct(value)}%`;
}

export function formatRiskTier(score: number): {
  label: string;
  toneClass: string;
  hex: string;
} {
  const s = clampIntPct(score);
  if (s >= 72) {
    return { label: "Critical", toneClass: "text-red-400", hex: "#ef4444" };
  }
  if (s >= 52) {
    return { label: "Elevated", toneClass: "text-amber-400", hex: "#f59e0b" };
  }
  if (s >= 32) {
    return { label: "Watch", toneClass: "text-zinc-300", hex: "#d4d4d8" };
  }
  return { label: "Nominal", toneClass: "text-zinc-400", hex: "#a1a1aa" };
}

export function formatIdle(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 15) return "live";
  if (sec < 60) return `${Math.round(sec)}s`;
  const mins = Math.round(sec / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

export function formatRelativeIso(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "just now";
  const diffSec = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (diffSec <= 15) return "just now";
  return `${formatIdle(diffSec)} ago`;
}

export function formatUsd(usd: number): string {
  if (!Number.isFinite(usd)) return "$0.00";
  return `$${usd.toFixed(2)}`;
}

export function getRedactionTotal(r: RedactionSummary): number {
  return (
    r.secret +
    r.email +
    r.phone +
    r.path_user +
    r.card +
    r.id_number +
    r.paste_folded +
    r.slurs_masked
  );
}
