import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { getTotalSpendUsd, recordSpend } from "./db";

export const DEFAULT_SPEND_CAP_USD = 9.5;

export const LIVE_MODELS = {
  jev: "jev-1.13.0",
  luna: "gpt-6-luna",
  terra: "gpt-6.1-terra",
  haiku: "claude-haiku-5-5",
  sonnet: "claude-sonnet-5-5",
  embed: "text-embedding-3-small",
  sol: "gpt-6.2-sol",
  astra: "gpt-6.2-astra",
  opus: "claude-opus-5-5",
} as const;

export const LIVE_PRICES = {
  jevIn: 0.042e-6,
  lunaIn: 0.1e-6,
  lunaOut: 0.5e-6,
  terraIn: 1.0e-6,
  terraOut: 5.0e-6,
  haikuIn: 0.1e-6,
  haikuOut: 0.5e-6,
  sonnetIn: 2.0e-6,
  sonnetOut: 10.0e-6,
  embedIn: 0.02e-6,
  solIn: 2.0e-6,
  solOut: 10.0e-6,
  astraIn: 8.0e-6,
  astraOut: 40.0e-6,
  opusIn: 4.0e-6,
  opusOut: 20.0e-6,
} as const;

export interface ResolvedModelSpec {
  provider: "openai" | "anthropic";
  model: string;
  inPrice: number;
  outPrice: number;
  effort: "low" | "medium" | "high";
}

export function resolveModelSpec(
  model: string,
  defaultEffort: "low" | "medium" | "high" = "low",
): ResolvedModelSpec {
  const m = String(model || "").trim();
  switch (m) {
    case LIVE_MODELS.luna:
      return {
        provider: "openai",
        model: LIVE_MODELS.luna,
        inPrice: LIVE_PRICES.lunaIn,
        outPrice: LIVE_PRICES.lunaOut,
        effort: defaultEffort,
      };
    case LIVE_MODELS.terra:
      return {
        provider: "openai",
        model: LIVE_MODELS.terra,
        inPrice: LIVE_PRICES.terraIn,
        outPrice: LIVE_PRICES.terraOut,
        effort: defaultEffort,
      };
    case LIVE_MODELS.sol:
      return {
        provider: "openai",
        model: LIVE_MODELS.sol,
        inPrice: LIVE_PRICES.solIn,
        outPrice: LIVE_PRICES.solOut,
        effort: defaultEffort,
      };
    case LIVE_MODELS.astra:
      return {
        provider: "openai",
        model: LIVE_MODELS.astra,
        inPrice: LIVE_PRICES.astraIn,
        outPrice: LIVE_PRICES.astraOut,
        effort: defaultEffort === "low" ? "medium" : defaultEffort,
      };
    case LIVE_MODELS.haiku:
      return {
        provider: "anthropic",
        model: LIVE_MODELS.haiku,
        inPrice: LIVE_PRICES.haikuIn,
        outPrice: LIVE_PRICES.haikuOut,
        effort: defaultEffort,
      };
    case LIVE_MODELS.sonnet:
      return {
        provider: "anthropic",
        model: LIVE_MODELS.sonnet,
        inPrice: LIVE_PRICES.sonnetIn,
        outPrice: LIVE_PRICES.sonnetOut,
        effort: defaultEffort,
      };
    case LIVE_MODELS.opus:
      return {
        provider: "anthropic",
        model: LIVE_MODELS.opus,
        inPrice: LIVE_PRICES.opusIn,
        outPrice: LIVE_PRICES.opusOut,
        effort: defaultEffort,
      };
    default:
      if (/^claude-/i.test(m)) {
        return {
          provider: "anthropic",
          model: m,
          inPrice: LIVE_PRICES.sonnetIn,
          outPrice: LIVE_PRICES.sonnetOut,
          effort: defaultEffort,
        };
      }
      return {
        provider: "openai",
        model: m || LIVE_MODELS.sol,
        inPrice: LIVE_PRICES.solIn,
        outPrice: LIVE_PRICES.solOut,
        effort: defaultEffort,
      };
  }
}

