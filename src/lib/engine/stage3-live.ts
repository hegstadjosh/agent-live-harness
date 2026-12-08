import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  clearEdgesByKind,
  getCalibrationSummary,
  listSessionEdges,
  listSessions,
  listThreads,
  listWindowObservations,
  replaceThreads,
  safeParseJson,
  setSessionEmbedding,
  updateSessionEvidenceRefs,
  updateSessionThreadAndQuarantine,
  updateWindowRiskAndDrift,
  updateWindowTransitionLabels,
  upsertSessionEdge,
  type CachedEmbeddingRecord,
  type SessionRow,
  type WindowObservationRow,
} from "./db";
import { extractSessionEvidenceRefs, inferProjectSlug } from "./evidence";
import { SpendCapError, type LiveModelGateway } from "./gateway";
import { isGenericPlaceholderTitle } from "./naming";
import {
  buildHawkesFeatureVector,
  classifyRuntimeModelFamily,
  HAWKES_FEATURE_DIM,
  loadImportedRecapProfile,
  type HistoricalHazardSample,
  type ModelFamilyKey,
} from "./recap-import";
import {
  deriveSessionStatus,
  isProvablySmoothWindow,
  normalizeFrictionCue,
  scrubFloatsInNarrative,
} from "./stage2-live";
import type {
  ActiveChildAlert,
  AgencyMode,
  FrictionLevel,
  HeatCarryoverPoint,
  JevLivePosteriors,
  MacroDomain,
  ModelFamilyCalibrationRow,
  OutcomeState,
  PredictiveValidationReport,
  RuntimeBenchmarkRow,
  RuntimeSource,
  SessionEdge,
  StakesEffortPoint,
  WorkThreadCluster,
} from "./types";

const DOMAIN_KEYS: readonly MacroDomain[] = [
  "software_and_systems",
  "writing_and_communication",
  "learning_and_mastery",
  "research_and_strategy",
  "creative_and_media",
  "life_and_logistics",
  "personal_reflection",
  "curiosity_and_play",
];

const AGENCY_KEYS: readonly AgencyMode[] = [
  "learning_dialogue",
  "sparring_and_validation",
  "iterative_cobuilding",
  "directive_delegation",
  "systemic_orchestration",
];

const FRICTION_KEYS: readonly FrictionLevel[] = [
  "smooth",
  "corrective",
  "heated_clash",
];

const OUTCOME_KEYS: readonly OutcomeState[] = [
  "resolved",
  "open_ended",
  "abandoned_under_friction",
];

const GENERIC_CUE_STOPWORDS = new Set([
  "claude",
  "codex",
  "gemini",
  "antigravity",
  "agent",
  "agents",
  "code",
  "workspace",
  "general",
  "test",
  "tests",
  "repo",
  "src",
  "lib",
  "session",
  "sessions",
  "task",
  "tasks",
  "work",
  "project",
  "file",
  "files",
  "unknown",
]);

export function wilsonInterval(
  successes: number,
  n: number,
  z = 1.96,
): { center: number; low: number; high: number } {
  if (n <= 0) return { center: 0, low: 0, high: 0 };
  const clampedK = Math.max(0, Math.min(n, successes));
  const p = clampedK / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / denom;
  return {
    center: p,
    low: Math.max(0, center - margin),
    high: Math.min(1, center + margin),
  };
}

export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

export function jsDivergence(p: number[], q: number[]): number {
  const len = Math.min(p.length, q.length);
  let klPM = 0;
  let klQM = 0;
  for (let i = 0; i < len; i++) {
    const pi = Math.max(0, p[i]);
    const qi = Math.max(0, q[i]);
    const mi = 0.5 * (pi + qi);
    if (pi > 1e-9 && mi > 1e-9) klPM += pi * Math.log2(pi / mi);
    if (qi > 1e-9 && mi > 1e-9) klQM += qi * Math.log2(qi / mi);
  }
  return Math.max(0, Math.min(1, 0.5 * (klPM + klQM)));
}

export function windowDistributionVector(p: JevLivePosteriors): number[] {
  const dom = DOMAIN_KEYS.map((k) => (p.domain[k] ?? 0) * 0.4);
  const fric = FRICTION_KEYS.map((k) => (p.friction[k] ?? 0) * 0.3);
  const ag = AGENCY_KEYS.map((k) => (p.agency[k] ?? 0) * 0.3);
  return [...dom, ...fric, ...ag];
}

export function topKey<K extends string>(rec: Record<K, number>): K {
  const keys = Object.keys(rec) as K[];
  let best = keys[0];
  let bestVal = -Infinity;
  for (const k of keys) {
    if ((rec[k] ?? 0) > bestVal) {
      bestVal = rec[k] ?? 0;
      best = k;
    }
  }
  return best;
}

function sigmoid(z: number): number {
  if (z >= 20) return 1;
  if (z <= -20) return 0;
  return 1 / (1 + Math.exp(-z));
}

export function isAutonomousWorkerSession(s: {
  parent_session_id?: string | null;
  human_turns?: number;
}): boolean {
  const hTurns = Number(s.human_turns ?? 0);
  if (hTurns <= 0) return true;
  if (Boolean(s.parent_session_id) && hTurns <= 1) return true;
  return false;
}

const PRIOR_BIAS_12 = -1.35;
const PRIOR_WEIGHTS_12 = [
  0.42, // curRepair
  0.58, // curSevere
  0.45, // hawkesFast
  0.38, // hawkesSlow
  0.52, // rollingSevereDensity
  0.25, // consecStreakNorm
  0.48, // logRepairDensity
  0.08, // withinRuntimeActionsZ
  0.22, // withinRuntimeVerbosityMismatch
  0.36, // claimedDoneWithoutProof
  0.28, // apologyOrHedgeInHeat
  0.24, // unresolvedEndError
];

const PRIOR_BIAS_7 = -2.2;
const PRIOR_WEIGHTS_7 = [0.95, 1.15, 0.75, 0.25, 0.35, 0.95, 0.45];

const DEFAULT_RUNTIME_INTERCEPTS: Record<ModelFamilyKey, number> = {
  gemini: -0.28,
  claude: 0.12,
  openai_codex: -0.05,
  other: 0,
};

export interface HazardModel {
  bias: number;
  weights: number[];
  runtimeIntercepts: Record<ModelFamilyKey, number>;
  labeledCount: number;
  calibrationNote: string;
}

function solveLinearSystem(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxVal = Math.abs(M[col][col]);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(M[r][col]);
      if (v > maxVal) {
        maxVal = v;
        pivotRow = r;
      }
    }
    if (maxVal < 1e-10) return null;
    if (pivotRow !== col) {
      const tmp = M[col];
      M[col] = M[pivotRow];
      M[pivotRow] = tmp;
    }
    const diag = M[col][col];
    for (let c = col; c <= n; c++) M[col][c] /= diag;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      if (Math.abs(factor) < 1e-12) continue;
      for (let c = col; c <= n; c++) {
        M[r][c] -= factor * M[col][c];
      }
    }
  }
  return M.map((row) => row[n]);
}

function defaultPriorForDim(dim: number): { bias: number; weights: number[] } {
  if (dim === HAWKES_FEATURE_DIM) {
    return { bias: PRIOR_BIAS_12, weights: [...PRIOR_WEIGHTS_12] };
  }
  if (dim === 7) {
    return { bias: PRIOR_BIAS_7, weights: [...PRIOR_WEIGHTS_7] };
  }
  return {
    bias: -1.35,
    weights: Array.from({ length: dim }, () => 0.25),
  };
}

