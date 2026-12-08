import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ActiveChildAlert, SessionEvidenceRefs } from "./types";

const BRIEF_HEADING_CACHE = new Map<string, string>();

interface TranscriptDeliveryReceipts {
  sig: string;
  commitShas: string[];
  prNumbers: number[];
  deployedUrls: string[];
  notionWriteIds: string[];
  passingCheckCount: number;
}

const DELIVERY_RECEIPT_CACHE = new Map<string, TranscriptDeliveryReceipts>();

function isPlausibleGitSha(hex: string): boolean {
  const s = hex.toLowerCase();
  if (s.length < 7 || s.length > 12) return false;
  if (/^0+$/.test(s) || /^f+$/.test(s)) return false;
  // Require both a digit and a hex letter a-f so plain numbers and common words never match
  return /[0-9]/.test(s) && /[a-f]/.test(s);
}

function extractCommitShasFromText(text: string): string[] {
  const shas = new Set<string>();
  const patterns = [
    /\[(?:main|master|staging|(?:feat|fix|chore|refactor|release)\/[^\s\]]+)\s+([0-9a-f]{7,12})\]/gi,
    /\bgit\s+commit\b[^\n]{0,120}\b([0-9a-f]{7,12})\b/gi,
    /\bcommits?\s+([0-9a-f]{7,12})\b/gi,
  ];
  for (const re of patterns) {
    for (const m of text.matchAll(re)) {
      const cand = m[1].toLowerCase();
      if (isPlausibleGitSha(cand)) {
        shas.add(cand);
      }
    }
  }
  return [...shas].slice(0, 12);
}

