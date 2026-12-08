"use client";

import React, { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, ChevronDown, Lock, Search, X } from "lucide-react";
import { RuntimeBadge, StatusBadge } from "@/components/ui/OpticalPrimitives";
import { formatIdle, formatPct, getRedactionTotal, RUNTIME_META } from "@/components/ui/tokens";
import type { LiveHarnessSnapshot, LiveSessionSummary, SetupProjectCandidate } from "@/lib/engine/types";
import type { InspectorTab } from "./ReceiptDrawer";

type SelectSession = (id: string, tab?: InspectorTab) => void;
type SummaryMode = "arc" | "latest";
type SortMode = "attention" | "recent" | "shipped" | "tools";
type Insight = { label: string; detail?: string; tab: InspectorTab; critical?: boolean };
type RootLane = {
  root: LiveSessionSummary;
  children: LiveSessionSummary[];
  activeChildren: number;
  isActive: boolean;
  lastActivity: number;
};

interface OverviewViewProps {
  snapshot: LiveHarnessSnapshot;
  maskPrivate: boolean;
  selectedSessionId: string | null;
  onSelectSession: SelectSession;
  onOpenSetup: () => void;
  setupCalloutDismissed: boolean;
  onDismissSetupCallout: () => void;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const RECENT_SEC = 30 * 60;
const SURFACE = "min-w-0 rounded-lg border border-white/[0.08] bg-[#0e0e11]";
const ACTION = "inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-md border border-white/[0.08] px-2.5 font-mono text-[11px] text-zinc-300 hover:bg-white/[0.06] hover:text-white";
const CHIP = "inline-flex min-w-0 max-w-full items-center gap-1 rounded border border-white/[0.08] bg-white/[0.03] px-2 py-1 font-mono text-[10px] leading-4 text-zinc-400";
const CONTROL = "min-h-11 w-full min-w-0 rounded-md border border-white/[0.08] bg-[#08080a] px-2.5 text-xs text-zinc-200";

export function isPrivateSession(session: LiveSessionSummary, maskPrivate: boolean): boolean {
  return maskPrivate && (session.isQuarantined || session.evidenceRefs?.scopeHint === "personal");
}

export function displaySessionTitle(session: LiveSessionSummary, masked: boolean): string {
  if (masked) return "Private session";
  return session.title?.trim() || session.tmuxSession || `Session ${session.sessionId.slice(0, 8)}`;
}

function isRecent(session: LiveSessionSummary): boolean {
  return session.idleSec <= RECENT_SEC;
}

function isLive(session: LiveSessionSummary): boolean {
  return isRecent(session) && session.status !== "idle" && session.status !== "completed";
}

function activeSpiral(session: LiveSessionSummary) {
  return session.spiralEscalation?.active === true && session.interactionMode !== "autonomous_worker"
    ? session.spiralEscalation
    : null;
}

export function getAttentionCounts(sessions: LiveSessionSummary[]) {
  const counts = { needsHuman: 0, activeSpiral: 0, policyViolationActive: 0, recapWatchActive: 0 };
  for (const session of sessions) {
    if (!isRecent(session)) continue;
    if (session.status === "needs_human") counts.needsHuman++;
    if (activeSpiral(session)) counts.activeSpiral++;
    if (session.policyCompliance?.overallClean === false) counts.policyViolationActive++;
    if (session.recapWatchHits?.length) counts.recapWatchActive++;
  }
  return counts;
}

function workspaceName(session: LiveSessionSummary): string {
  const hint = session.repoHint?.trim();
  const source = hint && !/^unknown(?:-workspace)?$/i.test(hint) ? hint : session.cwd;
  return source?.replace(/^\/(?:Users|home)\/[^/]+\/?/, "").split("/").filter(Boolean).at(-1) || "~";
}

export function discoveredHosts(snapshot: LiveHarnessSnapshot): string[] {
  const sessionHosts = new Set(snapshot.sessions.flatMap((session) => session.evidenceRefs?.host ? [session.evidenceRefs.host] : []));
  const hosts = new Set<string>(sessionHosts);
  for (const value of snapshot.setupProfile?.discoveredHosts ?? []) {
    const host = value.trim();
    if (host && !(sessionHosts.has("mac") && host === snapshot.hostLabel)) hosts.add(host);
  }
  return [...hosts].sort((a, b) => Number(b === "mac") - Number(a === "mac") || a.localeCompare(b));
}

export function displayHost(host: string): string {
  return host === "mac" ? "Mac" : host;
}

function projectKey(value: string): string {
  return value.trim().toLowerCase().replace(/^file:\/\//, "").replace(/\/+$/, "").replace(/\.git$/, "")
    .replace(/^\/(?:users|home)\/[^/]+(?=\/|$)/, "~");
}

function matchSessionProjects(sessions: LiveSessionSummary[], projects: SetupProjectCandidate[]) {
  const byAlias = new Map<string, SetupProjectCandidate>();
  for (const project of projects) {
    for (const alias of [...project.aliases, project.id, project.name]) {
      const key = projectKey(alias);
      if (key && key !== "~" && !byAlias.has(key)) byAlias.set(key, project);
    }
  }
  const matches = new Map<string, SetupProjectCandidate>();
  for (const session of sessions) {
    let cwd = projectKey(session.cwd);
    let project = byAlias.get(cwd) ?? byAlias.get(projectKey(session.repoHint));
    while (!project && cwd.includes("/")) {
      cwd = cwd.slice(0, cwd.lastIndexOf("/"));
      project = byAlias.get(cwd);
    }
    const projectRoot = /(?:^|\/)(?:projects|repos|workspaces|build_\d{4})\/([^/]+)/i.exec(session.cwd)?.[1];
    if (projectRoot) project ??= byAlias.get(projectKey(projectRoot));
    project ??= byAlias.get(projectKey(workspaceName(session)));
    project ??= byAlias.get(projectKey(session.evidenceRefs?.projectSlug ?? ""));
    if (project) matches.set(session.sessionId, project);
  }
  return matches;
}

function sessionSummary(session: LiveSessionSummary, mode: SummaryMode, masked: boolean): string {
  if (masked) return "Details masked for screen sharing.";
  const [primary, fallback] = mode === "arc"
    ? [session.sessionSummary, session.whatHappenedNow]
    : [session.whatHappenedNow, session.sessionSummary];
  return primary?.trim() || fallback?.trim() || "Summary pending.";
}

function lastActivity(session: LiveSessionSummary): number {
  return Date.parse(session.lastActivityAt) || 0;
}

function getRootLanes(sessions: LiveSessionSummary[]): RootLane[] {
  const ids = new Set(sessions.map((session) => session.sessionId));
  const childrenByParent = new Map<string, LiveSessionSummary[]>();
  const roots: LiveSessionSummary[] = [];
  for (const session of sessions) {
    const parent = session.parentSessionId;
    if (!parent || parent === session.sessionId || !ids.has(parent)) {
      roots.push(session);
      continue;
    }
    const children = childrenByParent.get(parent) ?? [];
    children.push(session);
    childrenByParent.set(parent, children);
  }
  return roots.map((root) => {
    const children = [...(childrenByParent.get(root.sessionId) ?? [])];
    const visited = new Set([root.sessionId]);
    const descendants: LiveSessionSummary[] = [];
    let latest = lastActivity(root);
    let activeChildren = 0;
    for (const child of children) {
      if (visited.has(child.sessionId)) continue;
      visited.add(child.sessionId);
      descendants.push(child);
      children.push(...(childrenByParent.get(child.sessionId) ?? []));
      latest = Math.max(latest, lastActivity(child));
      if (isLive(child)) activeChildren++;
    }
    descendants.sort((a, b) => lastActivity(b) - lastActivity(a));
    return { root, children: descendants, activeChildren, isActive: isLive(root) || activeChildren > 0, lastActivity: latest };
  });
}

function touchedArtifacts(sessions: LiveSessionSummary[]) {
  const prs = new Set<string>();
  const commits = new Set<string>();
  const urls = new Set<string>();
  const notion = new Set<string>();
  for (const session of sessions) {
    const refs = session.evidenceRefs;
    if (!refs) continue;
    for (const pr of refs.prNumbers) prs.add(`${refs.projectSlug || session.repoHint || session.sessionId}:${pr}`);
    for (const sha of refs.commitShas ?? []) commits.add(sha.toLowerCase());
    for (const url of refs.deployedUrls) urls.add(url);
    for (const id of refs.notionPageIds) notion.add(id.toLowerCase().replaceAll("-", ""));
  }
  return { prs: prs.size, commits: commits.size, urls: urls.size, notion: notion.size };
}

function sessionInsights(session: LiveSessionSummary, masked: boolean, childMasked: boolean, maskedRules: Set<string>): Insight[] {
  const insights: Insight[] = [];
  if (session.status === "needs_human") {
    const quote = session.notableSpans.findLast((span) => span.verified && span.verbatimHumanAnchor.trim())?.verbatimHumanAnchor;
    insights.push({
      label: "Needs Human",
      detail: masked ? undefined : session.metricReasons?.needs_human_decision || quote || undefined,
      tab: "transcript",
    });
  }
  const spiral = activeSpiral(session);
  if (spiral) insights.push({ label: spiral.badgeLabel, detail: masked ? undefined : spiral.mechanisticReason, tab: "summary" });
  if (session.policyCompliance?.overallClean === false) {
    const violations = Object.values(session.policyCompliance.checks).filter((check) => check.status === "violation");
    if (violations.length === 0) insights.push({ label: "Policy violation", tab: "summary", critical: true });
    for (const violation of violations) {
      const ruleMasked = maskedRules.has(violation.ruleId);
      insights.push({ label: ruleMasked ? "Policy violation" : violation.label, detail: masked || ruleMasked ? undefined : violation.examples[0], tab: "summary", critical: true });
    }
  }
  for (const hit of session.recapWatchHits ?? []) {
    insights.push({ label: `${hit.priority} · ${masked ? "Recap watch hit" : hit.title}`, detail: masked ? undefined : hit.patternHint, tab: "summary", critical: hit.priority === "P0" });
  }
  const child = session.evidenceRefs?.activeChildAlert;
  if (child) insights.push({ label: "Active child alert", detail: masked || childMasked ? undefined : child.frictionCue, tab: "summary" });
  const latest = session.recentWindows.reduce<LiveSessionSummary["recentWindows"][number] | undefined>(
    (newest, window) => !newest || window.windowSeq > newest.windowSeq ? window : newest,
    undefined,
  );
  if (latest && latest.shellErrorCount >= 2) {
    insights.push({ label: `${latest.shellErrorCount} shell errors in latest window`, tab: "transcript" });
  }
  return insights;
}

function safeHttpUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

function githubReceiptUrl(session: LiveSessionSummary, kind: "pull" | "commit", value: string): string | undefined {
  const receiptPattern = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(pull|commit)\/([\da-f]+)\/?$/i;
  const citedUrl = session.entityCues.find((cue) => {
    const match = cue.match(receiptPattern);
    return match?.[1] === kind && (kind === "pull" ? match[2] === value : match[2].startsWith(value));
  });
  if (citedUrl) return citedUrl;
  const repo = session.repoHint.match(/^(?:https?:\/\/github\.com\/|git@github\.com:)([\w.-]+)\/([\w.-]+)\/?$/i);
  return repo && /^[\da-f]+$/i.test(value)
    ? `https://github.com/${repo[1]}/${repo[2].replace(/\.git$/i, "")}/${kind}/${value}`
    : undefined;
}

function ArtifactChip({ label, value, href, onClick }: { label: string; value: string; href?: string; onClick: () => void }) {
  const className = `${CHIP} min-h-11 min-w-11 hover:text-white sm:min-h-7`;
  return href
    ? <a href={href} target="_blank" rel="noopener noreferrer" title={value} className={className}>{label}</a>
    : <button type="button" title={value} aria-label={`${value} receipt`} onClick={onClick} className={className}>{label}</button>;
}

function EvidenceChips({ session, masked, onSelectSession, artifactsOnly = false }: {
  session: LiveSessionSummary;
  masked: boolean;
  onSelectSession: SelectSession;
  artifactsOnly?: boolean;
}) {
  const refs = session.evidenceRefs;
  const shipped = refs?.fulfillmentSignal === "shipped_milestones";
  const spiral = activeSpiral(session);
  const policyCount = session.policyCompliance?.violationCount ?? 0;
  const isDirty = session.policyCompliance?.overallClean === false;
  const watchCount = session.recapWatchHits?.length ?? 0;
  const hasArtifacts = refs && (refs.prNumbers.length || refs.commitShas?.length || refs.deployedUrls.length || refs.notionPageIds.length);
  if (!(shipped || (!masked && hasArtifacts) || (!artifactsOnly && (isDirty || watchCount || refs?.activeChildAlert || spiral)))) return null;
  const openTranscript = () => onSelectSession(session.sessionId, "transcript");
  const firstNotionPage = refs?.notionPageIds[0]?.replaceAll("-", "");
  const notionUrl = refs?.notionPageIds.length === 1 && firstNotionPage && /^[\da-f]{32}$/i.test(firstNotionPage)
    ? `https://app.notion.com/p/${firstNotionPage}` : undefined;

  const maxPrs = artifactsOnly ? 4 : 6;
  const maxCommits = artifactsOnly ? 3 : 5;
  const maxUrls = artifactsOnly ? 2 : 4;
  const shownPrs = refs?.prNumbers.slice(0, maxPrs) ?? [];
  const extraPrs = Math.max(0, (refs?.prNumbers.length ?? 0) - shownPrs.length);
  const shownCommits = refs?.commitShas?.slice(0, maxCommits) ?? [];
  const extraCommits = Math.max(0, (refs?.commitShas?.length ?? 0) - shownCommits.length);
  const shownUrls = refs?.deployedUrls.slice(0, maxUrls) ?? [];
  const extraUrls = Math.max(0, (refs?.deployedUrls.length ?? 0) - shownUrls.length);

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      {shipped && <span className={`${CHIP} border-emerald-400/20 text-emerald-300`}>Shipped</span>}
      {!masked && shownPrs.map((pr) => (
        <ArtifactChip key={pr} label={`PR #${pr}`} value={`PR #${pr}`} href={githubReceiptUrl(session, "pull", String(pr))} onClick={openTranscript} />
      ))}
      {!masked && extraPrs > 0 && <span className={CHIP}>+{extraPrs} PRs</span>}
      {!masked && shownCommits.map((sha) => (
        <ArtifactChip key={sha} label={sha.slice(0, 8)} value={`Commit ${sha}`} href={githubReceiptUrl(session, "commit", sha)} onClick={openTranscript} />
      ))}
      {!masked && extraCommits > 0 && <span className={CHIP}>+{extraCommits} commits</span>}
      {!masked && shownUrls.map((value) => {
        const url = safeHttpUrl(value);
        return url && (
          <a key={value} href={url.href} target="_blank" rel="noopener noreferrer" title={url.href} className={`${CHIP} min-h-11 min-w-11 hover:text-white sm:min-h-7`}>
            <ArrowUpRight aria-hidden="true" className="h-3 w-3 shrink-0" />
            <span className="truncate">{url.host}{url.pathname === "/" ? "" : url.pathname}</span>
          </a>
        );
      })}
      {!masked && extraUrls > 0 && <span className={CHIP}>+{extraUrls} URLs</span>}
      {!masked && !!refs?.notionPageIds.length && (
        <ArtifactChip label={`${refs.notionPageIds.length} Notion`} value="Notion pages" href={notionUrl} onClick={() => onSelectSession(session.sessionId)} />
      )}
      {!artifactsOnly && isDirty && <span className={`${CHIP} border-red-400/20 text-red-300`}>{policyCount || ""} Policy {policyCount > 1 ? "violations" : "violation"}</span>}
      {!artifactsOnly && watchCount > 0 && <span className={`${CHIP} border-amber-400/20 text-amber-300`}>{watchCount} Recap watch {watchCount === 1 ? "hit" : "hits"}</span>}
      {!artifactsOnly && refs?.activeChildAlert && <span className={`${CHIP} border-amber-400/20 text-amber-300`}>Active child alert</span>}
      {!artifactsOnly && spiral && <span className={`${CHIP} border-amber-400/20 text-amber-300`}>{spiral.badgeLabel}</span>}
    </div>
  );
}

function RootIdentity({ session, masked, workspace }: { session: LiveSessionSummary; masked: boolean; workspace: string }) {
  const refs = session.evidenceRefs;
  return (
    <div className="min-w-0 space-y-1.5">
      <h3 className="flex min-w-0 items-center gap-1.5 text-[13px] font-semibold text-zinc-100">
        {masked && <Lock aria-hidden="true" className="h-3 w-3 shrink-0 text-amber-300" />}
        <span className="truncate" title={displaySessionTitle(session, masked)}>{displaySessionTitle(session, masked)}</span>
      </h3>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] text-zinc-400">
        <RuntimeBadge runtime={session.runtime} compact />
        {refs?.host && <span className={CHIP}>{displayHost(refs.host)}</span>}
        {refs?.scopeHint && <span className={CHIP}>{refs.scopeHint === "company" ? "Company" : "Personal"}</span>}
        {!masked && <span className="min-w-0 break-all">{[workspace, session.branch, session.tmuxSession].filter(Boolean).join(" · ")}</span>}
      </div>
    </div>
  );
}