export function fitEmpiricalHazardModel(
  samples: Array<{
    features: number[];
    label: number;
    modelFamily?: ModelFamilyKey;
  }>,
): HazardModel {
  const valid = samples.filter(
    (s) => Array.isArray(s.features) && s.features.length > 0,
  );
  const n = valid.length;
  const dim = n > 0 ? valid[0].features.length : HAWKES_FEATURE_DIM;
  const prior = defaultPriorForDim(dim);

  if (n === 0) {
    return {
      bias: prior.bias,
      weights: prior.weights,
      runtimeIntercepts: { ...DEFAULT_RUNTIME_INTERCEPTS },
      labeledCount: samples.length,
      calibrationNote:
        "Prior-anchored Hawkes escalation model (awaiting multi-turn transitions).",
    };
  }

  // Proper total-loss IRLS / Newton-Raphson L2 logistic regression:
  // Prior penalty stays O(1) as N grows so large historical archives never freeze at prior bias!
  const pDim = dim + 1; // index 0 = bias, 1..dim = weights
  const theta0 = [prior.bias, ...prior.weights];
  const lambdaBias = n < 20 ? 1.5 : 0.25;
  const lambdaW = n < 20 ? 6.0 : 3.5;

  const posCount = valid.reduce((acc, s) => acc + (s.label > 0 ? 1 : 0), 0);
  const empBase = Math.max(0.01, Math.min(0.99, (posCount + 1) / (n + 2)));
  const theta = [Math.log(empBase / (1 - empBase)), ...prior.weights.map((w) => w * 0.5)];

  for (let iter = 0; iter < 12; iter++) {
    const grad = new Array<number>(pDim).fill(0);
    const hess: number[][] = Array.from({ length: pDim }, () =>
      new Array<number>(pDim).fill(0),
    );

    // L2 prior regularization (total penalty, NOT multiplied by N!)
    grad[0] = lambdaBias * (theta[0] - theta0[0]);
    hess[0][0] = lambdaBias + 1e-5;
    for (let j = 1; j < pDim; j++) {
      grad[j] = lambdaW * (theta[j] - theta0[j]);
      hess[j][j] = lambdaW + 1e-5;
    }

    for (const s of valid) {
      let z = theta[0];
      for (let j = 0; j < dim; j++) {
        z += theta[j + 1] * (s.features[j] ?? 0);
      }
      const p = sigmoid(z);
      const err = p - (s.label > 0 ? 1 : 0);
      const wt = Math.max(1e-4, p * (1 - p));

      grad[0] += err;
      hess[0][0] += wt;
      for (let j = 0; j < dim; j++) {
        const xj = s.features[j] ?? 0;
        if (xj === 0) continue;
        grad[j + 1] += err * xj;
        const wXj = wt * xj;
        hess[0][j + 1] += wXj;
        hess[j + 1][0] += wXj;
        for (let k = j; k < dim; k++) {
          const xk = s.features[k] ?? 0;
          if (xk === 0) continue;
          const hjk = wXj * xk;
          hess[j + 1][k + 1] += hjk;
          if (k !== j) hess[k + 1][j + 1] += hjk;
        }
      }
    }

    const step = solveLinearSystem(hess, grad);
    if (!step) break;

    let maxDelta = 0;
    for (let j = 0; j < pDim; j++) {
      const d = Math.max(-2.0, Math.min(2.0, step[j]));
      theta[j] -= d;
      if (Math.abs(d) > maxDelta) maxDelta = Math.abs(d);
    }
    theta[0] = Math.max(-6.0, Math.min(4.0, theta[0]));
    for (let j = 1; j < pDim; j++) {
      theta[j] = Math.max(-3.5, Math.min(3.5, theta[j]));
    }
    if (maxDelta < 1e-5) break;
  }

  const bias = theta[0];
  const weights = theta.slice(1);

  // Per-runtime Empirical Bayes Platt intercept calibration (shrinkage kappa = 12)
  const runtimeIntercepts: Record<ModelFamilyKey, number> = {
    gemini: 0,
    claude: 0,
    openai_codex: 0,
    other: 0,
  };
  const byFamily = new Map<ModelFamilyKey, Array<{ z: number; y: number }>>();
  for (const s of valid) {
    if (!s.modelFamily) continue;
    let z = bias;
    for (let j = 0; j < dim; j++) z += weights[j] * (s.features[j] ?? 0);
    const list = byFamily.get(s.modelFamily) ?? [];
    list.push({ z, y: s.label > 0 ? 1 : 0 });
    byFamily.set(s.modelFamily, list);
  }

  const kappa = 12;
  for (const fam of ["gemini", "claude", "openai_codex", "other"] as ModelFamilyKey[]) {
    const rows = byFamily.get(fam);
    if (!rows || rows.length < 8) {
      runtimeIntercepts[fam] =
        byFamily.size > 0 ? DEFAULT_RUNTIME_INTERCEPTS[fam] * 0.5 : 0;
      continue;
    }
    let delta = 0;
    for (let it = 0; it < 10; it++) {
      let g = (kappa / 4) * delta; // Gaussian prior centered at 0
      let h = kappa / 4 + 1e-4;
      for (const r of rows) {
        const p = sigmoid(r.z + delta);
        g += p - r.y;
        h += Math.max(1e-4, p * (1 - p));
      }
      const step = Math.max(-1.0, Math.min(1.0, g / h));
      delta -= step;
      if (Math.abs(step) < 1e-5) break;
    }
    runtimeIntercepts[fam] = Number(
      Math.max(-1.5, Math.min(1.5, delta)).toFixed(4),
    );
  }

  const blendMode =
    n < 20
      ? `Prior-anchored Hawkes IRLS blend across ${n} transitions`
      : `Pooled Hawkes IRLS plus per-runtime Platt calibration across ${n} transitions`;

  return {
    bias,
    weights,
    runtimeIntercepts,
    labeledCount: n,
    calibrationNote: blendMode,
  };
}

export function scoreHazardRisk(
  model: HazardModel,
  features: number[],
  modelFamily: ModelFamilyKey = "other",
): number {
  let z = model.bias + (model.runtimeIntercepts?.[modelFamily] ?? 0);
  for (let j = 0; j < model.weights.length; j++) {
    z += model.weights[j] * (features[j] ?? 0);
  }
  return Math.max(0, Math.min(100, Math.round(sigmoid(z) * 100)));
}

function buildSessionHawkesFeaturesMap(
  sessions: SessionRow[],
  windowsBySession: Map<string, WindowObservationRow[]>,
  parsedPosteriors: Map<string, JevLivePosteriors>,
): Map<string, number[]> {
  const out = new Map<string, number[]>();
  for (const s of sessions) {
    const wins = windowsBySession.get(s.session_id) ?? [];
    if (!wins.length) continue;
    const fam = classifyRuntimeModelFamily(s.runtime, s.model);
    let hawkesFast = 0;
    let hawkesSlow = 0;
    let cumRepairs = 0;
    let cumSevere = 0;
    let streak = 0;

    for (let i = 0; i < wins.length; i++) {
      const w = wins[i];
      const p =
        parsedPosteriors.get(`${w.session_id}::${w.window_seq}`) ??
        defaultEmptyPosteriors();
      const topFric = topKey(p.friction);
      const curSevere =
        topFric === "heated_clash" || (p.friction.heated_clash ?? 0) >= 0.45
          ? 1
          : 0;
      const curRepair =
        curSevere === 1 ||
        topFric === "corrective" ||
        (p.friction.corrective ?? 0) >= 0.5 ||
        (p.liveHeads.spin_or_apology_loop ?? 0) >= 0.55
          ? 1
          : 0;

      hawkesFast = 0.5 * hawkesFast + 0.5 * curRepair;
      hawkesSlow = 0.82 * hawkesSlow + 0.18 * curRepair;
      cumRepairs += curRepair;
      cumSevere += curSevere;
      streak = curRepair ? streak + 1 : 0;

      const claimedDone = (p.outcome.resolved ?? 0) >= 0.55;
      const hasProofReceipt =
        w.shell_error_count === 0 &&
        (w.tool_call_count >= 1 || (p.liveHeads.unverified_claim ?? 0) < 0.35);
      const hasApologyOrHedge = (p.liveHeads.spin_or_apology_loop ?? 0) >= 0.45;
      const hasUnresolvedEndError =
        w.shell_error_count >= 2 && (p.friction.smooth ?? 0) < 0.55;

      const feats = buildHawkesFeatureVector({
        modelFamily: fam,
        stepIdx: i,
        curRepair,
        curSevere,
        hawkesFast,
        hawkesSlow,
        cumRepairs,
        cumSevere,
        streak,
        actionCount: Number(w.tool_call_count ?? 0),
        humanChars: Number(w.human_chars ?? 0),
        aiChars: Number(w.ai_chars ?? 0),
        claimedDone,
        hasProofReceipt,
        hasApologyOrHedge,
        hasUnresolvedEndError,
      });
      out.set(`${w.session_id}::${w.window_seq}`, feats);
    }
  }
  return out;
}

function areRelatedInSpawnDag(
  aId: string,
  bId: string,
  parentByChild: Map<string, string>,
): boolean {
  const ancestorsA = new Set<string>();
  let cur: string | undefined = aId;
  for (let step = 0; step < 12 && cur; step++) {
    ancestorsA.add(cur);
    cur = parentByChild.get(cur);
  }
  let curB: string | undefined = bId;
  for (let step = 0; step < 12 && curB; step++) {
    if (ancestorsA.has(curB)) return true;
    curB = parentByChild.get(curB);
  }
  return false;
}

