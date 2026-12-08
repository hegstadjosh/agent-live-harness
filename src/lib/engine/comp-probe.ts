import { execFile } from "node:child_process";
import type { DatabaseSync } from "node:sqlite";
import { upsertSession } from "./db";
import { extractSessionEvidenceRefs } from "./evidence";
import type { RuntimeSource, SessionStatus } from "./types";

export interface CompRemoteSessionRecord {
  sessionId: string;
  runtime: RuntimeSource;
  title: string;
  tmuxSession: string | null;
  cwd: string;
  repoHint: string;
  model: string;
  branch: string;
  sourcePath: string;
  startedAt: string;
  lastActivityAt: string;
  humanTurns: number;
  aiTurns: number;
  toolCalls: number;
  shellErrors: number;
  summary: string;
}

const REMOTE_NODE_SCRIPT = `
const fs = require("fs");
const path = require("path");
const os = require("os");
const cp = require("child_process");

const home = os.homedir();
const cutoffMs = Date.now() - 24 * 3600 * 1000;
const out = [];

// 1. Live tmux sessions on the remote host
const tmuxMap = new Map();
try {
  const raw = cp.execSync("tmux list-sessions -F '#{session_name}|#{session_activity}|#{pane_current_path}|#{pane_current_command}' 2>/dev/null || true", { encoding: "utf8", timeout: 2500 });
  for (const line of raw.split("\\n")) {
    const [name, actSec, cwd, cmd] = line.split("|");
    if (!name) continue;
    const mtimeMs = Number(actSec) ? Number(actSec) * 1000 : Date.now();
    tmuxMap.set(name, { name, mtimeMs, cwd: cwd || "~/", cmd: cmd || "" });
  }
} catch {}

function safeStat(p) {
  try { return fs.statSync(p); } catch { return null; }
}

function readTailLines(filePath, maxBytes = 65536) {
  let fd;
  try {
    const st = fs.statSync(filePath);
    const len = Math.min(st.size, maxBytes);
    const start = Math.max(0, st.size - len);
    const buf = Buffer.allocUnsafe(len);
    fd = fs.openSync(filePath, "r");
    const n = fs.readSync(fd, buf, 0, len, start);
    return buf.toString("utf8", 0, n).split("\\n").filter(Boolean);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  }
}

function readHeadLines(filePath, maxBytes = 24576) {
  let fd;
  try {
    const st = fs.statSync(filePath);
    const len = Math.min(st.size, maxBytes);
    const buf = Buffer.allocUnsafe(len);
    fd = fs.openSync(filePath, "r");
    const n = fs.readSync(fd, buf, 0, len, 0);
    return buf.toString("utf8", 0, n).split("\\n").filter(Boolean);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  }
}

function normCwd(p) {
  return String(p || "~/").replace(/^\\/(?:home|Users)\\/[^/]+\\/?/, "~/").slice(0, 120) || "~/";
}

// 2. Recent remote Claude Code sessions
const ccRoot = path.join(home, ".claude", "projects");
if (fs.existsSync(ccRoot)) {
  const dirs = fs.readdirSync(ccRoot);
  for (const d of dirs) {
    const dp = path.join(ccRoot, d);
    const dst = safeStat(dp);
    if (!dst || !dst.isDirectory()) continue;
    for (const f of fs.readdirSync(dp)) {
      if (!f.endsWith(".jsonl") || f.startsWith("agent-")) continue;
      const fp = path.join(dp, f);
      const st = safeStat(fp);
      if (!st || st.mtimeMs < cutoffMs) continue;
      const base = f.replace(/\\.jsonl$/, "");
      const head = readHeadLines(fp);
      const tail = readTailLines(fp);
      let title = "", cwd = "", branch = "", model = "", startedAt = new Date(st.birthtimeMs || st.mtimeMs).toISOString();
      let summary = "";
      for (const l of [...head, ...tail]) {
        try {
          const o = JSON.parse(l);
          if (o.customTitle) title = String(o.customTitle);
          else if (o.agentName && !title) title = String(o.agentName);
          else if (o.aiTitle && !title) title = String(o.aiTitle);
          if (o.cwd && !cwd) cwd = normCwd(o.cwd);
          if (o.gitBranch && !branch) branch = String(o.gitBranch);
          if (o.message?.model && !model) model = String(o.message.model);
          if (o.timestamp && o.timestamp < startedAt) startedAt = String(o.timestamp);
          if (o.type === "assistant" && Array.isArray(o.message?.content)) {
            const tx = o.message.content.filter(b => b && b.type === "text" && b.text).map(b => b.text).join(" ").trim();
            if (tx && tx.length >= 12) summary = tx.replace(/\\s+/g, " ").slice(0, 220);
          }
        } catch {}
      }
      out.push({
        sessionId: "comp-cc-" + base,
        runtime: "claude_code",
        title: (title || path.basename(cwd || base)).slice(0, 72),
        tmuxSession: null,
        cwd: cwd || "~/",
        repoHint: cwd || "~/",
        model: model || "claude-code-remote",
        branch,
        sourcePath: "ssh://" + remoteHost + fp,
        startedAt,
        lastActivityAt: new Date(st.mtimeMs).toISOString(),
        humanTurns: 1,
        aiTurns: 1,
        toolCalls: 0,
        shellErrors: 0,
        summary: summary || ("Remote Claude session in " + (cwd || "~/")),
      });
    }
  }
}

// 3. Recent remote Codex sessions
const cxRoot = path.join(home, ".codex", "sessions");
function walkCodex(dir, depth = 0) {
  if (depth > 4 || !fs.existsSync(dir)) return;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walkCodex(p, depth + 1);
    else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
      const st = safeStat(p);
      if (!st || st.mtimeMs < cutoffMs) continue;
      const mId = /([0-9a-f]{8}-[0-9a-f-]{27})\\.jsonl$/i.exec(ent.name);
      const id = mId ? mId[1] : ent.name.replace(/\\.jsonl$/, "");
      const head = readHeadLines(p);
      const tail = readTailLines(p);
      let cwd = "", branch = "", model = "", summary = "";
      for (const l of [...head, ...tail]) {
        try {
          const o = JSON.parse(l);
          const pl = o.payload || {};
          if (pl.cwd && !cwd) cwd = normCwd(pl.cwd);
          if (pl.git?.branch && !branch) branch = String(pl.git.branch);
          if (pl.model && !model) model = String(pl.model);
          if (o.type === "response_item" && pl.type === "message" && pl.role === "assistant" && Array.isArray(pl.content)) {
            const tx = pl.content.map(b => b?.text || "").join(" ").trim();
            if (tx && tx.length >= 12) summary = tx.replace(/\\s+/g, " ").slice(0, 220);
          }
        } catch {}
      }
      out.push({
        sessionId: "comp-codex-" + id,
        runtime: "codex",
        title: path.basename(cwd || id).slice(0, 72),
        tmuxSession: null,
        cwd: cwd || "~/",
        repoHint: cwd || "~/",
        model: model || "codex-remote",
        branch,
        sourcePath: "ssh://" + remoteHost + p,
        startedAt: new Date(st.birthtimeMs || st.mtimeMs).toISOString(),
        lastActivityAt: new Date(st.mtimeMs).toISOString(),
        humanTurns: 1,
        aiTurns: 1,
        toolCalls: 0,
        shellErrors: 0,
        summary: summary || ("Remote Codex session in " + (cwd || "~/")),
      });
    }
  }
}
walkCodex(cxRoot);

// 4. Attach active remote tmux sessions
const seenTitles = new Set(out.map(r => r.title.toLowerCase()));
for (const t of tmuxMap.values()) {
  if (t.mtimeMs < cutoffMs) continue;
  const matched = out.find(r => r.title.toLowerCase() === t.name.toLowerCase() || r.cwd === normCwd(t.cwd));
  if (matched && !matched.tmuxSession) {
    matched.tmuxSession = t.name;
    if (matched.lastActivityAt < new Date(t.mtimeMs).toISOString()) {
      matched.lastActivityAt = new Date(t.mtimeMs).toISOString();
    }
    continue;
  }
  if (!seenTitles.has(t.name.toLowerCase()) && /(?:claude|codex|agent|harness|dev|build)/i.test(t.name)) {
    out.push({
      sessionId: "comp-tmux-" + t.name.replace(/[^a-zA-Z0-9._-]+/g, "-"),
      runtime: "claude_code",
      title: t.name,
      tmuxSession: t.name,
      cwd: normCwd(t.cwd),
      repoHint: normCwd(t.cwd),
      model: "remote-tmux",
      branch: "",
      sourcePath: "ssh://" + remoteHost + "/tmux/" + encodeURIComponent(t.name),
      startedAt: new Date(t.mtimeMs).toISOString(),
      lastActivityAt: new Date(t.mtimeMs).toISOString(),
      humanTurns: 0,
      aiTurns: 1,
      toolCalls: 0,
      shellErrors: 0,
      summary: "Active remote tmux session " + t.name + " in " + normCwd(t.cwd),
    });
  }
}

out.sort((a, b) => Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt));
console.log(JSON.stringify(out.slice(0, 24)));
`;