export function scanTranscriptDeliveryReceipts(
  sourcePath?: string | null,
): Omit<TranscriptDeliveryReceipts, "sig"> {
  const empty = {
    commitShas: [],
    prNumbers: [],
    deployedUrls: [],
    notionWriteIds: [],
    passingCheckCount: 0,
  };
  const sp = String(sourcePath || "").trim();
  if (!sp || sp.startsWith("ssh://") || !existsSync(/*turbopackIgnore: true*/ sp)) {
    return empty;
  }

  let st;
  try {
    st = statSync(/*turbopackIgnore: true*/ sp);
  } catch {
    return empty;
  }
  if (!st.isFile() || st.size <= 0) return empty;
  const sig = `${st.size}:${Math.round(st.mtimeMs)}`;
  const cached = DELIVERY_RECEIPT_CACHE.get(sp);
  if (cached && cached.sig === sig) {
    return {
      commitShas: cached.commitShas,
      prNumbers: cached.prNumbers,
      deployedUrls: cached.deployedUrls,
      notionWriteIds: cached.notionWriteIds,
      passingCheckCount: cached.passingCheckCount,
    };
  }

  let text = "";
  let fd: number | null = null;
  try {
    fd = openSync(/*turbopackIgnore: true*/ sp, "r");
    const HEAD_MAX = 64 * 1024;
    const TAIL_MAX = 512 * 1024;
    if (st.size <= HEAD_MAX + TAIL_MAX) {
      const buf = Buffer.alloc(st.size);
      const n = readSync(fd, buf, 0, st.size, 0);
      text = buf.subarray(0, n).toString("utf8");
    } else {
      const headBuf = Buffer.alloc(HEAD_MAX);
      const hn = readSync(fd, headBuf, 0, HEAD_MAX, 0);
      const tailBuf = Buffer.alloc(TAIL_MAX);
      const tn = readSync(fd, tailBuf, 0, TAIL_MAX, st.size - TAIL_MAX);
      text = `${headBuf.subarray(0, hn).toString("utf8")}\n${tailBuf.subarray(0, tn).toString("utf8")}`;
    }
  } catch {
    return empty;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }

  const commitShas = extractCommitShasFromText(text);
  const prSet = new Set<number>();
  for (const m of text.matchAll(
    /(?:\bPR\s*#?|\bpull\/|\bgh\s+pr\s+(?:create|merge|view)\s+#?)(\d{1,5})\b/gi,
  )) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n >= 1 && n <= 99999) prSet.add(n);
  }

  const urlSet = new Set<string>();
  for (const m of text.matchAll(
    /https:\/\/[a-z0-9][a-z0-9.-]*\.vercel\.app(?:\/[^\s"'`\\)\]>,]*)?/gi,
  )) {
    const clean = m[0].replace(/[.,;:!?)\]`'"]+$/, "").split("?")[0];
    if (clean.length >= 12 && clean.length <= 140) urlSet.add(clean);
  }

  const notionSet = new Set<string>();
  for (const m of text.matchAll(
    /(?:notion-create-pages|notion-update-page|POST\s+\/v1\/pages|PATCH\s+\/v1\/(?:pages|blocks)|app\.notion\.com\/p\/)[^\n]{0,160}?([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi,
  )) {
    const raw = m[1].toLowerCase().replace(/-/g, "");
    if (raw.length === 32) {
      notionSet.add(
        `${raw.slice(0, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}-${raw.slice(16, 20)}-${raw.slice(20)}`,
      );
    }
  }

  const passMatches = text.match(
    /(?:Command exited with code 0|0 fail|\bpass(?:ed)?\s+\d+|\b3[0-9]\/3[0-9]\b|Compiled successfully)/g,
  );
  const passingCheckCount = Math.min(50, passMatches ? passMatches.length : 0);

  const result: TranscriptDeliveryReceipts = {
    sig,
    commitShas,
    prNumbers: [...prSet].sort((a, b) => b - a).slice(0, 12),
    deployedUrls: [...urlSet].slice(0, 8),
    notionWriteIds: [...notionSet].slice(0, 12),
    passingCheckCount,
  };
  if (DELIVERY_RECEIPT_CACHE.size >= 256) {
    const firstKey = DELIVERY_RECEIPT_CACHE.keys().next().value;
    if (firstKey) DELIVERY_RECEIPT_CACHE.delete(firstKey);
  }
  DELIVERY_RECEIPT_CACHE.set(sp, result);

  return {
    commitShas: result.commitShas,
    prNumbers: result.prNumbers,
    deployedUrls: result.deployedUrls,
    notionWriteIds: result.notionWriteIds,
    passingCheckCount: result.passingCheckCount,
  };
}

const COMPANY_SCOPE_RE =
  /\b(?:prod|production|service|platform|backend|frontend|api|app|workspace|repo|agent[\s_-]?live[\s_-]?harness)\b/i;

const PERSONAL_SCOPE_RE =
  /\b(?:personal|notes|journal|resume|portfolio|homework|coursework|school|sandbox|scratch|life[\s_-]?planner)\b/i;

const GENERIC_DIR_STOPWORDS = new Set([
  ".", "..", "users", "home", "tmp", "var", "opt", "projects", "workspaces",
  "repos", "repositories", "code", "dev", "build", "briefs", "unknown",
  "unknown-workspace", "antigravity", "claude-code", "codex", "scripts", "src",
  "app", "tests", "packages", "apps", "lib", "docs",
]);

function normalizeSlug(raw: string): string | null {
  const clean = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/\.(?:md|json|jsonl|ts|tsx|mjs|js|py)$/i, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!clean || clean.length < 2 || GENERIC_DIR_STOPWORDS.has(clean)) return null;
  return clean.slice(0, 64);
}

export function humanizeSlug(slug: string): string {
  const cleaned = String(slug || "")
    .replace(/\.(?:md|txt)$/i, "")
    .replace(/[-_]+/g, " ")
    .trim();
  if (!cleaned) return "";
  return cleaned
    .split(/\s+/)
    .map((w) => {
      if (/^(?:ai|ui|ux|api|mcp|glb|pr|pc|os|cli|qa)$/i.test(w)) {
        return w.toUpperCase();
      }
      if (/^\d{4}$/.test(w)) return `(${w})`;
      return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
    })
    .join(" ")
    .slice(0, 72);
}

/**
 * Extract a clean title + inferred workspace from raw prompts like:
 * "Read /Users/dev/projects/example-app/BRIEF.md"
 */
export function extractBriefHeadingTitle(rawPrompt: string): {
  title: string | null;
  slug: string | null;
  workspaceHint: string | null;
} {
  const text = String(rawPrompt || "").trim();
  if (!text) return { title: null, slug: null, workspaceHint: null };

  const pathMatch =
    /(?:~|\/Users\/[^/\s"']+|\/home\/[^/\s"']+)\/(projects|workspaces|repos|repositories|code|dev|build)\/([A-Za-z0-9._-]+)(?:\/([A-Za-z0-9._/-]+\.md))?/i.exec(
      text,
    );
  if (!pathMatch) {
    return { title: null, slug: null, workspaceHint: null };
  }

  const rootDir = pathMatch[1];
  const seg1 = pathMatch[2];
  const restFile = pathMatch[3] || "";

  let slugCandidate = seg1;
  if (seg1.toLowerCase() === "briefs" && restFile) {
    slugCandidate = restFile.replace(/\.md$/i, "").split("/").pop() || seg1;
  }
  const slug = normalizeSlug(slugCandidate);
  const workspaceHint =
    seg1.toLowerCase() === "briefs"
      ? `~/${rootDir}/briefs`
      : `~/${rootDir}/${seg1}`;

  // Try reading local markdown # Heading (cached, read-only, bounded)
  const localFileRel = restFile
    ? join(rootDir, seg1, restFile)
    : join(rootDir, seg1, "BRIEF.md");
  const absPath = join(homedir(), localFileRel);

  if (BRIEF_HEADING_CACHE.has(absPath)) {
    const cached = BRIEF_HEADING_CACHE.get(absPath) || null;
    return {
      title: cached || (slug ? humanizeSlug(slug) : null),
      slug,
      workspaceHint,
    };
  }

  let heading: string | null = null;
  try {
    if (existsSync(/*turbopackIgnore: true*/ absPath)) {
      const head = readFileSync(/*turbopackIgnore: true*/ absPath, "utf8").slice(
        0,
        2048,
      );
      const h1 = /^#\s+(.+)$/m.exec(head);
      if (h1 && h1[1]) {
        const cleanH1 = h1[1]
          .replace(/[*_`]/g, "")
          .replace(/\s+/g, " ")
          .trim();
        if (cleanH1.length >= 4) {
          heading = cleanH1.slice(0, 72);
        }
      }
    }
  } catch {
    // Best-effort local brief heading read
  }

  BRIEF_HEADING_CACHE.set(absPath, heading || "");
  return {
    title: heading || (slug ? humanizeSlug(slug) : null),
    slug,
    workspaceHint,
  };
}