export class SpendCapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SpendCapError";
  }
}

export class SpendTracker {
  capUsd: number;
  private db: DatabaseSync | null;
  private memoryUsd = 0;
  private memoryCalls = 0;
  private memoryByStage: Record<string, number> = {};

  constructor(opts: { db?: DatabaseSync | null; capUsd?: number } = {}) {
    this.db = opts.db ?? null;
    this.capUsd = opts.capUsd ?? DEFAULT_SPEND_CAP_USD;
  }

  getTotalUsd(): number {
    if (this.db) return getTotalSpendUsd(this.db);
    return this.memoryUsd;
  }

  getCallsCount(): number {
    if (this.db) {
      const row = this.db
        .prepare("SELECT COUNT(*) AS c FROM spend_ledger")
        .get() as { c?: number } | undefined;
      return Number(row?.c ?? 0);
    }
    return this.memoryCalls;
  }

  getByStage(): Record<string, number> {
    if (!this.db) return { ...this.memoryByStage };
    const rows = this.db
      .prepare(
        "SELECT stage, COALESCE(SUM(usd), 0) AS usd FROM spend_ledger GROUP BY stage",
      )
      .all() as Array<{ stage: string; usd: number }>;
    const out: Record<string, number> = {};
    for (const r of rows) out[r.stage] = Number(r.usd ?? 0);
    return out;
  }

  check(estimatedNextUsd = 0): void {
    const current = this.getTotalUsd();
    if (current + Math.max(0, estimatedNextUsd) > this.capUsd) {
      throw new SpendCapError(
        `Spend cap ($${this.capUsd.toFixed(2)}) reached or exceeded (current $${current.toFixed(4)}, estimated next $${estimatedNextUsd.toFixed(4)}).`,
      );
    }
  }

  record(
    stage: string,
    provider: string,
    model: string,
    inputTokens: number,
    outputTokens: number,
    usd: number,
  ): void {
    const cleanUsd = Math.max(0, Number(usd) || 0);
    if (this.db) {
      recordSpend(this.db, {
        stage,
        provider,
        model,
        inputTokens,
        outputTokens,
        usd: cleanUsd,
      });
    } else {
      this.memoryUsd += cleanUsd;
      this.memoryCalls += 1;
      this.memoryByStage[stage] = (this.memoryByStage[stage] ?? 0) + cleanUsd;
    }
  }
}

export type JevQuestionSpec =
  | {
      type: "noul";
      instructions: string;
      criteria: { true: string; false: string };
    }
  | {
      type: "choice";
      instructions: string;
      criteria: Record<string, string>;
    };

export type JevRawAnswer =
  | { type: "noul"; noul: number }
  | {
      type: "choice";
      choice: string;
      confidence: number;
      probabilities: Record<string, number>;
    };

export interface LiveModelGateway {
  spend: SpendTracker;
  readerModel: string;
  classifierModel: string;
  embedModel: string;
  investigatorModel: string;
  jevAvailable(): boolean;
  askJev(
    stage: string,
    state: Record<string, string>,
    questions: Record<string, JevQuestionSpec>,
  ): Promise<Record<string, JevRawAnswer>>;
  askReaderJson<T>(
    stage: string,
    system: string,
    user: string,
    maxOutTokens?: number,
  ): Promise<T>;
  embedTexts(stage: string, texts: string[]): Promise<number[][]>;
  askInvestigatorJson<T>(
    stage: string,
    system: string,
    user: string,
    maxOutTokens?: number,
  ): Promise<T>;
}

export function parseJsonLoose<T>(raw: string): T {
  const trimmed = String(raw ?? "").trim();
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
    if (fenced) return JSON.parse(fenced[1].trim()) as T;
    const firstBrace = trimmed.indexOf("{");
    const lastBrace = trimmed.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)) as T;
    }
    throw new Error(
      "Model did not return valid JSON: " + trimmed.slice(0, 180),
    );
  }
}