export function areParallelBatchWorkers(
  a: { repoHint: string; cwd?: string; title: string; whatHappened?: string },
  b: { repoHint: string; cwd?: string; title: string; whatHappened?: string },
): boolean {
  const dirBatchRe =
    /(?:^|\/)(?:art|smoke|shots|renders|batch|shards|raw\d+)(?:\/|$)/i;
  const dirA = `${a.repoHint || ""} ${a.cwd || ""}`;
  const dirB = `${b.repoHint || ""} ${b.cwd || ""}`;
  if (dirBatchRe.test(dirA) && dirBatchRe.test(dirB)) {
    return true;
  }

  const assetRe = /\b([A-Za-z0-9_.-]+\.(?:png|jpe?g|webp|svg|gif|mp4|pdf))\b/gi;
  const filesA = new Set(
    `${a.title} ${a.whatHappened || ""}`
      .match(assetRe)
      ?.map((f) => f.toLowerCase()) ?? [],
  );
  const filesB = new Set(
    `${b.title} ${b.whatHappened || ""}`
      .match(assetRe)
      ?.map((f) => f.toLowerCase()) ?? [],
  );
  if (filesA.size > 0 && filesB.size > 0) {
    let overlap = false;
    for (const f of filesA) {
      if (filesB.has(f)) {
        overlap = true;
        break;
      }
    }
    if (!overlap) return true;
  }

  if (
    /^Image Gen:\s*/i.test(a.title) &&
    /^Image Gen:\s*/i.test(b.title) &&
    a.title.toLowerCase() !== b.title.toLowerCase()
  ) {
    return true;
  }
  return false;
}

const THREAD_LABEL_SYSTEM = `You name and summarize clusters of concurrent AI coding sessions.
Never output raw 0.xx floats.
Return ONLY valid JSON:
{
  "threads": [
    {
      "clusterId": "cluster_0",
      "label": "2 to 5 word concrete thread name",
      "summary": "1 crisp factual sentence (<= 22 words) summarizing what these sessions work on."
    }
  ]
}`;