/** Lightweight, fail-safe read-only SSH probe for live sessions on the configured host. */
export async function probeCompRemoteSessions(
  opts: { timeoutMs?: number } = {},
): Promise<CompRemoteSessionRecord[]> {
  const timeoutMs = opts.timeoutMs ?? 6000;
  const sshTarget = process.env.HARNESS_SSH_HOST?.trim();
  if (!sshTarget) return [];
  const remoteHost = sshTarget.replace(/^.*@/, "");
  return new Promise((resolve) => {
    const child = execFile(
      "ssh",
      [
        "-o",
        "ConnectTimeout=4",
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=accept-new",
        "--",
        sshTarget,
        "node -",
      ],
      { timeout: timeoutMs, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout) {
          resolve([]);
          return;
        }
        try {
          const parsed = JSON.parse(stdout.trim());
          resolve(Array.isArray(parsed) ? (parsed as CompRemoteSessionRecord[]) : []);
        } catch {
          resolve([]);
        }
      },
    );
    child.stdin?.end(`const remoteHost = ${JSON.stringify(remoteHost)};\n${REMOTE_NODE_SCRIPT}`);
  });
}

export function upsertCompRemoteSessions(
  db: DatabaseSync,
  records: CompRemoteSessionRecord[],
  nowMs = Date.now(),
): number {
  const localIds = new Set(
    (
      db
        .prepare("SELECT session_id FROM sessions WHERE session_id NOT LIKE 'comp-%'")
        .all() as Array<{ session_id: string }>
    ).map((r) => r.session_id),
  );
  let count = 0;
  for (const r of records) {
    if (!r.sessionId) continue;
    // Avoid duplicating sessions whose exact UUID already exists in local Mac logs
    const localCounterpart = r.sessionId.replace(/^comp-/, "");
    if (localIds.has(localCounterpart)) {
      db.prepare("DELETE FROM sessions WHERE session_id = ?").run(r.sessionId);
      continue;
    }
    const idleSec = Math.max(
      0,
      Math.round((nowMs - (Date.parse(r.lastActivityAt) || nowMs)) / 1000),
    );
    const status: SessionStatus =
      idleSec <= 600 ? "active" : idleSec <= 1500 ? "idle" : "completed";
    const refs = extractSessionEvidenceRefs({
      sessionId: r.sessionId,
      sourcePath: r.sourcePath,
      repoHint: r.repoHint,
      cwd: r.cwd,
      branch: r.branch,
      tmuxSession: r.tmuxSession,
      title: r.title,
      whatHappened: r.summary,
      sessionSummary: r.summary,
      subagentCount: 0,
    });
    upsertSession(db, {
      session_id: r.sessionId,
      runtime: r.runtime,
      source_path: r.sourcePath,
      byte_offset: 0,
      last_ordinal: 0,
      title: r.title,
      repo_hint: r.repoHint,
      cwd: r.cwd,
      model: r.model,
      branch: r.branch,
      status,
      started_at: r.startedAt,
      last_activity_at: r.lastActivityAt,
      human_turns: r.humanTurns,
      ai_turns: r.aiTurns,
      tool_calls: r.toolCalls,
      shell_errors: r.shellErrors,
      compactions: 0,
      parent_session_id: null,
      thread_id: null,
      is_quarantined: 0,
      redaction_json: "{}",
      embedding_json: null,
      session_summary: r.summary,
      session_summary_hash: null,
      evidence_refs_json: JSON.stringify(refs),
    });
    count++;
  }
  return count;
}
