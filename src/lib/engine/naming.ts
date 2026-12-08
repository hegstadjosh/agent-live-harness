import { execFileSync } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { extractBriefHeadingTitle, inferProjectSlug } from "./evidence";
import type { AgentNameSource, RuntimeSource } from "./types";

const CACHE_TTL_MS = 4000;
const CLAUDE_META_CACHE_MAX = 512;

export interface TmuxPaneMeta {
  tmuxSession: string;
  title: string;
  cwd: string;
}

export interface AgySummaryMeta {
  title: string;
  preview: string;
  agentName: string;
  parentId: string;
  repoHint: string;
  status: string;
  notFullyIdle: boolean;
}

export interface ClaudeLiveSessionMeta {
  sessionId: string;
  name: string;
  nameSource: string;
  tmux: string | null;
  cwd: string;
}

export interface ClaudeJsonlMeta {
  customTitle: string;
  aiTitle: string;
  summary: string;
  cwd: string;
  branch: string;
}

export interface CodexThreadMeta {
  id: string;
  title: string;
  cwd: string;
  repoHint: string;
  gitBranch: string;
  model: string;
  name: string;
  agentNickname: string;
  agentRole: string;
  firstUserMessage: string;
  attachedParentId: string;
}

export interface ResolveSessionIdentityInput {
  sessionId: string;
  runtime: RuntimeSource;
  rawTitle?: string | null;
  cwd?: string | null;
  repoHint?: string | null;
  whatHappened?: string | null;
  spawnedRole?: string | null;
  claudeCustomTitle?: string | null;
  claudeAiTitle?: string | null;
  claudeSummary?: string | null;
  tmuxMap?: Map<string, TmuxPaneMeta>;
  agySummaries?: Map<string, AgySummaryMeta>;
  claudeLive?: Map<string, ClaudeLiveSessionMeta>;
  codexMeta?: Map<string, CodexThreadMeta>;
}

export interface ResolvedSessionIdentity {
  title: string;
  nameSource: AgentNameSource;
  tmuxSession: string | null;
  repoHint: string;
  cwd: string;
  parentSessionId: string | null;
}

interface TtlCacheEntry<T> {
  at: number;
  mtimeMs: number;
  data: T;
}

let tmuxCache: TtlCacheEntry<Map<string, TmuxPaneMeta>> | null = null;
const agySummaryCache = new Map<string, TtlCacheEntry<Map<string, AgySummaryMeta>>>();
const claudeLiveCache = new Map<string, TtlCacheEntry<Map<string, ClaudeLiveSessionMeta>>>();
const codexMetaCache = new Map<string, TtlCacheEntry<Map<string, CodexThreadMeta>>>();
const claudeJsonlMetaCache = new Map<string, ClaudeJsonlMeta>();
const agySubagentRolesCache = new Map<string, Map<string, string>>();

export function clearNamingCaches(): void {
  tmuxCache = null;
  agySummaryCache.clear();
  claudeLiveCache.clear();
  codexMetaCache.clear();
  claudeJsonlMetaCache.clear();
  agySubagentRolesCache.clear();
}