export async function runStage3Analysis(
  db: DatabaseSync,
  gateway: LiveModelGateway,
  opts: {
    nowMs?: number;
    enableLlmLabeling?: boolean;
    collisionSimThreshold?: number;
    clusterMergeThreshold?: number;
    threadLabelCache?: Map<string, { label: string; summary: string }>;
  } = {},
): Promise<{
  threads: WorkThreadCluster[];
  runtimeBenchmarks: RuntimeBenchmarkRow[];
  stakesEffort: StakesEffortPoint[];
  heatTimeline: HeatCarryoverPoint[];
  hazardModel: HazardModel;
}> {
  const nowMs = opts.nowMs ?? Date.now();
  const collisionSimFloor = Math.max(0.82, opts.collisionSimThreshold ?? 0.82);
  const clusterMergeFloor = opts.clusterMergeThreshold ?? 0.56;

  const sessions = listSessions(db);
  const allWindows = listWindowObservations(db);
  const allEdges = listSessionEdges(db);

  // Group windows by session
  const windowsBySession = new Map<string, WindowObservationRow[]>();
  for (const w of allWindows) {
    const arr = windowsBySession.get(w.session_id) ?? [];
    arr.push(w);
    windowsBySession.set(w.session_id, arr);
  }

  // 1. Backfill next-turn labels (X_t -> Y_{t+1}) and compute JS drift per session
  const parsedPosteriorsByWinId = new Map<string, JevLivePosteriors>();
  const jsDriftByWinKey = new Map<string, number>();

  for (const s of sessions) {
    const wins = windowsBySession.get(s.session_id) ?? [];
    if (!wins.length) continue;
    const baseVec = windowDistributionVector(
      safeParseJson<JevLivePosteriors>(
        wins[0].posteriors_json,
        defaultEmptyPosteriors(),
      ),
    );
    for (let i = 0; i < wins.length; i++) {
      const w = wins[i];
      const p = safeParseJson<JevLivePosteriors>(
        w.posteriors_json,
        defaultEmptyPosteriors(),
      );
      parsedPosteriorsByWinId.set(`${w.session_id}::${w.window_seq}`, p);
      const js = i === 0 ? 0 : jsDivergence(baseVec, windowDistributionVector(p));
      jsDriftByWinKey.set(`${w.session_id}::${w.window_seq}`, js);

      if (i + 1 < wins.length) {
        const nextW = wins[i + 1];
        const nextP = safeParseJson<JevLivePosteriors>(
          nextW.posteriors_json,
          defaultEmptyPosteriors(),
        );
        const nextTopFriction = topKey(nextP.friction);
        // Calibrated repair label: ignore benign exit-1 searches and mild corrective chatter
        const hadRepair =
          nextTopFriction === "heated_clash" ||
          nextP.friction.heated_clash >= 0.45 ||
          nextP.liveHeads.spin_or_apology_loop >= 0.5 ||
          nextP.liveHeads.intent_drift >= 0.55 ||
          (nextW.shell_error_count >= 4 && (nextP.friction.smooth ?? 0) < 0.5)
            ? 1
            : 0;
        const hadClash =
          nextTopFriction === "heated_clash" ||
          nextP.friction.heated_clash >= 0.45
            ? 1
            : 0;
        if (
          w.next_turn_had_repair !== hadRepair ||
          w.next_turn_had_clash !== hadClash
        ) {
          updateWindowTransitionLabels(
            db,
            w.session_id,
            w.window_seq,
            hadRepair,
            hadClash,
          );
          w.next_turn_had_repair = hadRepair;
          w.next_turn_had_clash = hadClash;
        }
      }
    }
  }

  // 2. Fit Pooled Hawkes IRLS + Per-Runtime Platt model (historical Recap + non-autonomous live windows)
  const hawkesFeatsByWinKey = buildSessionHawkesFeaturesMap(
    sessions,
    windowsBySession,
    parsedPosteriorsByWinId,
  );
  const sessionById = new Map(sessions.map((s) => [s.session_id, s]));
  const importedRecap = loadImportedRecapProfile(db);
  const labeledSamples: Array<{
    features: number[];
    label: number;
    modelFamily: ModelFamilyKey;
  }> = [];
  if (importedRecap?.historicalSamples?.length) {
    for (const hs of importedRecap.historicalSamples) {
      if (hs.features.length === HAWKES_FEATURE_DIM) {
        labeledSamples.push({
          features: hs.features,
          label: hs.label,
          modelFamily: hs.modelFamily,
        });
      }
    }
  }
  for (const w of allWindows) {
    if (w.next_turn_had_repair === null || w.next_turn_had_repair === undefined) {
      continue;
    }
    const s = sessionById.get(w.session_id);
    if (!s || isAutonomousWorkerSession(s)) continue;
    const feats = hawkesFeatsByWinKey.get(`${w.session_id}::${w.window_seq}`);
    if (!feats) continue;
    labeledSamples.push({
      features: feats,
      label: Number(w.next_turn_had_repair) > 0 ? 1 : 0,
      modelFamily: classifyRuntimeModelFamily(s.runtime, s.model),
    });
  }
  const hazardModel = fitEmpiricalHazardModel(labeledSamples);
  const calSummary = getCalibrationSummary(db);
  if (calSummary.totalLabels > 0 && calSummary.agreementPct !== null) {
    const epNote =
      calSummary.episodeReceiptAgreementPct !== null &&
      calSummary.episodeReceiptAgreementPct !== undefined
        ? `, episode receipt agreement ${calSummary.episodeReceiptAgreementPct}%`
        : "";
    hazardModel.calibrationNote = `${hazardModel.calibrationNote} | Verifier gold agreement ${calSummary.agreementPct}% (${calSummary.agreedCount}/${calSummary.totalLabels}${epNote})`;
  }

  for (const w of allWindows) {
    const p = parsedPosteriorsByWinId.get(`${w.session_id}::${w.window_seq}`);
    if (!p) continue;
    const s = sessionById.get(w.session_id);
    const fam = s
      ? classifyRuntimeModelFamily(s.runtime, s.model)
      : ("other" as ModelFamilyKey);
    const js = jsDriftByWinKey.get(`${w.session_id}::${w.window_seq}`) ?? 0;
    const feats = hawkesFeatsByWinKey.get(`${w.session_id}::${w.window_seq}`);
    const isAuto = s ? isAutonomousWorkerSession(s) : false;
    let risk: number;
    if (isAuto) {
      // Autonomous 1-brief subagents do not have human follow-up repairs; reflect only concrete tool/cue issues
      const hasCue = Boolean(normalizeFrictionCue(w.workflow_friction_cue));
      risk =
        w.shell_error_count === 0 && !hasCue
          ? 4
          : Math.min(60, w.shell_error_count * 12 + (hasCue ? 24 : 0));
    } else {
      const rawRisk = feats ? scoreHazardRisk(hazardModel, feats, fam) : 10;
      risk = isProvablySmoothWindow(p, w.shell_error_count, w.workflow_friction_cue)
        ? Math.min(rawRisk, 8)
        : rawRisk;
    }
    w.js_drift = Number(js.toFixed(4));
    w.derailment_risk = risk;
    updateWindowRiskAndDrift(db, w.session_id, w.window_seq, w.js_drift, risk);
  }

  // Build parent lookup from spawn edges & session metadata
  const parentByChild = new Map<string, string>();
  for (const s of sessions) {
    if (s.parent_session_id) {
      parentByChild.set(s.session_id, s.parent_session_id);
    }
  }
  for (const e of allEdges) {
    if (e.edgeKind === "spawn" && !parentByChild.has(e.childSessionId)) {
      parentByChild.set(e.childSessionId, e.parentSessionId);
    }
  }

  // Update session quarantine + live status + deterministic evidence_refs_json
  const childrenByParent = new Map<string, string[]>();
  for (const [childId, parentId] of parentByChild.entries()) {
    const list = childrenByParent.get(parentId) ?? [];
    list.push(childId);
    childrenByParent.set(parentId, list);
  }
  const sessionRowMap = new Map(sessions.map((s) => [s.session_id, s]));

  const sessionQuarantine = new Map<string, boolean>();
  const latestBySession = new Map<string, WindowObservationRow>();
  for (const s of sessions) {
    const wins = windowsBySession.get(s.session_id) ?? [];
    const anyQ =
      Boolean(s.is_quarantined) || wins.some((w) => Boolean(w.is_quarantined));
    sessionQuarantine.set(s.session_id, anyQ);
    const latest = wins[wins.length - 1];
    if (latest) {
      latestBySession.set(s.session_id, latest);
      const p = parsedPosteriorsByWinId.get(
        `${latest.session_id}::${latest.window_seq}`,
      );
      if (p) {
        const lastMs = Date.parse(s.last_activity_at) || nowMs;
        const idleSec = Math.max(0, Math.round((nowMs - lastMs) / 1000));
        const st = deriveSessionStatus(p, idleSec, latest.derailment_risk);
        s.status = st;
        s.is_quarantined = anyQ ? 1 : 0;
      }
    }
  }

  for (const s of sessions) {
    const wins = windowsBySession.get(s.session_id) ?? [];
    const latest = latestBySession.get(s.session_id);
    const cues = [
      ...new Set(
        wins.flatMap((w) => safeParseJson<string[]>(w.entity_cues_json, [])),
      ),
    ];
    const directChildren = childrenByParent.get(s.session_id) ?? [];
    let activeChildAlert: ActiveChildAlert | null = null;
    for (const cid of directChildren) {
      const childRow = sessionRowMap.get(cid);
      const childLatest = latestBySession.get(cid);
      if (!childRow || !childLatest) continue;
      const childIdleSec = Math.max(
        0,
        Math.round((nowMs - (Date.parse(childRow.last_activity_at) || nowMs)) / 1000),
      );
      if (childIdleSec > 1500) continue;
      const childCue = normalizeFrictionCue(childLatest.workflow_friction_cue);
      const childRisk = Number(childLatest.derailment_risk ?? 0);
      if (childRisk < 45 && !childCue) continue;
      if (!activeChildAlert || childRisk > activeChildAlert.risk) {
        activeChildAlert = {
          childSessionId: cid,
          handle: childRow.title || cid.slice(0, 14),
          risk: childRisk,
          frictionCue: childCue || `Elevated risk (${childRisk}%) on active child`,
        };
      }
    }
    const refs = extractSessionEvidenceRefs({
      sessionId: s.session_id,
      sourcePath: s.source_path,
      repoHint: s.repo_hint,
      cwd: s.cwd,
      branch: s.branch,
      title: s.title,
      whatHappened: latest?.what_happened,
      sessionSummary: s.session_summary,
      entityCues: cues,
      subagentCount: directChildren.length,
      activeChildAlert,
    });
    s.evidence_refs_json = JSON.stringify(refs);
    updateSessionEvidenceRefs(db, s.session_id, refs);
  }

  // 3. Embed safe sessions (cached in sessions.embedding_json) & cluster into Work Threads
  const safeSessions = sessions.filter(
    (s) => !sessionQuarantine.get(s.session_id),
  );
  const summaryMetaByIdx = safeSessions.map((s) => {
    const wins = windowsBySession.get(s.session_id) ?? [];
    const latest = wins[wins.length - 1];
    const cues = [
      ...new Set(
        wins.flatMap((w) => safeParseJson<string[]>(w.entity_cues_json, [])),
      ),
    ];
    const what = s.session_summary || latest?.what_happened || s.title;
    const text = `${s.title}. Workspace: ${s.repo_hint}. ${what}. Cues: ${cues.join(", ")}`;
    const hash = createHash("sha256").update(text).digest("hex");
    return { s, text, hash, cues, what };
  });

  const embeddings: number[][] = new Array(safeSessions.length);
  const toEmbedIndices: number[] = [];
  const toEmbedTexts: string[] = [];

  for (let i = 0; i < summaryMetaByIdx.length; i++) {
    const { s, text, hash } = summaryMetaByIdx[i];
    const cached = safeParseJson<CachedEmbeddingRecord | null>(
      s.embedding_json,
      null,
    );
    if (
      cached &&
      cached.summaryHash === hash &&
      Array.isArray(cached.vector) &&
      cached.vector.length > 0
    ) {
      embeddings[i] = cached.vector;
    } else {
      toEmbedIndices.push(i);
      toEmbedTexts.push(text);
    }
  }

  if (toEmbedTexts.length > 0) {
    try {
      const vecs = await gateway.embedTexts("stage3_embed", toEmbedTexts);
      for (let k = 0; k < toEmbedIndices.length; k++) {
        const idx = toEmbedIndices[k];
        const vec = vecs[k] ?? [];
        embeddings[idx] = vec;
        const { s, hash } = summaryMetaByIdx[idx];
        setSessionEmbedding(db, s.session_id, {
          summaryHash: hash,
          vector: vec,
        });
      }
    } catch (e) {
      if (!(e instanceof SpendCapError)) {
        // Fill empty vectors gracefully on non-cap failure
        for (const idx of toEmbedIndices) {
          embeddings[idx] = [];
        }
      }
    }
  }

  // Compute pairwise raw cosine similarity & damped boost similarity
  const n = safeSessions.length;
  const rawCosine = (i: number, j: number): number => {
    const va = embeddings[i] ?? [];
    const vb = embeddings[j] ?? [];
    if (!va.length || !vb.length) return 0;
    return Math.max(0, Math.min(1, cosineSimilarity(va, vb)));
  };

  const repoCounts = new Map<string, number>();
  for (const s of safeSessions) {
    if (
      s.repo_hint &&
      s.repo_hint !== "~" &&
      s.repo_hint !== "~/" &&
      s.repo_hint !== "unknown-workspace"
    ) {
      repoCounts.set(s.repo_hint, (repoCounts.get(s.repo_hint) ?? 0) + 1);
    }
  }

  const entityCueTokens = summaryMetaByIdx.map(({ cues }) => {
    return new Set(
      cues
        .flatMap((c) => c.toLowerCase().split(/[^a-z0-9]+/))
        .filter((w) => w.length >= 3 && !GENERIC_CUE_STOPWORDS.has(w)),
    );
  });

  const cueTokens = summaryMetaByIdx.map(({ cues, s }) => {
    const raw = [
      ...cues,
      ...(s.repo_hint && s.repo_hint !== "~" && s.repo_hint !== "~/"
        ? [s.repo_hint.split("/").pop() || ""]
        : []),
    ];
    return new Set(
      raw
        .flatMap((c) => c.toLowerCase().split(/[^a-z0-9]+/))
        .filter((w) => w.length >= 3 && !GENERIC_CUE_STOPWORDS.has(w)),
    );
  });

  const projectSlugByIdx = summaryMetaByIdx.map(({ s, cues, what }) =>
    inferProjectSlug({
      repoHint: s.repo_hint,
      cwd: s.cwd,
      branch: s.branch,
      title: s.title,
      whatHappened: what,
      sessionSummary: s.session_summary,
      entityCues: cues,
    }),
  );

  const boostedSim = (i: number, j: number): number => {
    let sim = rawCosine(i, j);
    const slugA = projectSlugByIdx[i];
    const slugB = projectSlugByIdx[j];
    // Prevent mega-thread lumping across distinct projects launched from ~/
    if (slugA && slugB && slugA !== slugB) {
      return Math.max(0, sim - 0.45);
    }
    if (slugA && slugA === slugB) {
      sim += 0.1;
    }
    const repo = safeSessions[i].repo_hint;
    if (
      repo &&
      repo === safeSessions[j].repo_hint &&
      repo !== "~" &&
      repo !== "~/" &&
      repo !== "unknown-workspace"
    ) {
      const share = (repoCounts.get(repo) ?? 0) / Math.max(1, n);
      if (share <= 0.5) sim += 0.08;
    }
    let sharedCues = 0;
    for (const tok of cueTokens[i]) {
      if (cueTokens[j].has(tok)) sharedCues++;
    }
    if (sharedCues > 0) sim += Math.min(0.16, sharedCues * 0.08);
    return Math.min(1, sim);
  };

  // Average-linkage agglomerative clustering
  const pairSums = new Float32Array(n * n);
  const sizes = new Int32Array(n).fill(1);
  const active = new Uint8Array(n).fill(1);
  const members: number[][] = Array.from({ length: n }, (_, i) => [i]);
  const bestPartner = new Int32Array(n).fill(-1);
  const bestAvg = new Float32Array(n).fill(-1);

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const s = boostedSim(i, j);
      pairSums[i * n + j] = s;
      pairSums[j * n + i] = s;
      if (s > bestAvg[i]) {
        bestAvg[i] = s;
        bestPartner[i] = j;
      }
      if (s > bestAvg[j]) {
        bestAvg[j] = s;
        bestPartner[j] = i;
      }
    }
  }

  const refreshBest = (idx: number) => {
    let bIdx = -1;
    let bVal = -1;
    const sz = sizes[idx];
    const rowOff = idx * n;
    for (let c = 0; c < n; c++) {
      if (!active[c] || c === idx) continue;
      const avg = pairSums[rowOff + c] / (sz * sizes[c]);
      if (avg > bVal) {
        bVal = avg;
        bIdx = c;
      }
    }
    bestPartner[idx] = bIdx;
    bestAvg[idx] = bVal;
  };

  let activeCount = n;
  while (activeCount > 1) {
    let bestA = -1;
    let bestB = -1;
    let bestSim = -1;
    for (let i = 0; i < n; i++) {
      if (!active[i]) continue;
      const p = bestPartner[i];
      if (p < 0 || !active[p]) continue;
      const avg = bestAvg[i];
      if (avg > bestSim) {
        bestSim = avg;
        bestA = i < p ? i : p;
        bestB = i < p ? p : i;
      }
    }
    if (bestSim < clusterMergeFloor || bestA < 0 || bestB < 0) break;

    members[bestA].push(...members[bestB]);
    members[bestB] = [];
    sizes[bestA] += sizes[bestB];
    active[bestB] = 0;
    activeCount--;

    const rowA = bestA * n;
    const rowB = bestB * n;
    for (let c = 0; c < n; c++) {
      if (!active[c] || c === bestA) continue;
      const combined = pairSums[rowA + c] + pairSums[rowB + c];
      pairSums[rowA + c] = combined;
      pairSums[c * n + bestA] = combined;
    }

    refreshBest(bestA);
    for (let c = 0; c < n; c++) {
      if (!active[c] || c === bestA) continue;
      if (bestPartner[c] === bestA || bestPartner[c] === bestB) {
        refreshBest(c);
      } else {
        const avg = pairSums[c * n + bestA] / (sizes[c] * sizes[bestA]);
        if (avg > bestAvg[c]) {
          bestAvg[c] = avg;
          bestPartner[c] = bestA;
        }
      }
    }
  }

  const rawClusters: number[][] = [];
  for (let i = 0; i < n; i++) {
    if (active[i]) rawClusters.push(members[i]);
  }
  rawClusters.sort((a, b) => b.length - a.length);

  // Detect colliding root pairs with strict noise guards, capped at max 6 fleet-wide
  clearEdgesByKind(db, "collision");
  const MAX_COLLISION_AGE_MS = 2 * 3600 * 1000;
  const MAX_FLEET_COLLISIONS = 6;

  const isCollisionEligible = (idx: number): boolean => {
    const s = safeSessions[idx];
    if (!s) return false;
    if (s.status === "completed") return false;
    if (isGenericPlaceholderTitle(s.title)) return false;
    const lastMs = Date.parse(s.last_activity_at);
    if (Number.isNaN(lastMs) || nowMs - lastMs > MAX_COLLISION_AGE_MS) {
      return false;
    }
    return true;
  };

  const resolveRootId = (sessionId: string): string => {
    let cur = sessionId;
    for (let step = 0; step < 12; step++) {
      const parent = parentByChild.get(cur);
      if (!parent) break;
      cur = parent;
    }
    return cur;
  };

  interface CollisionCandidate {
    sa: SessionRow;
    sb: SessionRow;
    rootKey: string;
    cos: number;
    sharedCueCount: number;
    simPct: number;
  }

  const candidates: CollisionCandidate[] = [];
  for (let i = 0; i < n; i++) {
    if (!isCollisionEligible(i)) continue;
    for (let j = i + 1; j < n; j++) {
      if (!isCollisionEligible(j)) continue;
      const sa = safeSessions[i];
      const sb = safeSessions[j];
      if (
        areRelatedInSpawnDag(sa.session_id, sb.session_id, parentByChild) ||
        (sa.parent_session_id && sa.parent_session_id === sb.parent_session_id)
      ) {
        continue;
      }
      if (
        areParallelBatchWorkers(
          {
            repoHint: sa.repo_hint,
            cwd: sa.cwd,
            title: sa.title,
            whatHappened: summaryMetaByIdx[i].what,
          },
          {
            repoHint: sb.repo_hint,
            cwd: sb.cwd,
            title: sb.title,
            whatHappened: summaryMetaByIdx[j].what,
          },
        )
      ) {
        continue;
      }

      if (
        projectSlugByIdx[i] &&
        projectSlugByIdx[j] &&
        projectSlugByIdx[i] !== projectSlugByIdx[j]
      ) {
        continue;
      }

      const cos = rawCosine(i, j);
      if (cos < collisionSimFloor) continue;

      let sharedCueCount = 0;
      for (const tok of entityCueTokens[i]) {
        if (entityCueTokens[j].has(tok)) sharedCueCount++;
      }
      if (sharedCueCount < 2) continue;

      const rootA = resolveRootId(sa.session_id);
      const rootB = resolveRootId(sb.session_id);
      if (rootA === rootB) continue;
      const rootKey = rootA < rootB ? `${rootA}::${rootB}` : `${rootB}::${rootA}`;
      const simPct = Math.min(99, Math.round(cos * 100));

      candidates.push({
        sa,
        sb,
        rootKey,
        cos,
        sharedCueCount,
        simPct,
      });
    }
  }

  candidates.sort(
    (a, b) => b.cos - a.cos || b.sharedCueCount - a.sharedCueCount,
  );

  const seenRootPairs = new Set<string>();
  const emittedCollisionEdges: Array<{
    parentSessionId: string;
    childSessionId: string;
    titleA: string;
    titleB: string;
    simPct: number;
  }> = [];

  for (const cand of candidates) {
    if (emittedCollisionEdges.length >= MAX_FLEET_COLLISIONS) break;
    if (seenRootPairs.has(cand.rootKey)) continue;
    seenRootPairs.add(cand.rootKey);

    upsertSessionEdge(db, {
      parentSessionId: cand.sa.session_id,
      childSessionId: cand.sb.session_id,
      edgeKind: "collision",
      similarity: Number((cand.simPct / 100).toFixed(2)),
      label: `${cand.simPct}% overlap`,
    });
    emittedCollisionEdges.push({
      parentSessionId: cand.sa.session_id,
      childSessionId: cand.sb.session_id,
      titleA: cand.sa.title,
      titleB: cand.sb.title,
      simPct: cand.simPct,
    });
  }

  // Build WorkThreadCluster records
  const clusterDrafts = rawClusters
    .filter((c) => c.length >= 1)
    .slice(0, 14)
    .map((memberIdxList, idx) => {
      const memSessions = memberIdxList.map((i) => safeSessions[i]);
      const sessionIds = memSessions.map((s) => s.session_id);
      const memberSet = new Set(sessionIds);
      const activeRoots = memSessions
        .filter((s) => {
          const isRoot = !parentByChild.has(s.session_id);
          const ageMs = nowMs - (Date.parse(s.last_activity_at) || nowMs);
          return isRoot && ageMs <= 6 * 3600 * 1000;
        })
        .map((s) => s.session_id);

      const clusterCollisions = emittedCollisionEdges
        .filter(
          (e) =>
            memberSet.has(e.parentSessionId) && memberSet.has(e.childSessionId),
        )
        .sort((a, b) => b.simPct - a.simPct);

      const topCollision = clusterCollisions[0] ?? null;
      const hasCollision = Boolean(topCollision);
      const collisionSimilarityPct = topCollision ? topCollision.simPct : 0;
      const collisionNote = topCollision
        ? scrubFloatsInNarrative(
            `Concurrent sessions "${topCollision.titleA.slice(0, 38)}" and "${topCollision.titleB.slice(0, 38)}" overlap at ${collisionSimilarityPct}% semantic similarity.`,
          )
        : "";

      const cues = [
        ...new Set(memberIdxList.flatMap((i) => summaryMetaByIdx[i].cues)),
      ].slice(0, 5);
      const repos = [
        ...new Set(memSessions.map((s) => s.repo_hint).filter(Boolean)),
      ].slice(0, 2);

      // Dominant domain & max risk
      const domainTotals = Object.fromEntries(
        DOMAIN_KEYS.map((k) => [k, 0]),
      ) as Record<MacroDomain, number>;
      let maxRiskScore = 0;
      let totalTurns = 0;
      let lastActivityAt = memSessions[0]?.last_activity_at || "";

      for (const s of memSessions) {
        totalTurns += s.human_turns + s.ai_turns;
        if (s.last_activity_at > lastActivityAt) {
          lastActivityAt = s.last_activity_at;
        }
        const wins = windowsBySession.get(s.session_id) ?? [];
        for (const w of wins) {
          if (w.derailment_risk > maxRiskScore) {
            maxRiskScore = w.derailment_risk;
          }
          const p = parsedPosteriorsByWinId.get(
            `${w.session_id}::${w.window_seq}`,
          );
          if (p) {
            for (const k of DOMAIN_KEYS) {
              domainTotals[k] += p.domain[k] ?? 0;
            }
          }
        }
      }

      const defaultLabel =
        cues.slice(0, 2).join(" & ") ||
        repos[0]?.split("/").filter(Boolean).pop() ||
        memSessions[0]?.title.slice(0, 36) ||
        `Thread ${idx + 1}`;
      const defaultSummary = scrubFloatsInNarrative(
        memSessions.length > 1
          ? `${memSessions.length} sessions working across ${repos.join(", ") || "workspace"} on ${cues.join(", ") || "shared tasks"}.`
          : latestBySession.get(memSessions[0].session_id)?.what_happened ||
              memSessions[0].title,
      );

      return {
        clusterId: `cluster_${idx}`,
        threadId: `thr_${idx + 1}`,
        label: defaultLabel.slice(0, 56),
        summary: defaultSummary.slice(0, 200),
        sessionIds,
        activeRootIds: activeRoots,
        hasCollision,
        collisionNote,
        collisionSimilarityPct,
        dominantDomain: topKey(domainTotals),
        totalTurns,
        maxRiskScore,
        lastActivityAt,
        samples: memSessions.slice(0, 4).map((s) => ({
          title: s.title,
          repo: s.repo_hint,
          what:
            latestBySession.get(s.session_id)?.what_happened || s.title,
        })),
      };
    });

  // Cached LLM labeling for multi-session clusters: reuse by sorted sessionIds signature
  const multiSessionClusters = clusterDrafts.filter(
    (c) => c.sessionIds.length >= 2,
  );
  if (opts.enableLlmLabeling !== false && multiSessionClusters.length > 0) {
    const labelLookup = new Map<string, { label: string; summary: string }>();
    for (const prev of listThreads(db)) {
      if (prev.sessionIds.length >= 2 && prev.label && prev.summary) {
        const sig = [...prev.sessionIds].sort().join(",");
        labelLookup.set(sig, { label: prev.label, summary: prev.summary });
      }
    }
    if (opts.threadLabelCache) {
      for (const [sig, val] of opts.threadLabelCache.entries()) {
        if (val.label && val.summary) {
          labelLookup.set(sig, val);
        }
      }
    }

    const unlabeledClusters: typeof multiSessionClusters = [];
    for (const c of multiSessionClusters) {
      const sig = [...c.sessionIds].sort().join(",");
      const cached = labelLookup.get(sig);
      if (cached) {
        c.label = scrubFloatsInNarrative(cached.label).slice(0, 56);
        c.summary = scrubFloatsInNarrative(cached.summary).slice(0, 200);
        opts.threadLabelCache?.set(sig, { label: c.label, summary: c.summary });
      } else {
        unlabeledClusters.push(c);
      }
    }

    if (unlabeledClusters.length > 0) {
      try {
        const resp = await gateway.askReaderJson<{
          threads?: Array<{
            clusterId?: string;
            label?: string;
            summary?: string;
          }>;
        }>(
          "stage3_thread_label",
          THREAD_LABEL_SYSTEM,
          JSON.stringify(
            unlabeledClusters.map((c) => ({
              clusterId: c.clusterId,
              sessions: c.samples,
            })),
          ),
          900,
        );
        const byId = new Map(unlabeledClusters.map((c) => [c.clusterId, c]));
        for (const item of resp.threads ?? []) {
          const hit = item.clusterId ? byId.get(item.clusterId) : undefined;
          if (!hit) continue;
          if (item.label) {
            hit.label = scrubFloatsInNarrative(item.label).slice(0, 56);
          }
          if (item.summary) {
            hit.summary = scrubFloatsInNarrative(item.summary).slice(0, 200);
          }
          const sig = [...hit.sessionIds].sort().join(",");
          opts.threadLabelCache?.set(sig, {
            label: hit.label,
            summary: hit.summary,
          });
        }
      } catch {
        // Keep deterministic labels on error or cap
      }
    }
  }

  const threads: WorkThreadCluster[] = clusterDrafts.map((c) => ({
    threadId: c.threadId,
    label: c.label,
    summary: c.summary,
    sessionIds: c.sessionIds,
    activeRootIds: c.activeRootIds,
    hasCollision: c.hasCollision,
    collisionNote: c.collisionNote,
    collisionSimilarityPct: c.collisionSimilarityPct,
    dominantDomain: c.dominantDomain,
    totalTurns: c.totalTurns,
    maxRiskScore: c.maxRiskScore,
    lastActivityAt: c.lastActivityAt,
  }));

  replaceThreads(db, threads);

  // Assign thread_id + quarantine + status back onto sessions table
  const threadBySession = new Map<string, string>();
  for (const t of threads) {
    for (const sid of t.sessionIds) threadBySession.set(sid, t.threadId);
  }
  for (const s of sessions) {
    const tid = threadBySession.get(s.session_id) ?? null;
    const isQ = sessionQuarantine.get(s.session_id) ? 1 : 0;
    s.thread_id = tid;
    updateSessionThreadAndQuarantine(
      db,
      s.session_id,
      tid,
      isQ,
      s.status as SessionRow["status"],
    );
  }

  const runtimeBenchmarks = computeRuntimeBenchmarks(
    sessions,
    windowsBySession,
    parsedPosteriorsByWinId,
    nowMs,
  );
  const stakesEffort = computeStakesEffortPoints(
    sessions,
    latestBySession,
    parsedPosteriorsByWinId,
  );
  const heatTimeline = computeHeatTimeline(allWindows, parsedPosteriorsByWinId);

  return {
    threads,
    runtimeBenchmarks,
    stakesEffort,
    heatTimeline,
    hazardModel,
  };
}

