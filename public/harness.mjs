#!/usr/bin/env node
/**
 * Agent Harness CLI Daemon, Incremental Transcript Tailer, Local Loopback
 * HTTP/SSE Server, Remote Room Ingestor, and JSON-RPC 2.0 MCP Server.
 *
 * Zero npm dependencies; requires Node.js >= 20.
 */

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
import { createServer } from "node:http";
import { homedir, hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const AI_TEXT_LIMIT = 2400;
const USER_TEXT_LIMIT = 24000;
const MAX_STORED_TURNS = 24;
const MAX_STORED_EVENTS = 160;
const MAX_TOOL_TIMELINE_POINTS = 4000;
const MAX_LINE_BYTES = 512_000;

// ---------- Profiles (mirrored from src/lib/profiles.ts) ----------

export const HARNESS_PROFILES = {
  solo: {
    profileId: "solo",
    name: "Solo Interactive Builder",
    shortLabel: "Solo Builder",
    tagline: "Tight 90s idle-question alerts and fast 750ms local loopback polling for 1 to 3 interactive sessions.",
    loopShellErrorThreshold: 3,
    unsteeredToolBurstLimit: 14,
    idleHumanAlertSec: 90,
    compactionWarnThreshold: 1,
    stripProse: false,
    maskRepoNames: false,
    pollIntervalMs: 750,
    cliFlags: "--profile solo --loop-limit 3 --idle-alert 90",
  },
  swarm: {
    profileId: "swarm",
    name: "Parallel Multi-Agent Swarm",
    shortLabel: "Parallel Swarm",
    tagline: "Balanced defaults for root + subagent orchestration across Claude Code, Codex, and Antigravity.",
    loopShellErrorThreshold: 4,
    unsteeredToolBurstLimit: 22,
    idleHumanAlertSec: 180,
    compactionWarnThreshold: 2,
    stripProse: false,
    maskRepoNames: false,
    pollIntervalMs: 1000,
    cliFlags: "--profile swarm --loop-limit 4 --burst-limit 22",
  },
  afk: {
    profileId: "afk",
    name: "Overnight / AFK Autonomous",
    shortLabel: "Overnight AFK",
    tagline: "High autonomy ceiling for long unattended runs; pages only on hard stalls (>12m) or deep retry loops.",
    loopShellErrorThreshold: 6,
    unsteeredToolBurstLimit: 48,
    idleHumanAlertSec: 720,
    compactionWarnThreshold: 3,
    stripProse: false,
    maskRepoNames: false,
    pollIntervalMs: 2000,
    cliFlags: "--profile afk --loop-limit 6 --burst-limit 48 --idle-alert 720",
  },
  zero_text: {
    profileId: "zero_text",
    name: "Zero-Text Public Telemetry",
    shortLabel: "Zero-Text Safe",
    tagline: "Drops all prompt/reply prose and masks repo paths at the collector edge for safe sharing or wallboards.",
    loopShellErrorThreshold: 4,
    unsteeredToolBurstLimit: 24,
    idleHumanAlertSec: 240,
    compactionWarnThreshold: 2,
    stripProse: true,
    maskRepoNames: true,
    pollIntervalMs: 1000,
    cliFlags: "--profile zero_text --strip-prose --mask-repos",
  },
};

// ---------- 16+ Rule Redaction & Luhn Check ----------

const REDACTIONS = [
  ["secret", /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g],
  ["secret", /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{12,}\b/g],
  ["secret", /\bhf_[A-Za-z0-9]{30,}\b/g],
  ["secret", /\b(?:ghp|gho|ghs|github_pat|xox[abpr]|AKIA|ASIA|AIza|ya29\.|glpat|dck|awk)[A-Za-z0-9_\-.]{12,}\b/g],
  ["secret", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g],
  ["secret", /\b(?:password|passwd|api[_-]?key|secret|token|client_secret|oauth[_-]?secret)\s*[:=]\s*["']?[^\s"']{6,}/gi],
  ["secret", /\b[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PAT|CREDENTIAL)[A-Z0-9_]*\s*[:=]\s*["']?[^\s"']{8,}/g],
  ["secret", /\b(?:api_?key|key|token|secret|sess|bearer)[_-][A-Za-z0-9]{20,}[A-Za-z0-9_-]*/gi],
  ["secret", /\bBearer\s+[A-Za-z0-9._~+\/-]{20,}=*/g],
  ["secret", /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss):\/\/[^:\s/]+:[^@\s]+@/gi],
  ["secret", /\b(?![0-9a-f]{40}\b)(?=(?:[A-Za-z_]*\d){4})(?=[A-Za-z0-9_]*[A-Za-z])[A-Za-z0-9_]{40,}\b/g],
  ["email", /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g],
  ["card", /\b\d(?:[ -]?\d){12,18}\b/g],
  ["phone", /(?:\+?\d{1,2}[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/g],
  ["phone", /(?<![\d.])(?:\+?1)?[2-9]\d{2}[2-9]\d{6}(?![\d.])/g],
  ["id_number", /\b\d{3}-\d{2}-\d{4}\b/g],
  ["path_user", /(?:\/Users|\/home)\/[A-Za-z0-9._-]+/g],
  ["path_user", /\b[A-Za-z]:\\Users\\[^\\\s"'<>|]+/g],
];

export function passesLuhn(digits) {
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

export function createRedactionTally() {
  return {
    secret: 0,
    email: 0,
    phone: 0,
    path_user: 0,
    card: 0,
    id_number: 0,
    paste_folded: 0,
  };
}

/**
 * Scrub secrets, emails, phone numbers, Luhn-valid cards, SSNs, DB credentials,
 * and home directory usernames before any turn or feed event is constructed.
 */
export function redact(text, tally) {
  let out = String(text ?? "");
  for (const [kind, re] of REDACTIONS) {
    re.lastIndex = 0;
    out = out.replace(re, (m) => {
      if (kind === "card") {
        const digits = m.replace(/\D/g, "");
        if (!passesLuhn(digits) || (m.trim() === digits && digits.length === 13 && digits.startsWith("1"))) {
          return m;
        }
      }
      if (tally && kind in tally) tally[kind] = (tally[kind] || 0) + 1;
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

// ---------- Helpers, Paste Folding & Prompt Classification ----------

function iso(v) {
  if (v == null || v === "") return null;
  if (typeof v === "number") return new Date(v < 1e12 ? v * 1000 : v).toISOString();
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function clip(s, n) {
  const str = String(s ?? "");
  return str.length > n ? str.slice(0, n) + "..." : str;
}

const LOG_OR_TRACE_LINE =
  /^\s*(?:at\s+\S+\s*\(|File\s+"[^"]+",\s+line\s+\d+|(?:ERROR|WARN|INFO|DEBUG|TRACE|FATAL|Exception|Traceback)\b|\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}|[+|]\s|\s*[{}[\]",:]+\s*$)/;

function foldPastedBlocks(rawText, tally) {
  let foldedCount = 0;
  let text = String(rawText ?? "");

  text = text.replace(/<pasted_content[^>]*>([\s\S]*?)(?:<\/pasted_content>|$)/g, (_, inner) => {
    const trimmed = String(inner).trim();
    const lines = trimmed.split("\n");
    if (lines.length <= 30 && trimmed.length <= 2500) return "\n" + trimmed + "\n";
    foldedCount++;
    const head = lines.slice(0, 4).join("\n").slice(0, 400);
    const tail = lines.slice(-2).join("\n").slice(-240);
    return `\n${head}\n[PASTED BLOCK: ${lines.length} lines folded]\n${tail}\n`;
  });

  text = text.replace(/```([^\n`]*)\n([\s\S]*?)```/g, (full, lang, body) => {
    const lines = String(body).replace(/\n$/, "").split("\n");
    if (lines.length <= 25 && full.length <= 2000) return full;
    foldedCount++;
    const tag = String(lang || "code").trim().slice(0, 24) || "code";
    const preview = lines.slice(0, 3).join("\n").slice(0, 240);
    return `\`\`\`${tag}\n${preview}\n[... PASTED ${tag.toUpperCase()}: ${lines.length} lines folded ...]\n\`\`\``;
  });

  const srcLines = text.split("\n");
  if (srcLines.length > 35) {
    const outLines = [];
    let run = [];
    const flushRun = () => {
      if (run.length > 25) {
        foldedCount++;
        outLines.push(run[0].slice(0, 200), `[PASTED LOG/DATA: ${run.length} lines folded]`, run[run.length - 1].slice(0, 200));
      } else {
        outLines.push(...run);
      }
      run = [];
    };
    for (const l of srcLines) {
      if (LOG_OR_TRACE_LINE.test(l) || l.length > 600) run.push(l);
      else {
        if (run.length) flushRun();
        outLines.push(l);
      }
    }
    if (run.length) flushRun();
    text = outLines.join("\n");
  }

  text = text.trim();
  if (text.length > USER_TEXT_LIMIT) {
    foldedCount++;
    const headLen = Math.floor(USER_TEXT_LIMIT * 0.62);
    const tailLen = Math.floor(USER_TEXT_LIMIT * 0.28);
    const omitted = text.length - headLen - tailLen;
    text = `${text.slice(0, headLen)}\n[... ${omitted} characters of large paste folded ...]\n${text.slice(-tailLen)}`;
  }
  if (foldedCount && tally) tally.paste_folded = (tally.paste_folded || 0) + foldedCount;
  return { text, foldedCount };
}

const NOT_TYPED = [
  /^<(system-reminder|task-notification|command-name|command-message|local-command|environment_context|user_instructions|permissions instructions|artifact-content|turn_aborted|bash-|user-prompt-submit-hook|recommended_plugins|user_shell_command|SKILL|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)/i,
  /^Base directory for this skill:/i,
  /^The following is a <SYSTEM_MESSAGE>/i,
  /^<SYSTEM_MESSAGE>/i,
  /^\[Request interrupted/i,
  /^This session is being continued from a previous conversation/i,
  /^Caveat: The messages below were generated/i,
  /^# AGENTS\.md instructions/i,
  /^\[Image: original/i,
];

function isTypedByPerson(text) {
  const t = String(text ?? "").trim();
  if (!t) return false;
  return !NOT_TYPED.some((re) => re.test(t));
}

const PASTED = /<pasted_content[^>]*>([\s\S]*?)(?:<\/pasted_content>|$)/g;
const unwrapPasted = (t) => String(t ?? "").replace(PASTED, (_, inner) => "\n" + inner + "\n").trim();

const EM_CHAR = String.fromCharCode(0x2014);
const ROLE = "(?:Dispatch|Secretary|Manager|Lead|Parent|Root|Coordinator|Supervisor|Owner|Reviewer|Fixer|Builder|Critic|Sidecar|Monitor|Relay|Integrator|Orchestrator|Watcher|Steward|Helper|Operator|Codex|Claude|Agent|Worker|Interviewer|Delegate|Router|Keeper|Continuity|Board|Intake|Checker)";
const AGENT_TURN = [
  /^<(?:skill|teammate-message|cross-session-message|channel|agent-message|message)\b/i,
  /^\[[^\]\n]{1,60}(?:\u2192|->)[^\]\n]{1,60}\]|^[\w%@.-]+(?: [\w%@.-]+){0,2} (?:\u2192|->) [\w%@.-]+/,
  /^\[(?!Image #)[^\]\n]{2,60}\]\s*\S/,
  /^(?:Message|Note|Relay|Reply|Update|Word|Correction|Request|Brief|Notice|Report|Answer|Feedback|Addendum|Return|Handoff)s? from\b|^From (?:the |a |an )?[\w .'’-]{1,50}?[:(,]/,
  /^(?:[A-Z0-9][\w@.'’-]*|[a-z0-9]+(?:-[a-z0-9]+)+)(?: [\w@.'’-]+){0,3} here\s*[:,.(]/,
  new RegExp(`^(?:[A-Z][\\w'’-]*\\s){0,3}${ROLE}(?:\\s[\\w'’.-]+){0,6}\\s*(?:\\([^)]{0,80}\\))?\\s*[:${EM_CHAR}]`),
  /^(?:MANAGER|CRITIC|SIDECAR|LEAD|ROOT|PARENT|DISPATCH|SECRETARY|COORDINATOR)\b/,
  /^[a-z0-9]+(?:-[a-z0-9]+)+(?:\s*\([^)]{0,60}\))?(?: \d{1,2}:\d{2}(?:Z| ?[AP]M| ET)?)?\s*:/,
  /^(?:[A-Z]{3,}:\s*)?I (?:verified|confirmed|checked|reconciled) (?!that you|if|whether)/,
  /^(?:Addendum \d+|(?:New|Updated?) (?:brief|task|assignment|addendum)\b|Brief updated\b|GO [A-Z]\b)/i,
  /^(?:Added|Filed|Logged|Flagged|Noted) (?:must-fix|blocking|review item|blocker|nit|follow-up)\b/i,
  /\bend with (?:DONE|READY|BLOCKED|PASS|FAIL|OK)(?:-[A-Z0-9_]+)+\b/,
  /^[^\n]{0,60}\brelay(?:ing|s|ed)?\b[^\n]{0,30}\b(?:the\s+)?(?:user|human|operator)\b/i,
  /^Continue (?:your|the|with your) (?:established |current |existing )?[\w -]{0,40}?\b(?:lane|assignment|task|brief)\b/,
];

const HUMAN_CS = /^(?![a-z0-9]+(?:-[a-z0-9]+)+\b)[a-z]|^(?:[A-Z'’]{2,}[\s,.!?]+){3}/;
const HUMAN_CI = /[?!]{2,}|\[Image #\d+\]|\b(?:plz|pls|u|ur|idk|idc|wtf|tf|bro|lol|yk|im|dont|cant|wont|didnt|isnt|ok|okay|yeah|nah|hmm|ty|thx)\b/i;
const humanish = (t) => HUMAN_CS.test(t) || HUMAN_CI.test(t);

const LAUNCH = [
  /^(?:You are|You're|You were|You own|You have been|Your (?:task|job|assignment|instructions|brief|role|goal)\b)/,
  /^(?:Read|Open|Run|Execute|Follow|Continue|Resume|Take)\b[^\n]{0,240}?(?:\bbrief\b|BRIEF|PROMPT\.md|SKILL\.md|ASSIGNMENT|\bassignment\b|[\w-]+\.md\b|notion\.(?:so|com)\/)/i,
  /^[~/.][\S]*\.md\s*$/,
  /^(?:Reply with|Say exactly|Run (?:the|exactly this one|one|this) (?:shell command|Bash call|command)|Use the Bash tool)/,
  /^(?:Role|Goal|Context|Task):\s/,
];
const CRON_OR_AUTO = /\b(?:cron|scheduled sweep|heartbeat|nightly|auto-wakeup|status sweep)\b/i;

function writtenByAgent(text) {
  const t = unwrapPasted(text);
  if (/^human\s+here\b|^FOLLOW-UP VERBATIM FROM USER\b/i.test(t)) return false;
  if (AGENT_TURN.some((re) => re.test(t))) return true;
  if (!humanish(t) && /^[A-Z][a-z]+(?:-[a-z0-9]+)+\b/.test(t)) return true;
  return false;
}

function isLaunchBrief(text) {
  const t = unwrapPasted(text);
  return (
    writtenByAgent(t) ||
    LAUNCH.some((re) => re.test(t)) ||
    (/\bbrief\b/i.test(t) && /[~/][\w./-]+\.(md|txt)\b/.test(t) && t.length < 400)
  );
}

function isHeatedText(text) {
  const t = String(text ?? "").trim();
  if (!t) return false;
  if (/[?!]{2,}/.test(t)) return true;
  if (/\b(?:wtf|broken|stop retrying|why did you|do not|never do|completely wrong|still failing)\b/i.test(t)) return true;
  const letters = t.replace(/[^A-Za-z]/g, "");
  if (letters.length >= 12 && letters === letters.toUpperCase()) return true;
  return false;
}

function isQuestionText(text) {
  const t = String(text ?? "").trim();
  if (!t) return false;
  const tail = t.slice(-220);
  if (/\?\s*["')\]*_`]*$/.test(tail)) return true;
  if (/\b(?:should i|would you like|which option|want me to|please confirm|let me know if)\b/i.test(tail)) return true;
  return false;
}

function sanitizeRepoHint(cwd, tally) {
  if (!cwd || typeof cwd !== "string") return undefined;
  const clean = redact(cwd, tally).replace(/^\/(?:Users|home)\/\[me\]\/?/, "~/").replace(/^[A-Za-z]:\\Users\\\[me\]\\?/, "~/");
  return clean.slice(0, 120) || undefined;
}

// ---------- Tool Categorization & Error Detection ----------

export function createToolMixCounts() {
  return { total: 0, shell: 0, edit: 0, read: 0, search: 0, subagent: 0, message: 0, other: 0 };
}

export function classifyToolCategory(rawName, inputObj) {
  const n = String(rawName || "").toLowerCase();
  if (n === "bash" && inputObj && typeof inputObj.command === "string" && /\bagent-msg\b/.test(inputObj.command)) {
    return "message";
  }
  if (/sendmessage|send_message|crosssessionmessage|send_input/.test(n)) return "message";
  if (/^(?:agent|task|invoke_subagent|dispatch|subagent|spawn_agent|fork_agent)$/.test(n)) return "subagent";
  if (/bash|shell|exec|run_command|terminal|write_stdin/.test(n)) return "shell";
  if (/edit|write|patch|replace|multi_edit|notebookedit/.test(n)) return "edit";
  if (/read|view|cat|open|list_dir/.test(n)) return "read";
  if (/grep|glob|search|find|web|ripgrep/.test(n)) return "search";
  return "other";
}

function bumpToolMix(counts, category) {
  counts.total = (counts.total || 0) + 1;
  counts[category] = (counts[category] || 0) + 1;
}

function formatActionBurst(counts) {
  if (!counts || !counts.total) return undefined;
  const parts = [];
  if (counts.shell) parts.push(`${counts.shell} shell`);
  if (counts.edit) parts.push(`${counts.edit} edits`);
  if (counts.read) parts.push(`${counts.read} reads`);
  if (counts.search) parts.push(`${counts.search} searches`);
  if (counts.subagent) parts.push(`${counts.subagent} subagents`);
  if (counts.message) parts.push(`${counts.message} msgs`);
  if (counts.other) parts.push(`${counts.other} tools`);
  return `[ACTIONS: ${parts.join(", ")}]`;
}

function describeToolAction(category, rawName, inputObj, tally) {
  const safeName = redact(String(rawName || category), tally).slice(0, 40);
  if (category === "shell") {
    const cmd = inputObj && typeof inputObj.command === "string"
      ? inputObj.command
      : inputObj && typeof inputObj.CommandLine === "string"
        ? inputObj.CommandLine
        : inputObj && typeof inputObj.cmd === "string"
          ? inputObj.cmd
          : "";
    const firstWord = cmd ? redact(cmd.trim().split(/\s+/).slice(0, 3).join(" "), tally) : "";
    return firstWord ? `Running ${clip(firstWord, 48)}` : `Running shell (${safeName})`;
  }
  if (category === "edit") {
    const p = inputObj && (inputObj.file_path || inputObj.path || inputObj.TargetFile || inputObj.Path);
    const f = p ? basename(redact(String(p), tally)) : "";
    return f ? `Editing ${clip(f, 44)}` : `Editing files (${safeName})`;
  }
  if (category === "read") {
    const p = inputObj && (inputObj.file_path || inputObj.path || inputObj.Path);
    const f = p ? basename(redact(String(p), tally)) : "";
    return f ? `Reading ${clip(f, 44)}` : `Reading files (${safeName})`;
  }
  if (category === "search") return `Searching codebase (${safeName})`;
  if (category === "subagent") return `Spawning subagent (${safeName})`;
  if (category === "message") return `Messaging peer agent (${safeName})`;
  return `Using tool ${safeName}`;
}

function safeCategoryActionLabel(category) {
  switch (category) {
    case "shell": return "Executing shell command";
    case "edit": return "Applying code edit";
    case "read": return "Reading workspace files";
    case "search": return "Searching workspace";
    case "subagent": return "Delegating to subagent";
    case "message": return "Sending inter-agent message";
    default: return "Executing tool";
  }
}

const NON_ZERO_EXIT_RE = /\b(?:exit(?:ed)?\s+(?:with\s+)?(?:code|status)|return\s+code)\s*[:=]?\s*[1-9]\d*\b/i;
const JSON_NON_ZERO_EXIT_RE = /"(?:exit_?code|exitCode|statusCode)"\s*:\s*[1-9]\d*/;

function extractToolResultText(val) {
  if (typeof val === "string") return val;
  if (Array.isArray(val)) {
    return val
      .map((b) => (typeof b === "string" ? b : b && typeof b.text === "string" ? b.text : ""))
      .join("\n");
  }
  if (val && typeof val === "object") {
    if (typeof val.text === "string") return val.text;
    if (typeof val.output === "string") return val.output;
    try { return JSON.stringify(val); } catch { return ""; }
  }
  return "";
}

function isErrorToolResult(blockOrObj) {
  if (!blockOrObj || typeof blockOrObj !== "object") return false;
  if (blockOrObj.is_error === true || blockOrObj.isError === true) return true;
  if (typeof blockOrObj.status === "string" && /^(?:error|failed)$/i.test(blockOrObj.status)) return true;
  if (typeof blockOrObj.exit_code === "number" && blockOrObj.exit_code !== 0) return true;
  if (typeof blockOrObj.exitCode === "number" && blockOrObj.exitCode !== 0) return true;
  const txt = extractToolResultText(blockOrObj.content ?? blockOrObj.output ?? blockOrObj.tool_result ?? blockOrObj.result);
  if (!txt) return false;
  if (NON_ZERO_EXIT_RE.test(txt) || JSON_NON_ZERO_EXIT_RE.test(txt)) return true;
  if (/"is_error"\s*:\s*true/i.test(txt)) return true;
  return false;
}

// ---------- Deterministic Callsign Generation ----------

const CALLSIGNS = [
  "CARBON", "NEON", "ARGON", "KRYPTON", "XENON", "COBALT",
  "TITAN", "VEGA", "ORION", "PULSE", "PRISM", "VECTOR",
  "ATLAS", "NOVA", "SOLAR", "CIPHER", "VERTEX", "APEX",
  "DELTA", "HELIX", "QUANTUM", "SPARK", "FORGE", "ZENITH",
];

function fnv1a(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function makeCallsign(agentId) {
  const h = fnv1a(String(agentId));
  const word = CALLSIGNS[h % CALLSIGNS.length];
  const suffix = String((h >>> 8) % 90 + 10);
  return `${word}-${suffix}`;
}

// ---------- Transcript Discovery & Format Detection ----------

function wslUserHomes() {
  const root = "/mnt/c/Users";
  if (!existsSync(root)) return [];
  const skip = new Set(["public", "default", "default user", "all users", "desktop.ini"]);
  let names = [];
  try { names = readdirSync(root); } catch { return []; }
  const out = [];
  for (const n of names) {
    if (!n || n.startsWith(".") || skip.has(n.toLowerCase())) continue;
    const full = join(root, n);
    try { if (statSync(full).isDirectory()) out.push(full); } catch {}
  }
  return out;
}

function walkJsonlFiles(dir, out, seenDirs = new Set()) {
  let real;
  try { real = realpathSync(dir); } catch { return; }
  if (seenDirs.has(real)) return;
  seenDirs.add(real);

  let entries;
  try { entries = readdirSync(real, { withFileTypes: true }); } catch { return; }
  for (const ent of entries) {
    const name = ent.name;
    if (name === "node_modules" || name === ".git") continue;
    const p = join(real, name);
    if (ent.isDirectory()) {
      walkJsonlFiles(p, out, seenDirs);
    } else if (ent.isFile() && name.endsWith(".jsonl") && name !== "transcript_full.jsonl") {
      try {
        const s = statSync(p);
        out.push({ path: p, mtimeMs: s.mtimeMs, size: s.size });
      } catch {}
    }
  }
}

export function discoverTranscriptRoots(customDirs = []) {
  if (customDirs && customDirs.length > 0) {
    return customDirs.map((d) => resolve(d));
  }
  const home = homedir();
  const claudeDir = process.env.CLAUDE_CONFIG_DIR || join(home, ".claude");
  const codexDir = process.env.CODEX_HOME || join(home, ".codex");
  const agyConvsDir = join(home, ".gemini", "antigravity", "conversations");
  const agyBrainDir = join(
    process.env.ANTIGRAVITY_APP_DATA_DIR || join(home, ".gemini", "antigravity-cli"),
    "brain",
  );
  const roots = [
    join(claudeDir, "projects"),
    join(codexDir, "sessions"),
    agyConvsDir,
    agyBrainDir,
  ];
  for (const winHome of wslUserHomes()) {
    roots.push(
      join(winHome, ".claude", "projects"),
      join(winHome, ".codex", "sessions"),
      join(winHome, ".gemini", "antigravity", "conversations"),
      join(winHome, ".gemini", "antigravity-cli", "brain"),
    );
  }
  return roots;
}

function detectFormatFromLine(obj, filePath) {
  if (obj && typeof obj === "object") {
    if (obj.type === "session_meta" || obj.type === "response_item" || obj.type === "turn_context" || obj.type === "event_msg" || obj.type === "compacted") {
      return "codex";
    }
    if (obj.type === "USER_INPUT" || obj.type === "PLANNER_RESPONSE" || obj.type === "TOOL_RESULT") {
      return "antigravity";
    }
    if (obj.type === "assistant" || obj.type === "user" || obj.type === "system" || obj.sessionId) {
      return "claude_code";
    }
  }
  if (/[/\\]\.codex[/\\]|rollout-/i.test(filePath)) return "codex";
  if (/antigravity|transcript\.jsonl$/i.test(filePath)) return "antigravity";
  return "claude_code";
}

// ---------- Incremental Per-Session State Machine ----------

function createSessionState(filePath) {
  const baseName = basename(filePath, ".jsonl");
  const isSubagentPath = /^agent-/i.test(baseName) || /[/\\]subagents[/\\]/i.test(filePath);
  const parentFolderUuidMatch = /[/\\]([0-9a-f]{8}-[0-9a-f-]{27})(?:[/\\]subagents)?[/\\][^/\\]+$/i.exec(filePath);
  return {
    filePath,
    baseName,
    isSubagentFile: isSubagentPath,
    format: null,
    rawSessionId: null,
    parentSessionId: isSubagentPath && parentFolderUuidMatch ? parentFolderUuidMatch[1] : null,
    agyId: (() => {
      if (baseName === "transcript") {
        const m = /[/\\]([0-9a-f]{8}-[0-9a-f-]{27})(?:[/\\][^/\\]+)*[/\\]transcript\.jsonl$/i.exec(filePath);
        if (m) return "agy-" + m[1];
        const parentDir = basename(dirname(filePath));
        return parentDir ? "agy-" + parentDir : "agy-" + baseName;
      }
      return null;
    })(),
    title: "",
    briefSummary: "",
    modelLabel: "",
    repoHint: "",
    branch: "",
    startedAt: null,
    lastEventAt: null,
    tally: createRedactionTally(),
    toolMixOwn: createToolMixCounts(),
    compactions: 0,
    consecutiveErrors: 0,
    pendingToolCall: false,
    lastToolAction: "",
    lastToolSafeAction: "",
    humanSteers: 0,
    unsteeredToolsSinceHuman: 0,
    sawAgentPacket: false,
    sawBriefLaunch: false,
    isAutonomousBrief: false,
    turns: [],
    turnSeq: 0,
    events: [],
    eventSeq: 0,
    toolPoints: [],
    spawnedChildIds: new Set(),
    messagedTargets: new Map(), // target -> { count, lastTs }
    forkedFromId: null,
    burst: createToolMixCounts(),
    pendingAiMsgs: [],
    pendingAiTs: null,
  };
}

function recordTimestamp(st, tsRaw) {
  const t = iso(tsRaw);
  if (!t) return null;
  if (!st.startedAt || t < st.startedAt) st.startedAt = t;
  if (!st.lastEventAt || t > st.lastEventAt) st.lastEventAt = t;
  return t;
}

function pushTurn(st, turn) {
  st.turns.push(turn);
  if (st.turns.length > MAX_STORED_TURNS) {
    st.turns = st.turns.slice(-MAX_STORED_TURNS);
  }
}

function pushEvent(st, ev) {
  st.events.push(ev);
  if (st.events.length > MAX_STORED_EVENTS) {
    st.events = st.events.slice(-MAX_STORED_EVENTS);
  }
}

function pushToolPoint(st, ts, category) {
  st.toolPoints.push({ ts, category });
  if (st.toolPoints.length > MAX_TOOL_TIMELINE_POINTS) {
    st.toolPoints = st.toolPoints.slice(-MAX_TOOL_TIMELINE_POINTS);
  }
}

function pushPendingAiMsg(st, rawText, ts) {
  const trimmed = String(rawText ?? "").trim();
  if (trimmed) {
    const scrubbed = foldPastedBlocks(redact(trimmed, st.tally)).text;
    if (scrubbed) {
      st.pendingAiMsgs.push(scrubbed);
      if (st.pendingAiMsgs.length > 24) st.pendingAiMsgs = st.pendingAiMsgs.slice(-24);
    }
  }
  if (ts) st.pendingAiTs = ts;
}

function formatSettledAiTurn(pendingAiMsgs, actions) {
  const finalRaw = pendingAiMsgs.length ? pendingAiMsgs[pendingAiMsgs.length - 1] : "";
  const finalText =
    finalRaw.length > AI_TEXT_LIMIT
      ? finalRaw.slice(0, Math.floor(AI_TEXT_LIMIT * 0.4)) +
        "\n[...]\n" +
        finalRaw.slice(-Math.floor(AI_TEXT_LIMIT * 0.5))
      : finalRaw;
  const midTexts = pendingAiMsgs.length > 1 ? pendingAiMsgs.slice(0, -1) : [];
  const notes = [];
  let totalLen = 0;
  for (const m of midTexts) {
    const oneLine = m.replace(/\s+/g, " ").trim();
    if (!oneLine) continue;
    const item = clip(oneLine, 140);
    if (totalLen + item.length + (notes.length ? 3 : 0) > 360) break;
    notes.push(item);
    totalLen += item.length + (notes.length > 1 ? 3 : 0);
  }
  let displayText = finalText;
  if (notes.length) {
    const crumb = `[mid-turn: ${notes.join(" | ")}]`;
    displayText = displayText ? `${crumb}\n${displayText}` : crumb;
  }
  return {
    text: displayText || actions || "Executed tools",
    isQuestion: isQuestionText(finalRaw),
  };
}

function flushPendingAgentTurn(st) {
  const actions = formatActionBurst(st.burst);
  if (!st.pendingAiMsgs.length && !actions) return;
  const ts = st.pendingAiTs || st.lastEventAt || new Date().toISOString();
  const formatted = formatSettledAiTurn(st.pendingAiMsgs, actions);
  pushTurn(st, {
    id: `${st.baseName}-t-${++st.turnSeq}`,
    role: "agent",
    text: formatted.text,
    ts,
    actionSummary: actions,
    isQuestion: formatted.isQuestion || undefined,
  });
  st.pendingAiMsgs = [];
  st.pendingAiTs = null;
  st.burst = createToolMixCounts();
}

function recordToolCall(st, rawName, inputObj, ts) {
  const category = classifyToolCategory(rawName, inputObj);
  bumpToolMix(st.toolMixOwn, category);
  bumpToolMix(st.burst, category);
  st.unsteeredToolsSinceHuman++;
  st.pendingToolCall = true;
  st.lastToolAction = describeToolAction(category, rawName, inputObj, st.tally);
  st.lastToolSafeAction = safeCategoryActionLabel(category);
  const eventTs = ts || st.lastEventAt || new Date().toISOString();
  pushToolPoint(st, eventTs, category);
  pushEvent(st, {
    id: `${st.baseName}-e-${++st.eventSeq}`,
    ts: eventTs,
    category,
    summary: st.lastToolAction,
    safeSummary: st.lastToolSafeAction,
    severity: "normal",
  });
  return category;
}

function recordToolResultOutcome(st, isErr, ts) {
  st.pendingToolCall = false;
  if (isErr) {
    st.consecutiveErrors++;
    pushEvent(st, {
      id: `${st.baseName}-e-${++st.eventSeq}`,
      ts: ts || st.lastEventAt || new Date().toISOString(),
      category: "alert",
      summary: `Tool returned non-zero error (streak ${st.consecutiveErrors})`,
      safeSummary: `Tool returned non-zero error (streak ${st.consecutiveErrors})`,
      severity: st.consecutiveErrors >= 3 ? "critical" : "warn",
    });
  } else {
    st.consecutiveErrors = 0;
  }
}

function unwrapAntigravityUser(raw) {
  const s = String(raw ?? "");
  const matches = [...s.matchAll(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/g)];
  if (matches.length) return matches.map((m) => m[1].trim()).filter(Boolean).join("\n\n");
  return s
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
    .trim();
}

function recordUserOrAgentMessage(st, rawText, ts, forceSystem = false) {
  const redactedRaw = redact(String(rawText ?? ""), st.tally);
  const { text } = foldPastedBlocks(redactedRaw, st.tally);
  if (!text) return;

  if (forceSystem || writtenByAgent(text) || (st.turns.length === 0 && isLaunchBrief(text))) {
    st.sawAgentPacket = true;
    if (st.turns.length === 0) {
      st.sawBriefLaunch = true;
      if (CRON_OR_AUTO.test(text)) st.isAutonomousBrief = true;
      if (!st.briefSummary) st.briefSummary = clip(text.replace(/\s+/g, " "), 160);
      if (!st.title) st.title = clip(text.replace(/\s+/g, " "), 80);
    }
    pushTurn(st, {
      id: `${st.baseName}-t-${++st.turnSeq}`,
      role: "system",
      text: clip(text, 800),
      ts: ts || new Date().toISOString(),
    });
    return;
  }

  flushPendingAgentTurn(st);
  st.humanSteers++;
  st.unsteeredToolsSinceHuman = 0;
  st.consecutiveErrors = 0;
  st.pendingToolCall = false;
  if (!st.title) st.title = clip(text.replace(/\s+/g, " "), 80);

  const heated = isHeatedText(text);
  pushTurn(st, {
    id: `${st.baseName}-t-${++st.turnSeq}`,
    role: "human",
    text: clip(text, 1200),
    ts: ts || new Date().toISOString(),
    isHeated: heated || undefined,
    isQuestion: isQuestionText(text) || undefined,
  });
  pushEvent(st, {
    id: `${st.baseName}-e-${++st.eventSeq}`,
    ts: ts || new Date().toISOString(),
    category: "steer",
    summary: clip(text.replace(/\s+/g, " "), 110),
    safeSummary: "[human steer recorded; text stripped by profile]",
    severity: heated ? "warn" : "normal",
  });
}

function addMessageTarget(st, rawTarget, ts) {
  const clean = String(rawTarget || "").trim().slice(0, 80);
  if (!clean || clean.length < 2) return;
  const prev = st.messagedTargets.get(clean) || { count: 0, lastTs: ts };
  prev.count++;
  if (ts && (!prev.lastTs || ts > prev.lastTs)) prev.lastTs = ts;
  st.messagedTargets.set(clean, prev);
}

function ccText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  if (content.some((b) => b && b.type === "tool_result")) return "";
  return content
    .map((b) => (b && b.type === "text" && typeof b.text === "string" ? b.text : ""))
    .join("\n")
    .trim();
}

function processLine(st, line) {
  if (!line || line[0] !== "{") return;
  let o;
  try { o = JSON.parse(line); } catch { return; }
  if (!o || typeof o !== "object") return;

  if (!st.format) {
    st.format = detectFormatFromLine(o, st.filePath);
  }

  if (st.format === "claude_code") {
    const ts = recordTimestamp(st, o.timestamp);
    if (!st.repoHint && o.cwd) st.repoHint = sanitizeRepoHint(o.cwd, st.tally) || "";
    if (!st.branch && o.gitBranch) st.branch = redact(String(o.gitBranch), st.tally).slice(0, 64);

    if (o.sessionId) {
      if (st.isSubagentFile) {
        if (String(o.sessionId) !== st.baseName && !st.parentSessionId) {
          st.parentSessionId = String(o.sessionId);
        }
      } else if (!st.rawSessionId) {
        st.rawSessionId = String(o.sessionId);
      }
    }

    if (o.type === "system" && o.subtype === "compact_boundary") {
      st.compactions++;
      return;
    }

    if (o.type === "assistant" && o.message && Array.isArray(o.message.content)) {
      if (!st.modelLabel && o.message.model) {
        st.modelLabel = redact(String(o.message.model), st.tally).slice(0, 60);
      }
      const texts = [];
      for (const b of o.message.content) {
        if (!b) continue;
        if (b.type === "text" && b.text) {
          texts.push(b.text);
        } else if (b.type === "tool_use") {
          const nm = String(b.name || "");
          const cat = recordToolCall(st, nm, b.input, ts);
          if (cat === "message") {
            const tgt = b.input && (b.input.to || b.input.recipient || b.input.Recipient || b.input.session || b.input.target);
            if (typeof tgt === "string") addMessageTarget(st, tgt, ts);
            else if (nm === "Bash" && b.input && typeof b.input.command === "string") {
              const mTgt = /\bagent-msg\s+(?:send\s+)?(?:--\S+\s+)*["']?([a-zA-Z0-9_-]{4,64})["']?/.exec(b.input.command);
              if (mTgt && mTgt[1] !== "send") addMessageTarget(st, mTgt[1], ts);
            }
          }
        }
      }
      const joined = texts.join("\n").trim();
      pushPendingAiMsg(st, joined, ts);
      return;
    }

    if (o.type === "user" && o.message) {
      if (Array.isArray(o.message.content)) {
        const results = o.message.content.filter((b) => b && b.type === "tool_result");
        if (results.length > 0) {
          const anyErr = results.some((r) => isErrorToolResult(r));
          recordToolResultOutcome(st, anyErr, ts);
          for (const r of results) {
            const txt = extractToolResultText(r.content);
            const mSub = /"agentId"\s*:\s*"([A-Za-z0-9_-]{3,64})"/i.exec(txt);
            if (mSub) st.spawnedChildIds.add(mSub[1]);
          }
          return;
        }
      }

      const rawText = ccText(o.message.content);
      if (!rawText) return;
      if (/^This session is being continued from a previous conversation/i.test(rawText.trim())) {
        st.compactions++;
        return;
      }
      if (o.isMeta) return;
      if (st.isSubagentFile) {
        if (!st.briefSummary) {
          const clean = redact(rawText.replace(/\s+/g, " "), st.tally).trim();
          st.briefSummary = clip(clean, 160);
          st.title = st.title || clip(clean, 80);
          pushTurn(st, {
            id: `${st.baseName}-t-${++st.turnSeq}`,
            role: "system",
            text: clip(clean, 600),
            ts: ts || new Date().toISOString(),
          });
        }
        return;
      }
      const src = o.promptSource;
      const origin = o.turnOrigin;
      const typed =
        src === "typed" ||
        src === "queued" ||
        (src === "sdk" && origin === "human") ||
        (src == null && origin === "human") ||
        (src == null && origin == null);
      if (!typed) return;
      if (!isTypedByPerson(rawText)) return;
      recordUserOrAgentMessage(st, rawText, ts, false);
    }
    return;
  }

  if (st.format === "codex") {
    const p = o.payload || {};
    const ts = recordTimestamp(st, o.timestamp || p.timestamp);
    if (o.type === "session_meta") {
      if (p.id && !st.rawSessionId) st.rawSessionId = String(p.id);
      if (p.cwd && !st.repoHint) st.repoHint = sanitizeRepoHint(p.cwd, st.tally) || "";
      if (p.model && !st.modelLabel) st.modelLabel = redact(String(p.model), st.tally).slice(0, 60);
      if (p.git && p.git.branch && !st.branch) st.branch = redact(String(p.git.branch), st.tally).slice(0, 64);
      if (p.forked_from_id && !st.forkedFromId) st.forkedFromId = String(p.forked_from_id);
      if (p.parent_session_id && !st.parentSessionId) st.parentSessionId = String(p.parent_session_id);
      return;
    }
    if (o.type === "turn_context") {
      if (p.cwd && !st.repoHint) st.repoHint = sanitizeRepoHint(p.cwd, st.tally) || "";
      if (p.model && !st.modelLabel) st.modelLabel = redact(String(p.model), st.tally).slice(0, 60);
      return;
    }
    if (o.type === "compacted" || (o.type === "event_msg" && (p.type === "context_compacted" || p.type === "compaction"))) {
      st.compactions++;
      return;
    }
    if (o.type === "response_item") {
      if (p.type === "function_call" || p.type === "local_shell_call" || p.type === "custom_tool_call") {
        let parsedArgs = null;
        if (typeof p.arguments === "string") {
          try { parsedArgs = JSON.parse(p.arguments); } catch {}
        } else if (p.arguments && typeof p.arguments === "object") {
          parsedArgs = p.arguments;
        } else if (p.action && typeof p.action === "object") {
          parsedArgs = p.action;
        }
        const cat = recordToolCall(st, p.name || p.type, parsedArgs, ts);
        if (cat === "message" && parsedArgs) {
          const tgt = parsedArgs.id || parsedArgs.recipient || parsedArgs.to || parsedArgs.target;
          if (typeof tgt === "string") addMessageTarget(st, tgt, ts);
        }
        st.pendingAiTs = ts || st.pendingAiTs;
        return;
      }
      if (p.type === "function_call_output" || p.type === "local_shell_call_output" || p.type === "custom_tool_call_output") {
        const isErr = isErrorToolResult({ output: p.output, status: p.status, exit_code: p.exit_code });
        recordToolResultOutcome(st, isErr, ts);
        const outTxt = extractToolResultText(p.output);
        const mChild = /"(?:agent_id|session_id|conversationId)"\s*:\s*"([A-Za-z0-9_-]{3,64})"/i.exec(outTxt);
        if (mChild) st.spawnedChildIds.add(mChild[1]);
        return;
      }
      if (p.type === "message") {
        const blocks = Array.isArray(p.content) ? p.content : [];
        const text = blocks.map((b) => (b && typeof b.text === "string" ? b.text : "")).join("\n").trim();
        if (!text) return;
        if (p.role === "user") {
          if (!isTypedByPerson(text)) return;
          recordUserOrAgentMessage(st, text, ts, false);
        } else if (p.role === "assistant") {
          pushPendingAiMsg(st, text, ts || st.pendingAiTs);
        }
      }
    }
    return;
  }

  if (st.format === "antigravity") {
    const ts = recordTimestamp(st, o.created_at || o.timestamp);
    if (!st.rawSessionId && o.conversation_id) st.rawSessionId = String(o.conversation_id);
    if (!st.repoHint && (o.cwd || o.workspace)) {
      st.repoHint = sanitizeRepoHint(o.cwd || o.workspace, st.tally) || "";
    }
    if (!st.modelLabel && (o.model || o.planner_model)) {
      st.modelLabel = redact(String(o.model || o.planner_model), st.tally).slice(0, 60);
    }

    if (o.type === "COMPACTION") {
      st.compactions++;
      return;
    }

    if (o.type === "SYSTEM_MESSAGE") {
      const rawSys = String(o.content ?? "");
      const mSender = /\bsender=([0-9a-f]{8}-[0-9a-f-]{27})(?![/a-z0-9-])/i.exec(rawSys);
      if (mSender) {
        const candParent = "agy-" + mSender[1];
        if (candParent !== st.agyId && !st.parentSessionId && st.turns.length === 0) {
          st.parentSessionId = candParent;
          st.sawBriefLaunch = true;
        }
      }
      if (st.turns.length === 0 && rawSys) {
        const cleanBrief = redact(rawSys.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(), st.tally);
        if (cleanBrief && !st.briefSummary) {
          st.briefSummary = clip(cleanBrief, 160);
          st.title = st.title || clip(cleanBrief, 80);
        }
      }
      return;
    }

    if (o.type === "USER_INPUT") {
      const rawContent = String(o.content ?? "");
      if (!st.repoHint) {
        const wsMatch = /Active Workspaces:\s*\n-\s*([^\n]+)/.exec(rawContent);
        if (wsMatch) st.repoHint = sanitizeRepoHint(wsMatch[1].trim(), st.tally) || "";
      }
      if (o.source && o.source !== "USER_EXPLICIT") return;
      const text = unwrapAntigravityUser(rawContent);
      if (!isTypedByPerson(text)) {
        if (st.turns.length === 0 && /<SYSTEM_MESSAGE>/.test(rawContent)) {
          const cleanBrief = redact(rawContent.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(), st.tally);
          if (cleanBrief) {
            st.sawBriefLaunch = true;
            st.briefSummary = clip(cleanBrief, 160);
            st.title = st.title || clip(cleanBrief, 80);
            pushTurn(st, {
              id: `${st.baseName}-t-${++st.turnSeq}`,
              role: "system",
              text: clip(cleanBrief, 600),
              ts: ts || new Date().toISOString(),
            });
          }
        }
        return;
      }
      recordUserOrAgentMessage(st, text, ts, false);
      return;
    }

    if (o.type === "PLANNER_RESPONSE") {
      if (Array.isArray(o.tool_calls)) {
        for (const tc of o.tool_calls) {
          if (!tc) continue;
          const nm = String(tc.name || tc.tool_name || "");
          const args = tc.args || tc.arguments || tc.input || {};
          const cat = recordToolCall(st, nm, args, ts);
          if (cat === "message" || nm === "send_message") {
            const rec = args.Recipient || args.recipient || args.to;
            if (typeof rec === "string" && rec.trim()) {
              addMessageTarget(st, "agy-" + rec.trim().replace(/^agy-/, ""), ts);
            }
          }
        }
      }
      if (typeof o.content === "string" && o.content.trim()) {
        pushPendingAiMsg(st, o.content, ts || st.pendingAiTs);
      } else if (ts && !st.pendingAiTs) {
        st.pendingAiTs = ts;
      }
      return;
    }

    if (o.type === "GENERIC" || o.type === "TOOL_RESULT" || o.tool_result !== undefined || o.output !== undefined) {
      const isErr = isErrorToolResult(o);
      recordToolResultOutcome(st, isErr, ts);
      const rawOut = extractToolResultText(o.output ?? o.content ?? o.result ?? o.tool_result ?? o);
      for (const mSub of rawOut.matchAll(/"conversationId"\s*:\s*"([A-Za-z0-9_-]{3,64})"/gi)) {
        const childId = "agy-" + mSub[1].replace(/^agy-/, "");
        if (childId !== st.agyId) st.spawnedChildIds.add(childId);
      }
    }
  }
}

function finalizeTurnsSnapshot(st) {
  const copy = [...st.turns];
  const actions = formatActionBurst(st.burst);
  if (st.pendingAiMsgs.length || actions) {
    const formatted = formatSettledAiTurn(st.pendingAiMsgs, actions);
    copy.push({
      id: `${st.baseName}-t-live`,
      role: "agent",
      text: formatted.text,
      ts: st.pendingAiTs || st.lastEventAt || new Date().toISOString(),
      actionSummary: actions,
      isQuestion: formatted.isQuestion || undefined,
    });
  }
  return copy.slice(-16).map((t) => {
    const out = { id: t.id, role: t.role, text: t.text, ts: t.ts };
    if (t.actionSummary) out.actionSummary = t.actionSummary;
    if (t.isHeated) out.isHeated = true;
    if (t.isQuestion) out.isQuestion = true;
    return out;
  });
}

// ---------- Incremental File Tailer ----------

export class TranscriptMonitor {
  constructor(opts = {}) {
    this.customDirs = opts.dirs || [];
    this.minutes = Number.isFinite(opts.minutes) ? opts.minutes : 180;
    this.fileCache = new Map();
  }

  poll() {
    const t0 = performance.now();
    const now = Date.now();
    const cutoffMs = this.minutes > 0 ? now - this.minutes * 60 * 1000 : 0;
    const roots = discoverTranscriptRoots(this.customDirs);
    const files = [];
    const seenDirs = new Set();
    for (const root of roots) {
      if (existsSync(root)) walkJsonlFiles(root, files, seenDirs);
    }

    const activePaths = new Set();
    let changed = false;

    for (const f of files) {
      if (cutoffMs && f.mtimeMs < cutoffMs) continue;
      activePaths.add(f.path);
      let entry = this.fileCache.get(f.path);

      if (entry && entry.mtimeMs === f.mtimeMs && entry.size === f.size) {
        continue;
      }

      if (!entry || f.size < entry.offset) {
        entry = {
          path: f.path,
          mtimeMs: 0,
          size: 0,
          offset: 0,
          remainder: "",
          state: createSessionState(f.path),
        };
        this.fileCache.set(f.path, entry);
      }

      changed = true;
      this.#readIncrement(entry, f.size, f.mtimeMs);
    }

    for (const key of this.fileCache.keys()) {
      if (!activePaths.has(key)) {
        this.fileCache.delete(key);
        changed = true;
      }
    }

    return {
      changed,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      fileCount: this.fileCache.size,
    };
  }

  #readIncrement(entry, fileSize, mtimeMs) {
    let fd;
    try {
      fd = openSync(entry.path, "r");
      const actualSize = Math.min(fileSize, fstatSync(fd).size);
      const bytesToRead = actualSize - entry.offset;
      if (bytesToRead <= 0) {
        entry.mtimeMs = mtimeMs;
        entry.size = actualSize;
        return;
      }

      const buf = Buffer.allocUnsafe(bytesToRead);
      let totalRead = 0;
      while (totalRead < bytesToRead) {
        const n = readSync(fd, buf, totalRead, bytesToRead - totalRead, entry.offset + totalRead);
        if (n <= 0) break;
        totalRead += n;
      }

      const chunk = entry.remainder + buf.toString("utf8", 0, totalRead);
      const parts = chunk.split("\n");
      const trailing = parts.pop() || "";

      for (const rawLine of parts) {
        const line = rawLine.trim();
        if (line && line.length <= MAX_LINE_BYTES) {
          processLine(entry.state, line);
        }
      }

      // If file has no trailing newline yet, still parse trailing line if it is complete JSON.
      const trimmedTail = trailing.trim();
      if (trimmedTail.startsWith("{") && trimmedTail.length <= MAX_LINE_BYTES) {
        let parsed = false;
        try {
          JSON.parse(trimmedTail);
          parsed = true;
        } catch {}
        if (parsed) {
          processLine(entry.state, trimmedTail);
          entry.remainder = "";
        } else {
          entry.remainder = trailing;
        }
      } else {
        entry.remainder = trailing;
      }

      entry.offset += totalRead;
      entry.size = actualSize;
      entry.mtimeMs = mtimeMs;
    } catch {
      // Skip transient read errors without crashing daemon.
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch {}
      }
    }
  }

  getSessionStates() {
    return [...this.fileCache.values()].map((e) => ({ entry: e, state: e.state }));
  }
}

// ---------- Profile Evaluation & Snapshot Assembly ----------

export function evaluateAgentUnderConfig(agent, cfg, index) {
  let status = agent.status;
  let statusReason = agent.statusReason;
  let recommendedIntervention = agent.recommendedIntervention;

  const isStillActive = agent.idleSec <= cfg.idleHumanAlertSec || agent.status !== "idle";
  if (
    (agent.consecutiveErrors >= cfg.loopShellErrorThreshold && agent.idleSec <= 900) ||
    (isStillActive &&
      (agent.unsteeredToolsSinceHuman >= cfg.unsteeredToolBurstLimit ||
        agent.compactions >= cfg.compactionWarnThreshold + 1))
  ) {
    status = "loop_warning";
    if (agent.consecutiveErrors >= cfg.loopShellErrorThreshold) {
      statusReason = `${agent.consecutiveErrors} consecutive non-zero shell runs (threshold ${cfg.loopShellErrorThreshold})`;
      recommendedIntervention =
        recommendedIntervention ||
        "Stop retrying the failing shell command. Read the full stderr output, state the root cause in two sentences, and verify with a targeted unit test first.";
    } else if (agent.unsteeredToolsSinceHuman >= cfg.unsteeredToolBurstLimit) {
      statusReason = `${agent.unsteeredToolsSinceHuman} unsteered tool calls since last human checkpoint (limit ${cfg.unsteeredToolBurstLimit})`;
      recommendedIntervention =
        recommendedIntervention ||
        "Pause implementation and post a 3-bullet checkpoint: what changed, what passes, and any assumption you made.";
    } else {
      statusReason = `${agent.compactions} context compactions detected; risk of instruction drift`;
      recommendedIntervention =
        recommendedIntervention ||
        "Write a clean handoff checkpoint to disk and resume in a fresh session to avoid context rot.";
    }
  } else if (
    status === "loop_warning" &&
    agent.consecutiveErrors < cfg.loopShellErrorThreshold &&
    agent.unsteeredToolsSinceHuman < cfg.unsteeredToolBurstLimit
  ) {
    status = "executing_tool";
    statusReason = "Within active profile autonomy ceiling; executing tool burst cleanly";
    recommendedIntervention = undefined;
  }

  if (
    status !== "loop_warning" &&
    agent.recentTurns.length > 0 &&
    agent.recentTurns[agent.recentTurns.length - 1]?.isQuestion &&
    agent.idleSec >= Math.min(cfg.idleHumanAlertSec, 60)
  ) {
    status = "awaiting_human";
    statusReason = `Waiting for human reply after question (${agent.idleSec}s idle)`;
    recommendedIntervention =
      recommendedIntervention || "Answer the agent's open question or provide a direct decision to unblock.";
  } else if (
    status === "awaiting_human" &&
    !agent.recentTurns[agent.recentTurns.length - 1]?.isQuestion &&
    agent.idleSec < cfg.idleHumanAlertSec
  ) {
    status = "thinking";
    statusReason = `Idle ${agent.idleSec}s (below ${cfg.idleHumanAlertSec}s alert threshold)`;
  }

  const repo = cfg.maskRepoNames ? `~/workspace/project-${(index % 4) + 1}` : agent.repo;
  const branch = cfg.maskRepoNames ? undefined : agent.branch;
  const title = cfg.stripProse ? `${agent.callsign} (${agent.runtime.replace("_", " ")})` : agent.title;
  const recentTurns = cfg.stripProse
    ? agent.recentTurns.map((t) => ({
        ...t,
        text: `[prose stripped by ${cfg.shortLabel} profile]`,
      }))
    : agent.recentTurns;

  const out = {
    ...agent,
    status,
    statusReason,
    repo,
    title,
    recentTurns,
  };
  if (branch) out.branch = branch;
  else delete out.branch;
  if (recommendedIntervention) out.recommendedIntervention = recommendedIntervention;
  else delete out.recommendedIntervention;
  return out;
}

function addCounts(target, add) {
  target.total += add.total || 0;
  target.shell += add.shell || 0;
  target.edit += add.edit || 0;
  target.read += add.read || 0;
  target.search += add.search || 0;
  target.subagent += add.subagent || 0;
  target.message += add.message || 0;
  target.other += add.other || 0;
}

function buildVelocityTimeline(allToolPoints, nowMs, minutes) {
  const bucketCount = 12;
  const spanSec = Math.max(60, Math.min(minutes, 180) * 60);
  const bucketMs = Math.floor((spanSec * 1000) / bucketCount);
  const windowStart = nowMs - bucketMs * bucketCount;

  const buckets = [];
  for (let i = 0; i < bucketCount; i++) {
    const start = windowStart + i * bucketMs;
    const d = new Date(start + bucketMs);
    const hh = String(d.getUTCHours()).padStart(2, "0");
    const mm = String(d.getUTCMinutes()).padStart(2, "0");
    buckets.push({
      tsLabel: `${hh}:${mm}`,
      shell: 0,
      edit: 0,
      read: 0,
      search: 0,
      subagent: 0,
      total: 0,
    });
  }

  for (const pt of allToolPoints) {
    const t = Date.parse(pt.ts);
    if (Number.isNaN(t)) continue;
    let idx = Math.floor((t - windowStart) / bucketMs);
    if (idx < 0) continue;
    if (idx >= bucketCount) idx = bucketCount - 1;
    const b = buckets[idx];
    if (pt.category === "shell" || pt.category === "edit" || pt.category === "read" || pt.category === "search" || pt.category === "subagent") {
      b[pt.category]++;
    }
    b.total++;
  }
  return buckets;
}

export function buildSnapshot(monitor, cfg, opts = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  const generatedAt = new Date(nowMs).toISOString();
  const sessions = monitor.getSessionStates();

  // Assign deterministic unique agentIds and build resolution lookup table.
  const usedIds = new Set();
  const lookup = new Map();
  const items = [];

  for (const { entry, state } of sessions) {
    const runtime = state.format || "claude_code";
    let baseId;
    if (runtime === "antigravity") {
      baseId = state.agyId || (state.baseName.startsWith("agy-") ? state.baseName : `agy-${state.baseName}`);
    } else if (runtime === "codex") {
      const raw = state.rawSessionId || state.baseName;
      baseId = raw.startsWith("codex-") ? raw : `codex-${raw}`;
    } else {
      baseId = state.baseName.startsWith("cc-") ? state.baseName : `cc-${state.baseName}`;
    }

    let agentId = baseId;
    let n = 2;
    while (usedIds.has(agentId)) {
      agentId = `${baseId}-${n++}`;
    }
    usedIds.add(agentId);

    const record = { entry, state, runtime, agentId };
    items.push(record);

    lookup.set(agentId, agentId);
    lookup.set(state.baseName, agentId);
    if (state.rawSessionId) lookup.set(state.rawSessionId, agentId);
    if (state.agyId) {
      lookup.set(state.agyId, agentId);
      lookup.set(state.agyId.replace(/^agy-/, ""), agentId);
    }
    if (runtime === "claude_code" && !state.isSubagentFile && state.rawSessionId) {
      lookup.set(`cc-${state.rawSessionId}`, agentId);
    }
  }

  const resolveAgentId = (raw) => {
    if (!raw) return null;
    const key = String(raw).trim();
    if (lookup.has(key)) return lookup.get(key);
    const stripped = key.replace(/^(?:agy|cc|codex)-/, "");
    if (lookup.has(stripped)) return lookup.get(stripped);
    if (lookup.has(`agy-${stripped}`)) return lookup.get(`agy-${stripped}`);
    if (lookup.has(`cc-${stripped}`)) return lookup.get(`cc-${stripped}`);
    if (lookup.has(`codex-${stripped}`)) return lookup.get(`codex-${stripped}`);
    return null;
  };

  // Resolve parent/child and peer message links.
  const parentMap = new Map(); // childId -> { parentId, relation }
  const childrenMap = new Map(); // parentId -> Set<childId>
  for (const it of items) {
    childrenMap.set(it.agentId, new Set());
  }

  // 1. Child-declared parent pointers (Claude Code o.sessionId, Codex parent/forked_from_id).
  for (const it of items) {
    const st = it.state;
    if (st.parentSessionId) {
      const pId = resolveAgentId(st.parentSessionId);
      if (pId && pId !== it.agentId) {
        parentMap.set(it.agentId, { parentId: pId, relation: "spawned_by" });
        childrenMap.get(pId)?.add(it.agentId);
      }
    } else if (st.forkedFromId) {
      const pId = resolveAgentId(st.forkedFromId);
      if (pId && pId !== it.agentId) {
        parentMap.set(it.agentId, { parentId: pId, relation: "forked_from" });
        childrenMap.get(pId)?.add(it.agentId);
      }
    }
  }

  // 2. Parent-declared child pointers (Antigravity invoke_subagent conversationId, Claude Agent tool_result).
  for (const it of items) {
    for (const rawChild of it.state.spawnedChildIds) {
      const childId = resolveAgentId(rawChild);
      if (childId && childId !== it.agentId && !parentMap.has(childId)) {
        parentMap.set(childId, { parentId: it.agentId, relation: "spawned_by" });
        childrenMap.get(it.agentId)?.add(childId);
      }
    }
  }

  // Compute delegationDepth from roots via BFS with cycle guard.
  const depthMap = new Map();
  const roots = items.filter((it) => !parentMap.has(it.agentId));
  const queue = roots.map((r) => [r.agentId, 0]);
  while (queue.length > 0) {
    const [id, depth] = queue.shift();
    if (depthMap.has(id)) continue;
    depthMap.set(id, depth);
    for (const childId of childrenMap.get(id) || []) {
      if (!depthMap.has(childId)) queue.push([childId, depth + 1]);
    }
  }
  for (const it of items) {
    if (!depthMap.has(it.agentId)) depthMap.set(it.agentId, 0);
  }

  // Compute subtree tool rollups bottom-up with cycle guard.
  const byId = new Map(items.map((it) => [it.agentId, it]));
  const subtreeMap = new Map();
  const computeSubtree = (agentId, visiting = new Set()) => {
    if (subtreeMap.has(agentId)) return subtreeMap.get(agentId);
    const it = byId.get(agentId);
    const sum = createToolMixCounts();
    if (!it) return sum;
    addCounts(sum, it.state.toolMixOwn);
    visiting.add(agentId);
    for (const childId of childrenMap.get(agentId) || []) {
      if (!visiting.has(childId)) {
        addCounts(sum, computeSubtree(childId, visiting));
      }
    }
    visiting.delete(agentId);
    subtreeMap.set(agentId, sum);
    return sum;
  };
  for (const it of items) computeSubtree(it.agentId);

  // Sum redaction tallies across all sessions.
  const redactions = createRedactionTally();
  for (const it of items) {
    for (const k of Object.keys(redactions)) {
      redactions[k] += it.state.tally[k] || 0;
    }
  }

  // Build LiveAgentNode list (pre-profile evaluation, then evaluated).
  const rawAgents = items.map((it) => {
    const st = it.state;
    const parentInfo = parentMap.get(it.agentId) || null;
    const parentAgentId = parentInfo ? parentInfo.parentId : null;
    const childAgentIds = [...(childrenMap.get(it.agentId) || [])];
    const messagedAgentIds = [];
    for (const rawTgt of st.messagedTargets.keys()) {
      const resolved = resolveAgentId(rawTgt) || rawTgt;
      if (!messagedAgentIds.includes(resolved)) messagedAgentIds.push(resolved);
    }

    const startedAt = st.startedAt || new Date(it.entry.mtimeMs).toISOString();
    const lastEventAt = st.lastEventAt || new Date(it.entry.mtimeMs).toISOString();
    const startedMs = Date.parse(startedAt) || nowMs;
    const lastMs = Date.parse(lastEventAt) || nowMs;
    const activeDurationSec = Math.max(0, Math.round((lastMs - startedMs) / 1000));
    const idleSec = Math.max(0, Math.round((nowMs - lastMs) / 1000));
    const recentTurns = finalizeTurnsSnapshot(st);

    let kind = "steered";
    if (st.isSubagentFile || parentAgentId !== null) {
      kind = "delegated";
    } else if (st.humanSteers === 0) {
      kind = st.isAutonomousBrief ? "autonomous" : st.sawBriefLaunch ? "delegated" : "autonomous";
    } else if (st.sawAgentPacket) {
      kind = "mixed";
    }

    const lastTurn = recentTurns[recentTurns.length - 1];
    let status = "idle";
    let statusReason = `Idle for ${idleSec}s`;
    if (st.pendingToolCall && idleSec < cfg.idleHumanAlertSec) {
      status = "executing_tool";
      statusReason = cfg.stripProse
        ? st.lastToolSafeAction || "Executing tool call"
        : st.lastToolAction || "Executing tool call";
    } else if (lastTurn && lastTurn.role === "agent" && lastTurn.isQuestion && idleSec >= Math.min(cfg.idleHumanAlertSec, 60)) {
      status = "awaiting_human";
      statusReason = `Waiting for human reply (${idleSec}s idle)`;
    } else if (idleSec <= 25 && st.toolMixOwn.total > 0) {
      status = "executing_tool";
      statusReason = cfg.stripProse
        ? st.lastToolSafeAction || "Executing active tool burst"
        : st.lastToolAction || "Executing active tool burst";
    } else if (idleSec < cfg.idleHumanAlertSec) {
      status = "thinking";
      statusReason = `Active within ${cfg.idleHumanAlertSec}s window (${idleSec}s since last event)`;
    }

    const runtimeTitleDefault =
      it.runtime === "claude_code"
        ? "Claude Code session"
        : it.runtime === "codex"
          ? "Codex session"
          : "Antigravity session";
    const callsign = makeCallsign(it.agentId);
    const currentAction =
      cfg.stripProse
        ? status === "loop_warning"
          ? "Loop threshold exceeded"
          : st.lastToolSafeAction || statusReason
        : st.lastToolAction || statusReason;

    const estimatedApiEquivUsd = Number(
      (st.toolMixOwn.total * 0.045 + recentTurns.length * 0.03).toFixed(2),
    );

    return {
      agentId: it.agentId,
      callsign,
      title: st.title || st.briefSummary || runtimeTitleDefault,
      runtime: it.runtime,
      modelLabel: st.modelLabel || (it.runtime === "claude_code" ? "claude-code" : it.runtime === "codex" ? "codex-cli" : "antigravity"),
      kind,
      status,
      statusReason,
      repo: st.repoHint || "unknown-repo",
      ...(st.branch ? { branch: st.branch } : {}),
      parentAgentId,
      childAgentIds,
      messagedAgentIds,
      delegationDepth: depthMap.get(it.agentId) ?? 0,
      startedAt,
      lastEventAt,
      activeDurationSec,
      idleSec,
      humanSteers: st.humanSteers,
      toolMixOwn: { ...st.toolMixOwn },
      toolMixSubtree: { ...(subtreeMap.get(it.agentId) || st.toolMixOwn) },
      compactions: st.compactions,
      consecutiveErrors: st.consecutiveErrors,
      unsteeredToolsSinceHuman: st.unsteeredToolsSinceHuman,
      estimatedApiEquivUsd,
      actualExternalSpendUsd: 0,
      currentAction,
      recentTurns,
    };
  });

  // Sort deterministically by lastEventAt desc, then agentId asc.
  rawAgents.sort((a, b) => b.lastEventAt.localeCompare(a.lastEventAt) || a.agentId.localeCompare(b.agentId));

  const agents = rawAgents.map((a, idx) => evaluateAgentUnderConfig(a, cfg, idx));
  const evaluatedById = new Map(agents.map((a) => [a.agentId, a]));

  // Build DelegationEdge[] (fromAgentId = child or target, toAgentId = parent or origin).
  const edges = [];
  for (const [childId, info] of parentMap.entries()) {
    const child = evaluatedById.get(childId);
    const parent = evaluatedById.get(info.parentId);
    if (!child || !parent) continue;
    edges.push({
      id: `edge-${info.relation}-${childId}-${info.parentId}`,
      fromAgentId: childId,
      toAgentId: info.parentId,
      relation: info.relation,
      lastPulseAt: child.lastEventAt > parent.lastEventAt ? child.lastEventAt : parent.lastEventAt,
      packetCount: Math.max(1, child.toolMixOwn.total > 0 ? 1 : 1),
    });
  }

  for (const it of items) {
    const sender = evaluatedById.get(it.agentId);
    if (!sender) continue;
    for (const [rawTgt, meta] of it.state.messagedTargets.entries()) {
      const targetId = resolveAgentId(rawTgt);
      if (!targetId || targetId === it.agentId || !evaluatedById.has(targetId)) continue;
      edges.push({
        id: `edge-msg-${targetId}-${it.agentId}`,
        fromAgentId: targetId,
        toAgentId: it.agentId,
        relation: "messaged_by",
        lastPulseAt: meta.lastTs || sender.lastEventAt,
        packetCount: meta.count,
      });
    }
  }

  // Build combined LiveFeedEvent[] newest first.
  const events = [];
  for (const it of items) {
    const ag = evaluatedById.get(it.agentId);
    if (!ag) continue;
    for (const ev of it.state.events) {
      const rawSum = cfg.stripProse ? ev.safeSummary : ev.summary;
      const summary = cfg.stripProse && ev.category !== "steer"
        ? rawSum.replace(/"[^"]*"/g, '"[redacted]"')
        : rawSum;
      events.push({
        id: ev.id,
        ts: ev.ts,
        agentId: ag.agentId,
        callsign: ag.callsign,
        runtime: ag.runtime,
        category: ev.category,
        summary,
        repo: ag.repo,
        severity: ev.severity,
      });
    }
    if (ag.status === "loop_warning") {
      events.push({
        id: `${ag.agentId}-loop-alert`,
        ts: ag.lastEventAt,
        agentId: ag.agentId,
        callsign: ag.callsign,
        runtime: ag.runtime,
        category: "alert",
        summary: ag.statusReason,
        repo: ag.repo,
        severity: "critical",
      });
    }
    const t = it.state.tally;
    const agentRedactCount = (t.secret || 0) + (t.email || 0) + (t.phone || 0) + (t.path_user || 0) + (t.card || 0) + (t.id_number || 0);
    if (agentRedactCount > 0) {
      events.push({
        id: `${ag.agentId}-redact`,
        ts: ag.lastEventAt,
        agentId: ag.agentId,
        callsign: ag.callsign,
        runtime: ag.runtime,
        category: "redact",
        summary: `Scrubbed ${agentRedactCount} sensitive patterns at collector edge`,
        repo: ag.repo,
        severity: "normal",
      });
    }
  }
  events.sort((a, b) => b.ts.localeCompare(a.ts) || a.id.localeCompare(b.id));
  const cappedEvents = events.slice(0, 150);

  // Build 12-bucket velocityTimeline.
  const allToolPoints = items.flatMap((it) => it.state.toolPoints);
  const velocityTimeline = buildVelocityTimeline(allToolPoints, nowMs, opts.minutes ?? 180);

  // Summary metrics.
  const activeAgents = agents.filter(
    (a) => a.status === "executing_tool" || a.status === "thinking" || a.status === "loop_warning",
  ).length;
  const blockedOrLoopingAgents = agents.filter(
    (a) => a.status === "loop_warning" || a.status === "awaiting_human",
  ).length;
  const totalTools = agents.reduce((s, a) => s + a.toolMixOwn.total, 0);
  const totalHumanSteers = agents.reduce((s, a) => s + a.humanSteers, 0);
  const maxDelegationDepth = agents.reduce((m, a) => Math.max(m, a.delegationDepth), 0);
  const spawnedEdgeCount = edges.filter((e) => e.relation === "spawned_by").length;
  const ownSpawnCalls = agents.reduce((s, a) => s + a.toolMixOwn.subagent, 0);
  const totalSubagentsSpawned = Math.max(spawnedEdgeCount, ownSpawnCalls);
  const apiEquivSavedUsd = Number(
    agents.reduce((s, a) => s + a.estimatedApiEquivUsd, 0).toFixed(2),
  );

  let earliestMs = nowMs;
  for (const a of agents) {
    const t = Date.parse(a.startedAt);
    if (!Number.isNaN(t) && t < earliestMs) earliestMs = t;
  }
  const spanMin = Math.max(1, Math.min(opts.minutes ?? 180, (nowMs - earliestMs) / 60000));
  const toolsPerMin = totalTools > 0 ? Number((totalTools / spanMin).toFixed(1)) : 0;
  const autonomyMultiplier =
    totalHumanSteers > 0
      ? Number((totalTools / totalHumanSteers).toFixed(1))
      : totalTools;

  const rawHost = hostname().replace(/\.local$/, "") || "local-host";
  const hostLabel = cfg.maskRepoNames ? "masked-host" : redact(rawHost);

  const snapshot = {
    snapshotId: `snap-${nowMs}`,
    generatedAt,
    sourceMode: "loopback",
    ...(opts.roomCode ? { roomCode: opts.roomCode } : {}),
    hostLabel,
    activeProfile: cfg.profileId,
    agents,
    edges,
    events: cappedEvents,
    velocityTimeline,
    redactions,
    summary: {
      totalAgents: agents.length,
      activeAgents,
      blockedOrLoopingAgents,
      toolsPerMin,
      totalTools,
      totalHumanSteers,
      autonomyMultiplier,
      maxDelegationDepth,
      totalSubagentsSpawned,
      apiEquivSavedUsd,
      actualExternalSpendUsd: 0,
    },
  };

  return snapshot;
}

// ---------- CLI Argument Parsing ----------

export function parseCliArgs(argv) {
  const args = argv.slice(2);
  let cmd = args[0] && !args[0].startsWith("-") ? args[0] : null;
  if (args.includes("--help") || args.includes("-h")) cmd = "help";

  const getOne = (flag, dflt) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : dflt;
  };
  const getMany = (flag) => {
    const out = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === flag && i + 1 < args.length) out.push(args[i + 1]);
    }
    return out;
  };
  const hasFlag = (flag) => args.includes(flag);

  const profileIdRaw = getOne("--profile", "swarm");
  const baseProfile = HARNESS_PROFILES[profileIdRaw] || HARNESS_PROFILES.swarm;
  const loopLimit = Number(getOne("--loop-limit", NaN));
  const burstLimit = Number(getOne("--burst-limit", NaN));
  const idleAlert = Number(getOne("--idle-alert", NaN));
  const pollMs = Number(getOne("--poll-ms", NaN));

  const config = {
    ...baseProfile,
    ...(Number.isFinite(loopLimit) && loopLimit > 0 ? { loopShellErrorThreshold: loopLimit } : {}),
    ...(Number.isFinite(burstLimit) && burstLimit > 0 ? { unsteeredToolBurstLimit: burstLimit } : {}),
    ...(Number.isFinite(idleAlert) && idleAlert > 0 ? { idleHumanAlertSec: idleAlert } : {}),
    ...(Number.isFinite(pollMs) && pollMs >= 100 ? { pollIntervalMs: pollMs } : {}),
    ...(hasFlag("--strip-prose") ? { stripProse: true } : {}),
    ...(hasFlag("--mask-repos") ? { maskRepoNames: true } : {}),
  };

  const minutesRaw = Number(getOne("--minutes", "180"));
  const portRaw = Number(getOne("--port", "4318"));

  return {
    cmd,
    config,
    minutes: Number.isFinite(minutesRaw) && minutesRaw >= 0 ? minutesRaw : 180,
    dirs: getMany("--dir"),
    port: Number.isFinite(portRaw) && portRaw >= 0 ? portRaw : 4318,
    site: getOne("--site", null),
    room: getOne("--room", null),
    token: getOne("--token", null),
  };
}

// ---------- Scan Summary Formatter ----------

function pad(str, width) {
  const s = String(str ?? "");
  return s.length >= width ? s.slice(0, width) : s + " ".repeat(width - s.length);
}

export function formatScanReport(snapshot, opts = {}) {
  const s = snapshot.summary;
  const r = snapshot.redactions;
  const redTotal = r.secret + r.email + r.phone + r.path_user + r.card + r.id_number;
  const lines = [
    `Agent Harness Scan | profile=${snapshot.activeProfile} | window=${opts.minutes ?? 180}m | host=${snapshot.hostLabel}`,
    `Agents: ${s.totalAgents} total (${s.activeAgents} active, ${s.blockedOrLoopingAgents} blocked/looping) | Tools: ${s.totalTools} (${s.toolsPerMin}/min) | Edges: ${snapshot.edges.length} | Depth: ${s.maxDelegationDepth}`,
    `Redactions applied: ${redTotal} (secrets=${r.secret}, email=${r.email}, phone=${r.phone}, paths=${r.path_user}, cards=${r.card}, ids=${r.id_number}, pastes=${r.paste_folded})`,
    "",
  ];

  if (snapshot.agents.length === 0) {
    lines.push("No matching Claude Code, Codex, or Antigravity transcripts found in window.");
  } else {
    lines.push(
      `${pad("CALLSIGN", 12)} | ${pad("RUNTIME", 11)} | ${pad("STATUS", 14)} | ${pad("TOOLS", 5)} | ${pad("ERR", 3)} | ${pad("DEPTH", 5)} | ${pad("REPO", 24)} | TITLE`,
    );
    lines.push("-".repeat(110));
    for (const a of snapshot.agents) {
      lines.push(
        `${pad(a.callsign, 12)} | ${pad(a.runtime, 11)} | ${pad(a.status, 14)} | ${pad(a.toolMixOwn.total, 5)} | ${pad(a.consecutiveErrors, 3)} | ${pad(a.delegationDepth, 5)} | ${pad(a.repo, 24)} | ${clip(a.title, 32)}`,
      );
    }
  }
  lines.push("");
  lines.push("Dry scan complete: nothing sent over the network.");
  return lines.join("\n");
}

// ---------- Local HTTP + SSE Server ----------

export const CORS_PNA_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Allow-Private-Network": "true",
};

export function createHarnessHttpHandler({ getSnapshot, getProfileId, sseClients }) {
  return (req, res) => {
    const urlPath = (req.url || "/").split("?")[0];

    if (req.method === "OPTIONS") {
      res.writeHead(204, CORS_PNA_HEADERS);
      res.end();
      return;
    }

    if (req.method === "GET" && urlPath === "/health") {
      const snap = getSnapshot();
      res.writeHead(200, {
        ...CORS_PNA_HEADERS,
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(
        JSON.stringify({
          ok: true,
          agents: snap.agents.length,
          profile: getProfileId(),
        }),
      );
      return;
    }

    if (req.method === "GET" && urlPath === "/snapshot") {
      const snap = getSnapshot();
      res.writeHead(200, {
        ...CORS_PNA_HEADERS,
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify(snap));
      return;
    }

    if (req.method === "GET" && urlPath === "/events") {
      res.writeHead(200, {
        ...CORS_PNA_HEADERS,
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      const snap = getSnapshot();
      res.write(`data: ${JSON.stringify(snap)}\n\n`);
      if (sseClients) {
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
      }
      return;
    }

    res.writeHead(404, {
      ...CORS_PNA_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
    });
    res.end(JSON.stringify({ error: "Not found" }));
  };
}

function snapshotDigest(snap) {
  return JSON.stringify({
    a: snap.agents.map((x) => [x.agentId, x.status, x.toolMixOwn.total, x.consecutiveErrors, x.humanSteers, x.lastEventAt]),
    e: snap.edges.length,
    ev: snap.events[0]?.id ?? null,
    r: snap.redactions,
  });
}

async function runWatch(parsed) {
  const monitor = new TranscriptMonitor({ dirs: parsed.dirs, minutes: parsed.minutes });
  monitor.poll();
  let latestSnapshot = buildSnapshot(monitor, parsed.config, {
    minutes: parsed.minutes,
    roomCode: parsed.room,
  });
  let lastDigest = snapshotDigest(latestSnapshot);
  let lastIngestMs = 0;

  const sseClients = new Set();
  const handler = createHarnessHttpHandler({
    getSnapshot: () => latestSnapshot,
    getProfileId: () => parsed.config.profileId,
    sseClients,
  });

  const server = createServer(handler);
  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(parsed.port, "127.0.0.1", () => resolveListen());
  });

  const addr = server.address();
  const boundPort = typeof addr === "object" && addr ? addr.port : parsed.port;
  console.error(
    `[harness] watching on http://127.0.0.1:${boundPort} (profile=${parsed.config.profileId}, poll=${parsed.config.pollIntervalMs}ms, agents=${latestSnapshot.agents.length})`,
  );

  const postToRoom = async (snap) => {
    if (!parsed.site || !parsed.room) return;
    const base = parsed.site.replace(/\/+$/, "");
    const targetUrl = `${base}/api/rooms/${encodeURIComponent(parsed.room)}/ingest`;
    try {
      const headers = { "Content-Type": "application/json" };
      if (parsed.token) headers.Authorization = `Bearer ${parsed.token}`;
      const res = await fetch(targetUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({
          snapshot: snap,
          ...(parsed.token ? { writeToken: parsed.token } : {}),
        }),
      });
      if (!res.ok) {
        console.error(`[harness] room ingest HTTP ${res.status}`);
      }
    } catch (err) {
      console.error(`[harness] room ingest error: ${err?.message || err}`);
    }
  };

  if (parsed.site && parsed.room) {
    lastIngestMs = Date.now();
    await postToRoom(latestSnapshot);
  }

  let ticking = false;
  const timer = setInterval(async () => {
    if (ticking) return;
    ticking = true;
    try {
      monitor.poll();
      latestSnapshot = buildSnapshot(monitor, parsed.config, {
        minutes: parsed.minutes,
        roomCode: parsed.room,
      });
      const payload = `data: ${JSON.stringify(latestSnapshot)}\n\n`;
      for (const client of sseClients) {
        try {
          client.write(payload);
        } catch {
          sseClients.delete(client);
        }
      }
      if (parsed.site && parsed.room) {
        const digest = snapshotDigest(latestSnapshot);
        const now = Date.now();
        if (digest !== lastDigest || now - lastIngestMs >= 3000) {
          lastDigest = digest;
          lastIngestMs = now;
          await postToRoom(latestSnapshot);
        }
      }
    } finally {
      ticking = false;
    }
  }, parsed.config.pollIntervalMs);

  const shutdown = () => {
    clearInterval(timer);
    for (const c of sseClients) {
      try { c.end(); } catch {}
    }
    sseClients.clear();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

// ---------- JSON-RPC 2.0 MCP Server (stdio) ----------

export const MCP_TOOLS = [
  {
    name: "list_active_agents",
    description: "List active and recent coding-agent sessions across Claude Code, Codex, and Antigravity with live status, tool mix, errors, and burn estimates.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", description: "Optional status filter (executing_tool, thinking, loop_warning, awaiting_human, idle)" },
        runtime: { type: "string", description: "Optional runtime filter (claude_code, codex, antigravity)" },
        minutes: { type: "number", description: "Optional lookback window in minutes" },
      },
    },
  },
  {
    name: "get_delegation_dag",
    description: "Return the live multi-agent delegation DAG (agent nodes, spawned_by/messaged_by/forked_from edges, delegation depths, and subtree tool rollups).",
    inputSchema: {
      type: "object",
      properties: {
        minutes: { type: "number", description: "Optional lookback window in minutes" },
      },
    },
  },
  {
    name: "get_fleet_alerts",
    description: "Return blocked, looping, compaction-risk, or awaiting-human agents with status reasons and recommended interventions.",
    inputSchema: {
      type: "object",
      properties: {
        minutes: { type: "number", description: "Optional lookback window in minutes" },
      },
    },
  },
  {
    name: "inspect_agent_session",
    description: "Inspect a specific agent session by agentId or callsign, returning full telemetry, tool breakdown, children, and recent redacted turns.",
    inputSchema: {
      type: "object",
      properties: {
        agentId: { type: "string", description: "Target agentId or callsign" },
      },
      required: ["agentId"],
    },
  },
];

export function handleMcpMessage(rawLine, context) {
  let req;
  try {
    req = JSON.parse(rawLine);
  } catch {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    };
  }
  if (!req || typeof req !== "object") return null;

  // Notifications have no id and expect no reply.
  if (req.id === undefined || req.id === null) {
    if (req.method && String(req.method).startsWith("notifications/")) return null;
    return null;
  }

  const id = req.id;
  const method = req.method;
  const params = req.params || {};

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params.protocolVersion || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "agent-harness", version: "1.0.0" },
      },
    };
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };
  }

  if (method === "tools/call") {
    const toolName = params.name;
    const args = params.arguments || {};
    const snap = context.getSnapshot(typeof args.minutes === "number" ? args.minutes : undefined);

    let payload = null;
    let isError = false;

    if (toolName === "list_active_agents") {
      let agents = snap.agents;
      if (args.status) agents = agents.filter((a) => a.status === args.status);
      if (args.runtime) agents = agents.filter((a) => a.runtime === args.runtime);
      payload = {
        activeProfile: snap.activeProfile,
        generatedAt: snap.generatedAt,
        summary: snap.summary,
        agents: agents.map((a) => ({
          agentId: a.agentId,
          callsign: a.callsign,
          title: a.title,
          runtime: a.runtime,
          status: a.status,
          statusReason: a.statusReason,
          repo: a.repo,
          delegationDepth: a.delegationDepth,
          consecutiveErrors: a.consecutiveErrors,
          toolMixOwn: a.toolMixOwn,
          estimatedApiEquivUsd: a.estimatedApiEquivUsd,
          currentAction: a.currentAction,
        })),
      };
    } else if (toolName === "get_delegation_dag") {
      payload = {
        generatedAt: snap.generatedAt,
        maxDelegationDepth: snap.summary.maxDelegationDepth,
        totalSubagentsSpawned: snap.summary.totalSubagentsSpawned,
        nodes: snap.agents.map((a) => ({
          agentId: a.agentId,
          callsign: a.callsign,
          runtime: a.runtime,
          kind: a.kind,
          status: a.status,
          parentAgentId: a.parentAgentId,
          childAgentIds: a.childAgentIds,
          messagedAgentIds: a.messagedAgentIds,
          delegationDepth: a.delegationDepth,
          toolMixOwn: a.toolMixOwn,
          toolMixSubtree: a.toolMixSubtree,
        })),
        edges: snap.edges,
      };
    } else if (toolName === "get_fleet_alerts") {
      const alerts = snap.agents
        .filter((a) => a.status === "loop_warning" || a.status === "awaiting_human" || a.compactions >= 2)
        .map((a) => ({
          agentId: a.agentId,
          callsign: a.callsign,
          runtime: a.runtime,
          status: a.status,
          statusReason: a.statusReason,
          consecutiveErrors: a.consecutiveErrors,
          unsteeredToolsSinceHuman: a.unsteeredToolsSinceHuman,
          compactions: a.compactions,
          recommendedIntervention: a.recommendedIntervention,
        }));
      payload = {
        generatedAt: snap.generatedAt,
        activeProfile: snap.activeProfile,
        alertCount: alerts.length,
        alerts,
      };
    } else if (toolName === "inspect_agent_session") {
      const needle = String(args.agentId || "").trim();
      const needleLower = needle.toLowerCase();
      const found = snap.agents.find(
        (a) =>
          a.agentId === needle ||
          a.agentId.replace(/^(?:cc|codex|agy)-/, "") === needle ||
          a.callsign.toLowerCase() === needleLower,
      );
      if (!found) {
        isError = true;
        payload = { error: `Agent session not found: ${needle}` };
      } else {
        payload = {
          agent: found,
          edges: snap.edges.filter((e) => e.fromAgentId === found.agentId || e.toAgentId === found.agentId),
        };
      }
    } else {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unknown tool: ${toolName}` },
      };
    }

    return {
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        isError,
      },
    };
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

async function runMcpServer(parsed) {
  const getSnapshot = (overrideMinutes) => {
    const mins = overrideMinutes !== undefined ? overrideMinutes : parsed.minutes;
    const monitor = new TranscriptMonitor({ dirs: parsed.dirs, minutes: mins });
    monitor.poll();
    return buildSnapshot(monitor, parsed.config, { minutes: mins, roomCode: parsed.room });
  };

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const resp = handleMcpMessage(trimmed, { getSnapshot });
    if (resp) {
      process.stdout.write(JSON.stringify(resp) + "\n");
    }
  }
}

// ---------- CLI Entrypoint ----------

function printUsage() {
  console.log([
    "Agent Harness CLI (zero-dependency Node >= 20)",
    "",
    "Commands:",
    "  node harness.mjs scan [--minutes 180] [--profile solo|swarm|afk|zero_text] [--dir <path>]",
    "  node harness.mjs snapshot [--minutes 180] [--profile ...] [--dir ...] [--strip-prose] [--mask-repos]",
    "  node harness.mjs watch [--port 4318] [--site URL] [--room CODE] [--token TOKEN] [--profile ...] [--loop-limit N] [--burst-limit N] [--idle-alert SEC] [--strip-prose] [--mask-repos] [--dir ...]",
    "  node harness.mjs mcp [--dir ...] [--profile ...]",
  ].join("\n"));
}

async function main() {
  const parsed = parseCliArgs(process.argv);
  if (parsed.cmd === "help" || !parsed.cmd) {
    printUsage();
    process.exit(parsed.cmd === "help" ? 0 : 1);
  }

  if (parsed.cmd === "scan") {
    const monitor = new TranscriptMonitor({ dirs: parsed.dirs, minutes: parsed.minutes });
    monitor.poll();
    const snapshot = buildSnapshot(monitor, parsed.config, { minutes: parsed.minutes });
    console.log(formatScanReport(snapshot, { minutes: parsed.minutes }));
    return;
  }

  if (parsed.cmd === "snapshot") {
    const monitor = new TranscriptMonitor({ dirs: parsed.dirs, minutes: parsed.minutes });
    monitor.poll();
    const snapshot = buildSnapshot(monitor, parsed.config, {
      minutes: parsed.minutes,
      roomCode: parsed.room,
    });
    process.stdout.write(JSON.stringify(snapshot, null, 2) + "\n");
    return;
  }

  if (parsed.cmd === "watch") {
    await runWatch(parsed);
    return;
  }

  if (parsed.cmd === "mcp") {
    await runMcpServer(parsed);
    return;
  }

  console.error(`Unknown command: ${parsed.cmd}`);
  printUsage();
  process.exit(1);
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));
  } catch {
    return import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
  }
})();

if (isMain) {
  main().catch((err) => {
    console.error(`[harness] fatal: ${err?.message || err}`);
    process.exit(1);
  });
}
