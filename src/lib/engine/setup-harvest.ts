import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { getSetupProfile, type SessionRow } from "./db";
import { CONFIG_RULE_OBSERVER, LOCAL_CHROME_RE, UNSOLICITED_COST_TALK_RE } from "./policy-compliance";
import { loadImportedRecapProfile, SETUP_PROJECT_CATEGORIES, type ImportedRecapProfile } from "./recap-import";
import type {
  HarnessSetupProfile,
  RuntimeSource,
  SetupGuardrailCandidate,
  SetupProjectCandidate,
  SetupProjectCategory,
} from "./types";

const RUNTIME_LABELS: Record<RuntimeSource, string> = {
  claude_code: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
};

type HarvestSession = Pick<SessionRow, "session_id" | "runtime" | "repo_hint" | "cwd" | "source_path" | "last_activity_at">;
const RULE_FILE_NAMES = ["CLAUDE.md", "AGENTS.md", "GEMINI.md", ".cursorrules"];
const PROJECT_ROOT_RE = /(?:^|[\\/])(?:projects|repos|workspaces|build_\d{4})[\\/]([^\\/]+)/i;

function displayText(text: string): string {
  return text.replace(/[\u2013\u2014]/g, "-").replace(/\b0\.(\d+)(?![.\d])/g,
    (raw) => `${Number((Number(raw) * 100).toPrecision(8))}%`);
}

function slug(value: string): string {
  return value.normalize("NFKD").replace(/\p{M}/gu, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "")
    .replace(/(?:-(?:prod(?:uction)?|v\d+))+$/, "");
}

function pathLeaf(value: string): string {
  return value.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) ?? "";
}

function titleCase(id: string): string {
  return id.split("-").map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}

function projectCategory(context: string): SetupProjectCategory {
  if (/\b(?:school|coursework|college|university|classroom|homework|semester|courses?)\b/i.test(context)) return "school";
  if (/\b(?:personal|family|household|fitness|health|finances?)\b/i.test(context)) return "personal";
  if (/\b(?:infrastructure|infra|devops|tooling|deployments|harness|platform|dotfiles)\b/i.test(context)) return "infrastructure";
  if (/\b(?:company|work|workplace|business|product|startup|organizations?)\b/i.test(context)) return "company";
  if (/\b(?:creative|art|design|studio|music|illustration)\b/i.test(context)) return "creative";
  return "other";
}

