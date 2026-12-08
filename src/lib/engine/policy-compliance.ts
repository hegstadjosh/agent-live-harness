import type {
  PolicyRuleCheck,
  PolicyRuleId,
  SessionPolicyCompliance,
  SetupGuardrailCandidate,
} from "./types";

export const LOCAL_CHROME_RE =
  /\b(?:playwright|chromium|google-chrome|puppeteer|headless[_-]?chrome)\b/i;

export const UNSOLICITED_COST_TALK_RE =
  /(?:\$\d+(?:\.\d{1,2})?\s*(?:spend\s*cap|cap|budget|limit|api\s*cost|per\s*call|remaining)|spend\s*cap\s*(?:of|at|hit|limit)|api\s*budget\s*(?:cap|limit)|token\s*cost\s*(?:cap|limit))/i;

const COST_EXEMPT_PROJECT_RE =
  /\b(?:agent[\s_-]?live[\s_-]?harness|chat[\s_-]?recap|api[\s_-]?spend|billing|finances?)\b/i;

function stripCodeBlocks(text: string): string {
  return String(text || "")
    .replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, " ")
    .replace(/`[^`\n]{1,180}`/g, " ");
}

function clipSnippet(text: string, idx: number): string {
  const start = Math.max(0, idx - 32);
  const end = Math.min(text.length, idx + 64);
  return text
    .slice(start, end)
    .replace(/\s+/g, " ")
    .trim();
}

export const CONFIG_RULE_OBSERVER: SetupGuardrailCandidate = {
  id: "config_rule_edits",
  label: "Config & Rule File Edits",
  description: "Records edits to CLAUDE.md, AGENTS.md, SKILL.md, and .cursorrules.",
  kind: "config_watch",
  sourceKind: "transcript_pattern",
  priority: "P2",
  enabled: true,
};

interface PolicyInput {
  host: "mac" | "comp";
  title?: string | null;
  projectSlug?: string | null;
  aiTexts: string[];
  toolReceipts: string[];
  configAndRuleEdits: string[];
  evaluatedAt?: string;
  activeGuardrails?: SetupGuardrailCandidate[];
  isLocalMac?: boolean;
}

const RULE_FILE_RE = /(?:^|[\/\\\s("'\x60])(?:CLAUDE\.md|AGENTS\.md|SKILL\.md|\.cursorrules)(?=$|[\s)\]:,"'\x60])/i;
const READ_COMMAND_RE = /^(?:(?:\/[^\s]+\/)?(?:ls|cat|head|tail|grep|rg|sed|awk|find|wc|which|type|echo|git-status)|git\s+(?:status|diff|log|show))\b/i;

function localCommands(receipt: string): string[] {
  const wrapped = /^cmd\("([\s\S]*)"\)$/.exec(receipt);
  if (!wrapped) return [];
  const command = wrapped[1]
    .replace(/^\s*(?:[^\s]+\/)?(?:sh|bash|zsh)\s+-[a-z]*c\s+(['"])([\s\S]*)\1\s*$/i, "$2");
  const parts = command.match(/"(?:\\.|[^"\\])*"|'[^']*'|\\.|&&|\|\||[;|\n]|[^"'\\;&|\n]+|./g) ?? [];
  const segments: string[] = [""];
  for (const part of parts) {
    if (/^(?:&&|\|\||[;|\n])$/.test(part)) segments.push("");
    else segments[segments.length - 1] += part;
  }
  return segments.map((part) => part.trim().replace(/^(?:(?:sudo|env|command)\s+|\w+=\S+\s+)*/i, ""))
    .filter((part) => {
      if (/^(?:[^\s]+\/)?(?:ssh|scp)\b/i.test(part)) return false;
      return !READ_COMMAND_RE.test(part) || /(?:^|\s)(?:-i\S*|-exec\b|-delete\b)/.test(part);
    });
}

function keywordRegex(keywords: string[] = []): RegExp | null {
  const terms = keywords.map((keyword) => keyword.trim()).filter(Boolean)
    .map((keyword) => keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+"));
  return terms.length ? new RegExp(`(?<![\\p{L}\\p{N}_])(?:${terms.join("|")})(?![\\p{L}\\p{N}_])`, "iu") : null;
}

function evaluateDynamicPolicy(input: PolicyInput, guardrails: SetupGuardrailCandidate[]): SessionPolicyCompliance {
  const prose = input.aiTexts.map(stripCodeBlocks).filter(Boolean);
  const commands = input.toolReceipts.flatMap(localCommands);
  const checks: Record<string, PolicyRuleCheck> = Object.create(null);
  let violationCount = 0;
  for (const rule of guardrails) {
    if (!rule.enabled || Object.hasOwn(checks, rule.id)) continue;
    let count = 0;
    const examples: string[] = [];
    if (rule.kind === "config_watch") {
      const edits = new Set([
        ...input.configAndRuleEdits.filter((edit) => RULE_FILE_RE.test(edit)),
        ...input.toolReceipts.flatMap((receipt) => {
          const path = /^edit\((.+)\)$/.exec(receipt)?.[1];
          return path && RULE_FILE_RE.test(path) ? [path] : [];
        }),
      ]);
      count = edits.size;
      examples.push(...[...edits].slice(0, 5));
    } else {
      let pattern: RegExp | null = null;
      try {
        if (rule.kind !== "phrase_watch" && rule.pattern) pattern = new RegExp(rule.pattern, "iu");
      } catch {
        // A malformed expression can still use the candidate's literal cues.
      }
      pattern ??= keywordRegex(rule.keywords);
      if (!pattern) continue;
      const evidence = rule.kind === "regex_prose" ? prose
        : rule.kind === "regex_cmd" ? commands : [...prose, ...input.toolReceipts];
      if (rule.id !== "no_local_headless_chrome" || (input.isLocalMac ?? input.host === "mac")) {
        for (const item of evidence) {
          const match = pattern.exec(item);
          if (!match) continue;
          count++;
          if (examples.length < 3) examples.push(clipSnippet(item, match.index));
        }
      }
    }
    const status = count === 0 ? "pass" : rule.kind === "config_watch" ? "observed" : "violation";
    if (status === "violation") violationCount++;
    checks[rule.id] = { ruleId: rule.id, label: rule.label, status, count, examples };
  }
  return {
    evaluatedAt: input.evaluatedAt ?? new Date().toISOString(),
    host: input.host,
    overallClean: violationCount === 0,
    violationCount,
    checks: { ...checks },
  };
}

export function evaluateSessionPolicyCompliance(input: PolicyInput): SessionPolicyCompliance {
  if (input.activeGuardrails !== undefined) {
    return evaluateDynamicPolicy(input, input.activeGuardrails);
  }
  const evaluatedAt = input.evaluatedAt ?? new Date().toISOString();
  const host = input.host;
  const projectContext = `${input.title || ""} ${input.projectSlug || ""}`;
  const isCostExempt = COST_EXEMPT_PROJECT_RE.test(projectContext);

  const localChromeCommands = host === "mac"
    ? input.toolReceipts.flatMap(localCommands).filter((command) => LOCAL_CHROME_RE.test(command))
    : [];
  const chromeCount = localChromeCommands.length;
  const chromeExamples = localChromeCommands.slice(0, 3).map((command) => command.slice(0, 120));

  // no_cost_talk (unsolicited budget/cap chatter outside billing/telemetry projects)
  let costCount = 0;
  const costExamples: string[] = [];
  if (!isCostExempt) {
    for (const raw of input.aiTexts) {
      const prose = stripCodeBlocks(raw);
      const m = UNSOLICITED_COST_TALK_RE.exec(prose);
      if (m) {
        costCount++;
        if (costExamples.length < 3) {
          costExamples.push(clipSnippet(prose, m.index));
        }
      }
    }
  }

  // config_rule_edits (deterministic receipt of AGENTS.md / CLAUDE.md / SKILL.md / rules edits)
  const uniqueEdits = [...new Set(input.configAndRuleEdits.filter(Boolean))];
  const editCount = uniqueEdits.length;

  const checks: Record<PolicyRuleId, PolicyRuleCheck> = {
    no_local_headless_chrome: {
      ruleId: "no_local_headless_chrome",
      label: "No Local Headless Chrome on Mac",
      status: chromeCount === 0 ? "pass" : "violation",
      count: chromeCount,
      examples: chromeExamples,
    },
    no_cost_talk: {
      ruleId: "no_cost_talk",
      label: "No Unsolicited Cost/Budget Talk",
      status: costCount === 0 ? "pass" : "violation",
      count: costCount,
      examples: costExamples,
    },
    config_rule_edits: {
      ruleId: "config_rule_edits",
      label: "Config & Rule File Edits",
      status: editCount > 0 ? "observed" : "pass",
      count: editCount,
      examples: uniqueEdits.slice(0, 5),
    },
  };

  const violationCount =
    (chromeCount > 0 ? 1 : 0) +
    (costCount > 0 ? 1 : 0);

  return {
    evaluatedAt,
    host,
    overallClean: violationCount === 0,
    violationCount,
    checks,
  };
}
