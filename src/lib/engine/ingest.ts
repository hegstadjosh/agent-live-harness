import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  extractBareSessionId,
  loadAgySummaries,
  loadClaudeLiveSessions,
  loadCodexThreadMeta,
  loadTmuxPaneNames,
  resolveSessionIdentity,
  scanClaudeJsonlMeta,
  type AgySummaryMeta,
  type ClaudeLiveSessionMeta,
  type CodexThreadMeta,
  type TmuxPaneMeta,
} from "./naming";
import type {
  AgentNameSource,
  RedactionSummary,
  RuntimeSource,
  SessionEdge,
  SessionTranscriptTurn,
} from "./types";

const MAX_LINE_BYTES = 512_000;
const PASTE_FOLD_THRESHOLD_CHARS = 1400;
const DEFAULT_WINDOW_MAX_TURNS = 8;
const DEFAULT_WINDOW_MAX_CHARS = 12_000;

export type TurnAuthor = "human" | "agent_prompt" | "system_noise";

export interface IngestedTurn {
  turnIdx: number;
  role: "human" | "ai" | "system";
  author: TurnAuthor;
  text: string;
  ts: string;
  toolCallCount: number;
  shellErrorCount: number;
  toolNames: string[];
  toolReceipts?: string[];
  configEdits: string[];
  isQuestion: boolean;
  isHeated: boolean;
}

export interface TranscriptWindow {
  sessionId: string;
  windowSeq: number;
  contentHash: string;
  turnStart: number;
  turnEnd: number;
  observedAt: string;
  turns: IngestedTurn[];
  humanTurns: IngestedTurn[];
  humanChars: number;
  aiChars: number;
  toolCallCount: number;
  shellErrorCount: number;
  configEdits: string[];
  rawExcerpt: string;
  transcriptText: string;
}

export interface CollectedSession {
  sessionId: string;
  runtime: RuntimeSource;
  sourcePath: string;
  byteOffset: number;
  lastOrdinal: number;
  title: string;
  tmuxSession?: string | null;
  nameSource?: AgentNameSource;
  spawnedChildRoles?: Record<string, string>;
  repoHint: string;
  cwd: string;
  model: string;
  branch: string;
  startedAt: string;
  lastActivityAt: string;
  humanTurns: number;
  aiTurns: number;
  toolCalls: number;
  shellErrors: number;
  compactions: number;
  parentSessionId: string | null;
  spawnedChildIds: string[];
  messagedTargetIds: string[];
  turns: IngestedTurn[];
  windows: TranscriptWindow[];
  tally: RedactionSummary;
  changed: boolean;
}

export interface CollectOptions {
  hours?: number;
  maxSessions?: number;
  nowMs?: number;
  claudeProjectsDir?: string;
  claudeSessionsDir?: string;
  codexSessionsDir?: string;
  codexStateDbPath?: string;
  codexHistoryDbPath?: string;
  agyBrainDir?: string;
  agyConvsDir?: string;
  agyLegacyConvsDir?: string;
  agySummariesDbPath?: string;
  tmuxMap?: Map<string, TmuxPaneMeta>;
  disableDefaultPaths?: boolean;
  previousState?: Map<string, { byteOffset: number; lastOrdinal: number }>;
  jsonFileCache?: Map<string, CachedJsonlEntry>;
  excludeBatchNoise?: boolean;
}

const SMOKE_DIR_RE = /(?:^|\/)smoke(?:\/|$)/i;
const RAW_IMAGE_GEN_RE = /^Image Gen:\s*raw\d+/i;

export function isBatchNoiseSession(s: {
  title: string;
  repoHint: string;
  cwd?: string;
}): boolean {
  const pathText = `${s.repoHint || ""} ${s.cwd || ""}`;
  if (SMOKE_DIR_RE.test(pathText)) return true;
  if (RAW_IMAGE_GEN_RE.test(String(s.title || "").trim())) return true;
  return false;
}

export interface CachedJsonlEntry {
  path: string;
  mtimeMs: number;
  size: number;
  offset: number;
  remainder: string;
  state: MutableSessionState;
}