function cleanSpaces(raw: unknown): string {
  return String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

function clipClean(s: string, maxLen: number): string {
  const clean = cleanSpaces(s);
  if (clean.length <= maxLen) return clean;
  const slice = clean.slice(0, maxLen).trim();
  const lastSpace = slice.lastIndexOf(" ");
  if (lastSpace >= Math.floor(maxLen * 0.55)) {
    return slice.slice(0, lastSpace).trim();
  }
  return slice;
}

/** Extract bare UUID or session token from prefixed or rollout session IDs. */
export function extractBareSessionId(sessionId: string): string {
  const s = String(sessionId ?? "").trim();
  if (!s) return "";
  const stripped = s.replace(/^(?:cc|codex|agy)-/, "");
  const rolloutUuid =
    /^rollout-\d{4}-\d{2}-\d{2}T[\d-]+-([0-9a-f]{8}-[0-9a-f-]{27})$/i.exec(
      stripped,
    );
  if (rolloutUuid) return rolloutUuid[1];
  return stripped;
}

/** Normalize a local path or file:// URI into a sanitized ~/... workspace string. */
export function sanitizeWorkspacePath(raw: unknown): string {
  if (typeof raw !== "string") return "";
  let s = raw.trim();
  if (!s) return "";
  if (s.startsWith("file://")) {
    try {
      s = new URL(s).pathname;
    } catch {
      s = s.replace(/^file:\/\//, "");
    }
    try {
      s = decodeURIComponent(s);
    } catch {
      // Keep raw pathname if percent-encoding is malformed
    }
  }
  s = s
    .replace(/^\/(?:Users|home)\/\[me\]\/?/, "~/")
    .replace(/^\/(?:Users|home)\/[A-Za-z0-9._-]+\/?/, "~/")
    .replace(/^[A-Za-z]:\\Users\\\[me\]\\?/, "~/")
    .replace(/^[A-Za-z]:\\Users\\[^\\\s"'<>|]+\\?/, "~/")
    .replace(/\/+$/, "");
  if (s === "~" || s === "~/") return "~/";
  return s.slice(0, 120);
}

function isNonHomeWorkspace(normPath: string): boolean {
  return Boolean(normPath && normPath !== "~/" && normPath !== "~" && normPath !== "/");
}

function extractBestWorkspaceFromUris(rawUris: string): string {
  if (!rawUris) return "";
  try {
    const parsed = JSON.parse(rawUris) as unknown;
    if (Array.isArray(parsed)) {
      const normalized = parsed
        .map((u) => sanitizeWorkspacePath(u))
        .filter(Boolean);
      const specific = normalized.find((p) => isNonHomeWorkspace(p));
      return specific || normalized[0] || "";
    }
  } catch {
    // Fallback to plain string
  }
  return sanitizeWorkspacePath(rawUris);
}

function isGenericTmuxTitle(t: string): boolean {
  const s = cleanSpaces(t);
  if (!s) return true;
  if (/^(?:localhost|zsh|bash|sh|fish|tmux|node|python|claude|codex)$/i.test(s)) {
    return true;
  }
  if (/^[a-z0-9-]+(?:\.[a-z0-9-]+){1,4}$/i.test(s) && /\.(?:local|attlocal\.net|lan|home|internal)$/i.test(s)) {
    return true;
  }
  return false;
}

const GENERIC_PLACEHOLDER_SET = new Set([
  "antigravity session",
  "claude code session",
  "codex session",
  "[quarantined session]",
  "[hidden by privacy quarantine]",
  "[quarantined]",
  "session observed.",
  "session observed",
  "active session window.",
  "untitled",
  "new session",
  "session",
  "unknown",
  "none",
  "null",
]);

/** Return true if a candidate title is a generic placeholder, system boilerplate, or broken markdown fragment. */
export function isGenericPlaceholderTitle(t: string): boolean {
  const s = cleanSpaces(t);
  if (!s) return true;
  if (GENERIC_PLACEHOLDER_SET.has(s.toLowerCase())) return true;
  if (isGenericTmuxTitle(s)) return true;
  if (
    /^(?:The following is a\b|<SYSTEM_MESSAGE>|<\/?(?:USER_REQUEST|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|system-reminder|task-notification|teammate-message|cross-session-message|agent-message|skill)\b|\[Message\]\s*(?:timestamp=|sender=)|\[plan review\b|Plan mode is\b|Task id\s+"|Background command is still running\b|\[Request interrupted|This session is being continued)/i.test(
      s,
    )
  ) {
    return true;
  }
  if (/^[`*#>|]/.test(s)) return true;
  if (/^`?\s*metadata\b/i.test(s)) return true;
  return false;
}

function unwrapQuotesAndMarkdown(raw: string): string {
  let s = String(raw ?? "").trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === "string") s = parsed;
    } catch {
      s = s.slice(1, -1);
    }
  }
  s = s.replace(/\*\*([^*]+)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1");
  return cleanSpaces(s);
}

/** Distill a verbose raw prompt (>72 chars or prompt dump) into a crisp <=56 char label. */
export function distillPromptTitle(rawTitle: string): string {
  let s = String(rawTitle ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/<USER_REQUEST>\s*/gi, "")
    .replace(/<\/USER_REQUEST>/gi, "")
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, "")
    .replace(/^The following is a\b[^\n]{0,160}?\n+/i, "")
    .replace(/^\[Message\][^\n]*?\bcontent=/i, "")
    .trim();

  s = cleanSpaces(s);
  if (!s || isGenericPlaceholderTitle(s)) return "";

  // Detect Claude Code <teammate-message ... summary="..."> wrapper
  if (/^<teammate-message\b/i.test(String(rawTitle ?? "").trim())) {
    const sumMatch = /\bsummary="([^"]{2,80})"/i.exec(String(rawTitle ?? ""));
    if (sumMatch?.[1]) {
      return clipClean(sumMatch[1], 56);
    }
    const idMatch = /\bteammate_id="([^"]{2,48})"/i.exec(String(rawTitle ?? ""));
    if (idMatch?.[1] && idMatch[1] !== "team-lead") {
      return clipClean(`Teammate: ${idMatch[1]}`, 56);
    }
  }

  // Detect "Read your brief at /path/to/file..."
  const briefPathMatch =
    /^Read (?:your|the) brief at\s+[`"']?([^\s`"']+)/i.exec(s);
  if (briefPathMatch?.[1]) {
    const parts = briefPathMatch[1].split("/").filter(Boolean);
    const tail = parts[parts.length - 1]?.replace(/\.{3}$/, "") || "";
    if (tail && tail !== "[me]") {
      return clipClean(`Brief: ${tail}`, 56);
    }
  }

  // Detect image-generation batch tasks targeting a concrete output path
  const imgFileMatch =
    /(?:save[^\n]{0,60}?\bto|write[^\n]{0,60}?\bto|output[^\n]{0,40}?\bto)\s+[`"']?(\.?\/?[A-Za-z0-9_./-]+\.(?:png|jpe?g|webp|svg|gif))[`"']?/i.exec(
      s,
    );
  if (imgFileMatch && /image\s+generation|create\s+(?:one|an)\s+image/i.test(s)) {
    const cleanTarget = imgFileMatch[1].replace(/^\.\//, "");
    return clipClean(`Image Gen: ${cleanTarget}`, 56);
  }

  // Detect explicit named/bolded agent persona or role prompt
  const personaMatch =
    /^You are (?:the\s+|an?\s+|our\s+|dedicated\s+)*(?:\*\*|`)([^*`\n]{3,60})(?:\*\*|`)/i.exec(
      String(rawTitle ?? "").trim(),
    );
  if (personaMatch) {
    const role = unwrapQuotesAndMarkdown(personaMatch[1]);
    if (role && !isGenericPlaceholderTitle(role)) {
      const repoCtx =
        /(?:in|for)\s+[`"]?(?:\/Users\/[^/\s`"]+|~)\/(?:[A-Za-z0-9_.-]+\/)*([A-Za-z0-9_.-]+)\/?[`"]?/i.exec(
          s,
        );
      if (repoCtx && !role.toLowerCase().includes(repoCtx[1].toLowerCase())) {
        const combined = `${role}: ${repoCtx[1]}`;
        if (combined.length <= 56) return combined;
      }
      return clipClean(role, 56);
    }
  }

  // Strip common prompt instruction lead-ins
  let stripped = s
    .replace(/^(?:You are working in [^.!?]+[.!?]\s*)/i, "")
    .replace(
      /^(?:Please\s+|Can you\s+|Could you\s+|I want you to\s+|We need to\s+|Help me\s+|Your (?:job|task|goal|role) is to\s+|Start immediately by\s+)/i,
      "",
    )
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1");

  stripped = cleanSpaces(stripped);
  if (!stripped || isGenericPlaceholderTitle(stripped)) return "";

  // Prefer the first concise clause before verbose trailing specs
  const firstSent = stripped.split(/(?<=[.!?])\s+|\s*;\s+/)[0] || stripped;
  const cleaned = firstSent.replace(/[.]+$/, "").trim();
  if (!cleaned || isGenericPlaceholderTitle(cleaned)) return "";

  const capitalized = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
  return clipClean(capitalized, 56);
}

/** Derive a crisp 4-6 word auto-title from whatHappened + repo basename when no named metadata exists. */
export function deriveAutoTitle(
  whatHappened: string | null | undefined,
  repoHint: string | null | undefined,
  runtime: RuntimeSource,
  sessionId = "",
): string {
  const repoClean = sanitizeWorkspacePath(repoHint || "");
  const repoParts = isNonHomeWorkspace(repoClean)
    ? repoClean.split("/").filter(Boolean)
    : [];
  const lastPart = repoParts[repoParts.length - 1] || "";
  const prevPart = repoParts[repoParts.length - 2] || "";
  const repoBase =
    lastPart === "empty" && prevPart ? `${prevPart}/${lastPart}` : lastPart;

  let summary = cleanSpaces(whatHappened || "")
    .replace(/\b0\.(\d{1,3})\b/g, (_, d: string) => `${Math.round(Number(`0.${d}`) * 100)}%`);

  if (summary && !isGenericPlaceholderTitle(summary) && summary !== "Executed engineering tool sequence.") {
    summary = summary
      .replace(
        /^(?:The\s+)?(?:session\s+window|window|session|user|operator|human|agent|assistant|ai|model)\s+(?:is\s+|was\s+|has\s+|returned\s+(?:an?\s+)?|emitted\s+(?:an?\s+)?|contains\s+(?:an?\s+)?|lists\s+(?:the\s+)?|referenced\s+(?:the\s+)?|identified\s+(?:the\s+)?|asked\s+(?:the\s+agent\s+)?to\s+|wants\s+(?:the\s+agent\s+)?to\s+|instructed\s+(?:the\s+agent\s+)?to\s+|requested\s+(?:the\s+agent\s+)?to\s+|worked\s+on\s+|working\s+on\s+|needs\s+to\s+)?/i,
        "",
      )
      .replace(/^Worked on\s+/i, "")
      .replace(/[.]+$/, "")
      .trim();

    const words = summary.split(/\s+/).filter(Boolean).slice(0, 6);
    if (words.length > 0) {
      let core = words.join(" ");
      core = core.charAt(0).toUpperCase() + core.slice(1);
      if (repoBase && !core.toLowerCase().includes(repoBase.toLowerCase())) {
        const maxCore = Math.max(16, 56 - repoBase.length - 3);
        const fittedCore = clipClean(core, maxCore);
        const withRepo = `${fittedCore} (${repoBase})`;
        if (withRepo.length <= 56) return withRepo;
      }
      return clipClean(core, 56);
    }
  }

  // Extract readable subagent slug from Claude agent-<slug>-<hash> IDs if available
  const bare = extractBareSessionId(sessionId);
  const slugMatch = /^agent-a([a-z][a-z0-9-]{2,28})-[0-9a-f]{8,}$/i.exec(bare);
  if (slugMatch?.[1]) {
    return clipClean(slugMatch[1].replace(/-/g, " "), 56);
  }

  const rtTag =
    runtime === "claude_code"
      ? "Claude"
      : runtime === "codex"
        ? "Codex"
        : "Agy";
  if (repoBase) {
    return clipClean(`${rtTag} work in ${repoBase}`, 56);
  }
  const shortId = bare ? bare.slice(0, 6) : "thread";
  return `${rtTag} Thread ${shortId}`;
}

/** Source A: Query live tmux servers (-L default and -L agents) for session titles and handles. */
export function loadTmuxPaneNames(
  opts: { bypassCache?: boolean } = {},
): Map<string, TmuxPaneMeta> {
  const now = Date.now();
  if (!opts.bypassCache && tmuxCache && now - tmuxCache.at < CACHE_TTL_MS) {
    return tmuxCache.data;
  }

  const map = new Map<string, TmuxPaneMeta>();
  const fmt =
    "#{session_name}\t#{pane_title}\t#{@agent_custom_title}\t#{@agent_tab_title}\t#{@chat_title}\t#{@agent_session_id}\t#{pane_current_path}";

  for (const srv of ["default", "agents"]) {
    try {
      const out = execFileSync(
        "tmux",
        ["-L", srv, "list-panes", "-a", "-F", fmt],
        { encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"] },
      );
      for (const rawLine of out.split("\n")) {
        if (!rawLine.trim()) continue;
        const cols = rawLine.split("\t");
        const sessionName = cleanSpaces(cols[0] ?? "");
        const paneTitle = cleanSpaces(cols[1] ?? "");
        const customTitle = cleanSpaces(cols[2] ?? "");
        const tabTitle = cleanSpaces(cols[3] ?? "");
        const chatTitle = cleanSpaces(cols[4] ?? "");
        const rawPaneSid = (cols[5] ?? "").trim();
        const cwd = sanitizeWorkspacePath(cols[6] ?? "");

        if (!rawPaneSid) continue;
        const bareUuid = extractBareSessionId(rawPaneSid);
        if (!bareUuid) continue;

        const candidates = [customTitle, tabTitle, chatTitle, paneTitle].filter(
          (c) => c && !isGenericTmuxTitle(c) && !isGenericPlaceholderTitle(c),
        );
        const title = candidates[0] ?? "";
        const existing = map.get(bareUuid);
        if (!existing || (!existing.title && title)) {
          map.set(bareUuid, {
            tmuxSession: sessionName,
            title,
            cwd,
          });
        }
      }
    } catch {
      // tmux server absent or unavailable (e.g. serverless/CI)
    }
  }

  tmuxCache = { at: now, mtimeMs: 0, data: map };
  return map;
}

/** Source B: Read Antigravity conversation_summaries.db strictly read-only. */
export function loadAgySummaries(
  dbPath?: string,
  opts: { bypassCache?: boolean } = {},
): Map<string, AgySummaryMeta> {
  const agyDir =
    process.env.ANTIGRAVITY_APP_DATA_DIR ||
    join(homedir(), ".gemini", "antigravity-cli");
  const resolvedPath = dbPath || join(agyDir, "conversation_summaries.db");

  let mtimeMs = 0;
  try {
    if (!existsSync(/*turbopackIgnore: true*/ resolvedPath)) {
      return new Map();
    }
    mtimeMs = statSync(/*turbopackIgnore: true*/ resolvedPath).mtimeMs;
  } catch {
    return new Map();
  }

  const now = Date.now();
  const cached = agySummaryCache.get(resolvedPath);
  if (
    !opts.bypassCache &&
    cached &&
    now - cached.at < CACHE_TTL_MS &&
    cached.mtimeMs === mtimeMs
  ) {
    return cached.data;
  }

  const out = new Map<string, AgySummaryMeta>();
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(/*turbopackIgnore: true*/ resolvedPath, {
      readOnly: true,
    });
    db.exec("PRAGMA busy_timeout = 1500;");

    const cols = db
      .prepare("PRAGMA table_info(conversation_summaries)")
      .all() as Array<{ name: string }>;
    const colSet = new Set(cols.map((c) => c.name));
    if (!colSet.has("conversation_id")) {
      return out;
    }

    const selectCols = [
      "conversation_id",
      colSet.has("title") ? "title" : "'' AS title",
      colSet.has("preview") ? "preview" : "'' AS preview",
      colSet.has("agent_name") ? "agent_name" : "'' AS agent_name",
      colSet.has("parent_conversation_id")
        ? "parent_conversation_id"
        : "'' AS parent_conversation_id",
      colSet.has("workspace_uris")
        ? "workspace_uris"
        : "'' AS workspace_uris",
      colSet.has("status") ? "status" : "'' AS status",
      colSet.has("not_fully_idle")
        ? "not_fully_idle"
        : "0 AS not_fully_idle",
    ];

    const rows = db
      .prepare(`SELECT ${selectCols.join(", ")} FROM conversation_summaries`)
      .all() as Array<{
      conversation_id: string;
      title?: string;
      preview?: string;
      agent_name?: string;
      parent_conversation_id?: string;
      workspace_uris?: string;
      status?: string;
      not_fully_idle?: number | boolean;
    }>;

    for (const r of rows) {
      const cid = String(r.conversation_id ?? "").trim();
      if (!cid) continue;
      out.set(cid, {
        title: cleanSpaces(r.title ?? ""),
        preview: cleanSpaces(r.preview ?? ""),
        agentName: cleanSpaces(r.agent_name ?? ""),
        parentId: String(r.parent_conversation_id ?? "").trim(),
        repoHint: extractBestWorkspaceFromUris(String(r.workspace_uris ?? "")),
        status: String(r.status ?? ""),
        notFullyIdle: Boolean(r.not_fully_idle),
      });
    }
  } catch {
    return out;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close error
    }
  }

  agySummaryCache.set(resolvedPath, { at: now, mtimeMs, data: out });
  return out;
}

/** Source C1: Load Claude Code live session registry files from ~/.claude/sessions/*.json. */
export function loadClaudeLiveSessions(
  sessionsDir?: string,
  opts: { bypassCache?: boolean } = {},
): Map<string, ClaudeLiveSessionMeta> {
  const claudeDir =
    process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  const resolvedDir = sessionsDir || join(claudeDir, "sessions");

  let dirMtimeMs = 0;
  try {
    if (!existsSync(/*turbopackIgnore: true*/ resolvedDir)) {
      return new Map();
    }
    dirMtimeMs = statSync(/*turbopackIgnore: true*/ resolvedDir).mtimeMs;
  } catch {
    return new Map();
  }

  const now = Date.now();
  const cached = claudeLiveCache.get(resolvedDir);
  if (
    !opts.bypassCache &&
    cached &&
    now - cached.at < CACHE_TTL_MS &&
    cached.mtimeMs === dirMtimeMs
  ) {
    return cached.data;
  }

  const out = new Map<string, ClaudeLiveSessionMeta>();
  try {
    const entries = readdirSync(/*turbopackIgnore: true*/ resolvedDir, {
      withFileTypes: true,
    });
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
      try {
        const raw = readFileSync(
          /*turbopackIgnore: true*/ join(resolvedDir, ent.name),
          "utf8",
        );
        const obj = JSON.parse(raw) as Record<string, unknown>;
        const sid = String(
          obj.sessionId ?? obj.session_id ?? ent.name.replace(/\.json$/, ""),
        ).trim();
        if (!sid) continue;
        const bare = extractBareSessionId(sid);
        const tmux =
          typeof obj.tmux === "string"
            ? obj.tmux.trim()
            : typeof obj.tmuxSession === "string"
              ? obj.tmuxSession.trim()
              : "";
        out.set(bare, {
          sessionId: bare,
          name: cleanSpaces(obj.name ?? obj.title ?? ""),
          nameSource: String(obj.nameSource ?? "").trim(),
          tmux: tmux || null,
          cwd: sanitizeWorkspacePath(obj.cwd ?? ""),
        });
      } catch {
        // Ignore malformed session JSON file
      }
    }
  } catch {
    return out;
  }

  claudeLiveCache.set(resolvedDir, { at: now, mtimeMs: dirMtimeMs, data: out });
  return out;
}

function readHeadAndTailSlice(filePath: string, chunkBytes = 131_072): string {
  let fd: number | undefined;
  try {
    fd = openSync(/*turbopackIgnore: true*/ filePath, "r");
    const size = statSync(/*turbopackIgnore: true*/ filePath).size;
    if (size <= chunkBytes * 2) {
      const buf = Buffer.allocUnsafe(size);
      let read = 0;
      while (read < size) {
        const n = readSync(fd, buf, read, size - read, read);
        if (n <= 0) break;
        read += n;
      }
      return buf.toString("utf8", 0, read);
    }
    const headBuf = Buffer.allocUnsafe(chunkBytes);
    const tailBuf = Buffer.allocUnsafe(chunkBytes);
    const headN = readSync(fd, headBuf, 0, chunkBytes, 0);
    const tailN = readSync(fd, tailBuf, 0, chunkBytes, Math.max(0, size - chunkBytes));
    return (
      headBuf.toString("utf8", 0, headN) +
      "\n" +
      tailBuf.toString("utf8", 0, tailN)
    );
  } catch {
    return "";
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

/** Source C2: Fast mtime-cached scanner for Claude .jsonl custom-title, ai-title, summary, cwd, and gitBranch. */
export function scanClaudeJsonlMeta(
  filePath: string,
  mtimeMs?: number,
): ClaudeJsonlMeta {
  const empty: ClaudeJsonlMeta = {
    customTitle: "",
    aiTitle: "",
    summary: "",
    cwd: "",
    branch: "",
  };
  if (!filePath) return empty;

  let resolvedMtime = mtimeMs ?? 0;
  if (!resolvedMtime) {
    try {
      if (!existsSync(/*turbopackIgnore: true*/ filePath)) return empty;
      resolvedMtime = statSync(/*turbopackIgnore: true*/ filePath).mtimeMs;
    } catch {
      return empty;
    }
  }

  const cacheKey = `${filePath}::${resolvedMtime}`;
  const hit = claudeJsonlMetaCache.get(cacheKey);
  if (hit) return hit;

  const meta: ClaudeJsonlMeta = { ...empty };
  const applyLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line || line[0] !== "{") return;
    try {
      const o = JSON.parse(line) as Record<string, unknown>;
      if (o.type === "custom-title" && typeof o.customTitle === "string") {
        const t = cleanSpaces(o.customTitle);
        if (t) meta.customTitle = t;
      } else if (o.type === "agent-name" && typeof o.agentName === "string") {
        const t = cleanSpaces(o.agentName);
        if (t && !meta.customTitle) meta.customTitle = t;
      } else if (o.type === "ai-title" && typeof o.aiTitle === "string") {
        const t = cleanSpaces(o.aiTitle);
        if (t) meta.aiTitle = t;
      } else if (o.type === "summary" && typeof o.summary === "string") {
        const t = cleanSpaces(o.summary);
        if (t) meta.summary = t;
      } else if (!meta.aiTitle && o.type === "user") {
        const msg = o.message as Record<string, unknown> | undefined;
        const rawContent = typeof msg?.content === "string" ? msg.content : "";
        if (rawContent.startsWith("<teammate-message")) {
          const sm = /\bsummary="([^"]{2,80})"/i.exec(rawContent);
          if (sm?.[1]) meta.aiTitle = cleanSpaces(sm[1]);
        }
      }
      if (!meta.cwd && typeof o.cwd === "string" && o.cwd) {
        meta.cwd = sanitizeWorkspacePath(o.cwd);
      }
      if (!meta.branch && typeof o.gitBranch === "string" && o.gitBranch) {
        meta.branch = cleanSpaces(o.gitBranch).slice(0, 64);
      }
    } catch {
      // Ignore partial or malformed line
    }
  };

  // Scan head 64KB quickly for initial cwd / gitBranch
  const headText = readHeadAndTailSlice(filePath, 65_536);
  for (const line of headText.split("\n")) {
    applyLine(line);
  }

  let usedRg = false;
  try {
    const rgOut = execFileSync(
      "rg",
      [
        "--no-messages",
        "-N",
        "-e",
        '"type"\\s*:\\s*"(custom-title|ai-title|summary|agent-name)"',
        "--",
        filePath,
      ],
      {
        encoding: "utf8",
        maxBuffer: 2 * 1024 * 1024,
        timeout: 2500,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    usedRg = true;
    for (const line of rgOut.split("\n")) {
      applyLine(line);
    }
  } catch (err) {
    const code = (err as { status?: number; code?: string } | null)?.status;
    const errCode = (err as { code?: string } | null)?.code;
    if (code === 1 && errCode !== "ENOENT") {
      usedRg = true; // rg ran cleanly and found 0 matching lines
    }
  }

  if (usedRg && !meta.cwd) {
    try {
      const cwdHit = execFileSync(
        "rg",
        ["--no-messages", "-N", "-m", "1", "-o", '"cwd":"[^"]*"', "--", filePath],
        { encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"] },
      );
      const m = /"cwd":"([^"]*)"/.exec(cwdHit);
      if (m?.[1]) meta.cwd = sanitizeWorkspacePath(m[1]);
    } catch {
      // No cwd match or rg unavailable
    }
  }

  if (!usedRg) {
    const fallbackText = readHeadAndTailSlice(filePath, 131_072);
    for (const line of fallbackText.split("\n")) {
      applyLine(line);
    }
  }

  if (claudeJsonlMetaCache.size >= CLAUDE_META_CACHE_MAX) {
    const oldestKey = claudeJsonlMetaCache.keys().next().value;
    if (oldestKey) claudeJsonlMetaCache.delete(oldestKey);
  }
  claudeJsonlMetaCache.set(cacheKey, meta);
  return meta;
}

/** Fast mtime-cached scanner for Antigravity parent transcript invoke_subagent Role -> child conversationId bindings. */
export function scanAgySubagentRoles(
  filePath: string,
  mtimeMs?: number,
): Map<string, string> {
  const empty = new Map<string, string>();
  if (!filePath || !filePath.endsWith(".jsonl")) return empty;

  let resolvedMtime = mtimeMs ?? 0;
  if (!resolvedMtime) {
    try {
      if (!existsSync(/*turbopackIgnore: true*/ filePath)) return empty;
      const st = statSync(/*turbopackIgnore: true*/ filePath);
      if (st.size > 12 * 1024 * 1024) return empty;
      resolvedMtime = st.mtimeMs;
    } catch {
      return empty;
    }
  }

  const cacheKey = `${filePath}::${resolvedMtime}`;
  const hit = agySubagentRolesCache.get(cacheKey);
  if (hit) return hit;

  const roles = new Map<string, string>();
  const pending: Array<{ callId?: string; role: string }> = [];
  try {
    const raw = readFileSync(/*turbopackIgnore: true*/ filePath, "utf8");
    for (const rawLine of raw.split("\n")) {
      const line = rawLine.trim();
      if (!line || line[0] !== "{") continue;
      if (
        !line.includes("invoke_subagent") &&
        !line.includes("conversationId")
      ) {
        continue;
      }
      let o: Record<string, unknown>;
      try {
        o = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (o.type === "PLANNER_RESPONSE" && Array.isArray(o.tool_calls)) {
        for (const tc of o.tool_calls as Array<Record<string, unknown>>) {
          if (!tc) continue;
          const nm = String(tc.name || tc.tool_name || "");
          if (!/invoke_subagent/i.test(nm)) continue;
          const args =
            (tc.args as Record<string, unknown>) ||
            (tc.arguments as Record<string, unknown>) ||
            (tc.input as Record<string, unknown>) ||
            null;
          const rawRole = args ? args.Role ?? args.role : undefined;
          const cleanRole =
            typeof rawRole === "string"
              ? unwrapQuotesAndMarkdown(rawRole)
              : "";
          if (cleanRole) {
            const callId =
              typeof tc.id === "string"
                ? tc.id
                : typeof tc.call_id === "string"
                  ? tc.call_id
                  : undefined;
            pending.push({ callId, role: cleanRole.slice(0, 96) });
          }
        }
      } else if (
        o.type === "GENERIC" ||
        o.type === "TOOL_RESULT" ||
        o.tool_result !== undefined ||
        o.output !== undefined
      ) {
        const textVal = o.output ?? o.content ?? o.result ?? o.tool_result ?? "";
        const rawOut =
          typeof textVal === "string" ? textVal : JSON.stringify(textVal);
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
          if (pending.length > 0) {
            let matchedRole: string | undefined;
            if (resultCallId) {
              const idx = pending.findIndex((p) => p.callId === resultCallId);
              if (idx >= 0) matchedRole = pending.splice(idx, 1)[0]?.role;
            }
            if (!matchedRole) matchedRole = pending.shift()?.role;
            if (matchedRole) roles.set(childId, matchedRole);
          }
        }
      }
    }
  } catch {
    return empty;
  }

  if (agySubagentRolesCache.size >= 128) {
    const oldestKey = agySubagentRolesCache.keys().next().value;
    if (oldestKey) agySubagentRolesCache.delete(oldestKey);
  }
  agySubagentRolesCache.set(cacheKey, roles);
  return roles;
}

/** Source D: Read Codex state_5.sqlite threads metadata strictly read-only. */
export function loadCodexThreadMeta(
  dbPath?: string,
  opts: { bypassCache?: boolean } = {},
): Map<string, CodexThreadMeta> {
  const codexDir = process.env.CODEX_HOME || join(homedir(), ".codex");
  const resolvedPath = dbPath || join(codexDir, "state_5.sqlite");

  let mtimeMs = 0;
  try {
    if (!existsSync(/*turbopackIgnore: true*/ resolvedPath)) {
      return new Map();
    }
    mtimeMs = statSync(/*turbopackIgnore: true*/ resolvedPath).mtimeMs;
  } catch {
    return new Map();
  }

  const now = Date.now();
  const cached = codexMetaCache.get(resolvedPath);
  if (
    !opts.bypassCache &&
    cached &&
    now - cached.at < CACHE_TTL_MS &&
    cached.mtimeMs === mtimeMs
  ) {
    return cached.data;
  }

  const out = new Map<string, CodexThreadMeta>();
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(/*turbopackIgnore: true*/ resolvedPath, {
      readOnly: true,
    });
    db.exec("PRAGMA busy_timeout = 1500;");

    const cols = db
      .prepare("PRAGMA table_info(threads)")
      .all() as Array<{ name: string }>;
    const colSet = new Set(cols.map((c) => c.name));
    if (!colSet.has("id")) return out;

    const selectCols = [
      "id",
      colSet.has("title") ? "title" : "'' AS title",
      colSet.has("cwd") ? "cwd" : "'' AS cwd",
      colSet.has("git_branch") ? "git_branch" : "'' AS git_branch",
      colSet.has("model") ? "model" : "'' AS model",
      colSet.has("name") ? "name" : "'' AS name",
      colSet.has("agent_nickname")
        ? "agent_nickname"
        : "'' AS agent_nickname",
      colSet.has("agent_role") ? "agent_role" : "'' AS agent_role",
      colSet.has("first_user_message")
        ? "first_user_message"
        : "'' AS first_user_message",
      colSet.has("attached_thread_parent_id")
        ? "attached_thread_parent_id"
        : "'' AS attached_thread_parent_id",
    ];

    const rows = db
      .prepare(`SELECT ${selectCols.join(", ")} FROM threads`)
      .all() as Array<{
      id: string;
      title?: string | null;
      cwd?: string | null;
      git_branch?: string | null;
      model?: string | null;
      name?: string | null;
      agent_nickname?: string | null;
      agent_role?: string | null;
      first_user_message?: string | null;
      attached_thread_parent_id?: string | null;
    }>;

    for (const r of rows) {
      const id = String(r.id ?? "").trim();
      if (!id) continue;
      const cwdClean = sanitizeWorkspacePath(r.cwd ?? "");
      out.set(id, {
        id,
        title: String(r.title ?? "").trim(),
        cwd: cwdClean,
        repoHint: cwdClean,
        gitBranch: cleanSpaces(r.git_branch ?? "").slice(0, 64),
        model: cleanSpaces(r.model ?? "").slice(0, 64),
        name: cleanSpaces(r.name ?? ""),
        agentNickname: cleanSpaces(r.agent_nickname ?? ""),
        agentRole: cleanSpaces(r.agent_role ?? ""),
        firstUserMessage: String(r.first_user_message ?? "").trim(),
        attachedParentId: String(r.attached_thread_parent_id ?? "").trim(),
      });
    }
  } catch {
    return out;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close error
    }
  }

  codexMetaCache.set(resolvedPath, { at: now, mtimeMs, data: out });
  return out;
}

/** Source E: Unified 8-level priority resolver for agent session name, handle, and workspace. */
export function resolveSessionIdentity(
  input: ResolveSessionIdentityInput,
): ResolvedSessionIdentity {
  const bareId = extractBareSessionId(input.sessionId);
  const tmux =
    input.tmuxMap?.get(bareId) ?? input.tmuxMap?.get(input.sessionId);
  const agy = input.agySummaries?.get(bareId);
  const claudeSess = input.claudeLive?.get(bareId);
  const codex = input.codexMeta?.get(bareId);

  const tmuxSession = tmux?.tmuxSession || claudeSess?.tmux || null;

  // Pick cleanest workspace path (preferring non-home real project paths)
  const rawWorkspaceCandidates = [
    agy?.repoHint,
    codex?.repoHint,
    claudeSess?.cwd,
    tmux?.cwd,
    input.repoHint,
    input.cwd,
  ]
    .map((c) => sanitizeWorkspacePath(c || ""))
    .filter((c) => c && c !== "unknown-workspace");

  const specificWorkspace = rawWorkspaceCandidates.find((c) =>
    isNonHomeWorkspace(c),
  );
  const briefFromRaw = extractBriefHeadingTitle(
    `${codex?.title || ""} ${input.rawTitle || ""} ${codex?.firstUserMessage || ""}`,
  );
  const inferredSlugForWorkspace =
    !specificWorkspace && !briefFromRaw.workspaceHint
      ? inferProjectSlug({
          tmuxSession,
          title: input.rawTitle || codex?.title || agy?.title,
          whatHappened: input.whatHappened,
        })
      : null;
  const fallbackRuntimeRepo =
    input.runtime === "claude_code"
      ? "claude-code"
      : input.runtime === "codex"
        ? "codex"
        : "antigravity";
  const resolvedRepoHint =
    specificWorkspace ||
    briefFromRaw.workspaceHint ||
    (inferredSlugForWorkspace ? `~/${inferredSlugForWorkspace}` : "") ||
    rawWorkspaceCandidates[0] ||
    "~" ||
    fallbackRuntimeRepo;
  const resolvedCwd =
    specificWorkspace ||
    briefFromRaw.workspaceHint ||
    rawWorkspaceCandidates[0] ||
    "";

  let parentSessionId: string | null = null;
  if (agy?.parentId) {
    parentSessionId = agy.parentId.startsWith("agy-")
      ? agy.parentId
      : `agy-${agy.parentId}`;
  } else if (codex?.attachedParentId) {
    parentSessionId = codex.attachedParentId.startsWith("codex-")
      ? codex.attachedParentId
      : `codex-${codex.attachedParentId}`;
  }

  // Priority 1: Live tmux custom/tab/chat title
  const tmuxTitle =
    tmux?.title && !isGenericPlaceholderTitle(tmux.title)
      ? tmux.title
      : claudeSess?.nameSource === "tmux" &&
          claudeSess.name &&
          !isGenericPlaceholderTitle(claudeSess.name)
        ? claudeSess.name
        : "";
  if (tmuxTitle) {
    return {
      title: clipClean(tmuxTitle, 72),
      nameSource: "tmux",
      tmuxSession,
      repoHint: resolvedRepoHint,
      cwd: resolvedCwd,
      parentSessionId,
    };
  }

  // Priority 2: Claude Code /rename (custom-title)
  const claudeRename =
    input.claudeCustomTitle ||
    (claudeSess &&
    (claudeSess.nameSource === "custom-title" ||
      claudeSess.nameSource === "claude_rename")
      ? claudeSess.name
      : "");
  if (claudeRename && !isGenericPlaceholderTitle(claudeRename)) {
    return {
      title: clipClean(claudeRename, 72),
      nameSource: "claude_rename",
      tmuxSession,
      repoHint: resolvedRepoHint,
      cwd: resolvedCwd,
      parentSessionId,
    };
  }

  // Priority 3: Codex threads.name (/rename)
  if (codex?.name && !isGenericPlaceholderTitle(codex.name)) {
    return {
      title: clipClean(codex.name, 72),
      nameSource: "codex_name",
      tmuxSession,
      repoHint: resolvedRepoHint,
      cwd: resolvedCwd,
      parentSessionId,
    };
  }

  // Priority 4: Antigravity conversation_summaries.title
  if (agy?.title && !isGenericPlaceholderTitle(agy.title)) {
    return {
      title: clipClean(agy.title, 72),
      nameSource: "agy_summary",
      tmuxSession,
      repoHint: resolvedRepoHint,
      cwd: resolvedCwd,
      parentSessionId,
    };
  }

  // Priority 5: Subagent role (Antigravity invoke_subagent args.Role or Codex agent_nickname / agent_role)
  const spawnedRoleClean = unwrapQuotesAndMarkdown(input.spawnedRole ?? "");
  if (
    spawnedRoleClean &&
    !isGenericPlaceholderTitle(spawnedRoleClean) &&
    !/^(?:self|research|image-generator)$/i.test(spawnedRoleClean)
  ) {
    return {
      title: clipClean(spawnedRoleClean, 72),
      nameSource: "subagent_role",
      tmuxSession,
      repoHint: resolvedRepoHint,
      cwd: resolvedCwd,
      parentSessionId,
    };
  }
  if (codex && (codex.agentNickname || codex.agentRole)) {
    const nick = codex.agentNickname;
    const role = codex.agentRole;
    const combined =
      nick && role && !nick.toLowerCase().includes(role.toLowerCase())
        ? `${nick} (${role})`
        : nick || role;
    if (combined && !isGenericPlaceholderTitle(combined)) {
      return {
        title: clipClean(combined, 72),
        nameSource: "subagent_role",
        tmuxSession,
        repoHint: resolvedRepoHint,
        cwd: resolvedCwd,
        parentSessionId,
      };
    }
  }
  if (
    agy?.agentName &&
    !isGenericPlaceholderTitle(agy.agentName) &&
    !/^(?:self|research|image-generator)$/i.test(agy.agentName)
  ) {
    return {
      title: clipClean(agy.agentName, 72),
      nameSource: "subagent_role",
      tmuxSession,
      repoHint: resolvedRepoHint,
      cwd: resolvedCwd,
      parentSessionId,
    };
  }

  // Priority 6: Claude Code aiTitle / live session name / summary
  const claudeAi =
    input.claudeAiTitle ||
    (claudeSess?.name && !isGenericPlaceholderTitle(claudeSess.name)
      ? claudeSess.name
      : "") ||
    input.claudeSummary ||
    "";
  if (claudeAi && !isGenericPlaceholderTitle(claudeAi)) {
    return {
      title: clipClean(claudeAi, 72),
      nameSource: "claude_ai_title",
      tmuxSession,
      repoHint: resolvedRepoHint,
      cwd: resolvedCwd,
      parentSessionId,
    };
  }

  // Priority 7: Short clean title or BRIEF.md heading or distilled prompt title
  const rawCandidate = codex?.title || input.rawTitle || agy?.preview || "";
  const cleanedCandidate = cleanSpaces(rawCandidate);
  const looksRawBriefPrompt =
    /^Read\s+(?:~|\/Users\/|\/home\/)[^\s]+\.m(?:d)?\b/i.test(cleanedCandidate);
  if (looksRawBriefPrompt && briefFromRaw.title) {
    return {
      title: clipClean(briefFromRaw.title, 72),
      nameSource: "prompt_distilled",
      tmuxSession,
      repoHint: resolvedRepoHint,
      cwd: resolvedCwd,
      parentSessionId,
    };
  }
  const looksTruncatedOrDump =
    looksRawBriefPrompt ||
    cleanedCandidate.length > 72 ||
    cleanedCandidate.endsWith("...") ||
    /^(?:You are |Use your built-in|I want you to |Read and follow|Read (?:your|the) brief\b|<teammate-message\b|Background command is still running|The following is a)/i.test(
      cleanedCandidate,
    );

  if (
    cleanedCandidate &&
    !looksTruncatedOrDump &&
    !isGenericPlaceholderTitle(cleanedCandidate)
  ) {
    return {
      title: cleanedCandidate,
      nameSource: "prompt_distilled",
      tmuxSession,
      repoHint: resolvedRepoHint,
      cwd: resolvedCwd,
      parentSessionId,
    };
  }

  if (cleanedCandidate) {
    const distilled = distillPromptTitle(rawCandidate);
    if (distilled && !isGenericPlaceholderTitle(distilled)) {
      return {
        title: distilled,
        nameSource: "prompt_distilled",
        tmuxSession,
        repoHint: resolvedRepoHint,
        cwd: resolvedCwd,
        parentSessionId,
      };
    }
  }

  // Priority 8: Crisp 4-6 word auto-title derived from whatHappened + repo basename
  return {
    title: deriveAutoTitle(
      input.whatHappened,
      resolvedRepoHint,
      input.runtime,
      input.sessionId,
    ),
    nameSource: "luna_auto",
    tmuxSession,
    repoHint: resolvedRepoHint,
    cwd: resolvedCwd,
    parentSessionId,
  };
}