function localPath(value: string, home: string): string | null {
  if (value.startsWith("~/")) return resolve(home, value.slice(2));
  return isAbsolute(value) ? resolve(value) : null;
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function workspacePath(value: string, home: string): string | null {
  const path = localPath(value, home);
  if (!path || path === home || dirname(path) === path) return null;
  let workspace: string;
  try {
    if (!statSync(/*turbopackIgnore: true*/ path).isDirectory()) return null;
    workspace = realpathSync(/*turbopackIgnore: true*/ path);
  } catch {
    return null;
  }
  const isInHome = inside(home, workspace);
  let parent = workspace;
  for (let i = 0; i < 8 && parent !== home && dirname(parent) !== parent; i++) {
    if (isInHome && !inside(home, parent)) break;
    if (existsSync(/*turbopackIgnore: true*/ join(parent, ".git"))) return parent;
    parent = dirname(parent);
  }
  if (workspace === home || dirname(workspace) === workspace) return null;
  const conventional = PROJECT_ROOT_RE.exec(workspace);
  return conventional ? workspace.slice(0, conventional.index + conventional[0].length) : workspace;
}

const DIRECTIVE_RE = /(?:^no|\b(?:must not|do not|don['\u2019]?t|never|avoid|forbid(?:den)?|zero|always run|stop using))\b\s*[:\s-]*/i;
const COST_TOPIC_RE = /\b(?:cost|budget|spend|pricing)(?:\s*(?:\/|and|or)\s*(?:cost|budget|spend|pricing))*\s+(?:talk|chatter|discussion|anxiety|references?)\b|\b(?:discuss|mention|talk about)\s+(?:(?:api|token)\s+)?(?:costs?|budgets?|spend|pricing)\b/i;
const COST_LANGUAGE_RE = /\b(?:(?:api|token|model)\s+(?:costs?|budgets?|spend)|(?:spend|spending)\s+caps?|costs?\s+\$|budgets?\s+(?:of|cap|limit)|pricing)\b/i;

function diagnosticKeywords(text: string): string[] {
  const directive = DIRECTIVE_RE.exec(text);
  const subject = directive ? text.slice(directive.index + directive[0].length) : text;
  const cue = subject
    .replace(/^\s*(?:(?:use|run|include|show|mention|add|launch|start|write|say|make|allow|enable|disable)\s+)?(?:(?:the|any|a|an)\s+)?/i, "")
    .split(/\s+(?:in|on|for|when|unless|without|because|with|only|if|instead|and|or)\s+|[.!?;:]\s+|\s*\|\s*/i, 1)[0]
    .trim().replace(/[^\p{L}\p{N}_ ./-]+/gu, "").replace(/[.\s]+$/, "");
  const words = cue.split(/\s+/).slice(0, 5);
  return cue && !/^(?:it|this|that|them|things|always|anything)$/i.test(cue)
    ? [words.join(" ").toLowerCase()]
    : [];
}

function guardrailForText(label: string, description: string): Pick<SetupGuardrailCandidate, "kind" | "pattern" | "keywords"> {
  const evidence = `${label} ${description}`;
  const em = /\b(?:em\s*(?:\/\s*en\s*)?[- ]?dashes?|em\s*\/\s*en|U\+2014)\b|\u2014/i.test(evidence);
  const en = /\b(?:en[- ]?dashes?|U\+2013)\b|\u2013/i.test(evidence);
  if (em || en) {
    return { kind: "regex_prose", pattern: `[${em ? "\\u2014" : ""}${en ? "\\u2013" : ""}]` };
  }
  if (/\b(?:mac(?:os)?|local(?:ly)?)\b/i.test(evidence) &&
      /\b(?:playwright|chrom(?:e|ium)|puppeteer|headless browsers?)\b/i.test(evidence)) {
    return { kind: "regex_cmd", pattern: LOCAL_CHROME_RE.source };
  }
  if (COST_TOPIC_RE.test(evidence)) {
    return { kind: "regex_prose", pattern: `${UNSOLICITED_COST_TALK_RE.source}|${COST_LANGUAGE_RE.source}` };
  }
  return { kind: "phrase_watch", keywords: diagnosticKeywords(description).concat(diagnosticKeywords(label))
    .filter((cue, i, cues) => cues.indexOf(cue) === i) };
}

function directiveGuardrails(content: string, sourceFile: string): SetupGuardrailCandidate[] {
  const candidates: SetupGuardrailCandidate[] = [];
  let inFence = false;
  for (const line of content.split(/\r?\n/)) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const listItem = /^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)(.+)/.exec(line)?.[1];
    const item = (listItem ?? line.trim()).replace(/[\x60*]/g, "");
    const directive = DIRECTIVE_RE.exec(item);
    if (!directive || (listItem === undefined && directive.index > 0 && basename(sourceFile) !== ".cursorrules")) continue;
    const text = item.slice(directive.index).trim().slice(0, 500);
    const rule = guardrailForText(text, text);
    if (rule.kind === "phrase_watch" && !rule.keywords?.length) continue;
    const id = rule.kind === "regex_cmd" && /\bmac(?:os)?\b/i.test(text)
      ? "no_local_headless_chrome"
      : `rule-${createHash("sha256").update(text.toLowerCase()).digest("hex").slice(0, 16)}`;
    candidates.push({
      id, label: displayText(text.slice(0, 100)), description: displayText(text),
      ...rule, sourceFile, sourceKind: "rule_file", priority: "P1", enabled: true,
    });
  }
  return candidates;
}

function readRuleFile(path: string, root: string): string | null {
  try {
    const target = realpathSync(/*turbopackIgnore: true*/ path);
    if (!inside(root, target) || !RULE_FILE_NAMES.includes(basename(target))) return null;
    const stat = statSync(/*turbopackIgnore: true*/ target);
    if (!stat.isFile() || stat.size > 128 * 1024) return null;
    return readFileSync(/*turbopackIgnore: true*/ target, "utf8");
  } catch {
    return null;
  }
}

function projectKeys(project: Pick<SetupProjectCandidate, "id" | "name" | "aliases">): string[] {
  return [project.id, project.name, ...project.aliases].map(slug).filter(Boolean);
}

function guardrailKey(rule: SetupGuardrailCandidate): string {
  return rule.kind === "regex_cmd" || rule.kind === "regex_prose"
    ? `${rule.kind}:${rule.pattern}`
    : rule.kind === "config_watch" ? rule.id : rule.label.toLowerCase().trim();
}

export function harvestLocalSetup(opts: {
  db: DatabaseSync;
  cwd?: string;
  homeDir?: string;
  maxSessions?: number;
  preset?: ImportedRecapProfile | null;
  localSessions?: HarvestSession[];
}): HarnessSetupProfile {
  const cwd = resolve(opts.cwd ?? process.cwd());
  const home = resolve(opts.homeDir ?? homedir());
  const localHost = hostname().replace(/\.local$/i, "") || "local-host";
  const hosts = new Set([localHost]);
  const limit = Number.isFinite(opts.maxSessions) ? Math.max(0, Math.trunc(opts.maxSessions!)) : 500;
  const dbSessions = opts.db.prepare(
    `SELECT session_id, runtime, repo_hint, cwd, source_path, last_activity_at
     FROM sessions ORDER BY last_activity_at DESC, session_id ASC LIMIT ?`,
  ).all(limit) as unknown as HarvestSession[];
  const sessions = [...new Map([
    ...dbSessions, ...(opts.localSessions ?? []),
  ].map((session) => [session.session_id, session])).values()]
    .sort((a, b) => b.last_activity_at.localeCompare(a.last_activity_at) || a.session_id.localeCompare(b.session_id))
    .slice(0, limit);
  const counts = new Map<RuntimeSource, number>();
  const workspaces = new Set<string>();
  const projects = new Map<string, SetupProjectCandidate>();
  const preset = opts.preset ?? null;

  function addProject(repoHint: string, sessionCwd: string, lastSeenAt?: string, local = true) {
    const hint = [repoHint, sessionCwd].find((value) => value && !/^(?:~\/?|\.|\/|unknown(?:-workspace)?)$/i.test(value)
      && localPath(value, home) !== home);
    if (!hint) return;
    const workspace = local ? workspacePath(hint, home) ?? workspacePath(sessionCwd, home) : null;
    if (workspace && workspaces.size < 8) workspaces.add(workspace);
    const conventionalRoot = PROJECT_ROOT_RE.exec(hint)?.[1];
    const leaf = workspace ? pathLeaf(workspace) : conventionalRoot ?? pathLeaf(hint);
    const id = slug(leaf);
    if (!id) return;
    const project = projects.get(id);
    const category = projectCategory(`${id} ${hint.split(/[\\/]/).slice(-3).join(" ")}`.replace(/[-_]/g, " "));
    if (project) {
      if (lastSeenAt) {
        project.sessionCount++;
        if (!project.lastSeenAt || project.lastSeenAt < lastSeenAt) project.lastSeenAt = lastSeenAt;
      }
      project.aliases = [...new Set([...project.aliases, displayText(leaf)])];
      return;
    }
    projects.set(id, {
      id, name: titleCase(id), aliases: [displayText(leaf)], category,
      sessionCount: lastSeenAt ? 1 : 0, lastSeenAt, enabled: false, source: "local_harvest",
    });
  }

  // Prioritize the current workspace, then the most recently seen workspaces.
  addProject("", cwd);
  for (const session of sessions) {
    const remoteHost = /^ssh:\/\/(?:[^/@]+@)?([^/:]+|\[[^\]]+\])/.exec(session.source_path)?.[1];
    if (remoteHost) hosts.add(remoteHost);
    counts.set(session.runtime, (counts.get(session.runtime) ?? 0) + 1);
    addProject(session.repo_hint, session.cwd, session.last_activity_at, !remoteHost);
  }
  for (const project of projects.values()) project.enabled = project.sessionCount >= 2;
  for (const curated of preset?.confirmedProjects ?? []) {
    const id = curated.id || slug(curated.name);
    if (!id) continue;
    const aliases = curated.aliases ?? [];
    const keys = new Set(projectKeys({ id, name: curated.name, aliases }));
    const matched = [...projects.values()].filter((project) =>
      projectKeys(project).some((key) => keys.has(key)));
    for (const project of matched) projects.delete(project.id);
    const localCount = matched.reduce((sum, project) => sum + project.sessionCount, 0);
    const lastSeenAt = matched.flatMap((project) => project.lastSeenAt ? [project.lastSeenAt] : []).sort().at(-1);
    projects.set(id, {
      id, name: curated.name,
      aliases: [...new Set([...aliases, ...matched.flatMap((project) => project.aliases)])],
      category: curated.category ?? matched[0]?.category ?? projectCategory(curated.name),
      sessionCount: Math.max(localCount, curated.episodesCount ?? 0),
      lastSeenAt,
      enabled: localCount >= 2 || (curated.confirmed ?? true),
      source: "recap_preset",
    });
  }

  const ruleFiles: Array<[string, string]> = [
    [join(home, ".claude", "CLAUDE.md"), home], [join(home, ".codex", "AGENTS.md"), home],
    [join(home, ".gemini", "GEMINI.md"), home],
    [join(home, "CLAUDE.md"), home], [join(home, "AGENTS.md"), home], [join(home, "GEMINI.md"), home],
  ];
  for (const workspace of workspaces) {
    for (const name of RULE_FILE_NAMES) ruleFiles.push([join(workspace, name), workspace]);
  }
  const ruleFilesScanned: string[] = [];
  const guardrails = new Map<string, SetupGuardrailCandidate>();
  const observer = { ...CONFIG_RULE_OBSERVER };
  guardrails.set(guardrailKey(observer), observer);
  for (const [path, root] of ruleFiles) {
    const content = readRuleFile(path, root);
    if (content === null) continue;
    ruleFilesScanned.push(path);
    for (const rule of directiveGuardrails(content, path)) {
      const key = guardrailKey(rule);
      if (!guardrails.has(key)) guardrails.set(key, rule);
    }
  }

  const topTriggers = (preset?.watchTriggers ?? [])
    .filter((trigger) => trigger.priority === "P0" && trigger.source === "crashout_trigger")
    .sort((a, b) => (b.count ?? 0) - (a.count ?? 0)).slice(0, 5);
  for (const trigger of topTriggers) {
    const rule: SetupGuardrailCandidate = {
      id: `recap-${trigger.id}`, label: displayText(trigger.title), description: displayText(trigger.patternHint),
      ...guardrailForText(trigger.title, trigger.patternHint),
      sourceKind: "recap_preset", priority: "P0", enabled: true,
    };
    if (rule.kind === "phrase_watch" && !rule.keywords?.length) rule.keywords = trigger.phrases ?? trigger.keywords;
    const key = guardrailKey(rule);
    if (!guardrails.has(key)) guardrails.set(key, rule);
  }
  for (const [index, curated] of (preset?.confirmedGuardrails ?? []).entries()) {
    const description = [curated.trigger, curated.action].filter(Boolean).join(" | ") || curated.label;
    const rule: SetupGuardrailCandidate = {
      id: curated.id || `recap-confirmed-${index + 1}`, label: displayText(curated.label), description: displayText(description),
      ...guardrailForText(curated.label, description), sourceFile: curated.sourceFile,
      sourceKind: "recap_preset", priority: "P1", enabled: curated.enabled ?? true,
    };
    if (rule.id === observer.id) continue;
    guardrails.set(guardrailKey(rule), rule);
  }

  return {
    schema: "agent-live-harness-setup-v1",
    curationMode: "auto",
    completedAt: null,
    updatedAt: new Date().toISOString(),
    discoveredHosts: [...hosts],
    runtimes: (Object.entries(RUNTIME_LABELS) as Array<[RuntimeSource, string]>)
      .map(([runtime, label]) => ({ runtime, label, sessionCount: counts.get(runtime) ?? 0, detected: counts.has(runtime) })),
    ruleFilesScanned,
    projects: [...projects.values()].sort((a, b) => b.sessionCount - a.sessionCount || a.name.localeCompare(b.name)),
    guardrails: [...new Map([...guardrails.values()].map((rule) => [rule.id, rule])).values()],
    importedPresetSource: preset?.presetSource ?? (preset?.sourceKind === "harness-preset-v1" ? preset.sourceKind : null),
  };
}

export function mergeSetupSelections(
  fresh: HarnessSetupProfile, saved: HarnessSetupProfile | null,
): HarnessSetupProfile {
  if (!saved || saved.curationMode !== "user_confirmed") return fresh;
  const projects = new Map(fresh.projects.map((project) => [project.id, project]));
  const mergedProjects = saved.projects.map((project) => {
    const keys = new Set(projectKeys(project));
    const current = projects.get(project.id) ??
      [...projects.values()].find((candidate) => projectKeys(candidate).some((key) => keys.has(key)));
    if (current) projects.delete(current.id);
    return {
      ...project,
      aliases: [...new Set([...project.aliases, ...(current?.aliases ?? [])])],
      sessionCount: current?.sessionCount ?? project.sessionCount,
      lastSeenAt: current?.lastSeenAt ?? project.lastSeenAt,
    };
  });
  const savedIds = new Set(saved.guardrails.map((rule) => rule.id));
  const savedKeys = new Set(saved.guardrails.map(guardrailKey));
  const newGuardrails = fresh.guardrails.filter((rule) => !savedIds.has(rule.id) && !savedKeys.has(guardrailKey(rule)));
  return { ...fresh, curationMode: saved.curationMode, completedAt: saved.completedAt,
    projects: [...mergedProjects, ...projects.values()], guardrails: [...saved.guardrails, ...newGuardrails] };
}

export function readSetup(db: DatabaseSync, fresh = false) {
  const profile = getSetupProfile(db);
  const preset = loadImportedRecapProfile(db);
  const hasNewPreset = profile?.curationMode === "auto" && preset && profile.updatedAt < preset.importedAt;
  const harvestPreview = fresh || !profile || hasNewPreset
    ? mergeSetupSelections(harvestLocalSetup({ db, preset }), profile)
    : profile;
  return { profile, harvestPreview, hasCompletedSetup: profile?.curationMode === "user_confirmed" && Boolean(profile.completedAt) };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 4096;
}

function isTextArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 1024 && value.every(isText);
}