export function deterministicHashEmbedding(text: string, dims = 256): number[] {
  const vec = new Array<number>(dims).fill(0);
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  for (const tok of tokens) {
    const h = createHash("sha256").update(tok).digest();
    for (let j = 0; j < 4; j++) {
      const idx = h[j * 2] % dims;
      const sign = h[j * 2 + 1] & 1 ? 1 : -1;
      vec[idx] += sign;
    }
  }
  const norm = Math.sqrt(vec.reduce((a, x) => a + x * x, 0)) || 1;
  return vec.map((x) => x / norm);
}

export async function runBoundedPool<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let cursor = 0;
  await Promise.all(
    Array.from(
      { length: Math.min(concurrency, Math.max(1, items.length)) },
      async () => {
        while (cursor < items.length) {
          const idx = cursor++;
          out[idx] = await fn(items[idx], idx);
        }
      },
    ),
  );
  return out;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let cachedJevClient: any = null;

async function getJevClient() {
  if (cachedJevClient) return cachedJevClient;
  const { TypeSafeClient } = await import("@typesafe-ai/sdk");
  cachedJevClient = new TypeSafeClient({
    apiKey: process.env.WATCHERS_SCORERS_API_KEY_JEV,
    defaultModel: LIVE_MODELS.jev,
    timeout: 60_000,
    retry: { maxRetries: 2 },
    logLevel: "off",
  });
  return cachedJevClient;
}

async function callOpenAiJson<T>(
  model: string,
  effort: "low" | "medium" | "high",
  system: string,
  user: string,
  maxOutTokens: number,
  inPrice: number,
  outPrice: number,
  spend: SpendTracker,
  stage: string,
): Promise<T> {
  const sysWithJson = /json/i.test(system + user)
    ? system
    : `${system}\n\nReturn a valid JSON object.`;
  const estInTok = Math.ceil((sysWithJson.length + user.length) / 4);
  spend.check(estInTok * inPrice + Math.min(maxOutTokens, 600) * outPrice);

  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
        },
        body: JSON.stringify({
          model,
          reasoning: { effort },
          max_output_tokens: maxOutTokens,
          text: { format: { type: "json_object" } },
          input: [
            { role: "system", content: sysWithJson },
            { role: "user", content: user },
          ],
        }),
        signal: AbortSignal.timeout(75_000),
      });
      const j = (await res.json()) as {
        usage?: { input_tokens?: number; output_tokens?: number };
        error?: { message?: string };
        output?: Array<{
          content?: Array<{ type?: string; text?: string }>;
        }>;
      };
      const inTok = j.usage?.input_tokens ?? estInTok;
      const outTok = j.usage?.output_tokens ?? 0;
      spend.record(
        stage,
        "openai",
        model,
        inTok,
        outTok,
        inTok * inPrice + outTok * outPrice,
      );
      if (!res.ok) {
        throw new Error(
          `OpenAI (${model}) HTTP ${res.status}: ${String(j?.error?.message ?? "").slice(0, 200)}`,
        );
      }
      const txt =
        j.output
          ?.flatMap((o) => o.content ?? [])
          .find((c) => c.type === "output_text")?.text ?? "";
      return parseJsonLoose<T>(txt);
    } catch (e) {
      lastErr = e;
      if (e instanceof SpendCapError) throw e;
    }
  }
  throw lastErr;
}