export function createRedactionTally(): RedactionSummary {
  return {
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
}

// 18-rule redaction pipeline ported from public/harness.mjs
const REDACTIONS: ReadonlyArray<readonly [keyof RedactionSummary, RegExp]> = [
  ["secret", /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g],
  ["secret", /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{12,}\b/g],
  ["secret", /\bhf_[A-Za-z0-9]{30,}\b/g],
  [
    "secret",
    /\b(?:ghp|gho|ghs|github_pat|xox[abpr]|AKIA|ASIA|AIza|ya29\.|glpat|dck|awk)[A-Za-z0-9_\-.]{12,}\b/g,
  ],
  [
    "secret",
    /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g,
  ],
  [
    "secret",
    /\b(?:password|passwd|api[_-]?key|secret|token|client_secret|oauth[_-]?secret)\s*[:=]\s*["']?[^\s"']{6,}/gi,
  ],
  [
    "secret",
    /\b[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PAT|CREDENTIAL)[A-Z0-9_]*\s*[:=]\s*["']?[^\s"']{8,}/g,
  ],
  [
    "secret",
    /\b(?:api_?key|key|token|secret|sess|bearer)[_-][A-Za-z0-9]{20,}[A-Za-z0-9_-]*/gi,
  ],
  ["secret", /\bBearer\s+[A-Za-z0-9._~+\/-]{20,}=*/g],
  [
    "secret",
    /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss):\/\/[^:\s/]+:[^@\s]+@/gi,
  ],
  [
    "secret",
    /\b(?![0-9a-f]{40}\b)(?=(?:[A-Za-z_]*\d){4})(?=[A-Za-z0-9_]*[A-Za-z])[A-Za-z0-9_]{40,}\b/g,
  ],
  ["email", /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g],
  ["card", /\b\d(?:[ -]?\d){12,18}\b/g],
  ["phone", /(?:\+?\d{1,2}[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/g],
  ["phone", /(?<![\d.])(?:\+?1)?[2-9]\d{2}[2-9]\d{6}(?![\d.])/g],
  ["id_number", /\b\d{3}-\d{2}-\d{4}\b/g],
  ["path_user", /(?:\/Users|\/home)\/[A-Za-z0-9._-]+/g],
  ["path_user", /\b[A-Za-z]:\\Users\\[^\\\s"'<>|]+/g],
];

export function passesLuhn(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  if (/^(\d)\1+$/.test(digits)) return false;
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

export function redact(text: string, tally?: RedactionSummary): string {
  let out = String(text ?? "");
  for (const [kind, re] of REDACTIONS) {
    re.lastIndex = 0;
    out = out.replace(re, (m) => {
      if (kind === "card") {
        const digits = m.replace(/\D/g, "");
        if (
          !passesLuhn(digits) ||
          (m.trim() === digits &&
            digits.length === 13 &&
            digits.startsWith("1"))
        ) {
          return m;
        }
      }
      if (tally && kind in tally) {
        tally[kind] = (tally[kind] || 0) + 1;
      }
      if (kind === "path_user") {
        if (m.startsWith("/Users")) return "/Users/[me]";
        if (m.startsWith("/home")) return "/home/[me]";
        return m.slice(0, 2) + "\\Users\\[me]";
      }
      if (kind === "secret" && /^(?:postgres|mysql|mongodb|redis)/i.test(m)) {
        return m.replace(
          /^((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss):\/\/[^:\s/]+:)[^@\s]+@/i,
          "$1[secret]@",
        );
      }
      return `[${kind}]`;
    });
  }
  return out;
}

const EXPLICIT_SLUR_WORD_RE =
  /\b(?:retard(?:ed|s)?|fagg?(?:ot|ots|y)?|fags?|n[i1!]gg(?:er|ers|a|as)|k[i1!]kes?|trann(?:y|ies)|sp[i1!]cs?|ch[i1!]nks?|wetbacks?|dykes?|gooks?)\b/gi;

export function maskSlursWithAsterisks(
  text: string,
  tally?: RedactionSummary,
): string {
  if (!text) return "";
  EXPLICIT_SLUR_WORD_RE.lastIndex = 0;
  return String(text).replace(EXPLICIT_SLUR_WORD_RE, (m) => {
    if (tally) tally.slurs_masked = (tally.slurs_masked || 0) + 1;
    if (m.length <= 2) return "*".repeat(m.length);
    return m[0] + "*".repeat(m.length - 2) + m[m.length - 1];
  });
}

const LOG_OR_TRACE_LINE =
  /^\s*(?:at\s+\S+\s*\(|File\s+"[^"]+",\s+line\s+\d+|(?:ERROR|WARN|INFO|DEBUG|TRACE|FATAL|Exception|Traceback|Caused by)\b|\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}|[+|]\s|\s*[{}[\]",:]+\s*$)/;

function looksLikeStructuredOrLogDump(text: string): boolean {
  const lines = text.split("\n");
  if (lines.length >= 8) {
    let matches = 0;
    for (const l of lines) {
      if (LOG_OR_TRACE_LINE.test(l) || l.length > 260) matches++;
    }
    if (matches >= Math.max(4, Math.floor(lines.length * 0.45))) return true;
  }
  const trimmed = text.trim();
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    return trimmed.length > PASTE_FOLD_THRESHOLD_CHARS;
  }
  return false;
}

export function foldPastedBlocks(
  rawText: string,
  tally?: RedactionSummary,
): { text: string; foldedCount: number } {
  let foldedCount = 0;
  let text = String(rawText ?? "");

  text = text.replace(
    /<pasted_content[^>]*>([\s\S]*?)(?:<\/pasted_content>|$)/g,
    (_, inner) => {
      const trimmed = String(inner).trim();
      const lines = trimmed.split("\n");
      if (lines.length <= 24 && trimmed.length <= PASTE_FOLD_THRESHOLD_CHARS) {
        return "\n" + trimmed + "\n";
      }
      foldedCount++;
      const head = lines.slice(0, 3).join("\n").slice(0, 260);
      const tail = lines.slice(-2).join("\n").slice(-180);
      return `\n${head}\n[pasted block: ${trimmed.length} chars]\n${tail}\n`;
    },
  );

  text = text.replace(/```([^\n`]*)\n([\s\S]*?)```/g, (full, lang, body) => {
    const bodyStr = String(body);
    const lines = bodyStr.replace(/\n$/, "").split("\n");
    if (lines.length <= 22 && full.length <= PASTE_FOLD_THRESHOLD_CHARS) {
      return full;
    }
    foldedCount++;
    const tag = String(lang || "code").trim().slice(0, 24) || "code";
    const preview = lines.slice(0, 3).join("\n").slice(0, 220);
    return `\`\`\`${tag}\n${preview}\n[pasted block: ${bodyStr.length} chars]\n\`\`\``;
  });

  const srcLines = text.split("\n");
  if (srcLines.length > 12 || text.length > PASTE_FOLD_THRESHOLD_CHARS) {
    const outLines: string[] = [];
    let run: string[] = [];
    const flushRun = () => {
      const runChars = run.join("\n").length;
      if (run.length > 18 || runChars > PASTE_FOLD_THRESHOLD_CHARS) {
        foldedCount++;
        outLines.push(
          run[0].slice(0, 180),
          `[pasted block: ${runChars} chars]`,
          run[run.length - 1].slice(0, 180),
        );
      } else {
        outLines.push(...run);
      }
      run = [];
    };
    for (const l of srcLines) {
      if (LOG_OR_TRACE_LINE.test(l) || l.length > 500) {
        run.push(l);
      } else {
        if (run.length) flushRun();
        outLines.push(l);
      }
    }
    if (run.length) flushRun();
    text = outLines.join("\n");
  }

  text = text.trim();
  if (
    text.length > PASTE_FOLD_THRESHOLD_CHARS &&
    (looksLikeStructuredOrLogDump(text) || text.length > 3200)
  ) {
    foldedCount++;
    const head = text.slice(0, 420);
    const tail = text.slice(-220);
    const omittedChars = text.length - head.length - tail.length;
    text = `${head}\n[pasted block: ${omittedChars} chars]\n${tail}`;
  }

  if (foldedCount && tally) {
    tally.paste_folded = (tally.paste_folded || 0) + foldedCount;
  }
  return { text, foldedCount };
}

export function sanitizeText(
  rawText: string,
  tally?: RedactionSummary,
  opts?: { preservePaste?: boolean },
): string {
  const redacted = redact(rawText, tally);
  const masked = maskSlursWithAsterisks(redacted, tally);
  if (opts?.preservePaste) return masked;
  return foldPastedBlocks(masked, tally).text;
}

const NOT_TYPED_PATTERNS = [
  /^<(?:system-reminder|task-notification|command-name|command-message|local-command|environment_context|user_instructions|permissions instructions|artifact-content|turn_aborted|bash-|user-prompt-submit-hook|recommended_plugins|user_shell_command|SKILL|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)/i,
  /^Base directory for this skill:/i,
  /^The following is a <SYSTEM_MESSAGE>/i,
  /^The following is a\b[^\n]{0,40}\bnot actually sent by the user/i,
  /^<SYSTEM_MESSAGE>/i,
  /<SYSTEM_MESSAGE>/i,
  /^\[Request interrupted/i,
  /^This session is being continued from a previous conversation/i,
  /^Caveat: The messages below were generated/i,
  /^# AGENTS\.md instructions/i,
  /^\[Image: original/i,
];

const AGENT_TURN_PATTERNS = [
  /^<(?:skill|teammate-message|cross-session-message|channel|agent-message|message)\b/i,
  /^\[[^\]\n]{1,60}(?:\u2192|->)[^\]\n]{1,60}\]|^[\w%@.-]+(?: [\w%@.-]+){0,2} (?:\u2192|->) [\w%@.-]+/,
  /^\[(?!Image #)[^\]\n]{2,60}\]\s*\S/,
  /^(?:Message|Note|Relay|Reply|Update|Word|Correction|Request|Brief|Notice|Report|Answer|Feedback|Addendum|Return|Handoff)s? from\b|^From (?:the |a |an )?[\w .'-]{1,50}?[:(,]/,
  /^(?:[A-Z0-9][\w@.'-]*|[a-z0-9]+(?:-[a-z0-9]+)+)(?: [\w@.'-]+){0,3} here\s*[:,.(]/,
  /^(?:MANAGER|CRITIC|SIDECAR|LEAD|ROOT|PARENT|DISPATCH|SECRETARY|COORDINATOR)\b/,
  /^[a-z0-9]+(?:-[a-z0-9]+)+(?:\s*\([^)]{0,60}\))?(?: \d{1,2}:\d{2}(?:Z| ?[AP]M| ET)?)?\s*:/,
  /^(?:Addendum \d+|(?:New|Updated?) (?:brief|task|assignment|addendum)\b|Brief updated\b|GO [A-Z]\b)/i,
  /\bend with (?:DONE|READY|BLOCKED|PASS|FAIL|OK)(?:-[A-Z0-9_]+)+\b/,
  /^Continue (?:your|the|with your) (?:established |current |existing )?[\w -]{0,40}?\b(?:lane|assignment|task|brief)\b/,
];

const LAUNCH_PATTERNS = [
  /^(?:You are|You're|You were|You own|You have been|Your (?:task|job|assignment|instructions|brief|role|goal)\b)/,
  /^(?:Read|Open|Run|Execute|Follow|Continue|Resume|Take)\b[^\n]{0,240}?(?:\bbrief\b|BRIEF|PROMPT\.md|SKILL\.md|ASSIGNMENT|\bassignment\b|[\w-]+\.md\b|notion\.(?:so|com)\/)/i,
  /^[~/.][\S]*\.md\s*$/,
  /^(?:Reply with|Say exactly|Run (?:the|exactly this one|one|this) (?:shell command|Bash call|command)|Use the Bash tool)/,
  /^(?:Role|Goal|Context|Task):\s/,
];

const HUMAN_CS =
  /^(?![a-z0-9]+(?:-[a-z0-9]+)+\b)[a-z]|^(?:[A-Z']{2,}[\s,.!?]+){3}/;
const HUMAN_CI =
  /[?!]{2,}|\[Image #\d+\]|\b(?:plz|pls|u|ur|idk|idc|wtf|tf|bro|lol|yk|im|dont|cant|wont|didnt|isnt|ok|okay|yeah|nah|hmm|ty|thx)\b/i;

export function classifyTurnAuthor(
  text: string,
  meta?: { isFirstTurn?: boolean; forceSystem?: boolean },
): TurnAuthor {
  const t = String(text ?? "").trim();
  if (!t) return "system_noise";
  if (NOT_TYPED_PATTERNS.some((re) => re.test(t))) return "system_noise";
  if (meta?.forceSystem) return "agent_prompt";
  if (/^human\s+here\b|^FOLLOW-UP VERBATIM FROM USER\b/i.test(t)) return "human";
  if (AGENT_TURN_PATTERNS.some((re) => re.test(t))) return "agent_prompt";
  const humanish = HUMAN_CS.test(t) || HUMAN_CI.test(t);
  if (!humanish && /^[A-Z][a-z]+(?:-[a-z0-9]+)+\b/.test(t)) {
    return "agent_prompt";
  }
  if (meta?.isFirstTurn && LAUNCH_PATTERNS.some((re) => re.test(t))) {
    return "agent_prompt";
  }
  return "human";
}

function iso(v: unknown): string | null {
  if (v == null || v === "") return null;
  if (typeof v === "number") {
    return new Date(v < 1e12 ? v * 1000 : v).toISOString();
  }
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function clip(s: string, n: number): string {
  const str = String(s ?? "");
  return str.length > n ? str.slice(0, n) + "..." : str;
}

function sanitizeRepoHint(
  cwd: unknown,
  tally?: RedactionSummary,
): string {
  if (!cwd || typeof cwd !== "string") return "";
  const clean = redact(cwd, tally)
    .replace(/^\/(?:Users|home)\/\[me\]\/?/, "~/")
    .replace(/^[A-Za-z]:\\Users\\\[me\]\\?/, "~/");
  return clean.slice(0, 120);
}

function isHeatedText(text: string): boolean {
  const t = String(text ?? "").trim();
  if (!t) return false;
  if (/[?!]{2,}/.test(t)) return true;
  if (
    /\b(?:wtf|fuck\w*|shit\w*|broken|stop retrying|stop guessing|why did you|completely wrong|still failing)\b/i.test(
      t,
    )
  ) {
    return true;
  }
  const letters = t.replace(/[^A-Za-z]/g, "");
  return letters.length >= 12 && letters === letters.toUpperCase();
}

function isQuestionText(text: string): boolean {
  const t = String(text ?? "").trim();
  if (!t) return false;
  const tail = t.slice(-220);
  if (/\?\s*["')\]*_`]*$/.test(tail)) return true;
  if (
    /\b(?:should i|would you like|which option|want me to|please confirm|let me know if)\b/i.test(
      tail,
    )
  ) {
    return true;
  }
  return false;
}

function detectConfigEditPath(
  rawName: string,
  inputObj: Record<string, unknown> | null,
  tally?: RedactionSummary,
): string | null {
  const name = rawName.toLowerCase();
  if (
    !/edit|write|patch|replace|multi_edit|bash|shell|exec|run_command/.test(
      name,
    )
  ) {
    return null;
  }
  const candPath =
    inputObj &&
    (inputObj.file_path ??
      inputObj.path ??
      inputObj.TargetFile ??
      inputObj.Path ??
      inputObj.command ??
      inputObj.CommandLine ??
      inputObj.cmd);
  if (typeof candPath !== "string") return null;
  const m =
    /(?:CLAUDE\.md|AGENTS\.md|SKILL\.md|\.claude\/[^\s"']+|hooks?\/[^\s"']+|settings\.json|mcp\.json)/i.exec(
      candPath,
    );
  if (!m) return null;
  return redact(m[0], tally).slice(0, 100);
}

const NON_ZERO_EXIT_RE =
  /\b(?:exit(?:ed)?\s+(?:with\s+)?(?:code|status)|return\s+code)\s*[:=]?\s*[1-9]\d*\b/i;
const JSON_NON_ZERO_EXIT_RE =
  /"(?:exit_?code|exitCode|statusCode)"\s*:\s*[1-9]\d*/;

function extractToolResultText(val: unknown): string {
  if (typeof val === "string") return val;
  if (Array.isArray(val)) {
    return val
      .map((b) =>
        typeof b === "string"
          ? b
          : b && typeof (b as { text?: unknown }).text === "string"
            ? String((b as { text: string }).text)
            : "",
      )
      .join("\n");
  }
  if (val && typeof val === "object") {
    const obj = val as Record<string, unknown>;
    if (typeof obj.text === "string") return obj.text;
    if (typeof obj.output === "string") return obj.output;
    try {
      return JSON.stringify(val);
    } catch {
      return "";
    }
  }
  return "";
}

function isErrorToolResult(blockOrObj: Record<string, unknown> | null): boolean {
  if (!blockOrObj || typeof blockOrObj !== "object") return false;
  if (blockOrObj.is_error === true || blockOrObj.isError === true) return true;
  if (
    typeof blockOrObj.status === "string" &&
    /^(?:error|failed)$/i.test(blockOrObj.status)
  ) {
    return true;
  }
  if (typeof blockOrObj.exit_code === "number" && blockOrObj.exit_code !== 0) {
    return true;
  }
  if (typeof blockOrObj.exitCode === "number" && blockOrObj.exitCode !== 0) {
    return true;
  }
  const txt = extractToolResultText(
    blockOrObj.content ??
      blockOrObj.output ??
      blockOrObj.tool_result ??
      blockOrObj.result,
  );
  if (!txt) return false;
  if (NON_ZERO_EXIT_RE.test(txt) || JSON_NON_ZERO_EXIT_RE.test(txt)) {
    return true;
  }
  return /"is_error"\s*:\s*true/i.test(txt);
}

export function unwrapAntigravityUser(raw: string): string {
  const s = String(raw ?? "");
  const matches = [
    ...s.matchAll(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/g),
  ];
  if (matches.length) {
    return matches
      .map((m) => m[1].trim())
      .filter(Boolean)
      .join("\n\n");
  }
  const stripped = s
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, "")
    .trim();
  if (/^The following is a\b[^\n]{0,40}\bnot actually sent by the user/i.test(stripped)) {
    return "";
  }
  return stripped;
}

function unwrapSubagentArgString(v: unknown): string {
  if (typeof v !== "string") return "";
  let s = v.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === "string") s = parsed;
    } catch {
      s = s
        .slice(1, -1)
        .replace(/\\n/g, "\n")
        .replace(/\\t/g, "\t")
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, "\\");
    }
  } else if (s.startsWith('"') && s.includes("\\n")) {
    s = s
      .slice(1)
      .replace(/\\n/g, "\n")
      .replace(/\\t/g, "\t")
      .replace(/\\"/g, '"');
  }
  return s.trim();
}

export interface MutableSessionState {
  filePath: string;
  baseName: string;
  isSubagentFile: boolean;
  format: RuntimeSource | null;
  rawSessionId: string | null;
  parentSessionId: string | null;
  inferredSenderParentId: string | null;
  forkedFromId: string | null;
  agyId: string | null;
  title: string;
  rawPromptTitle: string;
  claudeCustomTitle: string;
  claudeAiTitle: string;
  claudeSummary: string;
  titleFromHuman: boolean;
  repoHint: string;
  cwd: string;
  model: string;
  branch: string;
  startedAt: string | null;
  lastActivityAt: string | null;
  humanTurnsCount: number;
  aiTurnsCount: number;
  toolCallsCount: number;
  shellErrorsCount: number;
  compactions: number;
  tally: RedactionSummary;
  spawnedChildIds: Set<string>;
  pendingSubagentRoles: Array<{ callId?: string; role: string }>;
  spawnedChildRoles: Map<string, string>;
  messagedTargetIds: Set<string>;
  turns: IngestedTurn[];
  pendingAiMsgs: string[];
  pendingAiTs: string | null;
  pendingToolNames: string[];
  pendingToolReceipts: string[];
  pendingToolCount: number;
  pendingShellErrorCount: number;
  pendingConfigEdits: string[];
  lastOrdinal: number;
  transcriptMode?: boolean;
}

function createMutableSessionState(
  filePath: string,
  forcedFormat: RuntimeSource | null = null,
): MutableSessionState {
  const baseName = basename(filePath, ".jsonl");
  const isSubagentFile =
    /^agent-/i.test(baseName) || /[/\\]subagents[/\\]/i.test(filePath);
  const parentFolderUuidMatch =
    /[/\\]([0-9a-f]{8}-[0-9a-f-]{27})(?:[/\\]subagents)?[/\\][^/\\]+$/i.exec(
      filePath,
    );
  const agyUuidMatch =
    /[/\\]([0-9a-f]{8}-[0-9a-f-]{27})(?:[/\\][^/\\]+)*[/\\]transcript\.jsonl$/i.exec(
      filePath,
    );
  const agyFallbackMatch =
    /[/\\]brain[/\\]([A-Za-z0-9_-]{3,64})(?:[/\\][^/\\]+)*[/\\]transcript\.jsonl$/i.exec(
      filePath,
    );
  const codexRolloutUuidMatch =
    /^rollout-\d{4}-\d{2}-\d{2}T[\d-]+-([0-9a-f]{8}-[0-9a-f-]{27})$/i.exec(
      baseName,
    );
  const looksCodexPath =
    forcedFormat === "codex" ||
    /[/\\]\.codex[/\\]/i.test(filePath) ||
    /^rollout-/i.test(baseName);

  let agyId: string | null = null;
  if (baseName === "transcript") {
    if (agyUuidMatch) agyId = "agy-" + agyUuidMatch[1];
    else if (agyFallbackMatch) agyId = "agy-" + agyFallbackMatch[1];
    else {
      const parentDir = basename(dirname(filePath));
      agyId = parentDir ? "agy-" + parentDir : "agy-" + baseName;
    }
  }

  return {
    filePath,
    baseName,
    isSubagentFile,
    format: forcedFormat,
    rawSessionId:
      looksCodexPath && codexRolloutUuidMatch ? codexRolloutUuidMatch[1] : null,
    parentSessionId:
      isSubagentFile && parentFolderUuidMatch ? parentFolderUuidMatch[1] : null,
    inferredSenderParentId: null,
    forkedFromId: null,
    agyId,
    title: "",
    rawPromptTitle: "",
    claudeCustomTitle: "",
    claudeAiTitle: "",
    claudeSummary: "",
    titleFromHuman: false,
    repoHint: "",
    cwd: "",
    model: "",
    branch: "",
    startedAt: null,
    lastActivityAt: null,
    humanTurnsCount: 0,
    aiTurnsCount: 0,
    toolCallsCount: 0,
    shellErrorsCount: 0,
    compactions: 0,
    tally: createRedactionTally(),
    spawnedChildIds: new Set<string>(),
    pendingSubagentRoles: [],
    spawnedChildRoles: new Map<string, string>(),
    messagedTargetIds: new Set<string>(),
    turns: [],
    pendingAiMsgs: [],
    pendingAiTs: null,
    pendingToolNames: [],
    pendingToolReceipts: [],
    pendingToolCount: 0,
    pendingShellErrorCount: 0,
    pendingConfigEdits: [],
    lastOrdinal: 0,
  };
}

function recordTimestamp(st: MutableSessionState, tsRaw: unknown): string | null {
  const t = iso(tsRaw);
  if (!t) return null;
  if (!st.startedAt || t < st.startedAt) st.startedAt = t;
  if (!st.lastActivityAt || t > st.lastActivityAt) st.lastActivityAt = t;
  return t;
}

function compactReceiptList(raw: string[]): string[] {
  if (!raw.length) return [];
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const item of raw) {
    const clean = item.replace(/\s+/g, " ").trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    deduped.push(clean);
  }
  const priority = (r: string): number => {
    if (r.startsWith("OK(")) return 0;
    if (r.startsWith("ERR(")) return 1;
    if (r.startsWith("notion:")) return 2;
    if (r.startsWith("send_message(")) return 3;
    if (r.startsWith("invoke_subagent(")) return 4;
    if (r.startsWith("edit(")) return 5;
    if (r.startsWith("read(")) return 6;
    return 7;
  };
  const indexed = deduped.map((r, idx) => ({ r, idx, p: priority(r) }));
  indexed.sort((a, b) => (a.p !== b.p ? a.p - b.p : b.idx - a.idx));
  const top = indexed.slice(0, 14).sort((a, b) => a.idx - b.idx);
  return top.map((x) => x.r);
}

function flushPendingAi(st: MutableSessionState): void {
  if (
    !st.pendingAiMsgs.length &&
    st.pendingToolCount === 0 &&
    st.pendingShellErrorCount === 0
  ) {
    return;
  }
  const combined = st.transcriptMode
    ? st.pendingAiMsgs.join("\n\n").trim()
    : st.pendingAiMsgs.slice(-6).join("\n").trim();
  const toolReceipts = compactReceiptList(st.pendingToolReceipts);
  const fallbackReceiptText =
    toolReceipts.length > 0
      ? toolReceipts.slice(0, 5).join(" · ")
      : `[Executed ${st.pendingToolCount} tool calls${st.pendingShellErrorCount ? `, ${st.pendingShellErrorCount} errors` : ""}]`;
  const text = combined || fallbackReceiptText;
  st.aiTurnsCount++;
  st.turns.push({
    turnIdx: st.turns.length,
    role: "ai",
    author: "agent_prompt",
    text: clip(text, st.transcriptMode ? 12_000 : 3200),
    ts: st.pendingAiTs || st.lastActivityAt || new Date().toISOString(),
    toolCallCount: st.pendingToolCount,
    shellErrorCount: st.pendingShellErrorCount,
    toolNames: [...new Set(st.pendingToolNames)].slice(0, 8),
    ...(toolReceipts.length > 0 ? { toolReceipts } : {}),
    configEdits: [...new Set(st.pendingConfigEdits)],
    isQuestion: isQuestionText(combined),
    isHeated: false,
  });
  st.pendingAiMsgs = [];
  st.pendingAiTs = null;
  st.pendingToolNames = [];
  st.pendingToolReceipts = [];
  st.pendingToolCount = 0;
  st.pendingShellErrorCount = 0;
  st.pendingConfigEdits = [];
}

function pushUserTurn(
  st: MutableSessionState,
  rawText: string,
  ts: string | null,
  forceSystem = false,
): void {
  const clean = sanitizeText(rawText, st.tally, {
    preservePaste: Boolean(st.transcriptMode),
  });
  if (!clean) return;
  const author = classifyTurnAuthor(clean, {
    isFirstTurn: st.turns.length === 0,
    forceSystem,
  });
  if (author === "system_noise") return;

  flushPendingAi(st);

  if (author === "agent_prompt") {
    if (!st.rawPromptTitle) st.rawPromptTitle = clean.replace(/\s+/g, " ");
    if (!st.title) st.title = clip(clean.replace(/\s+/g, " "), 80);
    st.turns.push({
      turnIdx: st.turns.length,
      role: "system",
      author: "agent_prompt",
      text: clip(clean, st.transcriptMode ? 12_000 : 3200),
      ts: ts || st.lastActivityAt || new Date().toISOString(),
      toolCallCount: 0,
      shellErrorCount: 0,
      toolNames: [],
      configEdits: [],
      isQuestion: false,
      isHeated: false,
    });
    return;
  }

  st.humanTurnsCount++;
  if (!st.rawPromptTitle || !st.titleFromHuman) {
    st.rawPromptTitle = clean.replace(/\s+/g, " ");
  }
  if (!st.title || !st.titleFromHuman) {
    st.title = clip(clean.replace(/\s+/g, " "), 80);
    st.titleFromHuman = true;
  }
  st.turns.push({
    turnIdx: st.turns.length,
    role: "human",
    author: "human",
    text: clip(clean, st.transcriptMode ? 12_000 : 2400),
    ts: ts || st.lastActivityAt || new Date().toISOString(),
    toolCallCount: 0,
    shellErrorCount: 0,
    toolNames: [],
    configEdits: [],
    isQuestion: isQuestionText(clean),
    isHeated: isHeatedText(clean),
  });
}

function detectFormatFromLine(
  obj: Record<string, unknown>,
  filePath: string,
): RuntimeSource {
  if (
    obj.type === "session_meta" ||
    obj.type === "response_item" ||
    obj.type === "turn_context" ||
    obj.type === "event_msg" ||
    obj.type === "compacted"
  ) {
    return "codex";
  }
  if (
    obj.type === "USER_INPUT" ||
    obj.type === "PLANNER_RESPONSE" ||
    obj.type === "TOOL_RESULT" ||
    obj.type === "GENERIC" ||
    obj.type === "SYSTEM_MESSAGE"
  ) {
    return "antigravity";
  }
  if (
    obj.type === "assistant" ||
    obj.type === "user" ||
    obj.type === "system" ||
    obj.type === "custom-title" ||
    obj.type === "agent-name" ||
    obj.type === "ai-title" ||
    obj.type === "summary" ||
    obj.sessionId
  ) {
    return "claude_code";
  }
  if (/[/\\]\.codex[/\\]|rollout-/i.test(filePath)) return "codex";
  if (/antigravity|transcript\.jsonl$/i.test(filePath)) return "antigravity";
  return "claude_code";
}

function ccText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  if (
    content.some(
      (b) => b && typeof b === "object" && (b as { type?: string }).type === "tool_result",
    )
  ) {
    return "";
  }
  return content
    .map((b) =>
      b &&
      typeof b === "object" &&
      (b as { type?: string }).type === "text" &&
      typeof (b as { text?: unknown }).text === "string"
        ? (b as { text: string }).text
        : "",
    )
    .join("\n")
    .trim();
}

function shortPathLabel(raw: string): string {
  const clean = String(raw || "").trim().replace(/^['"]|['"]$/g, "");
  if (!clean) return "";
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts.length >= 2 ? parts.slice(-2).join("/") : parts[0] || clean;
}

function summarizeToolCallReceipt(
  rawName: string,
  inputObj: Record<string, unknown> | null,
  tally: RedactionSummary,
): string | null {
  const nm = String(rawName || "").trim();
  const lower = nm.toLowerCase();
  if (!nm || !inputObj) return null;

  const cleanStr = (v: unknown, max = 96): string => {
    if (typeof v !== "string") return "";
    return redact(v.replace(/\s+/g, " ").trim(), tally).slice(0, max);
  };

  if (/run_command|bash|shell|exec_command|local_shell_call/.test(lower)) {
    const cmd = cleanStr(
      inputObj.CommandLine ?? inputObj.command ?? inputObj.cmd,
      100,
    );
    return cmd ? `cmd("${cmd}")` : null;
  }

  if (lower === "call_mcp_tool" || /notion/.test(lower)) {
    const server = String(inputObj.ServerName ?? inputObj.server ?? "").toLowerCase();
    const tool = String(inputObj.ToolName ?? inputObj.tool ?? nm);
    if (server === "notion" || /notion/i.test(tool)) {
      const args = (inputObj.Arguments as Record<string, unknown>) || inputObj;
      let target = cleanStr(
        args?.id ?? args?.page_id ?? args?.query ?? args?.data_source_id,
        64,
      );
      if (!target && Array.isArray(args?.pages) && args.pages[0]) {
        const p0 = args.pages[0] as Record<string, unknown>;
        const props = p0.properties as Record<string, unknown> | undefined;
        target = cleanStr(props?.Name ?? props?.title ?? "", 64);
      }
      return target ? `notion:${tool}(${target})` : `notion:${tool}()`;
    }
    return null;
  }

  if (/send_message|sendmessage|send_input/.test(lower)) {
    const tgt = cleanStr(
      inputObj.Recipient ??
        inputObj.recipient ??
        inputObj.to ??
        inputObj.target ??
        inputObj.session,
      36,
    );
    const msg = cleanStr(
      inputObj.Message ?? inputObj.message ?? inputObj.content ?? inputObj.Input,
      84,
    );
    if (tgt || msg) {
      return `send_message(to=${tgt || "peer"}: "${msg}")`;
    }
    return null;
  }

  if (/invoke_subagent|^agent$/.test(lower)) {
    const role = cleanStr(
      unwrapSubagentArgString(inputObj.Role ?? inputObj.role ?? inputObj.description),
      64,
    );
    return role ? `invoke_subagent("${role}")` : null;
  }

  if (/^(?:write_file|edit_file|write|edit|multiedit|apply_patch|replace_file_content|multi_replace_file_content)$/.test(lower)) {
    const p = cleanStr(
      inputObj.Path ??
        inputObj.TargetFile ??
        inputObj.file_path ??
        inputObj.path,
      120,
    );
    const label = shortPathLabel(p);
    return label ? `edit(${label})` : null;
  }

  if (/^(?:read_file|read|view_file)$/.test(lower)) {
    const p = cleanStr(
      inputObj.Path ??
        inputObj.AbsolutePath ??
        inputObj.file_path ??
        inputObj.path,
      120,
    );
    if (/(?:SKILL|BRIEF|PLAN|AGENTS|CLAUDE|README)\.md$/i.test(p)) {
      return `read(${shortPathLabel(p)})`;
    }
    return null;
  }

  return null;
}

const HIGH_SIGNAL_OK_RE =
  /(?:\bpass(?:ed|ing)?\s+\d+|\b\d+\/\d+\s+pass(?:ed|ing)?|\bfail\s+0\b|\btests?\s+\d+|✓\s*(?:Compiled|Ready)|✔\s*\d+|Ready in \d+ms|"url"\s*:\s*"https:\/\/app\.notion\.com\/[^"]+"|Message sent to [^\n]+|\[(?:main|feat\/[^\s\]]+)\s+[0-9a-f]{6,}\]|Command exited with code 0|exit(?:ed with)? code 0)/i;

function summarizeToolResultReceipt(
  rawText: string,
  isErr: boolean,
  tally: RedactionSummary,
): string | null {
  if (!rawText) return null;
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  if (isErr) {
    const lines = trimmed
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !/^(?:Created At|Completed At):/i.test(l));
    const errLine =
      lines.find((l) => /error|fail|exception|exited with code|denied|not found/i.test(l)) ??
      lines[0] ??
      "";
    const clean = redact(errLine.replace(/\s+/g, " "), tally).slice(0, 100);
    return clean ? `ERR("${clean}")` : null;
  }

  const m = HIGH_SIGNAL_OK_RE.exec(trimmed);
  if (!m) return null;
  const start = Math.max(0, trimmed.lastIndexOf("\n", m.index) + 1);
  const endIdx = trimmed.indexOf("\n", m.index + m[0].length);
  const line = trimmed.slice(start, endIdx >= 0 ? endIdx : start + 140).trim();
  const clean = redact((line || m[0]).replace(/\s+/g, " "), tally).slice(0, 110);
  return clean ? `OK("${clean}")` : null;
}

function recordToolUse(
  st: MutableSessionState,
  rawName: string,
  inputObj: Record<string, unknown> | null,
  ts: string | null,
): void {
  st.toolCallsCount++;
  st.pendingToolCount++;
  if (rawName) st.pendingToolNames.push(rawName);
  if (ts && !st.pendingAiTs) st.pendingAiTs = ts;
  const cfg = detectConfigEditPath(rawName, inputObj, st.tally);
  if (cfg) st.pendingConfigEdits.push(cfg);
  const receipt = summarizeToolCallReceipt(rawName, inputObj, st.tally);
  if (receipt && st.pendingToolReceipts.length < 48) {
    st.pendingToolReceipts.push(receipt);
  }
  const nameLower = rawName.toLowerCase();
  if (/sendmessage|send_message|send_input/.test(nameLower) && inputObj) {
    const tgt =
      inputObj.to ??
      inputObj.recipient ??
      inputObj.Recipient ??
      inputObj.session ??
      inputObj.target;
    if (typeof tgt === "string" && tgt.trim()) {
      const clean = tgt.trim();
      st.messagedTargetIds.add(
        st.format === "antigravity"
          ? "agy-" + clean.replace(/^agy-/, "")
          : clean,
      );
    }
  }
}

export function processJsonlLine(st: MutableSessionState, line: string): void {
  if (!line || line[0] !== "{") return;
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return;
  }
  if (!o || typeof o !== "object") return;

  if (!st.format) {
    st.format = detectFormatFromLine(o, st.filePath);
  }

  if (st.format === "claude_code") {
    const ts = recordTimestamp(st, o.timestamp);
    if (!st.cwd && typeof o.cwd === "string") {
      st.cwd = sanitizeRepoHint(o.cwd, st.tally);
      if (!st.repoHint) st.repoHint = st.cwd;
    }
    if (!st.branch && typeof o.gitBranch === "string") {
      st.branch = redact(o.gitBranch, st.tally).slice(0, 64);
    }
    if (typeof o.sessionId === "string" && o.sessionId) {
      if (st.isSubagentFile || o.isSidechain) {
        if (o.sessionId !== st.baseName && !st.parentSessionId) {
          st.parentSessionId = o.sessionId;
        }
      } else if (!st.rawSessionId) {
        st.rawSessionId = o.sessionId;
      }
    }
    if (o.type === "system" && o.subtype === "compact_boundary") {
      st.compactions++;
      return;
    }
    if (o.type === "custom-title" && typeof o.customTitle === "string") {
      const cleanCustom = sanitizeText(o.customTitle, st.tally).trim();
      if (cleanCustom) st.claudeCustomTitle = cleanCustom;
      return;
    }
    if (o.type === "agent-name" && typeof o.agentName === "string") {
      const cleanName = sanitizeText(o.agentName, st.tally).trim();
      if (cleanName && !st.claudeCustomTitle) st.claudeCustomTitle = cleanName;
      return;
    }
    if (o.type === "ai-title" && typeof o.aiTitle === "string") {
      const cleanAi = sanitizeText(o.aiTitle, st.tally).trim();
      if (cleanAi) st.claudeAiTitle = cleanAi;
      return;
    }
    if (o.type === "summary" && typeof o.summary === "string") {
      const cleanSum = sanitizeText(o.summary, st.tally).trim();
      if (cleanSum) st.claudeSummary = cleanSum;
      return;
    }
    const msg = o.message as Record<string, unknown> | undefined;
    if (o.type === "assistant" && msg && Array.isArray(msg.content)) {
      if (!st.model && typeof msg.model === "string") {
        st.model = redact(msg.model, st.tally).slice(0, 64);
      }
      const texts: string[] = [];
      for (const b of msg.content as Array<Record<string, unknown>>) {
        if (!b) continue;
        if (b.type === "text" && typeof b.text === "string") {
          texts.push(b.text);
        } else if (b.type === "tool_use") {
          recordToolUse(
            st,
            String(b.name ?? ""),
            (b.input as Record<string, unknown>) ?? null,
            ts,
          );
        }
      }
      const joined = texts.join("\n").trim();
      if (joined) {
        st.pendingAiMsgs.push(
          sanitizeText(joined, st.tally, {
            preservePaste: Boolean(st.transcriptMode),
          }),
        );
      }
      if (ts) st.pendingAiTs = ts;
      if (
        st.transcriptMode &&
        (joined.length >= 40 || st.pendingToolCount >= 12)
      ) {
        flushPendingAi(st);
      }
      return;
    }

    if (o.type === "user" && msg) {
      if (Array.isArray(msg.content)) {
        const results = (msg.content as Array<Record<string, unknown>>).filter(
          (b) => b && b.type === "tool_result",
        );
        if (results.length > 0) {
          const anyErr = results.some((r) => isErrorToolResult(r));
          if (anyErr) {
            st.shellErrorsCount++;
            st.pendingShellErrorCount++;
          }
          for (const r of results) {
            const txt = extractToolResultText(r.content);
            const rErr = isErrorToolResult(r);
            const resRec = summarizeToolResultReceipt(txt, rErr, st.tally);
            if (resRec && st.pendingToolReceipts.length < 48) {
              st.pendingToolReceipts.push(resRec);
            }
            for (const mSub of txt.matchAll(
              /"agentId"\s*:\s*"([A-Za-z0-9_-]{3,64})"/gi,
            )) {
              st.spawnedChildIds.add(mSub[1]);
            }
          }
          return;
        }
      }
      const rawText = ccText(msg.content);
      if (!rawText) return;
      if (
        /^This session is being continued from a previous conversation/i.test(
          rawText.trim(),
        )
      ) {
        st.compactions++;
        return;
      }
      if (o.isMeta) return;
      if (st.isSubagentFile) {
        pushUserTurn(st, rawText, ts, true);
        return;
      }
      const src = o.promptSource ?? o.source;
      const rawOrigin = o.turnOrigin ?? o.origin;
      const originKind =
        typeof rawOrigin === "string"
          ? rawOrigin
          : rawOrigin &&
              typeof rawOrigin === "object" &&
              typeof (rawOrigin as { kind?: unknown }).kind === "string"
            ? String((rawOrigin as { kind: string }).kind)
            : null;
      if (
        originKind === "task-notification" ||
        originKind === "system" ||
        originKind === "agent"
      ) {
        if (st.transcriptMode) {
          pushUserTurn(st, rawText, ts, true);
        }
        return;
      }
      const typed =
        src === "typed" ||
        src === "queued" ||
        originKind === "human" ||
        (src == null && originKind == null);
      if (!typed) return;
      pushUserTurn(st, rawText, ts, false);
      return;
    }
    return;
  }

  if (st.format === "codex") {
    const p = (o.payload as Record<string, unknown>) || {};
    const ts = recordTimestamp(st, o.timestamp || p.timestamp);
    if (o.type === "session_meta") {
      if (p.id && !st.rawSessionId) st.rawSessionId = String(p.id);
      if (p.cwd && !st.cwd) {
        st.cwd = sanitizeRepoHint(p.cwd, st.tally);
        if (!st.repoHint) st.repoHint = st.cwd;
      }
      if (p.model && !st.model) {
        st.model = redact(String(p.model), st.tally).slice(0, 64);
      }
      const git = p.git as Record<string, unknown> | undefined;
      if (git?.branch && !st.branch) {
        st.branch = redact(String(git.branch), st.tally).slice(0, 64);
      }
      if (p.forked_from_id && !st.forkedFromId) {
        st.forkedFromId = String(p.forked_from_id);
      }
      if (p.parent_session_id && !st.parentSessionId) {
        st.parentSessionId = String(p.parent_session_id);
      }
      return;
    }
    if (o.type === "turn_context") {
      if (p.cwd && !st.cwd) {
        st.cwd = sanitizeRepoHint(p.cwd, st.tally);
        if (!st.repoHint) st.repoHint = st.cwd;
      }
      if (p.model && !st.model) {
        st.model = redact(String(p.model), st.tally).slice(0, 64);
      }
      return;
    }
    if (
      o.type === "compacted" ||
      (o.type === "event_msg" &&
        (p.type === "context_compacted" || p.type === "compaction"))
    ) {
      st.compactions++;
      return;
    }
    if (o.type === "response_item") {
      if (
        p.type === "function_call" ||
        p.type === "local_shell_call" ||
        p.type === "custom_tool_call"
      ) {
        let parsedArgs: Record<string, unknown> | null = null;
        if (typeof p.arguments === "string") {
          try {
            parsedArgs = JSON.parse(p.arguments) as Record<string, unknown>;
          } catch {
            parsedArgs = null;
          }
        } else if (p.arguments && typeof p.arguments === "object") {
          parsedArgs = p.arguments as Record<string, unknown>;
        } else if (p.action && typeof p.action === "object") {
          parsedArgs = p.action as Record<string, unknown>;
        }
        recordToolUse(
          st,
          String(p.name || p.type || ""),
          parsedArgs,
          ts,
        );
        return;
      }
      if (
        p.type === "function_call_output" ||
        p.type === "local_shell_call_output" ||
        p.type === "custom_tool_call_output"
      ) {
        const isErr = isErrorToolResult({
          output: p.output,
          status: p.status,
          exit_code: p.exit_code,
        });
        if (isErr) {
          st.shellErrorsCount++;
          st.pendingShellErrorCount++;
        }
        const outTxt = extractToolResultText(p.output);
        const codexRec = summarizeToolResultReceipt(outTxt, isErr, st.tally);
        if (codexRec && st.pendingToolReceipts.length < 48) {
          st.pendingToolReceipts.push(codexRec);
        }
        for (const mChild of outTxt.matchAll(
          /"(?:agent_id|session_id|conversationId)"\s*:\s*"([A-Za-z0-9_-]{3,64})"/gi,
        )) {
          st.spawnedChildIds.add(mChild[1]);
        }
        return;
      }
      if (p.type === "message") {
        const blocks = Array.isArray(p.content) ? p.content : [];
        const text = blocks
          .map((b) =>
            b && typeof (b as { text?: unknown }).text === "string"
              ? String((b as { text: string }).text)
              : "",
          )
          .join("\n")
          .trim();
        if (!text) return;
        if (p.role === "user") {
          pushUserTurn(st, text, ts, false);
        } else if (p.role === "assistant") {
          st.pendingAiMsgs.push(
            sanitizeText(text, st.tally, {
              preservePaste: Boolean(st.transcriptMode),
            }),
          );
          st.pendingAiTs = ts || st.pendingAiTs;
          if (
            st.transcriptMode &&
            (text.length >= 40 || st.pendingToolCount >= 12)
          ) {
            flushPendingAi(st);
          }
        }
      }
    }
    return;
  }

  if (st.format === "antigravity") {
    const ts = recordTimestamp(st, o.created_at || o.timestamp);
    if (!st.rawSessionId && o.conversation_id) {
      st.rawSessionId = String(o.conversation_id);
    }
    if (!st.cwd && (o.cwd || o.workspace)) {
      st.cwd = sanitizeRepoHint(o.cwd || o.workspace, st.tally);
      if (!st.repoHint) st.repoHint = st.cwd;
    }
    if (!st.model && (o.model || o.planner_model)) {
      st.model = redact(
        String(o.model || o.planner_model),
        st.tally,
      ).slice(0, 64);
    }
    if (o.type === "COMPACTION") {
      st.compactions++;
      return;
    }
    if (o.type === "SYSTEM_MESSAGE") {
      const rawSys = String(o.content ?? "");
      const mSender =
        /\bsender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![/a-z0-9_-])/i.exec(
          rawSys,
        );
      if (mSender && st.turns.length === 0 && st.humanTurnsCount === 0) {
        const candParent = "agy-" + mSender[1].replace(/^agy-/, "");
        if (
          candParent !== st.agyId &&
          !st.parentSessionId &&
          !st.inferredSenderParentId &&
          !st.spawnedChildIds.has(candParent)
        ) {
          st.inferredSenderParentId = candParent;
        }
      }
      if (rawSys) {
        const contentMatch = /\bcontent=([\s\S]+)$/.exec(rawSys);
        let body = contentMatch ? contentMatch[1] : rawSys;
        body = body
          .replace(/^The following is a\b[^\n]{0,140}to pay attention to\.?/i, "")
          .replace(/<\/?SYSTEM_MESSAGE>/gi, "")
          .replace(/^\[Message\][^\n]*?\bcontent=/i, "")
          .trim();
        const isInternalNoise =
          !body ||
          /^(?:\[plan review|Plan mode is|Task id\s+"|The following is a\b)/i.test(
            body,
          );
        if (!isInternalNoise) {
          if (!st.title) {
            const flat = sanitizeText(body.replace(/\s+/g, " "), st.tally);
            if (flat) st.title = clip(flat, 80);
          }
          const isFoundingSubagentBrief =
            Boolean(mSender) && st.turns.length === 0 && st.humanTurnsCount === 0;
          if (st.transcriptMode || isFoundingSubagentBrief) {
            const prefix = mSender
              ? `[Message from ${mSender[1].slice(0, 8)}]\n`
              : "";
            pushUserTurn(st, `${prefix}${body}`, ts, true);
          }
        }
      }
      return;
    }
    if (o.type === "USER_INPUT") {
      const rawContent = String(o.content ?? "");
      if (!st.cwd) {
        const wsBlock = /Active Workspaces:\s*\n((?:-\s*[^\n]+\n?)+)/.exec(
          rawContent,
        );
        if (wsBlock) {
          const paths = wsBlock[1]
            .split("\n")
            .map((l) => l.replace(/^\s*-\s*/, "").trim())
            .filter(Boolean);
          const specific =
            paths.find((p) => {
              const norm = sanitizeRepoHint(p, st.tally).replace(/\/+$/, "");
              return norm && norm !== "~" && norm !== "/Users/[me]";
            }) || paths[0];
          if (specific) {
            st.cwd = sanitizeRepoHint(specific, st.tally);
            if (!st.repoHint) st.repoHint = st.cwd;
          }
        }
      }
      const isSysWrapped = /<SYSTEM_MESSAGE>/.test(rawContent);
      const mSenderInline =
        /\bsender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![/a-z0-9_-])/i.exec(
          rawContent,
        );
      if (
        mSenderInline &&
        isSysWrapped &&
        st.turns.length === 0 &&
        st.humanTurnsCount === 0 &&
        !st.parentSessionId &&
        !st.inferredSenderParentId
      ) {
        const candParent = "agy-" + mSenderInline[1].replace(/^agy-/, "");
        if (candParent !== st.agyId && !st.spawnedChildIds.has(candParent)) {
          st.inferredSenderParentId = candParent;
        }
      }
      if (o.source && o.source !== "USER_EXPLICIT") return;
      const unwrapped = unwrapAntigravityUser(rawContent);
      if (!isSysWrapped) {
        st.inferredSenderParentId = null;
      }
      pushUserTurn(st, unwrapped, ts, isSysWrapped);
      return;
    }
    if (o.type === "PLANNER_RESPONSE") {
      let sentPeerMsg = false;
      if (Array.isArray(o.tool_calls)) {
        for (const tc of o.tool_calls as Array<Record<string, unknown>>) {
          if (!tc) continue;
          const nm = String(tc.name || tc.tool_name || "");
          const args =
            (tc.args as Record<string, unknown>) ||
            (tc.arguments as Record<string, unknown>) ||
            (tc.input as Record<string, unknown>) ||
            null;
          recordToolUse(st, nm, args, ts);
          if (/invoke_subagent/i.test(nm) && args) {
            const role = unwrapSubagentArgString(args.Role ?? args.role);
            if (role) {
              const callId =
                typeof tc.id === "string"
                  ? tc.id
                  : typeof tc.call_id === "string"
                    ? tc.call_id
                    : undefined;
              st.pendingSubagentRoles.push({ callId, role });
            }
          }
          if (st.transcriptMode && /send_message/i.test(nm) && args) {
            const msgBody = unwrapSubagentArgString(
              args.Message ?? args.message ?? args.content,
            );
            const recip = unwrapSubagentArgString(
              args.Recipient ?? args.recipient ?? args.to,
            );
            if (msgBody) {
              const header = recip
                ? `[Sent to ${recip.slice(0, 12)}]`
                : "[Sent peer message]";
              st.pendingAiMsgs.push(
                sanitizeText(`${header}\n${msgBody}`, st.tally, {
                  preservePaste: true,
                }),
              );
              sentPeerMsg = true;
            }
          }
        }
      }
      const hasProse = typeof o.content === "string" && o.content.trim().length > 0;
      if (hasProse) {
        st.pendingAiMsgs.push(
          sanitizeText(String(o.content), st.tally, {
            preservePaste: Boolean(st.transcriptMode),
          }),
        );
      }
      if (ts) st.pendingAiTs = ts || st.pendingAiTs;
      if (
        st.transcriptMode &&
        (sentPeerMsg ||
          (hasProse && String(o.content).trim().length >= 30) ||
          st.pendingToolCount >= 12)
      ) {
        flushPendingAi(st);
      }
      return;
    }
    if (
      o.type === "GENERIC" ||
      o.type === "TOOL_RESULT" ||
      o.tool_result !== undefined ||
      o.output !== undefined
    ) {
      const agyErr = isErrorToolResult(o);
      if (agyErr) {
        st.shellErrorsCount++;
        st.pendingShellErrorCount++;
      }
      const rawOut = extractToolResultText(
        o.output ?? o.content ?? o.result ?? o.tool_result ?? o,
      );
      const agyRec = summarizeToolResultReceipt(rawOut, agyErr, st.tally);
      if (agyRec && st.pendingToolReceipts.length < 48) {
        st.pendingToolReceipts.push(agyRec);
      }
      const resultCallId =
        typeof o.tool_call_id === "string"
          ? o.tool_call_id
          : typeof o.call_id === "string"
            ? o.call_id
            : "";
      for (const mSub of rawOut.matchAll(
        /"conversationId"\s*:\s*"([A-Za-z0-9_-]{3,64})"/gi,
      )) {
        const childId = "agy-" + mSub[1].replace(/^agy-/, "");
        if (childId !== st.agyId) {
          st.spawnedChildIds.add(childId);
          if (st.inferredSenderParentId === childId) {
            st.inferredSenderParentId = null;
          }
          if (st.pendingSubagentRoles.length > 0) {
            let matchedRole: string | undefined;
            if (resultCallId) {
              const idx = st.pendingSubagentRoles.findIndex(
                (r) => r.callId === resultCallId,
              );
              if (idx >= 0) {
                matchedRole = st.pendingSubagentRoles.splice(idx, 1)[0]?.role;
              }
            }
            if (!matchedRole) {
              matchedRole = st.pendingSubagentRoles.shift()?.role;
            }
            if (matchedRole) {
              st.spawnedChildRoles.set(
                childId,
                sanitizeText(matchedRole, st.tally).slice(0, 96),
              );
            }
          }
        }
      }
    }
  }
}

export function chunkTurnsIntoWindows(
  sessionId: string,
  turns: IngestedTurn[],
  fallbackIso: string,
  maxTurnsPerWindow = DEFAULT_WINDOW_MAX_TURNS,
  maxCharsPerWindow = DEFAULT_WINDOW_MAX_CHARS,
): TranscriptWindow[] {
  if (!turns.length) return [];

  const slices: IngestedTurn[][] = [];
  let cur: IngestedTurn[] = [];
  let curChars = 0;

  for (const t of turns) {
    const tLen = t.text.length + 40;
    if (
      cur.length > 0 &&
      (cur.length >= maxTurnsPerWindow || curChars + tLen > maxCharsPerWindow)
    ) {
      slices.push(cur);
      cur = [];
      curChars = 0;
    }
    cur.push(t);
    curChars += tLen;
  }
  if (cur.length) slices.push(cur);

  return slices.map((slice, seq) => {
    const turnStart = slice[0].turnIdx;
    const turnEnd = slice[slice.length - 1].turnIdx;
    const observedAt = slice[slice.length - 1].ts || fallbackIso;
    const humanTurns = slice.filter((t) => t.role === "human");
    const humanChars = humanTurns.reduce((s, t) => s + t.text.length, 0);
    const aiChars = slice
      .filter((t) => t.role === "ai")
      .reduce((s, t) => s + t.text.length, 0);
    const toolCallCount = slice.reduce((s, t) => s + t.toolCallCount, 0);
    const shellErrorCount = slice.reduce((s, t) => s + t.shellErrorCount, 0);
    const configEdits = [
      ...new Set(slice.flatMap((t) => t.configEdits)),
    ].slice(0, 10);

    const formattedLines = slice.map((t) => {
      const label =
        t.role === "human"
          ? `HUMAN[${t.turnIdx}]`
          : t.role === "ai"
            ? `AI[${t.turnIdx}]`
            : `SYSTEM[${t.turnIdx}]`;
      const receiptPart =
        t.toolReceipts && t.toolReceipts.length > 0
          ? ` | receipts: ${t.toolReceipts.join("; ").slice(0, 1400)}`
          : "";
      const actionNote =
        t.toolCallCount > 0 || receiptPart
          ? ` [tools=${t.toolCallCount}, errors=${t.shellErrorCount}${receiptPart}]`
          : "";
      return `${label}${actionNote}: ${t.text.replace(/\s+/g, " ").trim()}`;
    });

    const transcriptText = formattedLines.join("\n");
    const contentHash = createHash("sha256")
      .update(`${sessionId}::${seq}::${transcriptText}`)
      .digest("hex");

    const rawExcerpt = humanTurns
      .slice(-2)
      .map((t) => t.text.slice(0, 320))
      .join(" | ")
      .slice(0, 640);

    return {
      sessionId,
      windowSeq: seq,
      contentHash,
      turnStart,
      turnEnd,
      observedAt,
      turns: slice,
      humanTurns,
      humanChars,
      aiChars,
      toolCallCount,
      shellErrorCount,
      configEdits,
      rawExcerpt,
      transcriptText,
    };
  });
}

function walkJsonlFiles(
  dir: string,
  out: Array<{ path: string; mtimeMs: number; size: number }>,
  seenDirs = new Set<string>(),
): void {
  let real: string;
  try {
    real = realpathSync(dir);
  } catch {
    return;
  }
  if (seenDirs.has(real)) return;
  seenDirs.add(real);

  let entries;
  try {
    entries = readdirSync(real, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    const name = ent.name;
    if (name === "node_modules" || name === ".git" || name === "chunks") {
      continue;
    }
    const p = join(real, name);
    if (/[\\/]logs[\\/]chunks(?:[\\/]|$)/i.test(p)) continue;
    if (ent.isDirectory()) {
      walkJsonlFiles(p, out, seenDirs);
    } else if (
      ent.isFile() &&
      name.endsWith(".jsonl") &&
      name !== "transcript_full.jsonl"
    ) {
      try {
        const s = statSync(p);
        out.push({ path: p, mtimeMs: s.mtimeMs, size: s.size });
      } catch {
        // Ignore transient stat failure
      }
    }
  }
}

function extractSkippedHeadMetadata(fd: number, st: MutableSessionState): void {
  try {
    const headBytes = 16_384;
    const buf = Buffer.allocUnsafe(headBytes);
    const n = readSync(fd, buf, 0, headBytes, 0);
    if (n <= 0) return;
    const lines = buf.toString("utf8", 0, n).split("\n");
    if (lines.length > 1) lines.pop();
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line[0] !== "{") continue;
      let o: Record<string, unknown>;
      try {
        o = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (!o || typeof o !== "object") continue;
      if (!st.format) st.format = detectFormatFromLine(o, st.filePath);

      if (st.format === "codex" && o.type === "session_meta") {
        const p = (o.payload as Record<string, unknown>) || {};
        if (p.id && !st.rawSessionId) st.rawSessionId = String(p.id);
        if (p.cwd && !st.cwd) {
          st.cwd = sanitizeRepoHint(p.cwd, st.tally);
          if (!st.repoHint) st.repoHint = st.cwd;
        }
        if (p.model && !st.model) {
          st.model = redact(String(p.model), st.tally).slice(0, 64);
        }
        const git = p.git as Record<string, unknown> | undefined;
        if (git?.branch && !st.branch) {
          st.branch = redact(String(git.branch), st.tally).slice(0, 64);
        }
        if (p.forked_from_id && !st.forkedFromId) {
          st.forkedFromId = String(p.forked_from_id);
        }
        if (p.parent_session_id && !st.parentSessionId) {
          st.parentSessionId = String(p.parent_session_id);
        }
        recordTimestamp(st, o.timestamp || p.timestamp);
      } else if (st.format === "claude_code") {
        if (!st.cwd && typeof o.cwd === "string") {
          st.cwd = sanitizeRepoHint(o.cwd, st.tally);
          if (!st.repoHint) st.repoHint = st.cwd;
        }
        if (!st.branch && typeof o.gitBranch === "string") {
          st.branch = redact(o.gitBranch, st.tally).slice(0, 64);
        }
        if (typeof o.sessionId === "string" && o.sessionId) {
          if (st.isSubagentFile || o.isSidechain) {
            if (o.sessionId !== st.baseName && !st.parentSessionId) {
              st.parentSessionId = o.sessionId;
            }
          } else if (!st.rawSessionId) {
            st.rawSessionId = o.sessionId;
          }
        }
        recordTimestamp(st, o.timestamp);
      } else if (st.format === "antigravity") {
        if (!st.rawSessionId && o.conversation_id) {
          st.rawSessionId = String(o.conversation_id);
        }
        if (o.type === "USER_INPUT" && !st.cwd) {
          const rawContent = String(o.content ?? "");
          const wsBlock = /Active Workspaces:\s*\n((?:-\s*[^\n]+\n?)+)/.exec(
            rawContent,
          );
          if (wsBlock) {
            const paths = wsBlock[1]
              .split("\n")
              .map((l) => l.replace(/^\s*-\s*/, "").trim())
              .filter(Boolean);
            const specific =
              paths.find((p) => {
                const norm = sanitizeRepoHint(p, st.tally).replace(/\/+$/, "");
                return norm && norm !== "~" && norm !== "/Users/[me]";
              }) || paths[0];
            if (specific) {
              st.cwd = sanitizeRepoHint(specific, st.tally);
              if (!st.repoHint) st.repoHint = st.cwd;
            }
          }
        }
        recordTimestamp(st, o.created_at || o.timestamp);
      }
    }
  } catch {
    // Best-effort head metadata scan
  }
}

const OVERSIZED_LINE_FAST_PATH_BYTES = 524_288;
const MAX_PARSABLE_MESSAGE_BYTES = 4 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 1024 * 1024;

function processOversizedJsonlLine(st: MutableSessionState, line: string): void {
  const head = line.slice(0, 1024);
  const tail = line.length > 2048 ? line.slice(-1024) : "";
  const isToolOutput =
    /"type"\s*:\s*"(?:tool_result|TOOL_RESULT|GENERIC)"/.test(head) ||
    /"tool_use_id"\s*:/.test(head) ||
    /"(?:function_call_output|local_shell_call_output|custom_tool_call_output)"/.test(
      head,
    );

  if (isToolOutput) {
    const sample = `${head}\n${tail}`;
    if (
      /"is_error"\s*:\s*true/i.test(sample) ||
      /"exit_code"\s*:\s*[1-9]\d*/i.test(sample)
    ) {
      st.shellErrorsCount++;
      st.pendingShellErrorCount++;
    }
    for (const mSub of sample.matchAll(
      /"(?:conversationId|agentId|agent_id)"\s*:\s*"([A-Za-z0-9_-]{3,64})"/gi,
    )) {
      const cid =
        st.format === "antigravity"
          ? "agy-" + mSub[1].replace(/^agy-/, "")
          : mSub[1];
      if (cid !== st.agyId) {
        st.spawnedChildIds.add(cid);
        if (st.inferredSenderParentId === cid) {
          st.inferredSenderParentId = null;
        }
      }
    }
    return;
  }

  if (line.length <= MAX_PARSABLE_MESSAGE_BYTES) {
    processJsonlLine(st, line);
  }
}

function readJsonlIncremental(
  entry: CachedJsonlEntry,
  fileSize: number,
  mtimeMs: number,
): boolean {
  let fd: number | undefined;
  let readAny = false;
  try {
    fd = openSync(entry.path, "r");
    const actualSize = Math.min(fileSize, fstatSync(fd).size);
    const bytesToRead = actualSize - entry.offset;
    if (bytesToRead <= 0) {
      entry.mtimeMs = mtimeMs;
      entry.size = actualSize;
      return false;
    }

    const buf = Buffer.allocUnsafe(Math.min(STREAM_CHUNK_BYTES, bytesToRead));
    let remaining = bytesToRead;
    let pos = entry.offset;

    while (remaining > 0) {
      const toRead = Math.min(buf.length, remaining);
      const n = readSync(fd, buf, 0, toRead, pos);
      if (n <= 0) break;
      pos += n;
      remaining -= n;

      const chunk = entry.remainder + buf.toString("utf8", 0, n);
      const parts = chunk.split("\n");
      entry.remainder = parts.pop() || "";

      for (const rawLine of parts) {
        const line = rawLine.trim();
        if (!line) continue;
        if (line.length > OVERSIZED_LINE_FAST_PATH_BYTES) {
          processOversizedJsonlLine(entry.state, line);
          readAny = true;
        } else {
          processJsonlLine(entry.state, line);
          readAny = true;
        }
      }
    }

    const trimmedTail = entry.remainder.trim();
    if (
      trimmedTail.startsWith("{") &&
      trimmedTail.length <= MAX_PARSABLE_MESSAGE_BYTES
    ) {
      let parsed = false;
      try {
        JSON.parse(trimmedTail);
        parsed = true;
      } catch {
        parsed = false;
      }
      if (parsed) {
        if (trimmedTail.length > OVERSIZED_LINE_FAST_PATH_BYTES) {
          processOversizedJsonlLine(entry.state, trimmedTail);
        } else {
          processJsonlLine(entry.state, trimmedTail);
        }
        entry.remainder = "";
        readAny = true;
      }
    }

    entry.offset = pos;
    entry.size = actualSize;
    entry.mtimeMs = mtimeMs;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
  return readAny;
}

function finalizeMutableState(
  st: MutableSessionState,
  byteOffset: number,
  lastOrdinal: number,
  changed: boolean,
): CollectedSession {
  const copyTurns = [...st.turns];
  if (
    st.pendingAiMsgs.length ||
    st.pendingToolCount > 0 ||
    st.pendingShellErrorCount > 0
  ) {
    const combined = st.transcriptMode
      ? st.pendingAiMsgs.join("\n\n").trim()
      : st.pendingAiMsgs.slice(-6).join("\n").trim();
    const toolReceipts = compactReceiptList(st.pendingToolReceipts);
    const fallbackReceiptText =
      toolReceipts.length > 0
        ? toolReceipts.slice(0, 5).join(" · ")
        : `[Executed ${st.pendingToolCount} tool calls${st.pendingShellErrorCount ? `, ${st.pendingShellErrorCount} errors` : ""}]`;
    const text = combined || fallbackReceiptText;
    copyTurns.push({
      turnIdx: copyTurns.length,
      role: "ai",
      author: "agent_prompt",
      text: clip(text, st.transcriptMode ? 12_000 : 3200),
      ts: st.pendingAiTs || st.lastActivityAt || new Date().toISOString(),
      toolCallCount: st.pendingToolCount,
      shellErrorCount: st.pendingShellErrorCount,
      toolNames: [...new Set(st.pendingToolNames)].slice(0, 8),
      ...(toolReceipts.length > 0 ? { toolReceipts } : {}),
      configEdits: [...new Set(st.pendingConfigEdits)],
      isQuestion: isQuestionText(combined),
      isHeated: false,
    });
  }

  const runtime = st.format || "claude_code";
  let sessionId: string;
  if (runtime === "antigravity") {
    sessionId =
      st.agyId ||
      (st.baseName.startsWith("agy-") ? st.baseName : `agy-${st.baseName}`);
  } else if (runtime === "codex") {
    const raw = st.rawSessionId || st.baseName;
    sessionId = raw.startsWith("codex-") ? raw : `codex-${raw}`;
  } else {
    const raw =
      !st.isSubagentFile && st.rawSessionId ? st.rawSessionId : st.baseName;
    sessionId = raw.startsWith("cc-") ? raw : `cc-${raw}`;
  }

  let parentSessionId: string | null = null;
  const effectiveRawParent =
    st.parentSessionId ||
    (st.humanTurnsCount === 0 &&
    st.inferredSenderParentId &&
    !st.spawnedChildIds.has(st.inferredSenderParentId)
      ? st.inferredSenderParentId
      : null);
  if (effectiveRawParent) {
    if (runtime === "antigravity") {
      parentSessionId = effectiveRawParent.startsWith("agy-")
        ? effectiveRawParent
        : `agy-${effectiveRawParent}`;
    } else if (runtime === "codex") {
      parentSessionId = effectiveRawParent.startsWith("codex-")
        ? effectiveRawParent
        : `codex-${effectiveRawParent}`;
    } else {
      parentSessionId = effectiveRawParent.startsWith("cc-")
        ? effectiveRawParent
        : `cc-${effectiveRawParent}`;
    }
  } else if (st.forkedFromId && runtime === "codex") {
    parentSessionId = st.forkedFromId.startsWith("codex-")
      ? st.forkedFromId
      : `codex-${st.forkedFromId}`;
  }

  const nowIso = new Date().toISOString();
  const startedAt = st.startedAt || st.lastActivityAt || nowIso;
  const lastActivityAt = st.lastActivityAt || startedAt;
  const windows = chunkTurnsIntoWindows(sessionId, copyTurns, lastActivityAt);
  const firstHumanOrTurn =
    copyTurns.find((t) => t.role === "human")?.text || copyTurns[0]?.text || "";
  const resolved = resolveSessionIdentity({
    sessionId,
    runtime,
    rawTitle: st.rawPromptTitle || st.title,
    cwd: st.cwd,
    repoHint: st.repoHint,
    whatHappened: firstHumanOrTurn,
    claudeCustomTitle: st.claudeCustomTitle,
    claudeAiTitle: st.claudeAiTitle,
    claudeSummary: st.claudeSummary,
  });

  return {
    sessionId,
    runtime,
    sourcePath: st.filePath,
    byteOffset,
    lastOrdinal,
    title: resolved.title,
    tmuxSession: resolved.tmuxSession,
    nameSource: resolved.nameSource,
    spawnedChildRoles:
      st.spawnedChildRoles.size > 0
        ? Object.fromEntries(st.spawnedChildRoles)
        : undefined,
    repoHint: resolved.repoHint,
    cwd: resolved.cwd || st.cwd,
    model:
      st.model ||
      (runtime === "claude_code"
        ? "claude-code"
        : runtime === "codex"
          ? "codex-cli"
          : "antigravity"),
    branch: st.branch,
    startedAt,
    lastActivityAt,
    humanTurns: st.humanTurnsCount,
    aiTurns: st.aiTurnsCount + (copyTurns.length > st.turns.length ? 1 : 0),
    toolCalls: st.toolCallsCount,
    shellErrors: st.shellErrorsCount,
    compactions: st.compactions,
    parentSessionId,
    spawnedChildIds: [...st.spawnedChildIds],
    messagedTargetIds: [...st.messagedTargetIds],
    turns: copyTurns,
    windows,
    tally: { ...st.tally },
    changed,
  };
}

interface CodexSqliteThreadRow {
  id: string;
  rollout_path?: string;
  created_at?: number;
  updated_at?: number;
  created_at_ms?: number | null;
  updated_at_ms?: number | null;
  cwd?: string;
  title?: string;
  name?: string | null;
  agent_nickname?: string | null;
  agent_role?: string | null;
  git_branch?: string | null;
  first_user_message?: string;
  model?: string | null;
  attached_thread_parent_id?: string | null;
}

interface CodexThreadItemRow {
  rollout_ordinal: number;
  created_at_ms: number;
  item_type: string;
  item_json: string;
}

function applyCodexThreadItem(
  st: MutableSessionState,
  it: CodexThreadItemRow,
): void {
  const ts = recordTimestamp(st, it.created_at_ms);
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(it.item_json) as Record<string, unknown>;
  } catch {
    return;
  }
  const iType = it.item_type || String(parsed.type ?? "");
  if (iType === "userMessage") {
    const content = parsed.content;
    let txt = "";
    if (Array.isArray(content)) {
      txt = content
        .map((c) =>
          c && typeof (c as { text?: unknown }).text === "string"
            ? String((c as { text: string }).text)
            : "",
        )
        .join("\n")
        .trim();
    } else if (typeof content === "string") {
      txt = content.trim();
    }
    if (txt) pushUserTurn(st, txt, ts, false);
  } else if (iType === "agentMessage") {
    const txt = typeof parsed.text === "string" ? parsed.text.trim() : "";
    if (txt) {
      st.pendingAiMsgs.push(sanitizeText(txt, st.tally));
    }
    if (ts) st.pendingAiTs = ts;
  } else if (iType === "commandExecution") {
    recordToolUse(
      st,
      "shell",
      {
        command: parsed.command,
        cwd: parsed.cwd,
      },
      ts,
    );
    if (
      (typeof parsed.exitCode === "number" && parsed.exitCode !== 0) ||
      parsed.status === "failed"
    ) {
      st.shellErrorsCount++;
      st.pendingShellErrorCount++;
    }
  } else if (iType === "mcpToolCall") {
    recordToolUse(
      st,
      String(parsed.tool || "mcp"),
      (parsed.arguments as Record<string, unknown>) ?? null,
      ts,
    );
    if (parsed.error || parsed.status === "failed") {
      st.shellErrorsCount++;
      st.pendingShellErrorCount++;
    }
  } else if (iType === "fileChange") {
    const changes = Array.isArray(parsed.changes) ? parsed.changes : [];
    const firstPath =
      changes[0] && typeof changes[0] === "object"
        ? String((changes[0] as { path?: unknown }).path ?? "")
        : "";
    recordToolUse(st, "edit", { file_path: firstPath }, ts);
  } else if (iType === "webSearch" || iType === "imageGeneration") {
    recordToolUse(st, iType, parsed, ts);
  }
}

export function readCodexSqliteSessions(opts: {
  stateDbPath: string;
  historyDbPath: string;
  cutoffMs: number;
  maxThreads?: number;
  previousOrdinals?: Map<string, number>;
}): CollectedSession[] {
  const { stateDbPath, historyDbPath, cutoffMs, maxThreads = 64 } = opts;
  if (!existsSync(stateDbPath) || !existsSync(historyDbPath)) return [];

  let stateDb: DatabaseSync | null = null;
  let historyDb: DatabaseSync | null = null;
  try {
    stateDb = new DatabaseSync(stateDbPath, { readOnly: true });
    stateDb.exec("PRAGMA busy_timeout = 2000;");

    const cols = stateDb
      .prepare("PRAGMA table_info(threads)")
      .all() as Array<{ name: string }>;
    const colSet = new Set(cols.map((c) => c.name));
    const selectCols = [
      "id",
      colSet.has("rollout_path") ? "rollout_path" : "'' AS rollout_path",
      colSet.has("created_at") ? "created_at" : "0 AS created_at",
      colSet.has("updated_at") ? "updated_at" : "0 AS updated_at",
      colSet.has("created_at_ms") ? "created_at_ms" : "NULL AS created_at_ms",
      colSet.has("updated_at_ms") ? "updated_at_ms" : "NULL AS updated_at_ms",
      colSet.has("cwd") ? "cwd" : "'' AS cwd",
      colSet.has("title") ? "title" : "'' AS title",
      colSet.has("name") ? "name" : "NULL AS name",
      colSet.has("agent_nickname")
        ? "agent_nickname"
        : "NULL AS agent_nickname",
      colSet.has("agent_role") ? "agent_role" : "NULL AS agent_role",
      colSet.has("git_branch") ? "git_branch" : "NULL AS git_branch",
      colSet.has("first_user_message")
        ? "first_user_message"
        : "'' AS first_user_message",
      colSet.has("model") ? "model" : "NULL AS model",
      colSet.has("attached_thread_parent_id")
        ? "attached_thread_parent_id"
        : "NULL AS attached_thread_parent_id",
    ];

    const threads = stateDb
      .prepare(
        `SELECT ${selectCols.join(", ")}
         FROM threads
         WHERE COALESCE(updated_at_ms, updated_at * 1000) >= ?
         ORDER BY COALESCE(updated_at_ms, updated_at * 1000) DESC
         LIMIT ?`,
      )
      .all(cutoffMs, maxThreads) as unknown as CodexSqliteThreadRow[];

    if (!threads.length) return [];

    const threadIdSet = new Set(threads.map((t) => t.id));
    const parentByChild = new Map<string, string>();
    const childrenByParent = new Map<string, string[]>();

    try {
      const edges = stateDb
        .prepare(
          "SELECT parent_thread_id, child_thread_id FROM thread_spawn_edges",
        )
        .all() as Array<{
        parent_thread_id: string;
        child_thread_id: string;
      }>;
      for (const e of edges) {
        if (
          threadIdSet.has(e.parent_thread_id) ||
          threadIdSet.has(e.child_thread_id)
        ) {
          parentByChild.set(e.child_thread_id, e.parent_thread_id);
          const arr = childrenByParent.get(e.parent_thread_id) ?? [];
          arr.push(e.child_thread_id);
          childrenByParent.set(e.parent_thread_id, arr);
        }
      }
    } catch {
      // thread_spawn_edges optional in older schemas
    }

    historyDb = new DatabaseSync(historyDbPath, { readOnly: true });
    historyDb.exec("PRAGMA busy_timeout = 2000;");
    const itemStmt = historyDb.prepare(
      `SELECT rollout_ordinal, created_at_ms, item_type, item_json
       FROM thread_items
       WHERE thread_id = ?
       ORDER BY rollout_ordinal ASC
       LIMIT 600`,
    );
    const maxOrdStmt = historyDb.prepare(
      `SELECT COALESCE(MAX(rollout_ordinal), 0) AS max_ord
       FROM thread_items
       WHERE thread_id = ?`,
    );

    const out: CollectedSession[] = [];
    for (const th of threads) {
      const sid = th.id.startsWith("codex-") ? th.id : `codex-${th.id}`;
      const prevOrd = opts.previousOrdinals?.get(sid) ?? -1;
      const ordRow = maxOrdStmt.get(th.id) as { max_ord?: number } | undefined;
      const maxOrd = Number(ordRow?.max_ord ?? 0);

      // Even if unchanged, skip expensive parsing if prevOrd === maxOrd > 0
      const changed = prevOrd < 0 || maxOrd > prevOrd;
      const items = itemStmt.all(th.id) as unknown as CodexThreadItemRow[];

      const st = createMutableSessionState(
        th.rollout_path || stateDbPath,
        "codex",
      );
      st.rawSessionId = th.id;
      st.cwd = sanitizeRepoHint(th.cwd || "", st.tally);
      st.repoHint = st.cwd || "unknown-workspace";
      st.branch = th.git_branch
        ? redact(th.git_branch, st.tally).slice(0, 64)
        : "";
      st.model = th.model
        ? redact(th.model, st.tally).slice(0, 64)
        : "codex-cli";
      st.startedAt = iso(th.created_at_ms ?? th.created_at);
      st.lastActivityAt = iso(th.updated_at_ms ?? th.updated_at);
      if (th.title) {
        st.rawPromptTitle = sanitizeText(th.title, st.tally).replace(
          /\s+/g,
          " ",
        );
        st.title = clip(st.rawPromptTitle, 80);
      }
      const pFromEdge =
        parentByChild.get(th.id) ?? th.attached_thread_parent_id ?? null;
      if (pFromEdge) st.parentSessionId = pFromEdge;
      for (const child of childrenByParent.get(th.id) ?? []) {
        st.spawnedChildIds.add(
          child.startsWith("codex-") ? child : `codex-${child}`,
        );
      }

      for (const it of items) {
        applyCodexThreadItem(st, it);
      }

      if (
        !st.turns.length &&
        !st.pendingAiMsgs.length &&
        th.first_user_message
      ) {
        pushUserTurn(st, th.first_user_message, st.startedAt, false);
      }

      out.push(finalizeMutableState(st, 0, maxOrd, changed));
    }

    return out;
  } catch {
    return [];
  } finally {
    try {
      stateDb?.close();
    } catch {
      // ignore
    }
    try {
      historyDb?.close();
    } catch {
      // ignore
    }
  }
}

export function collectRecentSessions(opts: CollectOptions = {}): {
  sessions: CollectedSession[];
  edges: SessionEdge[];
} {
  const hours = opts.hours ?? 24;
  const maxSessions = opts.maxSessions ?? 48;
  const nowMs = opts.nowMs ?? Date.now();
  const cutoffMs = hours > 0 ? nowMs - hours * 3600 * 1000 : 0;

  const home = homedir();
  const claudeDir = process.env.CLAUDE_CONFIG_DIR || join(home, ".claude");
  const codexDir = process.env.CODEX_HOME || join(home, ".codex");
  const agyCliDir =
    process.env.ANTIGRAVITY_APP_DATA_DIR ||
    join(home, ".gemini", "antigravity-cli");

  const dirsToWalk: string[] = [];
  if (opts.claudeProjectsDir) dirsToWalk.push(resolve(opts.claudeProjectsDir));
  else if (!opts.disableDefaultPaths) dirsToWalk.push(join(claudeDir, "projects"));

  if (opts.codexSessionsDir) dirsToWalk.push(resolve(opts.codexSessionsDir));
  else if (!opts.disableDefaultPaths) dirsToWalk.push(join(codexDir, "sessions"));

  if (opts.agyBrainDir) dirsToWalk.push(resolve(opts.agyBrainDir));
  else if (!opts.disableDefaultPaths) dirsToWalk.push(join(agyCliDir, "brain"));

  if (opts.agyConvsDir) dirsToWalk.push(resolve(opts.agyConvsDir));
  else if (!opts.disableDefaultPaths) {
    dirsToWalk.push(join(agyCliDir, "conversations"));
  }

  if (opts.agyLegacyConvsDir) dirsToWalk.push(resolve(opts.agyLegacyConvsDir));
  else if (!opts.disableDefaultPaths) {
    dirsToWalk.push(join(home, ".gemini", "antigravity", "conversations"));
  }

  const files: Array<{ path: string; mtimeMs: number; size: number }> = [];
  const seenDirs = new Set<string>();
  for (const d of dirsToWalk) {
    if (existsSync(d)) walkJsonlFiles(d, files, seenDirs);
  }

  const recentAll = files
    .filter((f) => {
      if (cutoffMs && f.mtimeMs < cutoffMs) return false;
      if (opts.excludeBatchNoise && SMOKE_DIR_RE.test(f.path)) return false;
      return true;
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  // Stratify file selection across runtimes so one chatty swarm cannot crowd out Claude Code or Codex
  const byBucket = new Map<string, Array<{ path: string; mtimeMs: number; size: number }>>();
  for (const f of recentAll) {
    const bucket = f.path.includes(".claude")
      ? "claude_code"
      : f.path.includes(".codex")
        ? "codex"
        : "antigravity";
    const arr = byBucket.get(bucket) ?? [];
    arr.push(f);
    byBucket.set(bucket, arr);
  }
  const perBucketFileCap = Math.max(30, maxSessions * 2);
  const recentFileSet = new Map<string, { path: string; mtimeMs: number; size: number }>();
  for (const arr of byBucket.values()) {
    for (const f of arr.slice(0, perBucketFileCap)) {
      recentFileSet.set(f.path, f);
    }
  }
  const recentFiles = [...recentFileSet.values()].sort(
    (a, b) => b.mtimeMs - a.mtimeMs,
  );

  const fileCache = opts.jsonFileCache ?? new Map<string, CachedJsonlEntry>();
  const collectedMap = new Map<string, CollectedSession>();
  const rawNamingBySid = new Map<
    string,
    {
      rawTitle: string;
      claudeCustomTitle: string;
      claudeAiTitle: string;
      claudeSummary: string;
    }
  >();

  for (const f of recentFiles) {
    let entry = fileCache.get(f.path);
    const isUnchanged =
      entry && entry.mtimeMs === f.mtimeMs && entry.size === f.size;

    let changed = false;
    if (!entry || f.size < entry.offset) {
      entry = {
        path: f.path,
        mtimeMs: 0,
        size: 0,
        offset: 0,
        remainder: "",
        state: createMutableSessionState(f.path),
      };
      fileCache.set(f.path, entry);
      changed = readJsonlIncremental(entry, f.size, f.mtimeMs);
    } else if (!isUnchanged) {
      changed = readJsonlIncremental(entry, f.size, f.mtimeMs);
    }

    // Fast mtime-cached scan for Claude custom-title / ai-title / summary / cwd (crucial for >4MB files)
    if (
      entry.state.format === "claude_code" ||
      f.path.includes(".claude")
    ) {
      const cMeta = scanClaudeJsonlMeta(f.path, f.mtimeMs);
      if (cMeta.customTitle && !entry.state.claudeCustomTitle) {
        entry.state.claudeCustomTitle = cMeta.customTitle;
      }
      if (cMeta.aiTitle && !entry.state.claudeAiTitle) {
        entry.state.claudeAiTitle = cMeta.aiTitle;
      }
      if (cMeta.summary && !entry.state.claudeSummary) {
        entry.state.claudeSummary = cMeta.summary;
      }
      if (!entry.state.cwd && cMeta.cwd) {
        entry.state.cwd = cMeta.cwd;
        if (!entry.state.repoHint) entry.state.repoHint = cMeta.cwd;
      }
      if (!entry.state.branch && cMeta.branch) {
        entry.state.branch = cMeta.branch;
      }
    }

    const prevSaved = opts.previousState;
    const finalized = finalizeMutableState(
      entry.state,
      entry.offset,
      0,
      changed || (prevSaved ? false : true),
    );
    if (prevSaved) {
      const prev = prevSaved.get(finalized.sessionId);
      finalized.changed = !prev || entry.offset > prev.byteOffset;
    }
    if (finalized.turns.length > 0 || finalized.toolCalls > 0) {
      collectedMap.set(finalized.sessionId, finalized);
      rawNamingBySid.set(finalized.sessionId, {
        rawTitle: entry.state.rawPromptTitle || entry.state.title,
        claudeCustomTitle: entry.state.claudeCustomTitle,
        claudeAiTitle: entry.state.claudeAiTitle,
        claudeSummary: entry.state.claudeSummary,
      });
    }
  }

  // Codex SQLite read-only ingestion
  const codexStateDbPath =
    opts.codexStateDbPath ??
    (opts.disableDefaultPaths ? "" : join(codexDir, "state_5.sqlite"));
  const codexHistoryDbPath =
    opts.codexHistoryDbPath ??
    (opts.disableDefaultPaths ? "" : join(codexDir, "thread_history_1.sqlite"));

  if (codexStateDbPath && codexHistoryDbPath) {
    const prevOrdinals = new Map<string, number>();
    if (opts.previousState) {
      for (const [sid, info] of opts.previousState.entries()) {
        if (sid.startsWith("codex-")) prevOrdinals.set(sid, info.lastOrdinal);
      }
    }
    const sqliteSessions = readCodexSqliteSessions({
      stateDbPath: codexStateDbPath,
      historyDbPath: codexHistoryDbPath,
      cutoffMs,
      maxThreads: maxSessions,
      previousOrdinals: prevOrdinals,
    });
    for (const s of sqliteSessions) {
      const existing = collectedMap.get(s.sessionId);
      if (
        !existing ||
        s.turns.length >= existing.turns.length ||
        s.lastActivityAt > existing.lastActivityAt
      ) {
        collectedMap.set(s.sessionId, s);
      }
    }
  }

  // Load 6-source naming metadata (skipped for default host paths in isolated tests)
  const tmuxMap: Map<string, TmuxPaneMeta> =
    opts.tmuxMap ??
    (opts.disableDefaultPaths ? new Map() : loadTmuxPaneNames());
  const agySummaries: Map<string, AgySummaryMeta> = opts.agySummariesDbPath
    ? loadAgySummaries(opts.agySummariesDbPath)
    : opts.disableDefaultPaths
      ? new Map()
      : loadAgySummaries();
  const claudeLive: Map<string, ClaudeLiveSessionMeta> = opts.claudeSessionsDir
    ? loadClaudeLiveSessions(opts.claudeSessionsDir)
    : opts.disableDefaultPaths
      ? new Map()
      : loadClaudeLiveSessions();
  const codexMeta: Map<string, CodexThreadMeta> = opts.codexStateDbPath
    ? loadCodexThreadMeta(opts.codexStateDbPath)
    : opts.disableDefaultPaths
      ? new Map()
      : loadCodexThreadMeta();

  // Propagate parent invoke_subagent Role -> child conversationId across all collected sessions
  const allSpawnedRoles = new Map<string, string>();
  for (const s of collectedMap.values()) {
    if (s.spawnedChildRoles) {
      for (const [cid, role] of Object.entries(s.spawnedChildRoles)) {
        if (role && !allSpawnedRoles.has(cid)) {
          allSpawnedRoles.set(cid, role);
        }
      }
    }
  }

  // Resolve real identity, parent links from conversation_summaries.db, and clean repoHints
  for (const s of collectedMap.values()) {
    const bare = extractBareSessionId(s.sessionId);
    const agyMeta = agySummaries.get(bare);
    if (!s.parentSessionId && agyMeta?.parentId) {
      s.parentSessionId = agyMeta.parentId.startsWith("agy-")
        ? agyMeta.parentId
        : `agy-${agyMeta.parentId}`;
    }
    const rawInfo = rawNamingBySid.get(s.sessionId);
    const firstTurn =
      s.turns.find((t) => t.role === "human")?.text || s.turns[0]?.text || "";
    const resolved = resolveSessionIdentity({
      sessionId: s.sessionId,
      runtime: s.runtime,
      rawTitle: rawInfo?.rawTitle || s.title,
      cwd: s.cwd,
      repoHint: s.repoHint,
      whatHappened: firstTurn,
      spawnedRole: allSpawnedRoles.get(s.sessionId) || null,
      claudeCustomTitle: rawInfo?.claudeCustomTitle,
      claudeAiTitle: rawInfo?.claudeAiTitle,
      claudeSummary: rawInfo?.claudeSummary,
      tmuxMap,
      agySummaries,
      claudeLive,
      codexMeta,
    });
    s.title = resolved.title;
    s.nameSource = resolved.nameSource;
    s.tmuxSession = resolved.tmuxSession;
    s.repoHint = resolved.repoHint;
    if (resolved.cwd) s.cwd = resolved.cwd;
    if (!s.parentSessionId && resolved.parentSessionId) {
      s.parentSessionId = resolved.parentSessionId;
    }
  }

  // Stratify final selection across runtimes so all active runtimes appear in head-to-head telemetry
  const rawSorted = [...collectedMap.values()].sort((a, b) =>
    b.lastActivityAt.localeCompare(a.lastActivityAt),
  );
  const filteredNonNoise = opts.excludeBatchNoise
    ? rawSorted.filter((s) => !isBatchNoiseSession(s))
    : rawSorted;
  const allSorted = filteredNonNoise.length > 0 ? filteredNonNoise : rawSorted;
  const pickedIds = new Set<string>();
  const sessions: CollectedSession[] = [];
  const runtimeGroups: RuntimeSource[] = ["claude_code", "codex", "antigravity"];
  const minPerRuntime = Math.max(4, Math.floor(maxSessions / 3));
  for (const rt of runtimeGroups) {
    const rtList = allSorted.filter((s) => s.runtime === rt);
    for (const s of rtList.slice(0, minPerRuntime)) {
      if (sessions.length < maxSessions && !pickedIds.has(s.sessionId)) {
        pickedIds.add(s.sessionId);
        sessions.push(s);
      }
    }
  }
  for (const s of allSorted) {
    if (sessions.length >= maxSessions) break;
    if (!pickedIds.has(s.sessionId)) {
      pickedIds.add(s.sessionId);
      sessions.push(s);
    }
  }
  sessions.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));

  // Build resolved SessionEdges
  const sessionIds = new Set(sessions.map((s) => s.sessionId));
  const lookup = new Map<string, string>();
  for (const s of sessions) {
    lookup.set(s.sessionId, s.sessionId);
    const bare = s.sessionId.replace(/^(?:cc|codex|agy)-/, "");
    lookup.set(bare, s.sessionId);
    if (bare.startsWith("agent-")) {
      lookup.set(bare.slice("agent-".length), s.sessionId);
    }
  }
  const resolveId = (raw: string | null): string | null => {
    if (!raw) return null;
    if (lookup.has(raw)) return lookup.get(raw)!;
    const bare = raw.replace(/^(?:cc|codex|agy)-/, "");
    return lookup.get(bare) ?? null;
  };

  const edges: SessionEdge[] = [];
  const edgeKeys = new Set<string>();
  const addEdge = (edge: SessionEdge) => {
    if (
      edge.parentSessionId === edge.childSessionId ||
      !sessionIds.has(edge.parentSessionId) ||
      !sessionIds.has(edge.childSessionId)
    ) {
      return;
    }
    const k = `${edge.parentSessionId}->${edge.childSessionId}::${edge.edgeKind}`;
    if (edgeKeys.has(k)) return;
    edgeKeys.add(k);
    edges.push(edge);
  };

  const sessionById = new Map(sessions.map((s) => [s.sessionId, s]));
  const isValidSpawnLink = (parentId: string, childId: string): boolean => {
    const parent = sessionById.get(parentId);
    const child = sessionById.get(childId);
    if (!parent || !child || parentId === childId) return false;
    // Interactive human root sessions with no recorded parent cannot be spawned by grep matches
    if (child.humanTurns >= 2 && !child.parentSessionId) return false;
    // Temporal causality: a child cannot have started well before its parent
    const pStart = Date.parse(parent.startedAt);
    const cStart = Date.parse(child.startedAt);
    if (Number.isFinite(pStart) && Number.isFinite(cStart) && cStart < pStart - 10_000) {
      return false;
    }
    return true;
  };

  for (const s of sessions) {
    const pId = resolveId(s.parentSessionId);
    if (pId) {
      addEdge({
        parentSessionId: pId,
        childSessionId: s.sessionId,
        edgeKind: "spawn",
        label: "spawned",
      });
      s.parentSessionId = pId;
    }
    for (const rawChild of s.spawnedChildIds) {
      const cId = resolveId(rawChild);
      if (cId && isValidSpawnLink(s.sessionId, cId)) {
        addEdge({
          parentSessionId: s.sessionId,
          childSessionId: cId,
          edgeKind: "spawn",
          label: "spawned",
        });
      }
    }
    for (const rawTarget of s.messagedTargetIds) {
      const tId = resolveId(rawTarget);
      if (tId) {
        addEdge({
          parentSessionId: s.sessionId,
          childSessionId: tId,
          edgeKind: "message",
          label: "messaged",
        });
      }
    }
  }

  return { sessions, edges };
}

/** Load chronological, redacted transcript turns for GET /api/v1/session/[id]. */
export function loadSessionTranscriptTurns(
  sourcePath: string,
  sessionId: string,
  runtime: RuntimeSource,
  maxTurns = 400,
  opts: { codexHistoryDbPath?: string } = {},
): SessionTranscriptTurn[] {
  const cap = Math.max(1, Math.min(600, maxTurns));
  let resolvedPath = String(sourcePath ?? "").trim();

  // Recover canonical Antigravity transcript path if stored source_path pointed at chunks/
  if (
    runtime === "antigravity" &&
    (!resolvedPath ||
      /[\\/]logs[\\/]chunks[\\/]/i.test(resolvedPath) ||
      !existsSync(/*turbopackIgnore: true*/ resolvedPath))
  ) {
    const bare = extractBareSessionId(sessionId);
    if (bare) {
      const agyCliDir =
        process.env.ANTIGRAVITY_APP_DATA_DIR ||
        join(homedir(), ".gemini", "antigravity-cli");
      const cand = join(
        agyCliDir,
        "brain",
        bare,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      if (existsSync(/*turbopackIgnore: true*/ cand)) {
        resolvedPath = cand;
      }
    }
  }

  // 1. Try reading JSONL source file (true 64KB head + 6MB tail bound for large logs)
  const TRANSCRIPT_TAIL_LIMIT_BYTES = 6 * 1024 * 1024;
  const TRANSCRIPT_HEAD_BYTES = 64 * 1024;
  if (
    resolvedPath &&
    resolvedPath.endsWith(".jsonl") &&
    existsSync(/*turbopackIgnore: true*/ resolvedPath)
  ) {
    try {
      const st = createMutableSessionState(resolvedPath, runtime);
      st.transcriptMode = true;
      const size = statSync(/*turbopackIgnore: true*/ resolvedPath).size;
      const entry: CachedJsonlEntry = {
        path: resolvedPath,
        mtimeMs: 0,
        size: 0,
        offset: 0,
        remainder: "",
        state: st,
      };
      if (size > TRANSCRIPT_TAIL_LIMIT_BYTES) {
        // Parse the founding head lines first so turn #0 (original brief/prompt) is always present
        let fd: number | undefined;
        try {
          fd = openSync(/*turbopackIgnore: true*/ resolvedPath, "r");
          const headLen = Math.min(TRANSCRIPT_HEAD_BYTES, size);
          const headBuf = Buffer.allocUnsafe(headLen);
          const hn = readSync(fd, headBuf, 0, headLen, 0);
          if (hn > 0) {
            const headLines = headBuf.toString("utf8", 0, hn).split("\n");
            if (headLines.length > 1) headLines.pop();
            for (const rawLine of headLines) {
              const line = rawLine.trim();
              if (line && line[0] === "{" && line.length <= OVERSIZED_LINE_FAST_PATH_BYTES) {
                processJsonlLine(st, line);
              }
            }
          }
          // Seek to the last 6MB and align to the next newline boundary
          const tailStart = Math.max(headLen, size - TRANSCRIPT_TAIL_LIMIT_BYTES);
          const probeLen = Math.min(65_536, size - tailStart);
          const probeBuf = Buffer.allocUnsafe(probeLen);
          const pn = readSync(fd, probeBuf, 0, probeLen, tailStart);
          const nlIdx = pn > 0 ? probeBuf.indexOf(0x0a) : -1;
          entry.offset = nlIdx >= 0 ? tailStart + nlIdx + 1 : tailStart;
        } finally {
          if (fd !== undefined) {
            try {
              closeSync(fd);
            } catch {
              // ignore
            }
          }
        }
      }
      readJsonlIncremental(entry, size, 0);
      const finalized = finalizeMutableState(st, entry.offset, 0, true);
      if (finalized.turns.length > 0) {
        const selectedTurns =
          finalized.turns.length > cap
            ? [finalized.turns[0], ...finalized.turns.slice(-(cap - 1))]
            : finalized.turns;
        return selectedTurns.map((t, idx) => ({
          turnIdx: idx,
          role: t.role,
          text: t.text,
          ts: t.ts,
          toolNames: t.toolNames,
          toolCallCount: t.toolCallCount,
          shellErrorCount: t.shellErrorCount,
          ...(t.toolReceipts && t.toolReceipts.length > 0
            ? { toolReceipts: t.toolReceipts }
            : {}),
        }));
      }
    } catch {
      // Fall through to SQLite history lookup
    }
  }

  // 2. Codex thread_history_1.sqlite fallback
  if (runtime === "codex") {
    const codexDir = process.env.CODEX_HOME || join(homedir(), ".codex");
    const historyDbPath =
      opts.codexHistoryDbPath ||
      (resolvedPath.endsWith(".sqlite")
        ? join(dirname(resolvedPath), "thread_history_1.sqlite")
        : join(codexDir, "thread_history_1.sqlite"));
    if (existsSync(/*turbopackIgnore: true*/ historyDbPath)) {
      let hdb: DatabaseSync | null = null;
      try {
        hdb = new DatabaseSync(/*turbopackIgnore: true*/ historyDbPath, {
          readOnly: true,
        });
        hdb.exec("PRAGMA busy_timeout = 2000;");
        const bareThreadId = extractBareSessionId(sessionId);
        const rowsDesc = hdb
          .prepare(
            `SELECT rollout_ordinal, created_at_ms, item_type, item_json
             FROM thread_items
             WHERE thread_id = ?
             ORDER BY rollout_ordinal DESC
             LIMIT ?`,
          )
          .all(bareThreadId, cap * 8) as unknown as CodexThreadItemRow[];

        if (rowsDesc.length > 0) {
          const rowsAsc = rowsDesc.reverse();
          const st = createMutableSessionState(historyDbPath, "codex");
          st.transcriptMode = true;
          st.rawSessionId = bareThreadId;
          for (const it of rowsAsc) {
            applyCodexThreadItem(st, it);
          }
          const finalized = finalizeMutableState(st, 0, rowsAsc.length, true);
          return finalized.turns.slice(-cap).map((t, idx) => ({
            turnIdx: idx,
            role: t.role,
            text: t.text,
            ts: t.ts,
            toolNames: t.toolNames,
            toolCallCount: t.toolCallCount,
            shellErrorCount: t.shellErrorCount,
            ...(t.toolReceipts && t.toolReceipts.length > 0
              ? { toolReceipts: t.toolReceipts }
              : {}),
          }));
        }
      } catch {
        return [];
      } finally {
        try {
          hdb?.close();
        } catch {
          // ignore
        }
      }
    }
  }

  return [];
}