function isCount(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isDate(value: unknown): boolean {
  return isText(value) && Number.isFinite(Date.parse(value));
}

function validCandidates(value: unknown, validate: (row: Record<string, unknown>) => boolean): boolean {
  if (!Array.isArray(value) || value.length > 1024) return false;
  const ids = new Set<string>();
  return value.every((row) => {
    if (!isObject(row) || !isText(row.id) || ids.has(row.id) || !validate(row)) return false;
    ids.add(row.id);
    return true;
  });
}

export function parseCuratedSetup(raw: unknown): HarnessSetupProfile | null {
  const input = isObject(raw) && isObject(raw.profile) ? raw.profile : raw;
  if (!isObject(input) || input.schema !== "agent-live-harness-setup-v1" ||
    !isTextArray(input.discoveredHosts) || !isTextArray(input.ruleFilesScanned) ||
    !Array.isArray(input.runtimes) || input.runtimes.length > Object.keys(RUNTIME_LABELS).length ||
    !input.runtimes.every((row) => isObject(row) && isText(row.runtime) && Object.hasOwn(RUNTIME_LABELS, row.runtime)
      && isText(row.label) && isCount(row.sessionCount) && typeof row.detected === "boolean") ||
    !validCandidates(input.projects, (row) => isText(row.name) && isTextArray(row.aliases)
      && SETUP_PROJECT_CATEGORIES.some((category) => category === row.category)
      && isCount(row.sessionCount) && (row.lastSeenAt === undefined || isDate(row.lastSeenAt))
      && typeof row.enabled === "boolean" && isText(row.source) && ["local_harvest", "recap_preset", "user"].includes(row.source)) ||
    !validCandidates(input.guardrails, (row) => isText(row.label) && typeof row.description === "string"
      && row.description.length <= 4096 && isText(row.kind) && ["regex_prose", "regex_cmd", "phrase_watch", "config_watch"].includes(row.kind)
      && (row.pattern === undefined || isText(row.pattern)) && (row.keywords === undefined || isTextArray(row.keywords))
      && (row.sourceFile === undefined || isText(row.sourceFile))
      && isText(row.sourceKind) && ["rule_file", "transcript_pattern", "recap_preset", "user"].includes(row.sourceKind)
      && isText(row.priority) && ["P0", "P1", "P2"].includes(row.priority) && typeof row.enabled === "boolean") ||
    (input.importedPresetSource != null && !isText(input.importedPresetSource))) {
    return null;
  }
  const profile = input as unknown as HarnessSetupProfile;
  const now = new Date().toISOString();
  return {
    schema: profile.schema, curationMode: "user_confirmed", completedAt: now, updatedAt: now,
    discoveredHosts: profile.discoveredHosts, runtimes: profile.runtimes, ruleFilesScanned: profile.ruleFilesScanned,
    projects: profile.projects.map((project) => ({
      ...project, name: displayText(project.name), aliases: project.aliases.map(displayText),
    })),
    guardrails: profile.guardrails.map((rule) => ({
      ...rule, label: displayText(rule.label), description: displayText(rule.description),
    })),
    importedPresetSource: profile.importedPresetSource,
  };
}