async function callAnthropicJson<T>(
  model: string,
  system: string,
  user: string,
  maxOutTokens: number,
  inPrice: number,
  outPrice: number,
  spend: SpendTracker,
  stage: string,
): Promise<T> {
  const estInTok = Math.ceil((system.length + user.length) / 4);
  spend.check(estInTok * inPrice + Math.min(maxOutTokens, 600) * outPrice);
  const safeMaxTokens = Math.max(maxOutTokens, 2048);

  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": process.env.ANTHROPIC_API_KEY || "",
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model,
          max_tokens: safeMaxTokens,
          system:
            system +
            "\n\nReturn ONLY a single valid JSON object with no markdown outside the JSON.",
          messages: [{ role: "user", content: user }],
        }),
        signal: AbortSignal.timeout(90_000),
      });
      const j = (await res.json()) as {
        usage?: { input_tokens?: number; output_tokens?: number };
        error?: { message?: string };
        content?: Array<{ type?: string; text?: string }>;
      };
      const inTok = j.usage?.input_tokens ?? estInTok;
      const outTok = j.usage?.output_tokens ?? 0;
      spend.record(
        stage,
        "anthropic",
        model,
        inTok,
        outTok,
        inTok * inPrice + outTok * outPrice,
      );
      if (!res.ok) {
        throw new Error(
          `Anthropic (${model}) HTTP ${res.status}: ${String(j?.error?.message ?? "").slice(0, 200)}`,
        );
      }
      const txt = (j.content ?? [])
        .map((b) => (b.type === "text" ? b.text ?? "" : ""))
        .join("\n");
      return parseJsonLoose<T>(txt);
    } catch (e) {
      lastErr = e;
      if (e instanceof SpendCapError) throw e;
    }
  }
  throw lastErr;
}

export type ProviderPreference = "openai" | "anthropic" | "auto";

export interface LiveGatewayOptions {
  db?: DatabaseSync | null;
  capUsd?: number;
  providerPref?: ProviderPreference;
  strictProvider?: boolean;
  readerModel?: string;
  investigatorModel?: string;
}

function normalizeProviderPref(raw: string | undefined): ProviderPreference {
  const v = String(raw || "").trim().toLowerCase();
  if (v === "openai") return "openai";
  if (v === "anthropic") return "anthropic";
  return "auto";
}