function slugFromWorkspace(raw?: string | null): string | null {
  const path = String(raw || "").trim().replace(/\\/g, "/");
  const parts = path
    .replace(/^(?:~(?:\/|$)|\/(?:Users|home)\/[^/]+(?:\/|$)|[a-z]:\/Users\/[^/]+(?:\/|$))/i, "")
    .split("/")
    .filter(Boolean);
  const projectRoot = parts.findIndex((part) =>
    /^(?:projects|workspaces|repos|repositories|code|dev|build)$/i.test(part),
  );
  if (projectRoot !== -1) {
    const project = normalizeSlug(parts[projectRoot + 1] || "");
    if (project) return project;
  }
  for (const part of parts.reverse()) {
    const slug = normalizeSlug(part.replace(/\.git$/i, ""));
    if (slug) return slug;
  }
  return null;
}

export function inferProjectSlug(input: {
  repoHint?: string | null;
  cwd?: string | null;
  branch?: string | null;
  tmuxSession?: string | null;
  title?: string | null;
  whatHappened?: string | null;
  sessionSummary?: string | null;
  entityCues?: string[];
  rawPrompt?: string | null;
}): string | null {
  const workspaceSlug = slugFromWorkspace(input.repoHint) ?? slugFromWorkspace(input.cwd);
  if (workspaceSlug) return workspaceSlug;

  const corpus = [
    input.rawPrompt || "",
    input.title || "",
    input.sessionSummary || "",
    input.whatHappened || "",
    ...(input.entityCues || []),
  ].join("\n");
  for (const match of corpus.matchAll(
    /\b(?:projects|workspaces|repos|repositories|code|dev|build)\/(?:briefs\/)?([a-z0-9._-]{2,64})/gi,
  )) {
    const slug = normalizeSlug(match[1]);
    if (slug) return slug;
  }

  const branch = String(input.branch || "").trim().replace(/^refs\/heads\//, "");
  if (branch && !/^(?:head|main|master|develop|staging|trunk|production)$/i.test(branch)) {
    const branchSlug = normalizeSlug(
      branch.replace(/^(?:feat|feature|fix|bugfix|hotfix|chore|refactor|perf|docs|release)\//i, "")
        .split("/")[0],
    );
    if (branchSlug) return branchSlug;
  }

  const tmuxSlug = normalizeSlug(input.tmuxSession || "");
  return tmuxSlug && !/^(?:ag-\d+|w\d+)$/.test(tmuxSlug) ? tmuxSlug : null;
}

export function classifyScopeHint(input: {
  host: "mac" | "comp";
  projectSlug: string | null;
  tmuxSession?: string | null;
  title?: string | null;
  repoHint?: string | null;
  cwd?: string | null;
  whatHappened?: string | null;
  sessionSummary?: string | null;
}): "company" | "personal" {
  const identityText = [
    input.projectSlug || "",
    input.tmuxSession || "",
    input.title || "",
    input.repoHint || "",
    input.cwd || "",
  ].join(" ");

  if (COMPANY_SCOPE_RE.test(identityText)) return "company";
  if (PERSONAL_SCOPE_RE.test(identityText)) return "personal";

  const fullText = `${input.sessionSummary || ""} ${input.whatHappened || ""}`;
  if (COMPANY_SCOPE_RE.test(fullText)) return "company";
  if (PERSONAL_SCOPE_RE.test(fullText)) return "personal";

  return input.host === "comp" ? "personal" : "company";
}

export function extractSessionEvidenceRefs(input: {
  sessionId: string;
  sourcePath?: string | null;
  repoHint?: string | null;
  cwd?: string | null;
  branch?: string | null;
  tmuxSession?: string | null;
  title?: string | null;
  whatHappened?: string | null;
  sessionSummary?: string | null;
  entityCues?: string[];
  rawPrompt?: string | null;
  toolReceipts?: string[];
  subagentCount?: number;
  activeChildAlert?: ActiveChildAlert | null;
}): SessionEvidenceRefs {
  const host: "mac" | "comp" =
    input.sessionId.startsWith("comp-") ||
    String(input.sourcePath || "").startsWith("ssh://")
      ? "comp"
      : "mac";

  const projectSlug = inferProjectSlug({
    repoHint: input.repoHint,
    cwd: input.cwd,
    branch: input.branch,
    tmuxSession: input.tmuxSession,
    title: input.title,
    whatHappened: input.whatHappened,
    sessionSummary: input.sessionSummary,
    entityCues: input.entityCues,
    rawPrompt: input.rawPrompt,
  });

  const corpus = [
    input.title || "",
    input.sessionSummary || "",
    input.whatHappened || "",
    input.rawPrompt || "",
    ...(input.entityCues || []),
    ...(input.toolReceipts || []),
  ].join("\n");

  // Extract PR numbers (#1548, PR #1548, pull/1548) excluding Turn #N references
  const prSet = new Set<number>();
  for (const m of corpus.matchAll(
    /(?:\bPR\s*#?|\bpull\/)(\d{1,5})\b/gi,
  )) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n >= 1 && n <= 99999) {
      prSet.add(n);
    }
  }

  // Extract git branches
  const branchSet = new Set<string>();
  const primaryBranch = String(input.branch || "").trim();
  if (primaryBranch && primaryBranch !== "HEAD") {
    branchSet.add(primaryBranch.slice(0, 64));
  }
  for (const m of corpus.matchAll(
    /\b((?:feat|fix|chore|refactor|perf|docs|release)\/[A-Za-z0-9._/-]{2,56})\b/g,
  )) {
    branchSet.add(m[1]);
  }

  // Extract Notion page IDs (canonical dashed UUIDs or 32-hex Notion URL slugs)
  const notionSet = new Set<string>();
  for (const m of corpus.matchAll(
    /(?:notion\.(?:com|so)\/(?:p\/)?(?:[A-Za-z0-9_-]*-)?|notion:[a-z0-9_-]+\()([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi,
  )) {
    const raw = m[1].toLowerCase().replace(/-/g, "");
    if (raw.length === 32) {
      notionSet.add(
        `${raw.slice(0, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}-${raw.slice(16, 20)}-${raw.slice(20)}`,
      );
    }
  }

  // Extract deployed / live URLs (excluding notion.com/github.com/localhost)
  const urlSet = new Set<string>();
  for (const m of corpus.matchAll(
    /https:\/\/[a-z0-9][a-z0-9.-]*\.(?:vercel\.app|ai|com|org|io|dev|app)(?:\/[^\s"')\]>,]*)?/gi,
  )) {
    const rawUrl = m[0].replace(/[.,;:!?)]+$/, "");
    if (
      /(?:app\.notion\.com|notion\.so|github\.com|api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis\.com)/i.test(
        rawUrl,
      )
    ) {
      continue;
    }
    // Strip any ?token= query strings for hygiene
    const cleanUrl = rawUrl.split("?")[0];
    if (cleanUrl.length >= 12 && cleanUrl.length <= 140) {
      urlSet.add(cleanUrl);
    }
  }

  const diskReceipts = scanTranscriptDeliveryReceipts(input.sourcePath);
  for (const pr of diskReceipts.prNumbers) prSet.add(pr);
  for (const nid of diskReceipts.notionWriteIds) notionSet.add(nid);
  for (const u of diskReceipts.deployedUrls) urlSet.add(u);

  const commitSet = new Set<string>([
    ...extractCommitShasFromText(corpus),
    ...diskReceipts.commitShas,
  ]);
  const corpusPassMatches = corpus.match(
    /(?:Command exited with code 0|0 fail|\bpass(?:ed)?\s+\d+|Compiled successfully)/g,
  );
  const passingCheckCount = Math.min(
    50,
    Math.max(
      diskReceipts.passingCheckCount,
      corpusPassMatches ? corpusPassMatches.length : 0,
    ),
  );

  const commitShas = [...commitSet].slice(0, 12);
  const prNumbers = [...prSet].sort((a, b) => b - a).slice(0, 12);
  const notionPageIds = [...notionSet].slice(0, 12);
  const deployedUrls = [...urlSet].slice(0, 8);
  const shippedMilestoneCount =
    commitShas.length +
    prNumbers.length +
    deployedUrls.length +
    notionPageIds.length;

  let fulfillmentSignal: SessionEvidenceRefs["fulfillmentSignal"];
  if (
    shippedMilestoneCount >= 1 ||
    (/\b(?:shipped|merged|deployed to production|published doc|aliased to)\b/i.test(
      corpus,
    ) &&
      passingCheckCount >= 1)
  ) {
    fulfillmentSignal = "shipped_milestones";
  } else if (
    (input.subagentCount ?? 0) > 0 ||
    passingCheckCount > 0 ||
    (input.toolReceipts?.length ?? 0) > 0 ||
    Boolean(input.whatHappened && input.whatHappened.trim().length > 12)
  ) {
    fulfillmentSignal = "in_flight_active";
  } else {
    fulfillmentSignal = "blocked_or_unaddressed";
  }

  const scopeHint = classifyScopeHint({
    host,
    projectSlug,
    tmuxSession: input.tmuxSession,
    title: input.title,
    repoHint: input.repoHint,
    cwd: input.cwd,
    whatHappened: input.whatHappened,
    sessionSummary: input.sessionSummary,
  });

  return {
    projectSlug,
    prNumbers,
    branches: [...branchSet].slice(0, 8),
    notionPageIds,
    deployedUrls,
    host,
    scopeHint,
    subagentCount: Math.max(0, Math.round(input.subagentCount ?? 0)),
    activeChildAlert: input.activeChildAlert ?? null,
    commitShas,
    passingCheckCount,
    shippedMilestoneCount,
    fulfillmentSignal,
  };
}