function ChildRollup({ lane, maskPrivate, mode, onSelectSession }: {
  lane: RootLane;
  maskPrivate: boolean;
  mode: SummaryMode;
  onSelectSession: SelectSession;
}) {
  if (!lane.children.length) return null;
  return (
    <details className="group min-w-0 border-t border-white/[0.06] bg-[#08080a]/50 px-3 sm:px-4">
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 font-mono text-[11px] text-zinc-400 hover:text-zinc-100 [&::-webkit-details-marker]:hidden">
        <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 -rotate-90 group-open:rotate-0" />
        {lane.children.length} {lane.children.length === 1 ? "subagent" : "subagents"} ({lane.activeChildren} live)
      </summary>
      <ul className="divide-y divide-white/[0.06] pb-1">
        {lane.children.map((child) => {
          const masked = isPrivateSession(child, maskPrivate);
          return (
            <li key={child.sessionId}>
              <button type="button" onClick={() => onSelectSession(child.sessionId)} className="flex min-h-11 w-full min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded px-1.5 py-2 text-left hover:bg-white/[0.05]">
                <span className="flex min-w-0 flex-1 basis-40 items-center gap-2 text-xs font-medium">
                  <RuntimeBadge runtime={child.runtime} compact />
                  <span className="truncate">{displaySessionTitle(child, masked)}</span>
                </span>
                <span className="min-w-0 flex-1 basis-40 truncate text-xs text-zinc-400">{sessionSummary(child, mode, masked)}</span>
                <span className="whitespace-nowrap font-mono text-[10px] tabular-nums text-zinc-400">{child.toolCalls} tools · {child.shellErrors} err</span>
              </button>
            </li>
          );
        })}
      </ul>
    </details>
  );
}