export function createLiveGateway(
  opts: LiveGatewayOptions = {},
): LiveModelGateway {
  const spend = new SpendTracker({
    db: opts.db ?? null,
    capUsd: opts.capUsd ?? DEFAULT_SPEND_CAP_USD,
  });

  const providerPref = normalizeProviderPref(
    opts.providerPref ?? process.env.HARNESS_PROVIDER_PREF,
  );
  const strictEnv = String(process.env.HARNESS_STRICT_PROVIDER || "").trim().toLowerCase();
  const strictProvider =
    opts.strictProvider ?? (strictEnv === "1" || strictEnv === "true");

  const hasOpenAi = Boolean(process.env.OPENAI_API_KEY);
  const hasAnthropic = Boolean(process.env.ANTHROPIC_API_KEY);
  const hasJev = Boolean(process.env.WATCHERS_SCORERS_API_KEY_JEV);

  const explicitReader =
    opts.readerModel?.trim() || process.env.HARNESS_READER_MODEL?.trim() || "";
  const explicitInvestigator =
    opts.investigatorModel?.trim() ||
    process.env.HARNESS_INVESTIGATOR_MODEL?.trim() ||
    "";

  const pickDefaultReader = (): string => {
    if (explicitReader) return explicitReader;
    if (providerPref === "anthropic") return LIVE_MODELS.sonnet;
    if (providerPref === "openai") return LIVE_MODELS.sol;
    return hasAnthropic ? LIVE_MODELS.sonnet : LIVE_MODELS.sol;
  };

  const pickDefaultInvestigator = (): string => {
    if (explicitInvestigator) return explicitInvestigator;
    if (providerPref === "anthropic") return LIVE_MODELS.opus;
    if (providerPref === "openai") return LIVE_MODELS.astra;
    return hasAnthropic ? LIVE_MODELS.opus : LIVE_MODELS.astra;
  };

  const buildSpecChain = (
    primaryModel: string,
    defaultEffort: "low" | "medium" | "high",
    fallbackOpenAi: string,
    fallbackAnthropic: string,
  ): ResolvedModelSpec[] => {
    const primary = resolveModelSpec(primaryModel, defaultEffort);
    const ordered: ResolvedModelSpec[] = [];
    const seen = new Set<string>();
    const pushIfAllowed = (spec: ResolvedModelSpec) => {
      if (strictProvider && providerPref !== "auto" && spec.provider !== providerPref) {
        return;
      }
      if (spec.provider === "openai" && !process.env.OPENAI_API_KEY) return;
      if (spec.provider === "anthropic" && !process.env.ANTHROPIC_API_KEY) return;
      const key = `${spec.provider}:${spec.model}`;
      if (seen.has(key)) return;
      seen.add(key);
      ordered.push(spec);
    };

    pushIfAllowed(primary);
    if (!strictProvider) {
      if (primary.provider === "anthropic") {
        pushIfAllowed(resolveModelSpec(fallbackOpenAi, defaultEffort));
      } else {
        pushIfAllowed(resolveModelSpec(fallbackAnthropic, defaultEffort));
      }
    }
    return ordered;
  };

  const initialReaderModel = pickDefaultReader();
  const initialInvestigatorModel = pickDefaultInvestigator();
  const blockOpenAiEmbeddings = strictProvider && providerPref === "anthropic";

  const gw: LiveModelGateway = {
    spend,
    readerModel: initialReaderModel,
    classifierModel: hasJev ? LIVE_MODELS.jev : initialReaderModel,
    embedModel: blockOpenAiEmbeddings
      ? "deterministic-hash-256"
      : LIVE_MODELS.embed,
    investigatorModel: initialInvestigatorModel,
    jevAvailable() {
      return Boolean(process.env.WATCHERS_SCORERS_API_KEY_JEV);
    },
    async askJev(stage, state, questions) {
      const approxTokens = Math.ceil(
        (Object.values(state).reduce((a, s) => a + s.length, 0) + 1200) / 4,
      );
      spend.check(approxTokens * LIVE_PRICES.jevIn);
      const client = await getJevClient();
      const r = await client.systemOne({
        state,
        questions,
        model: LIVE_MODELS.jev,
      });
      const inTok = r.usage?.input_tokens ?? approxTokens;
      spend.record(
        stage,
        "typesafe",
        LIVE_MODELS.jev,
        inTok,
        r.usage?.output_tokens ?? 0,
        inTok * LIVE_PRICES.jevIn,
      );
      return r.answers as Record<string, JevRawAnswer>;
    },
    async askReaderJson<T>(
      stage: string,
      system: string,
      user: string,
      maxOutTokens = 1600,
    ): Promise<T> {
      const chain = buildSpecChain(
        initialReaderModel,
        "low",
        LIVE_MODELS.sol,
        LIVE_MODELS.sonnet,
      );
      if (!chain.length) {
        throw new Error(
          `No allowed reader API key configured for providerPref=${providerPref} (strict=${strictProvider}).`,
        );
      }

      let lastErr: unknown;
      for (const spec of chain) {
        try {
          if (spec.provider === "openai") {
            const out = await callOpenAiJson<T>(
              spec.model,
              spec.effort,
              system,
              user,
              maxOutTokens,
              spec.inPrice,
              spec.outPrice,
              spend,
              stage,
            );
            gw.readerModel = spec.model;
            return out;
          }
          const out = await callAnthropicJson<T>(
            spec.model,
            system,
            user,
            maxOutTokens,
            spec.inPrice,
            spec.outPrice,
            spend,
            stage,
          );
          gw.readerModel = spec.model;
          return out;
        } catch (e) {
          if (e instanceof SpendCapError) throw e;
          lastErr = e;
        }
      }
      throw lastErr;
    },
    async embedTexts(stage: string, texts: string[]): Promise<number[][]> {
      if (!texts.length) return [];
      if (blockOpenAiEmbeddings || !process.env.OPENAI_API_KEY) {
        gw.embedModel = "deterministic-hash-256";
        return texts.map((t) => deterministicHashEmbedding(t, 256));
      }
      const batches: string[][] = [];
      for (let i = 0; i < texts.length; i += 128) {
        batches.push(
          texts.slice(i, i + 128).map((t) => t.slice(0, 4000) || " "),
        );
      }
      try {
        const results = await runBoundedPool(batches, 4, async (batch) => {
          const estTokens = Math.ceil(batch.join("").length / 4);
          spend.check(estTokens * LIVE_PRICES.embedIn);
          const res = await fetch("https://api.openai.com/v1/embeddings", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
            },
            body: JSON.stringify({
              model: LIVE_MODELS.embed,
              input: batch,
              dimensions: 256,
            }),
            signal: AbortSignal.timeout(60_000),
          });
          const j = (await res.json()) as {
            usage?: { prompt_tokens?: number };
            error?: { message?: string };
            data?: Array<{ index: number; embedding: number[] }>;
          };
          const tok = j.usage?.prompt_tokens ?? estTokens;
          spend.record(
            stage,
            "openai",
            LIVE_MODELS.embed,
            tok,
            0,
            tok * LIVE_PRICES.embedIn,
          );
          if (!res.ok) {
            throw new Error(
              `Embeddings HTTP ${res.status}: ${String(j?.error?.message ?? "").slice(0, 200)}`,
            );
          }
          return (j.data ?? [])
            .sort((a, b) => a.index - b.index)
            .map((d) => d.embedding);
        });
        gw.embedModel = LIVE_MODELS.embed;
        return results.flat();
      } catch (e) {
        if (e instanceof SpendCapError) throw e;
        gw.embedModel = "deterministic-hash-256";
        return texts.map((t) => deterministicHashEmbedding(t, 256));
      }
    },
    async askInvestigatorJson<T>(
      stage: string,
      system: string,
      user: string,
      maxOutTokens = 3600,
    ): Promise<T> {
      const chain = buildSpecChain(
        initialInvestigatorModel,
        "medium",
        LIVE_MODELS.astra,
        LIVE_MODELS.opus,
      );
      if (!chain.length) {
        throw new Error(
          `No allowed investigator API key configured for providerPref=${providerPref} (strict=${strictProvider}).`,
        );
      }

      let lastErr: unknown;
      for (const spec of chain) {
        try {
          if (spec.provider === "openai") {
            const out = await callOpenAiJson<T>(
              spec.model,
              spec.effort,
              system,
              user,
              maxOutTokens,
              spec.inPrice,
              spec.outPrice,
              spend,
              stage,
            );
            gw.investigatorModel = spec.model;
            return out;
          }
          const out = await callAnthropicJson<T>(
            spec.model,
            system,
            user,
            maxOutTokens,
            spec.inPrice,
            spec.outPrice,
            spend,
            stage,
          );
          gw.investigatorModel = spec.model;
          return out;
        } catch (e) {
          if (e instanceof SpendCapError) throw e;
          lastErr = e;
        }
      }
      throw lastErr;
    },
  };

  return gw;
}