export function computeRuntimeBenchmarks(
  sessions: SessionRow[],
  windowsBySession: Map<string, WindowObservationRow[]>,
  posteriorsMap: Map<string, JevLivePosteriors>,
  nowMs = Date.now(),
): RuntimeBenchmarkRow[] {
  const runtimes: Array<{ runtime: RuntimeSource; label: string }> = [
    { runtime: "claude_code", label: "Claude Code" },
    { runtime: "codex", label: "Codex" },
    { runtime: "antigravity", label: "Antigravity" },
  ];

  return runtimes.map(({ runtime, label }) => {
    const group = sessions.filter((s) => s.runtime === runtime);
    const activeCount = group.filter((s) => {
      const ageMs = nowMs - (Date.parse(s.last_activity_at) || nowMs);
      return (
        ageMs <= 20 * 60 * 1000 ||
        s.status === "active" ||
        s.status === "drift_alert" ||
        s.status === "loop_alert" ||
        s.status === "needs_human"
      );
    }).length;
    const humanTurns = group.reduce((sum, s) => sum + (s.human_turns ?? 0), 0);
    const toolCalls = group.reduce((sum, s) => sum + (s.tool_calls ?? 0), 0);

    let repairWins = 0;
    let loopWins = 0;
    let totalWins = 0;
    let resolvedSessions = 0;
    let riskSum = 0;

    for (const s of group) {
      const wins = windowsBySession.get(s.session_id) ?? [];
      for (const w of wins) {
        totalWins++;
        riskSum += w.derailment_risk ?? 0;
        const p = posteriorsMap.get(`${w.session_id}::${w.window_seq}`);
        if (p) {
          const fric = topKey(p.friction);
          if (
            fric === "corrective" ||
            fric === "heated_clash" ||
            w.next_turn_had_repair === 1
          ) {
            repairWins++;
          }
          if (p.liveHeads.spin_or_apology_loop >= 0.45) {
            loopWins++;
          }
        }
      }
      const latest = wins[wins.length - 1];
      const latestP = latest
        ? posteriorsMap.get(`${latest.session_id}::${latest.window_seq}`)
        : null;
      if (latestP && topKey(latestP.outcome) === "resolved") {
        resolvedSessions++;
      }
    }

    const repairDenom = Math.max(humanTurns, totalWins);
    const repairCi = wilsonInterval(
      Math.min(repairWins, repairDenom),
      repairDenom,
    );
    const resCi = wilsonInterval(resolvedSessions, group.length);

    return {
      runtime,
      label,
      sessionsCount: group.length,
      activeCount,
      humanTurns,
      toolCalls,
      repairRatePer100: Math.round(repairCi.center * 100),
      repairCiLow: Math.round(repairCi.low * 100),
      repairCiHigh: Math.round(repairCi.high * 100),
      apologyLoopPct:
        totalWins > 0 ? Math.round((loopWins / totalWins) * 100) : 0,
      resolutionPct: Math.round(resCi.center * 100),
      resolutionCiLow: Math.round(resCi.low * 100),
      resolutionCiHigh: Math.round(resCi.high * 100),
      autonomyMultiplier:
        group.length > 0
          ? Number((toolCalls / Math.max(1, humanTurns)).toFixed(1))
          : 0,
      avgDerailmentRisk: totalWins > 0 ? Math.round(riskSum / totalWins) : 0,
    };
  });
}