export function OverviewView({ snapshot, maskPrivate, selectedSessionId, onSelectSession, onOpenSetup, setupCalloutDismissed, onDismissSetupCallout }: OverviewViewProps) {
  const [query, setQuery] = useState("");
  const [host, setHost] = useState("all");
  const [scope, setScope] = useState("all");
  const [runtime, setRuntime] = useState("all");
  const [workspace, setWorkspace] = useState("");
  const [summaryMode, setSummaryMode] = useState<SummaryMode>("arc");
  const [view, setView] = useState<"lanes" | "table">("lanes");
  const [sort, setSort] = useState<SortMode>("attention");
  const [attentionOnly, setAttentionOnly] = useState(false);
  const [showMilestones, setShowMilestones] = useState(false);
  const [showAllInsights, setShowAllInsights] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  const attentionSection = useRef<HTMLElement>(null);

  useEffect(() => {
    if (attentionOnly) attentionSection.current?.scrollIntoView({ block: "start" });
  }, [attentionOnly]);

  const { sessions: allSessions, redaction, policyCompliance, threads, briefing, setupProfile } = snapshot;
  const projects = useMemo(() => matchSessionProjects(allSessions,
    setupProfile?.curationMode === "user_confirmed" ? setupProfile.projects : [],
  ), [allSessions, setupProfile]);
  const curatedSessions = useMemo(() => allSessions.filter((session) => projects.get(session.sessionId)?.enabled !== false), [allSessions, projects]);
  const hiddenCount = curatedSessions.length ? allSessions.length - curatedSessions.length : 0;
  const filteringProjects = hiddenCount > 0 && !showHidden;
  const sessions = filteringProjects ? curatedSessions : allSessions;
  const workspaceLabel = (session: LiveSessionSummary) => (!maskPrivate && projects.get(session.sessionId)?.name) || workspaceName(session);
  const hosts = discoveredHosts(snapshot);
  const selectedHost = hosts.includes(host) ? host : "all";
  const quietPolicy = policyCompliance?.evaluatedSessions ? `${formatPct(policyCompliance.cleanPct)} clean` : "Policy data pending";
  const totalScrubbed = getRedactionTotal(redaction);
  const lanes = useMemo(() => getRootLanes(sessions), [sessions]);
  const sessionMap = useMemo(() => new Map(sessions.map((session) => [session.sessionId, session])), [sessions]);
  const recentFloor = (Date.parse(snapshot.generatedAt) || Date.now()) - DAY_MS;
  const recent = sessions.filter((session) => lastActivity(session) >= recentFloor);
  const artifacts = touchedArtifacts(recent);
  const counts = getAttentionCounts(sessions);
  const liveRoots = lanes.filter((lane) => lane.isActive);
  const activeChildren = liveRoots.reduce((total, lane) => total + lane.activeChildren, 0);
  const activeWorkstreams = liveRoots.flatMap(({ root, children }) => [root, ...children.filter(isLive)]);
  const hostCounts = hosts.map((id) => `${activeWorkstreams.filter((session) => session.evidenceRefs?.host === id).length} ${displayHost(id)}`).join(" · ");

  const workspaceOptions = [...new Set(sessions.filter((session) => !isPrivateSession(session, maskPrivate)).map(workspaceLabel))].sort();
  const selectedWorkspace = workspaceOptions.includes(workspace) ? workspace : "";
  const q = query.trim().toLowerCase();
  const matchesSession = (session: LiveSessionSummary) => {
    const refs = session.evidenceRefs;
    if (selectedHost !== "all" && refs?.host !== selectedHost) return false;
    if (scope !== "all" && refs?.scopeHint !== scope) return false;
    if (runtime !== "all" && session.runtime !== runtime) return false;
    const masked = isPrivateSession(session, maskPrivate);
    if (selectedWorkspace && (masked || workspaceLabel(session) !== selectedWorkspace)) return false;
    if (!q) return true;
    const searchText = masked ? "Private session" : [session.title, session.tmuxSession, workspaceLabel(session), session.repoHint, session.branch, session.sessionSummary, session.whatHappenedNow].join(" ");
    return `${searchText} ${RUNTIME_META[session.runtime].label}`.toLowerCase().includes(q);
  };
  const signals = new Map<string, Insight[]>();
  const maskedRules = new Set(maskPrivate ? setupProfile?.guardrails.map((rule) => rule.id) : []);
  for (const session of sessions) {
    if (!isRecent(session)) continue;
    const childId = session.evidenceRefs?.activeChildAlert?.childSessionId;
    const child = childId ? sessionMap.get(childId) : undefined;
    const childMasked = maskPrivate && (!child || isPrivateSession(child, true));
    const reasons = sessionInsights(session, isPrivateSession(session, maskPrivate), childMasked, maskedRules);
    if (reasons.length) signals.set(session.sessionId, reasons);
  }
  const artifactCount = (session: LiveSessionSummary) => session.evidenceRefs?.shippedMilestoneCount ?? Object.values(touchedArtifacts([session])).reduce((total, count) => total + count, 0);
  const attentionOrder = (session: LiveSessionSummary) => session.status === "needs_human" ? 2 : signals.has(session.sessionId) ? 1 : 0;
  const compareSessions = (a: LiveSessionSummary, b: LiveSessionSummary) => {
    if (sort === "attention") return attentionOrder(b) - attentionOrder(a) || lastActivity(b) - lastActivity(a);
    if (sort === "shipped") return artifactCount(b) - artifactCount(a) || lastActivity(b) - lastActivity(a);
    if (sort === "tools") return b.toolCalls - a.toolCalls || lastActivity(b) - lastActivity(a);
    return lastActivity(b) - lastActivity(a);
  };
  const visibleAttention = sessions.filter((session) => signals.has(session.sessionId) && matchesSession(session)).sort(compareSessions);
  const visibleLanes = lanes.filter(({ root, children }) => matchesSession(root) || children.some(matchesSession));
  visibleLanes.sort((a, b) => {
    if (sort === "attention") {
      const priority = (lane: RootLane) => lane.children.reduce((highest, child) => Math.max(highest, attentionOrder(child)), attentionOrder(lane.root));
      return priority(b) - priority(a) || b.lastActivity - a.lastActivity;
    }
    return sort === "recent" ? b.lastActivity - a.lastActivity : compareSessions(a.root, b.root);
  });
  const visibleRoots = visibleLanes.filter((lane) => lane.isActive);
  const history = visibleLanes.filter((lane) => !lane.isActive && lane.lastActivity >= recentFloor);

  const recentMilestones = lanes.map(({ root }) => root)
    .filter((root) => lastActivity(root) >= recentFloor && root.evidenceRefs?.fulfillmentSignal === "shipped_milestones")
    .sort((a, b) => lastActivity(b) - lastActivity(a)).slice(0, 3);
  const alerts = sessions.filter((session) => signals.has(session.sessionId)).sort((a, b) => attentionOrder(b) - attentionOrder(a) || lastActivity(b) - lastActivity(a));
  const collisions = threads.filter((thread) => thread.hasCollision && (!filteringProjects || thread.sessionIds.every((id) => sessionMap.has(id))));
  const hasLiveInsights = alerts.length > 0 || collisions.length > 0;
  const visibleAlerts = showAllInsights ? alerts : alerts.slice(0, 4);
  const visibleCollisions = showAllInsights ? collisions : collisions.slice(0, 2);
  const safeBriefing = !filteringProjects && (!maskPrivate || !allSessions.some((session) => isPrivateSession(session, true)));

  return (
    <div className="min-w-0 space-y-5">
      {snapshot.mode === "live" && setupProfile?.curationMode !== "user_confirmed" && !setupCalloutDismissed && (
        <section aria-label="Setup" className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-lg border border-amber-400/20 bg-[#0e0e11] px-3 py-1">
          <p className="min-w-0 flex-1 basis-64 py-1 text-xs leading-relaxed text-zinc-300">Pass 1 local harvest ready: review your discovered projects and rule-file guardrails</p>
          <div className="flex items-center gap-1.5">
            <button type="button" aria-haspopup="dialog" onClick={() => onOpenSetup()} className={`${ACTION} text-amber-300`}>Curate Setup</button>
            <button type="button" aria-label="Dismiss setup callout" onClick={onDismissSetupCallout} className="inline-flex size-11 items-center justify-center rounded-md text-zinc-400 hover:bg-white/[0.06] hover:text-white">
              <X aria-hidden="true" className="size-4" />
            </button>
          </div>
        </section>
      )}
      <section aria-label="Fleet telemetry" className="grid min-w-0 grid-cols-2 gap-px overflow-hidden rounded-lg border border-white/[0.08] bg-white/[0.08] lg:grid-cols-4">
        <Telemetry label="Active Workstreams" value={`${liveRoots.length} roots · ${activeChildren} subagents`} detail={hostCounts} />
        <button type="button" aria-pressed={attentionOnly} aria-controls="overview-attention" onClick={() => setAttentionOnly((current) => !current)} className="group min-h-11 min-w-0 bg-[#0e0e11] text-left focus-visible:z-10">
          <Telemetry label="Needs Attention" value={`${counts.needsHuman} human · ${counts.activeSpiral} spiral`} detail={`${counts.policyViolationActive} policy · ${counts.recapWatchActive} watch`} accent={hasLiveInsights} />
        </button>
        <Telemetry label="Shipped & Touched (24h)" value={`${artifacts.prs} PRs · ${artifacts.commits} commits`} detail={`${artifacts.urls} URLs · ${artifacts.notion} Notion`} />
        <Telemetry label="Policy & Privacy" value={quietPolicy} detail={`${totalScrubbed} scrubbed`} />
      </section>

      <section aria-label="Live Insights & Changes" className="space-y-2.5">
        {!hasLiveInsights ? (
          <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-2 rounded-lg border border-emerald-400/20 bg-emerald-400/[0.06] px-3">
            <p className="py-2 font-mono text-[11px] text-emerald-300">No live alerts or work collisions</p>
            {recentMilestones.length > 0 && <button type="button" aria-expanded={showMilestones} onClick={() => setShowMilestones((current) => !current)} className="min-h-11 text-xs text-emerald-200 hover:text-white">{showMilestones ? "Hide milestones" : "Recent milestones"}</button>}
          </div>
        ) : (
          <div className="flex min-h-11 flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold tracking-tight">Live Insights &amp; Changes</h2>
            {(alerts.length > 4 || collisions.length > 2) && <button type="button" aria-expanded={showAllInsights} onClick={() => setShowAllInsights((current) => !current)} className={ACTION}>{showAllInsights ? "Show fewer" : "Show all insights"}</button>}
          </div>
        )}
        {(hasLiveInsights || showMilestones) && (
          <div className="grid min-w-0 gap-2.5 md:grid-cols-2 xl:grid-cols-3">
            {visibleAlerts.map((session) => (
              <InsightCard key={session.sessionId} session={session} insights={signals.get(session.sessionId) ?? []} masked={isPrivateSession(session, maskPrivate)} onSelectSession={onSelectSession} />
            ))}
            {visibleCollisions.map((thread) => {
              const hidden = maskPrivate && thread.sessionIds.some((id) => {
                const session = sessionMap.get(id);
                return !session || isPrivateSession(session, true);
              });
              const rootId = thread.activeRootIds.find((id) => sessionMap.has(id));
              return (
                <article key={thread.threadId} className={`${SURFACE} space-y-2 border-l-2 border-l-red-400 p-3.5`}>
                  <h3 className="text-xs font-semibold text-red-300">Work Collision</h3>
                  <p className="truncate text-[13px] font-medium">{hidden ? "Private work thread" : thread.label}</p>
                  <p className="line-clamp-2 break-words text-xs text-zinc-400">{!hidden && thread.collisionNote ? thread.collisionNote : `${thread.activeRootIds.length} overlapping active roots`}</p>
                  {rootId && <button type="button" onClick={() => onSelectSession(rootId)} className={ACTION}>Inspect</button>}
                </article>
              );
            })}
            {recentMilestones.map((session) => {
              const masked = isPrivateSession(session, maskPrivate);
              return (
                <article key={`milestone-${session.sessionId}`} className={`${SURFACE} space-y-2 border-l-2 border-l-emerald-400 p-3.5`}>
                  <h3 className="text-xs font-semibold text-emerald-300">Recent milestone</h3>
                  <p className="truncate text-[13px] font-medium">{displaySessionTitle(session, masked)}</p>
                  <EvidenceChips session={session} masked={masked} onSelectSession={onSelectSession} artifactsOnly />
                  <button type="button" onClick={() => onSelectSession(session.sessionId)} className={ACTION}>Inspect</button>
                </article>
              );
            })}
          </div>
        )}
        {safeBriefing && briefing?.executiveSummary && (
          <p className="line-clamp-2 break-words border-l border-white/[0.12] pl-3 text-xs leading-relaxed text-zinc-400" title={briefing.executiveSummary}>{briefing.executiveSummary}</p>
        )}
      </section>

      <section aria-label="Workstream filters" className={`${SURFACE} space-y-2 p-2.5`}>
        <div className="grid grid-cols-2 items-center gap-2 sm:grid-cols-3 lg:grid-cols-[minmax(9rem,1.5fr)_repeat(5,minmax(0,1fr))]">
          <label className="relative col-span-2 min-w-0 sm:col-span-1">
            <Search aria-hidden="true" className="pointer-events-none absolute left-2.5 top-3.5 h-4 w-4 text-zinc-500" />
            <input type="search" aria-label="Search workstreams" placeholder="Search workstreams" value={query} onChange={(event) => setQuery(event.target.value)} className={`${CONTROL} pl-8`} />
          </label>
          <FilterSelect label="Host" value={selectedHost} onChange={setHost} options={[["all", "All hosts"], ...hosts.map((id): [string, string] => [id, displayHost(id)])]} />
          <FilterSelect label="Scope" value={scope} onChange={setScope} options={[["all", "All scopes"], ["company", "Company"], ["personal", "Personal"]]} />
          <FilterSelect label="Runtime" value={runtime} onChange={setRuntime} options={[["all", "All runtimes"], ["claude_code", "Claude"], ["codex", "Codex"], ["antigravity", "AGY"]]} />
          <FilterSelect label="Workspace" value={selectedWorkspace} onChange={setWorkspace} options={[["", "All workspaces"], ...workspaceOptions.map((name): [string, string] => [name, name])]} />
          <FilterSelect label="Sort workstreams" value={sort} onChange={(value) => setSort(value as SortMode)} options={[["attention", "Attention First"], ["recent", "Most Recent Activity"], ["shipped", "Shipped Artifacts"], ["tools", "Most Tools"]]} />
        </div>
        <div className="flex flex-wrap gap-2">
          <DisplayToggle label="Summary" choices={[["arc", "Full Arc"], ["latest", "Latest Win"]]} value={summaryMode} onChange={setSummaryMode} />
          <DisplayToggle label="View" choices={[["lanes", "Lanes"], ["table", "Table"]]} value={view} onChange={setView} />
          {hiddenCount > 0 && <button type="button" aria-pressed={showHidden} onClick={() => setShowHidden((current) => !current)} className={ACTION}>{showHidden ? "Hide untracked" : `Show hidden (${hiddenCount})`}</button>}
          {attentionOnly && <button type="button" onClick={() => setAttentionOnly(false)} className={ACTION}>Clear attention filter</button>}
        </div>
      </section>

      {(visibleAttention.length > 0 || attentionOnly) && (
        <section id="overview-attention" ref={attentionSection} aria-label="Attention Now" className="scroll-mt-44 space-y-2 sm:scroll-mt-28">
          <SectionHeading label="Attention Now" count={visibleAttention.length} />
          {!visibleAttention.length && <p className="text-xs text-zinc-400">No attention items match these filters.</p>}
          <div className="grid gap-2 md:grid-cols-2">
            {visibleAttention.map((session) => (
              <InsightCard key={session.sessionId} session={session} insights={signals.get(session.sessionId) ?? []} masked={isPrivateSession(session, maskPrivate)} onSelectSession={onSelectSession} showTranscript />
            ))}
          </div>
        </section>
      )}

      {!attentionOnly && (
        <section aria-label="Active Root Workstreams" className="space-y-2">
          <SectionHeading label="Active Root Workstreams" count={visibleRoots.length} />
          {!visibleRoots.length && <p className="text-xs text-zinc-400">No active root workstreams match these filters.</p>}
          {view === "lanes" ? visibleRoots.map((lane) => {
            const { root } = lane;
            const masked = isPrivateSession(root, maskPrivate);
            return (
              <article key={root.sessionId} className={`${SURFACE} ${selectedSessionId === root.sessionId ? "border-zinc-500" : ""}`}>
                <div className="flex min-w-0 flex-wrap items-start justify-between gap-3 p-3 sm:p-4">
                  <div className="min-w-0 flex-1 basis-64 space-y-2">
                    <RootIdentity session={root} masked={masked} workspace={workspaceLabel(root)} />
                    <p className="line-clamp-2 break-words text-xs leading-relaxed text-zinc-300">{sessionSummary(root, summaryMode, masked)}</p>
                    <EvidenceChips session={root} masked={masked} onSelectSession={onSelectSession} />
                  </div>
                  <div className="flex min-w-0 items-center gap-2.5">
                    <StatusBadge status={root.status} />
                    <button type="button" onClick={() => onSelectSession(root.sessionId)} className={ACTION}>Inspect</button>
                  </div>
                </div>
                <ChildRollup lane={lane} maskPrivate={maskPrivate} mode={summaryMode} onSelectSession={onSelectSession} />
              </article>
            );
          }) : visibleRoots.length > 0 && (
            <div className={SURFACE}>
              <table className="block w-full table-fixed border-collapse text-left sm:table">
                <thead className="sr-only border-b border-white/[0.08] font-mono text-[11px] text-zinc-400 sm:not-sr-only sm:table-header-group">
                  <tr><th scope="col" className="w-[36%] p-3 font-medium">Workstream</th><th scope="col" className="p-3 font-medium">Summary &amp; evidence</th><th scope="col" className="w-24 p-3 font-medium">Receipt</th></tr>
                </thead>
                <tbody className="block divide-y divide-white/[0.08] sm:table-row-group">
                  {visibleRoots.map((lane) => {
                    const { root } = lane;
                    const masked = isPrivateSession(root, maskPrivate);
                    return (
                      <Fragment key={root.sessionId}>
                        <tr className={`grid min-w-0 grid-cols-[minmax(0,1fr)_auto] sm:table-row ${selectedSessionId === root.sessionId ? "bg-white/[0.05]" : ""}`}>
                          <td className="min-w-0 p-3 pb-0 align-top sm:pb-3"><RootIdentity session={root} masked={masked} workspace={workspaceLabel(root)} /></td>
                          <td className="order-3 col-span-2 min-w-0 space-y-2 p-3 align-top">
                            <p className="line-clamp-2 break-words text-xs leading-relaxed text-zinc-300">{sessionSummary(root, summaryMode, masked)}</p>
                            <EvidenceChips session={root} masked={masked} onSelectSession={onSelectSession} />
                          </td>
                          <td className="p-3 pb-0 align-top sm:pb-3"><button type="button" onClick={() => onSelectSession(root.sessionId)} className={ACTION}>Inspect</button></td>
                        </tr>
                        {lane.children.length > 0 && <tr className="block sm:table-row"><td colSpan={3} className="block p-0 sm:table-cell"><ChildRollup lane={lane} maskPrivate={maskPrivate} mode={summaryMode} onSelectSession={onSelectSession} /></td></tr>}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {!attentionOnly && history.length > 0 && (
        <details className={`${SURFACE} group`}>
          <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 px-3 text-sm font-medium [&::-webkit-details-marker]:hidden">
            <ChevronDown aria-hidden="true" className="h-4 w-4 shrink-0 -rotate-90 text-zinc-400 group-open:rotate-0" />
            Idle &amp; Completed (24h) <span className="font-mono text-[11px] tabular-nums text-zinc-400">{history.length}</span>
          </summary>
          <ul className="divide-y divide-white/[0.06] border-t border-white/[0.06]">
            {history.map(({ root }) => {
              const masked = isPrivateSession(root, maskPrivate);
              const duration = Math.max(0, (lastActivity(root) - Date.parse(root.startedAt)) / 1000);
              return (
                <li key={root.sessionId} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1">
                  <button type="button" onClick={() => onSelectSession(root.sessionId)} className="flex min-h-11 min-w-0 flex-1 basis-48 items-center gap-2 text-left text-xs font-medium hover:text-white">
                    <RuntimeBadge runtime={root.runtime} compact />
                    <span className="truncate">{displaySessionTitle(root, masked)}</span>
                  </button>
                  <span className="font-mono text-[11px] tabular-nums text-zinc-400">{Number.isFinite(duration) ? `${Math.round(duration / 60)}m · ` : ""}{root.humanTurns + root.aiTurns} turns · {root.toolCalls} tools</span>
                  <EvidenceChips session={root} masked={masked} onSelectSession={onSelectSession} artifactsOnly />
                </li>
              );
            })}
          </ul>
        </details>
      )}
    </div>
  );
}

function InsightCard({ session, insights, masked, onSelectSession, showTranscript = false }: {
  session: LiveSessionSummary;
  insights: Insight[];
  masked: boolean;
  onSelectSession: SelectSession;
  showTranscript?: boolean;
}) {
  const primaryTab = insights.some((insight) => insight.tab === "transcript") && !showTranscript ? "transcript" : "summary";
  const critical = insights.some((insight) => insight.critical);
  return (
    <article className={`${SURFACE} min-w-0 space-y-2 border-l-2 p-3.5 ${critical ? "border-l-red-400" : "border-l-amber-400"}`}>
      <div className="flex min-w-0 items-center justify-between gap-2">
        <h3 className="truncate text-[13px] font-semibold">{displaySessionTitle(session, masked)}</h3>
        <span className="shrink-0 font-mono text-[11px] tabular-nums text-zinc-400">{formatIdle(session.idleSec)}</span>
      </div>
      <ul className="space-y-1.5">
        {insights.map((insight, index) => (
          <li key={`${insight.label}-${index}`} className="min-w-0 break-words text-xs leading-relaxed">
            <span className={`font-medium ${insight.critical ? "text-red-300" : "text-amber-300"}`}>{insight.label}</span>
            {insight.detail && <span className="ml-1.5 text-zinc-400">{insight.detail}</span>}
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={() => onSelectSession(session.sessionId, primaryTab)} className={ACTION}>{primaryTab === "transcript" ? "Open transcript" : "Inspect"}</button>
        {(showTranscript || (primaryTab === "transcript" && insights.some((insight) => insight.tab === "summary"))) && (
          <button type="button" onClick={() => onSelectSession(session.sessionId, showTranscript ? "transcript" : "summary")} className={ACTION}>{showTranscript ? "Transcript" : "Summary & Receipts"}</button>
        )}
      </div>
    </article>
  );
}

function SectionHeading({ label, count }: { label: string; count: number }) {
  return <h2 className="flex items-baseline gap-2 text-sm font-semibold tracking-tight">{label}<span className="font-mono text-[11px] tabular-nums text-zinc-400">{count}</span></h2>;
}

function Telemetry({ label, value, detail, accent = false }: { label: string; value: string; detail: string; accent?: boolean }) {
  return (
    <div className="min-w-0 space-y-1 bg-[#0e0e11] p-3 group-hover:bg-[#18181c] sm:p-4">
      <p className="text-[11px] font-medium text-zinc-400">{label}</p>
      <p className={`font-mono text-xs font-semibold tabular-nums sm:text-sm ${accent ? "text-amber-300" : "text-zinc-100"}`}>{value}</p>
      {detail && <p className="break-words font-mono text-[11px] tabular-nums text-zinc-400">{detail}</p>}
    </div>
  );
}

function FilterSelect({ label, value, onChange, options }: { label: string; value: string; onChange: (value: string) => void; options: [string, string][] }) {
  return (
    <select aria-label={label} value={value} onChange={(event) => onChange(event.target.value)} className={CONTROL}>
      {options.map(([option, text]) => <option key={option} value={option}>{text}</option>)}
    </select>
  );
}

function DisplayToggle<Value extends string>({ label, choices, value, onChange }: { label: string; choices: [Value, string][]; value: Value; onChange: (value: Value) => void }) {
  return (
    <div aria-label={label} role="group" className="flex min-w-0 items-center rounded-md border border-white/[0.08] bg-[#08080a] p-0.5">
      {choices.map(([choice, text]) => (
        <button key={choice} type="button" aria-pressed={choice === value} onClick={() => onChange(choice)} className={`min-h-11 min-w-11 rounded px-2.5 font-mono text-[11px] ${choice === value ? "bg-white/[0.09] text-zinc-100" : "text-zinc-400 hover:text-zinc-200"}`}>{text}</button>
      ))}
    </div>
  );
}