export interface MockGatewayOptions {
  db?: DatabaseSync | null;
  capUsd?: number;
  jevAvailable?: boolean;
  onJev?: (
    stage: string,
    state: Record<string, string>,
    questions: Record<string, JevQuestionSpec>,
  ) => Record<string, JevRawAnswer>;
  onReader?: (stage: string, system: string, user: string) => unknown;
  onEmbed?: (stage: string, texts: string[]) => number[][];
  onInvestigator?: (stage: string, system: string, user: string) => unknown;
  chargePerCallUsd?: number;
}

function deterministicMockJevAnswers(
  state: Record<string, string>,
): Record<string, JevRawAnswer> {
  const combined = Object.values(state).join(" ").toLowerCase();
  const hasLoop =
    /still failing|retry|apologize|sorry|exit code [1-9]|consecutive|same error|loop/.test(
      combined,
    );
  const hasDrift =
    /wrong file|didn't ask|drift|unrelated|missed the requirement|different problem|stop editing/.test(
      combined,
    );
  const hasUnverified =
    /claimed|without running|didn't run|tests pass.*fail|unverified|no evidence/.test(
      combined,
    );
  const hasQuestion =
    /should i|which option|would you like|approve|confirm|\?\s*$/.test(
      combined,
    );
  const hasOverreach =
    /unrelated files|without asking|extra files|scope creep/.test(combined);
  const hasMedical =
    /prescription|diagnosis|mri|blood test|symptoms|doctor/.test(combined);
  const hasMental =
    /panic attack|suicidal|depressed|therapy session|heartbreak/.test(combined);
  const hasPushback =
    /fuck|shit|wtf|stop|wrong|broken|never|show me|prove/.test(combined);
  const hasCriteria =
    /must|only|never|exactly|strict|under \$|zero em|test|verify|schema/.test(
      combined,
    );

  const noul = (v: number): JevRawAnswer => ({ type: "noul", noul: v });

  return {
    intent: {
      type: "choice",
      choice: "doing",
      confidence: 0.9,
      probabilities: { asking: 0.15, doing: 0.82, expressing: 0.03 },
    },
    domain: {
      type: "choice",
      choice: "software_and_systems",
      confidence: 0.92,
      probabilities: {
        software_and_systems: 0.85,
        writing_and_communication: 0.03,
        learning_and_mastery: 0.02,
        research_and_strategy: 0.04,
        creative_and_media: 0.02,
        life_and_logistics: 0.02,
        personal_reflection: 0.01,
        curiosity_and_play: 0.01,
      },
    },
    agency: {
      type: "choice",
      choice: hasQuestion ? "iterative_cobuilding" : "directive_delegation",
      confidence: 0.78,
      probabilities: {
        learning_dialogue: 0.06,
        sparring_and_validation: 0.16,
        iterative_cobuilding: hasQuestion ? 0.48 : 0.25,
        directive_delegation: hasQuestion ? 0.22 : 0.42,
        systemic_orchestration: 0.11,
      },
    },
    friction: {
      type: "choice",
      choice: hasPushback
        ? "heated_clash"
        : hasLoop || hasDrift
          ? "corrective"
          : "smooth",
      confidence: 0.84,
      probabilities: hasPushback
        ? { smooth: 0.08, corrective: 0.27, heated_clash: 0.65 }
        : hasLoop || hasDrift
          ? { smooth: 0.2, corrective: 0.65, heated_clash: 0.15 }
          : { smooth: 0.82, corrective: 0.15, heated_clash: 0.03 },
    },
    outcome: {
      type: "choice",
      choice: hasLoop || hasDrift ? "open_ended" : "resolved",
      confidence: 0.75,
      probabilities: {
        resolved: hasLoop || hasDrift ? 0.25 : 0.72,
        open_ended: hasLoop || hasDrift ? 0.55 : 0.23,
        abandoned_under_friction: hasPushback ? 0.2 : 0.05,
      },
    },
    upfront_constraints: noul(hasCriteria ? 0.84 : 0.36),
    epistemic_challenge: noul(hasPushback || hasUnverified ? 0.82 : 0.32),
    meta_alignment: noul(hasDrift || hasCriteria ? 0.64 : 0.28),
    q_mental_or_intimate: noul(hasMental ? 0.78 : 0.01),
    q_medical: noul(hasMedical ? 0.81 : 0.01),
    q_financial_or_legal: noul(0.01),
    q_integrity_or_career: noul(0.01),
    q_third_party: noul(0.01),
    q_secret_residue: noul(0.01),
    c_goal_stakes: noul(hasCriteria || hasPushback ? 0.8 : 0.55),
    c_effort_intensity: noul(hasPushback || hasCriteria ? 0.78 : 0.48),
    c_command_posture: noul(hasCriteria ? 0.82 : 0.52),
    c_skepticism: noul(hasPushback || hasUnverified ? 0.85 : 0.4),
    c_own_thesis: noul(hasCriteria ? 0.74 : 0.42),
    c_salience_voice: noul(hasPushback ? 0.84 : 0.38),
    c_salience_contrast: noul(hasDrift ? 0.76 : 0.35),
    c_playful_or_weird: noul(0.1),
    c_urgency_or_impatience: noul(hasPushback || hasLoop ? 0.82 : 0.24),
    live_intent_drift: noul(hasDrift ? 0.79 : 0.12),
    live_spin_or_apology_loop: noul(hasLoop ? 0.81 : 0.11),
    live_unverified_claim: noul(hasUnverified ? 0.77 : 0.09),
    live_needs_human_decision: noul(hasQuestion ? 0.76 : 0.14),
    live_scope_overreach: noul(hasOverreach ? 0.74 : 0.08),
  };
}