export function computeStakesEffortPoints(
  sessions: SessionRow[],
  latestBySession: Map<string, WindowObservationRow>,
  posteriorsMap: Map<string, JevLivePosteriors>,
): StakesEffortPoint[] {
  const out: StakesEffortPoint[] = [];
  for (const s of sessions) {
    if (s.is_quarantined) continue;
    const latest = latestBySession.get(s.session_id);
    if (!latest) continue;
    const p = posteriorsMap.get(`${latest.session_id}::${latest.window_seq}`);
    if (!p) continue;
    const stakes = Math.round((p.creative.goalStakes ?? 0.5) * 100);
    const effort = Math.round((p.creative.effortIntensity ?? 0.5) * 100);
    const quadrant: StakesEffortPoint["quadrant"] =
      stakes >= 55 && effort >= 55
        ? "high_leverage"
        : stakes < 55 && effort >= 55
          ? "over_investing"
          : stakes >= 55 && effort < 55
            ? "delegated_cruise"
            : "quick_check";
    out.push({
      sessionId: s.session_id,
      title: s.title.slice(0, 64),
      runtime: s.runtime,
      stakes,
      effort,
      friction: topKey(p.friction),
      quadrant,
      humanTurns: s.human_turns,
      derailmentRisk: latest.derailment_risk,
    });
  }
  return out;
}