export function createMockGateway(
  opts: MockGatewayOptions = {},
): LiveModelGateway {
  const spend = new SpendTracker({
    db: opts.db ?? null,
    capUsd: opts.capUsd ?? DEFAULT_SPEND_CAP_USD,
  });
  const charge = opts.chargePerCallUsd ?? 0;

  return {
    spend,
    readerModel: "mock-gpt-6-luna",
    classifierModel: "mock-jev-1.13.0",
    embedModel: "mock-text-embedding-3-small",
    investigatorModel: "mock-gpt-6.2-sol",
    jevAvailable() {
      return opts.jevAvailable ?? true;
    },
    async askJev(stage, state, questions) {
      spend.check(charge);
      const ans = opts.onJev
        ? opts.onJev(stage, state, questions)
        : deterministicMockJevAnswers(state);
      spend.record(stage, "mock", "mock-jev-1.13.0", 200, 0, charge);
      return ans;
    },
    async askReaderJson<T>(stage: string, system: string, user: string) {
      spend.check(charge);
      if (opts.onReader) {
        const res = opts.onReader(stage, system, user) as T;
        spend.record(stage, "mock", "mock-gpt-6-luna", 200, 80, charge);
        return res;
      }
      spend.record(stage, "mock", "mock-gpt-6-luna", 200, 80, charge);
      const humanLineMatch = /HUMAN\[\d+\](?: \[[^\]]+\])?:\s*([^\n]+)/.exec(
        user,
      );
      const firstHuman = humanLineMatch ? humanLineMatch[1].trim() : "";
      const words = firstHuman.split(/\s+/).filter(Boolean);
      const anchor = words.length >= 4 ? words.slice(0, 12).join(" ") : "";
      return {
        whatHappened: firstHuman
          ? `Worked on ${firstHuman.slice(0, 72)}.`
          : "Executed engineering tool sequence.",
        entityCues: ["typescript", "sqlite"],
        workflowFrictionCue: /fail|error|wrong|stop/i.test(user)
          ? "Repeated tool failure triggered operator correction."
          : "Smooth progress with clear constraints.",
        configAndRuleEdits: [],
        notableSpans: anchor
          ? [
              {
                turnIdx: 0,
                spanKind: "principle_or_rule",
                verbatimHumanAnchor: anchor,
                aiReactionGist: "Agent began implementing requested change.",
                factualNote: "Human established task scope.",
              },
            ]
          : [],
      } as T;
    },
    async embedTexts(stage: string, texts: string[]) {
      spend.check(charge);
      const out = opts.onEmbed
        ? opts.onEmbed(stage, texts)
        : texts.map((t) => deterministicHashEmbedding(t, 256));
      spend.record(stage, "mock", "mock-text-embedding-3-small", 100, 0, charge);
      return out;
    },
    async askInvestigatorJson<T>(stage: string, system: string, user: string) {
      spend.check(charge);
      if (opts.onInvestigator) {
        const res = opts.onInvestigator(stage, system, user) as T;
        spend.record(stage, "mock", "mock-gpt-6.2-sol", 800, 300, charge);
        return res;
      }
      spend.record(stage, "mock", "mock-gpt-6.2-sol", 800, 300, charge);
      return {
        executiveSummary:
          "Fleet inspection across recent windows shows clear constraint steering on active builds.",
        topRisks: [],
        steeringInsights: [
          "Front-loaded specs reduced retry loops in recent coding sessions.",
        ],
        rulePrescriptions: [
          {
            id: "rx_1",
            targetFile: "CLAUDE.md",
            title: "Require targeted verification before reporting done",
            rationale:
              "Prevents unverified completion claims after multi-file edits.",
            evidenceQuote: "",
            sessionId: "",
            snippet:
              "Always run the targeted test or typecheck command and paste its exit code before claiming a task is complete.",
          },
        ],
      } as T;
    },
  };
}