export function computeHeatTimeline(
  allWindows: WindowObservationRow[],
  posteriorsMap: Map<string, JevLivePosteriors>,
): HeatCarryoverPoint[] {
  if (!allWindows.length) return [];
  const buckets = new Map<
    string,
    {
      tsIso: string;
      wins: WindowObservationRow[];
      sessions: Set<string>;
    }
  >();

  const sorted = [...allWindows].sort((a, b) =>
    a.observed_at.localeCompare(b.observed_at),
  );
  for (const w of sorted) {
    const ms = Date.parse(w.observed_at);
    if (Number.isNaN(ms)) continue;
    const hourDate = new Date(Math.floor(ms / 3600_000) * 3600_000);
    const key = hourDate.toISOString();
    const bucket = buckets.get(key) ?? {
      tsIso: key,
      wins: [],
      sessions: new Set<string>(),
    };
    bucket.wins.push(w);
    bucket.sessions.add(w.session_id);
    buckets.set(key, bucket);
  }

  const ordered = [...buckets.values()].slice(-12);
  return ordered.map((b) => {
    let heatSum = 0;
    let repairCount = 0;
    let upfrontSum = 0;
    let riskSum = 0;
    for (const w of b.wins) {
      const p = posteriorsMap.get(`${w.session_id}::${w.window_seq}`);
      if (p) {
        heatSum += Math.min(
          1,
          p.friction.corrective * 0.5 + p.friction.heated_clash,
        );
        if (
          topKey(p.friction) !== "smooth" ||
          p.liveHeads.spin_or_apology_loop >= 0.45
        ) {
          repairCount++;
        }
        upfrontSum += p.steering.upfront_constraints;
      }
      riskSum += w.derailment_risk;
    }
    const cnt = Math.max(1, b.wins.length);
    const d = new Date(b.tsIso);
    const hh = String(d.getUTCHours()).padStart(2, "0");
    return {
      bucketLabel: `${hh}:00Z`,
      timestampIso: b.tsIso,
      heatPct: Math.round((heatSum / cnt) * 100),
      repairLoopPct: Math.round((repairCount / cnt) * 100),
      upfrontConstraintsPct: Math.round((upfrontSum / cnt) * 100),
      activeSessions: b.sessions.size,
      derailmentHazardPct: Math.round(riskSum / cnt),
    };
  });
}

export function defaultEmptyPosteriors(): JevLivePosteriors {
  return {
    intent: { asking: 0.2, doing: 0.7, expressing: 0.1 },
    domain: {
      software_and_systems: 0.85,
      writing_and_communication: 0.03,
      learning_and_mastery: 0.02,
      research_and_strategy: 0.04,
      creative_and_media: 0.02,
      life_and_logistics: 0.02,
      personal_reflection: 0.01,
      curiosity_and_play: 0.01,
    },
    agency: {
      learning_dialogue: 0.1,
      sparring_and_validation: 0.15,
      iterative_cobuilding: 0.35,
      directive_delegation: 0.3,
      systemic_orchestration: 0.1,
    },
    friction: { smooth: 0.8, corrective: 0.15, heated_clash: 0.05 },
    outcome: { resolved: 0.5, open_ended: 0.45, abandoned_under_friction: 0.05 },
    steering: {
      upfront_constraints: 0.5,
      epistemic_challenge: 0.4,
      meta_alignment: 0.4,
    },
    quarantine: {
      mental_or_intimate: 0,
      medical: 0,
      financial_or_legal: 0,
      integrity_or_career: 0,
      third_party: 0,
      secret_residue: 0,
    },
    creative: {
      goalStakes: 0.5,
      effortIntensity: 0.5,
      commandPosture: 0.5,
      skepticism: 0.4,
      ownThesisFirst: 0.4,
      voiceSalience: 0.4,
      contrastSalience: 0.4,
      playfulOrWeird: 0.1,
      urgencyOrImpatience: 0.2,
    },
    liveHeads: {
      intent_drift: 0.1,
      spin_or_apology_loop: 0.1,
      unverified_claim: 0.1,
      needs_human_decision: 0.1,
      scope_overreach: 0.1,
    },
  };
}

function sessionFoldIndex(sessionId: string, folds = 5): number {
  let h = 2166136261;
  for (let i = 0; i < sessionId.length; i++) {
    h ^= sessionId.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % folds;
}

export function evaluatePredictiveValidation(
  sessions: SessionRow[],
  allWindows: WindowObservationRow[],
  posteriorsMap: Map<string, JevLivePosteriors>,
  historicalSamples: HistoricalHazardSample[] = [],
): PredictiveValidationReport {
  const sessionMap = new Map(sessions.map((s) => [s.session_id, s]));

  // 1. Build causal Hawkes features for live windows & track per-model-family calibration
  const windowsBySession = new Map<string, WindowObservationRow[]>();
  for (const w of allWindows) {
    const arr = windowsBySession.get(w.session_id) ?? [];
    arr.push(w);
    windowsBySession.set(w.session_id, arr);
  }
  const hawkesFeatsByWinKey = buildSessionHawkesFeaturesMap(
    sessions,
    windowsBySession,
    posteriorsMap,
  );

  type FamAcc = {
    sessions: Set<string>;
    windows: number;
    driftSum: number;
    riskSum: number;
    smoothSum: number;
    clashSum: number;
    zeroErrHighDriftCount: number;
    labeledTransitions: number;
    actualRepairs: number;
    oofPredSum: number;
    oofActualSum: number;
    oofCount: number;
  };
  const famAccMap = new Map<ModelFamilyCalibrationRow["modelFamily"], FamAcc>();
  const getFam = (k: ModelFamilyCalibrationRow["modelFamily"]): FamAcc => {
    let acc = famAccMap.get(k);
    if (!acc) {
      acc = {
        sessions: new Set(),
        windows: 0,
        driftSum: 0,
        riskSum: 0,
        smoothSum: 0,
        clashSum: 0,
        zeroErrHighDriftCount: 0,
        labeledTransitions: 0,
        actualRepairs: 0,
        oofPredSum: 0,
        oofActualSum: 0,
        oofCount: 0,
      };
      famAccMap.set(k, acc);
    }
    return acc;
  };

  type CvPoint = {
    sessionId: string;
    modelFamily: ModelFamilyKey;
    features: number[];
    label: number;
  };
  const cvPoints: CvPoint[] = [];

  for (const hs of historicalSamples) {
    if (hs.features.length !== HAWKES_FEATURE_DIM) continue;
    cvPoints.push({
      sessionId: `recap::${hs.sessionId}`,
      modelFamily: hs.modelFamily,
      features: hs.features,
      label: hs.label,
    });
    const acc = getFam(hs.modelFamily);
    acc.labeledTransitions++;
    if (hs.label > 0) acc.actualRepairs++;
  }

  for (const w of allWindows) {
    const s = sessionMap.get(w.session_id);
    if (!s) continue;
    const fam = classifyRuntimeModelFamily(s.runtime, s.model);
    const acc = getFam(fam);
    const p =
      posteriorsMap.get(`${w.session_id}::${w.window_seq}`) ??
      safeParseJson<JevLivePosteriors>(w.posteriors_json, defaultEmptyPosteriors());

    const normCue = normalizeFrictionCue(w.workflow_friction_cue);
    const smoothClean =
      w.shell_error_count === 0 &&
      (p.friction.smooth ?? 0) >= 0.72 &&
      (p.friction.heated_clash ?? 0) < 0.15 &&
      !normCue &&
      !p.metricReasons?.intent_drift;
    const effDrift = smoothClean
      ? Math.min(p.liveHeads.intent_drift ?? 0, 0.18)
      : (p.liveHeads.intent_drift ?? 0);

    acc.sessions.add(s.session_id);
    acc.windows++;
    acc.driftSum += effDrift * 100;
    acc.riskSum += Number(w.derailment_risk ?? 0);
    acc.smoothSum += (p.friction.smooth ?? 0) * 100;
    acc.clashSum += (p.friction.heated_clash ?? 0) * 100;
    if (effDrift >= 0.45 && w.shell_error_count === 0 && (p.friction.heated_clash ?? 0) < 0.2) {
      acc.zeroErrHighDriftCount++;
    }

    if (
      w.next_turn_had_repair !== null &&
      w.next_turn_had_repair !== undefined &&
      !isAutonomousWorkerSession(s)
    ) {
      const feats = hawkesFeatsByWinKey.get(`${w.session_id}::${w.window_seq}`);
      if (feats) {
        const y = Number(w.next_turn_had_repair) > 0 ? 1 : 0;
        acc.labeledTransitions++;
        if (y === 1) acc.actualRepairs++;
        cvPoints.push({
          sessionId: w.session_id,
          modelFamily: fam,
          features: feats,
          label: y,
        });
      }
    }
  }

  const n = cvPoints.length;
  const posTotal = cvPoints.filter((pt) => pt.label === 1).length;
  const baseRate = n > 0 ? posTotal / n : 0;
  const naiveBrier = n > 0 ? baseRate * (1 - baseRate) : null;
  const uniqueSessions = new Set(cvPoints.map((pt) => pt.sessionId)).size;

  const fullModel = n >= 15 ? fitEmpiricalHazardModel(cvPoints) : null;

  const buildFamilyRows = (): ModelFamilyCalibrationRow[] =>
    [...famAccMap.entries()]
      .map(([modelFamily, acc]) => {
        const predRatePct =
          acc.oofCount > 0 ? Math.round((acc.oofPredSum / acc.oofCount) * 100) : null;
        const actualRatePct =
          acc.oofCount > 0
            ? Math.round((acc.oofActualSum / acc.oofCount) * 100)
            : acc.labeledTransitions > 0
              ? Math.round((acc.actualRepairs / acc.labeledTransitions) * 100)
              : null;
        const biasPp =
          acc.oofCount > 0
            ? Number(
                (
                  ((acc.oofPredSum - acc.oofActualSum) / acc.oofCount) *
                  100
                ).toFixed(1),
              )
            : null;
        return {
          modelFamily,
          sessions: acc.sessions.size,
          windows: acc.windows,
          avgIntentDriftPct: acc.windows ? Math.round(acc.driftSum / acc.windows) : 0,
          avgDerailmentRiskPct: acc.windows ? Math.round(acc.riskSum / acc.windows) : 0,
          avgSmoothPct: acc.windows ? Math.round(acc.smoothSum / acc.windows) : 0,
          avgClashPct: acc.windows ? Math.round(acc.clashSum / acc.windows) : 0,
          zeroErrHighDriftCount: acc.zeroErrHighDriftCount,
          labeledTransitions: acc.labeledTransitions,
          actualRepairRatePct: actualRatePct,
          calibratedPredRatePct: predRatePct,
          calibrationBiasPp: biasPp,
          plattInterceptShift: fullModel?.runtimeIntercepts?.[modelFamily] ?? 0,
        };
      })
      .sort((a, b) => b.labeledTransitions - a.labeledTransitions || b.windows - a.windows);

  if (n < 15 || posTotal < 3 || n - posTotal < 3 || uniqueSessions < 3) {
    return {
      method: "insufficient-data",
      labeledTransitions: n,
      positiveCount: posTotal,
      baseRatePct: Math.round(baseRate * 100),
      cvAuroc: null,
      cvBrierScore: null,
      naiveBrierScore: naiveBrier !== null ? Number(naiveBrier.toFixed(4)) : null,
      brierSkillPct: null,
      beatsBaseline: false,
      honestStatusNote: `Need at least 15 labeled transitions across 3+ sessions (have ${n} across ${uniqueSessions}). Import historical Chat Recap data to calibrate the escalation forecast.`,
      byModelFamily: buildFamilyRows(),
      historicalSessionsImported: new Set(
        historicalSamples.map((hs) => hs.sessionId),
      ).size,
    };
  }

  // 2. True 5-fold session-grouped cross-validation (zero session leakage!)
  const folds = 5;
  const oofPreds: Array<{ prob: number; label: number }> = [];
  for (let f = 0; f < folds; f++) {
    const train = cvPoints.filter((pt) => sessionFoldIndex(pt.sessionId, folds) !== f);
    const val = cvPoints.filter((pt) => sessionFoldIndex(pt.sessionId, folds) === f);
    if (!val.length || !train.length) continue;
    const model = fitEmpiricalHazardModel(train);
    for (const pt of val) {
      const prob = scoreHazardRisk(model, pt.features, pt.modelFamily) / 100;
      oofPreds.push({ prob, label: pt.label });
      const acc = getFam(pt.modelFamily);
      acc.oofPredSum += prob;
      acc.oofActualSum += pt.label;
      acc.oofCount++;
    }
  }

  const mCount = Math.max(1, oofPreds.length);
  const brier =
    oofPreds.reduce((s, r) => s + (r.prob - r.label) ** 2, 0) / mCount;
  // O(N log N) rank-based AUROC (handles 6,000+ transitions in <2ms!)
  const sortedOof = [...oofPreds].sort((a, b) => a.prob - b.prob);
  let posCountOof = 0;
  let rankSum = 0;
  let idx = 0;
  while (idx < sortedOof.length) {
    let j = idx;
    while (
      j + 1 < sortedOof.length &&
      sortedOof[j + 1].prob === sortedOof[idx].prob
    ) {
      j++;
    }
    const avgRank = 0.5 * (idx + j) + 1;
    let posInTie = 0;
    for (let k = idx; k <= j; k++) {
      if (sortedOof[k].label === 1) posInTie++;
    }
    rankSum += posInTie * avgRank;
    posCountOof += posInTie;
    idx = j + 1;
  }
  const negCountOof = sortedOof.length - posCountOof;
  const auroc =
    posCountOof > 0 && negCountOof > 0
      ? (rankSum - (posCountOof * (posCountOof + 1)) / 2) /
        (posCountOof * negCountOof)
      : null;
  const brierSkillPct =
    naiveBrier && naiveBrier > 1e-6
      ? Math.round((1 - brier / naiveBrier) * 100)
      : null;
  const beatsBaseline =
    naiveBrier !== null && brier < naiveBrier && (auroc ?? 0) >= 0.55;

  const aurocPct = auroc !== null ? Math.round(auroc * 100) : 0;
  const honestStatusNote = beatsBaseline
    ? `Validated 5-fold session-grouped CV across ${n} transitions: AUROC ${aurocPct}%, Brier skill +${brierSkillPct ?? 0}% over naive base rate (${Math.round(baseRate * 100)}%).`
    : `Honest CV audit across ${n} transitions: AUROC ${aurocPct}%, Brier skill ${brierSkillPct ?? 0}% vs base rate (${Math.round(baseRate * 100)}%). Treat scores as current-window telemetry until more historical Recap transitions accumulate.`;

  return {
    method: "5-fold-session-grouped-cv",
    labeledTransitions: n,
    positiveCount: posTotal,
    baseRatePct: Math.round(baseRate * 100),
    cvAuroc: auroc !== null ? Number(auroc.toFixed(3)) : null,
    cvBrierScore: Number(brier.toFixed(4)),
    naiveBrierScore: naiveBrier !== null ? Number(naiveBrier.toFixed(4)) : null,
    brierSkillPct,
    beatsBaseline,
    honestStatusNote,
    byModelFamily: buildFamilyRows(),
    historicalSessionsImported: new Set(
      historicalSamples.map((hs) => hs.sessionId),
    ).size,
  };
}

export { OUTCOME_KEYS };
