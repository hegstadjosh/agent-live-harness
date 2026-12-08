"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  FileCode2,
  GitBranch,
  Lock,
  Search,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import type {
  AgentNameSource,
  HarnessSettings,
  LiveSessionSummary,
  PolicyRuleCheck,
  SessionEvidenceRefs,
  SessionInteractionMode,
  SessionDetailPayload,
  SessionTranscriptTurn,
} from "@/lib/engine/types";
import {
  AGENCY_LABEL,
  DOMAIN_LABEL,
  formatIdle,
  formatPct,
  HEAD_META,
  SPAN_KIND_LABEL,
} from "@/components/ui/tokens";
import { RuntimeBadge, StatusBadge } from "@/components/ui/OpticalPrimitives";

export type InspectorTab = "summary" | "transcript" | "timeline";
type TranscriptFilter = "all" | "human" | "errors" | "tools";

export interface ReceiptDrawerProps {
  session: LiveSessionSummary | null;
  settings: HarnessSettings;
  onClose: () => void;
  onSelectSession: (sessionId: string, tab?: InspectorTab) => void;
  allSessions: LiveSessionSummary[];
  maskPrivate?: boolean;
  initialTab?: InspectorTab;
}

function isLocalNetworkHost(host: string): boolean {
  const h = (host || "").trim().toLowerCase();
  return (
    h === "localhost" ||
    h === "127.0.0.1" ||
    h === "::1" ||
    h === "[::1]" ||
    h.endsWith(".local") ||
    /^192\.168\.\d+\.\d+$/.test(h) ||
    /^10\.\d+\.\d+\.\d+$/.test(h)
  );
}

const INTERACTION_MODE_LABEL: Record<SessionInteractionMode, string> = {
  human_steered: "Human steered",
  mixed_orchestrator: "Mixed orchestrator",
  autonomous_worker: "Autonomous worker",
};

const FULFILLMENT_META: Record<NonNullable<SessionEvidenceRefs["fulfillmentSignal"]>, { label: string; tone: string }> = {
  shipped_milestones: { label: "Shipped Milestones", tone: "border-emerald-500/25 bg-emerald-500/10 text-emerald-300" },
  in_flight_active: { label: "In Flight", tone: "border-white/[0.1] bg-[#141418] text-zinc-300" },
  blocked_or_unaddressed: { label: "Blocked", tone: "border-amber-500/25 bg-amber-500/10 text-amber-300" },
};

const POLICY_CHECK_META: Record<PolicyRuleCheck["status"], { label: string; tone: string }> = {
  pass: { label: "Pass", tone: "border-emerald-500/25 bg-emerald-500/10 text-emerald-300" },
  violation: { label: "Violation", tone: "border-red-500/25 bg-red-500/10 text-red-300" },
  observed: { label: "Observed", tone: "border-amber-500/25 bg-amber-500/10 text-amber-300" },
};

const CHIP_CLASS = "inline-flex min-w-0 max-w-full items-center gap-1 rounded-[5px] border border-white/[0.08] bg-[#141418] px-1.5 py-0.5 font-mono text-[10px] text-zinc-300 tabular-nums";
const SECTION_HEADING = "text-[12px] font-semibold text-zinc-300";

export function FulfillmentBadge({
  signal,
  compact = false,
}: {
  signal: SessionEvidenceRefs["fulfillmentSignal"];
  compact?: boolean;
}) {
  if (!signal) return null;
  const { label, tone } = FULFILLMENT_META[signal];
  return (
    <span className={`inline-flex shrink-0 items-center gap-1.5 rounded-[5px] border px-1.5 py-0.5 font-mono text-[10px] font-medium ${tone}`}>
      {signal === "shipped_milestones" && (
        <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
      )}
      {compact && signal === "shipped_milestones" ? "Shipped" : label}
    </span>
  );
}

function EvidenceChip({ label, value, href }: { label: string; value: string; href?: string }) {
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle");
  const actionClass = `${CHIP_CLASS} pointer-events-auto hover:border-white/[0.24] hover:text-white focus-visible:outline-2 focus-visible:outline-zinc-200`;

  if (href) {
    return (
      <a href={href} target="_blank" rel="noopener noreferrer" title={value} aria-label={value} className={actionClass}>
        <span className="truncate">{label}</span>
        <ArrowUpRight aria-hidden="true" className="h-2.5 w-2.5 shrink-0 text-zinc-400" />
      </a>
    );
  }

  return (
    <button
      type="button"
      aria-label={`Copy ${value}`}
      title={`Copy ${value}`}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setCopyStatus("copied");
        } catch {
          setCopyStatus("failed");
        }
      }}
      onBlur={() => setCopyStatus("idle")}
      className={`${actionClass} cursor-pointer`}
    >
      <span className="truncate" aria-live="polite">
        {copyStatus === "copied" ? "Copied" : copyStatus === "failed" ? "Copy failed" : label}
      </span>
    </button>
  );
}

export function SessionEvidenceChips({
  session,
  compact = false,
  showBranches = false,
}: {
  session: LiveSessionSummary;
  compact?: boolean;
  showBranches?: boolean;
}) {
  const refs = session.evidenceRefs;
  if (!refs) return null;

  const repo = session.repoHint.match(/^(?:https?:\/\/github\.com\/|git@github\.com:)([\w.-]+)\/([\w.-]+)\/?$/i);
  const repoUrl = repo ? `https://github.com/${repo[1]}/${repo[2].replace(/\.git$/i, "")}` : undefined;
  const githubUrls = session.entityCues.filter((cue) =>
    /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:pull|commit)\/[\da-f]+\/?$/i.test(cue),
  );

  const chips = [
    ...refs.prNumbers.slice(0, compact ? 1 : undefined).map((number) => {
      const label = `PR #${number}`;
      const href = githubUrls.find((url) => url.replace(/\/$/, "").endsWith(`/pull/${number}`))
        ?? (repoUrl ? `${repoUrl}/pull/${number}` : undefined);
      return { label, value: label, href };
    }),
    ...(refs.commitShas ?? []).slice(0, compact ? 1 : undefined).map((sha) => {
      const href = /^[\da-f]{7,40}$/i.test(sha)
        ? githubUrls.find((url) => url.replace(/\/$/, "").split("/commit/")[1]?.startsWith(sha))
          ?? (repoUrl ? `${repoUrl}/commit/${sha}` : undefined)
        : undefined;
      return { label: sha.slice(0, compact ? 7 : 12), value: sha, href };
    }),
    ...refs.deployedUrls.filter((url) => /^https?:\/\//i.test(url))
      .slice(0, compact ? 1 : undefined)
      .map((url) => ({
        label: compact ? "Deploy" : url.replace(/^https?:\/\//i, ""),
        value: url,
        href: url,
      })),
    ...refs.notionPageIds.filter((id) => /^[\da-f]{32}$/i.test(id.replace(/-/g, "")))
      .slice(0, compact ? 1 : undefined)
      .map((id) => ({
        label: compact ? "Notion" : `Notion ${id}`,
        value: `Notion page ${id}`,
        href: `https://app.notion.com/p/${id.replace(/-/g, "")}`,
      })),
  ];
  const branches = showBranches ? refs.branches : [];
  if (chips.length === 0 && branches.length === 0) return null;

  return (
    <div aria-label="Evidence receipts" className="flex min-w-0 flex-wrap items-center gap-1">
      {chips.map((chip) => <EvidenceChip key={chip.value} {...chip} />)}
      {branches.map((branch) => (
        <span key={branch} title={branch} className={CHIP_CLASS}>
          <GitBranch className="h-3 w-3 shrink-0 text-zinc-500" />
          <span className="truncate">{branch}</span>
        </span>
      ))}
    </div>
  );
}

const NAME_SOURCE_LABEL: Record<AgentNameSource, string> = {
  tmux: "tmux",
  claude_rename: "renamed",
  codex_name: "renamed",
  agy_summary: "agy title",
  subagent_role: "subagent role",
  claude_ai_title: "auto-titled",
  prompt_distilled: "auto-titled",
  luna_auto: "auto-titled",
};

function formatWorkspace(repoHint?: string | null, cwd?: string | null): string {
  const rawHint = (repoHint ?? "").trim();
  if (
    rawHint &&
    rawHint.toLowerCase() !== "unknown-workspace" &&
    rawHint.toLowerCase() !== "unknown"
  ) {
    if (rawHint === "~") return "~";
    const parts = rawHint.split("/").filter(Boolean);
    return parts[parts.length - 1] ?? rawHint;
  }
  const rawCwd = (cwd ?? "").trim();
  if (!rawCwd || rawCwd === "~") return "~";
  const stripped = rawCwd
    .replace(/^~\/?/, "")
    .replace(/^\/(?:Users|home)\/[^/]+\/?/, "");
  const parts = stripped.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? "~";
}

function formatDisplayTitle(session: LiveSessionSummary): string {
  const t = (session.title ?? "").trim();
  if (!t || t === "[Quarantined session]") {
    if (session.tmuxSession) return `Session (${session.tmuxSession})`;
    return `Session (${session.sessionId.slice(0, 8)})`;
  }
  return t;
}

function formatTurnTime(ts: string): string {
  const ms = Date.parse(ts);
  if (!Number.isFinite(ms)) return ts || "";
  return new Date(ms).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

export function hasNonSmoothFriction(cue?: string | null): boolean {
  const text = cue?.trim();
  if (!text) return false;
  const smooth = /^(?:verified\s+)?smooth(?:\s+execution)?(?:\s+in\s+[^.!?]+)?[.!]?$/i;
  const cleanCompletion = /^(?:completed|finished|ran)(?:\s+(?:all\s+)?(?:checks|tests))?\s+(?:cleanly|on (?:the )?first pass|without (?:errors|issues))(?: with (?:zero|0) errors)?[.!]?$/i;
  const hasQualification = /\b(?:but|except|despite|until)\b/i.test(text);
  return hasQualification || (!smooth.test(text) && !cleanCompletion.test(text));
}

export function ReceiptDrawer({
  session,
  onClose,
  onSelectSession,
  allSessions,
  initialTab = "summary",
  maskPrivate = false,
}: ReceiptDrawerProps) {
  const [isLocalhost, setIsLocalhost] = useState(false);
  const [activeTab, setActiveTab] = useState<InspectorTab>(initialTab);
  const [detail, setDetail] = useState<SessionDetailPayload | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [copiedId, setCopiedId] = useState(false);

  const [transcriptQuery, setTranscriptQuery] = useState("");
  const [transcriptFilter, setTranscriptFilter] = useState<TranscriptFilter>("all");
  const [expandedTurns, setExpandedTurns] = useState<Record<number, boolean>>({});
  const [expandedSystemTurns, setExpandedSystemTurns] = useState<Record<number, boolean>>({});

  const loadedSessionIdRef = useRef<string | null>(null);
  const lastFetchedSigRef = useRef<string | null>(null);
  const transcriptBottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setIsLocalhost(isLocalNetworkHost(window.location.hostname));
  }, []);

  useEffect(() => {
    if (!session) return;
    const handleKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [session, onClose]);

  const selectedSessionId = session?.sessionId;
  useEffect(() => {
    if (selectedSessionId) setActiveTab(initialTab);
  }, [selectedSessionId, initialTab]);

  useEffect(() => {
    if (!session) {
      loadedSessionIdRef.current = null;
      lastFetchedSigRef.current = null;
      setDetail(null);
      setDetailLoading(false);
      setDetailError(null);
      return;
    }

    const targetId = session.sessionId;
    const isNewSession = loadedSessionIdRef.current !== targetId;
    const fetchSig = `${targetId}|${session.lastActivityAt}|${session.humanTurns}|${session.aiTurns}|${session.toolCalls}|${retryNonce}`;

    if (!isNewSession && lastFetchedSigRef.current === fetchSig) {
      return;
    }
    loadedSessionIdRef.current = targetId;
    lastFetchedSigRef.current = fetchSig;

    if (isNewSession) {
      setDetail(null);
      setDetailLoading(true);
      setDetailError(null);
      setCopiedId(false);
      setTranscriptQuery("");
      setTranscriptFilter("all");
      setExpandedTurns({});
      setExpandedSystemTurns({});
    }

    const controller = new AbortController();

    const loadDetail = async () => {
      try {
        const res = await fetch(`/api/v1/session/${encodeURIComponent(targetId)}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!res.ok) {
          if (!controller.signal.aborted) {
            setDetailError(`Failed to load transcript (HTTP ${res.status}).`);
          }
          return;
        }
        const payload = (await res.json()) as SessionDetailPayload;
        if (!controller.signal.aborted && payload?.session?.sessionId === targetId) {
          setDetail(payload);
          setDetailError(null);
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          const msg = err instanceof Error ? err.message : "Network error";
          setDetailError(`Could not fetch session transcript (${msg}).`);
        }
      } finally {
        if (!controller.signal.aborted) {
          setDetailLoading(false);
        }
      }
    };

    void loadDetail();
    return () => {
      controller.abort();
      if (lastFetchedSigRef.current === fetchSig) lastFetchedSigRef.current = null;
    };
  }, [
    session?.sessionId,
    session?.lastActivityAt,
    session?.humanTurns,
    session?.aiTurns,
    session?.toolCalls,
    retryNonce,
  ]);

  const currentDetail = detail?.session.sessionId === selectedSessionId ? detail : null;
  const activeSession = useMemo(() => {
    if (!session || !currentDetail) return session;
    return {
      ...currentDetail.session,
      ...session,
      isQuarantined: session.isQuarantined || currentDetail.session.isQuarantined,
    };
  }, [session, currentDetail]);

  const sessionLookup = useMemo(
    () => new Map(allSessions.map((entry) => [entry.sessionId, entry])),
    [allSessions],
  );

  const childIds = useMemo(() => {
    if (!activeSession) return [];
    const set = new Set<string>(activeSession.childSessionIds ?? []);
    sessionLookup.forEach((s) => {
      if (s.parentSessionId === activeSession.sessionId) {
        set.add(s.sessionId);
      }
    });
    return [...set];
  }, [activeSession, sessionLookup]);

  const childSessions = useMemo(() => {
    return childIds
      .map((cid) => sessionLookup.get(cid))
      .filter((s): s is LiveSessionSummary => Boolean(s))
      .sort(
        (a, b) =>
          (Date.parse(b.lastActivityAt) || 0) - (Date.parse(a.lastActivityAt) || 0),
      );
  }, [childIds, sessionLookup]);

  const siblingSessions = useMemo(() => {
    if (!activeSession?.parentSessionId) return [];
    const parentId = activeSession.parentSessionId;
    const parent = sessionLookup.get(parentId);
    const idSet = new Set<string>(parent?.childSessionIds ?? []);
    sessionLookup.forEach((s) => {
      if (s.parentSessionId === parentId) idSet.add(s.sessionId);
    });
    return [...idSet]
      .map((sid) => sessionLookup.get(sid))
      .filter((s): s is LiveSessionSummary => Boolean(s))
      .sort(
        (a, b) =>
          (Date.parse(b.lastActivityAt) || 0) - (Date.parse(a.lastActivityAt) || 0),
      );
  }, [activeSession, sessionLookup]);

  const siblingIndex = useMemo(() => {
    if (!activeSession || siblingSessions.length < 2) return -1;
    return siblingSessions.findIndex((s) => s.sessionId === activeSession.sessionId);
  }, [activeSession, siblingSessions]);

  const turns: SessionTranscriptTurn[] = useMemo(() => {
    if (!currentDetail) return [];
    return currentDetail.turns.slice().sort((a, b) => b.turnIdx - a.turnIdx);
  }, [currentDetail]);

  const filteredTurns = useMemo(() => {
    const q = transcriptQuery.trim().toLowerCase();
    return turns.filter((turn) => {
      if (transcriptFilter === "human" && turn.role !== "human") return false;
      if (transcriptFilter === "errors" && turn.shellErrorCount <= 0) return false;
      if (
        transcriptFilter === "tools" &&
        turn.toolCallCount <= 0 &&
        turn.toolNames.length === 0
      ) {
        return false;
      }
      if (!q) return true;
      return (
        turn.text.toLowerCase().includes(q) ||
        turn.toolNames.some((t) => t.toLowerCase().includes(q)) ||
        (turn.toolReceipts?.some((r) => r.toLowerCase().includes(q)) ?? false)
      );
    });
  }, [turns, transcriptQuery, transcriptFilter]);

  const windowsList = useMemo(() => {
    if (!activeSession) return [];
    const windows = currentDetail?.windows.length
      ? currentDetail.windows
      : activeSession.recentWindows.map((window) => ({
          ...window,
          workflowFrictionCue: "",
          entityCues: [] as string[],
        }));
    return windows.slice().sort((a, b) => a.windowSeq - b.windowSeq);
  }, [currentDetail, activeSession]);

  if (!activeSession) return null;

  const privacyEnabled = maskPrivate || !isLocalhost;
  const showPrivateContent = !privacyEnabled || !activeSession.isQuarantined;
  const displayTitle = showPrivateContent ? formatDisplayTitle(activeSession) : "Quarantined session";
  const nameSourceLabel = activeSession.nameSource
    ? NAME_SOURCE_LABEL[activeSession.nameSource]
    : null;
  const refs = activeSession.evidenceRefs;
  const policy = activeSession.policyCompliance;
  const host = refs?.host ?? policy?.host;
  const recapHits = activeSession.recapWatchHits ?? [];
  const spiral = activeSession.spiralEscalation?.active ? activeSession.spiralEscalation : null;
  const metricReasons = HEAD_META.flatMap(({ key, label }) => {
    const reason = activeSession.metricReasons?.[key]?.trim();
    return reason ? [{ key, label, reason }] : [];
  });
  const frictionCue = activeSession.workflowFrictionCue?.trim();
  const hasActiveFrictionCue = hasNonSmoothFriction(frictionCue);
  const hasActiveSignals = spiral || metricReasons.length > 0 || hasActiveFrictionCue || activeSession.shellErrors > 0;
  const childAlert = refs?.activeChildAlert;
  const alertedChild = childAlert ? sessionLookup.get(childAlert.childSessionId) : undefined;
  const showChildAlert = !privacyEnabled || alertedChild?.isQuarantined === false;
  const verifiedSpans = activeSession.notableSpans.filter((span) => span.verified);

  const fullArcSummary = currentDetail?.fullArcSummary ||
    activeSession.sessionSummary ||
    activeSession.whatHappenedNow;
  const hasSeparateLatestWindow = Boolean(activeSession.whatHappenedNow) &&
    activeSession.whatHappenedNow.trim() !== fullArcSummary.trim();

  const parentId = activeSession.parentSessionId;
  const parentSession = parentId ? sessionLookup.get(parentId) : undefined;
  const parentTitle = parentSession
    ? privacyEnabled && parentSession.isQuarantined
      ? "Quarantined session"
      : formatDisplayTitle(parentSession)
    : parentId?.slice(0, 14);

  const handleCopySessionId = async () => {
    try {
      await navigator.clipboard.writeText(activeSession.sessionId);
      setCopiedId(true);
      window.setTimeout(() => setCopiedId(false), 1800);
    } catch {
      // Clipboard API unavailable
    }
  };

  const turnCountBadge = currentDetail
    ? turns.length
    : activeSession.humanTurns + activeSession.aiTurns;

  return (
    <div
      className="fixed inset-0 z-[60] flex justify-end bg-black/75 backdrop-blur-[2px]"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={`Agent session inspector for ${displayTitle}`}
    >
      <aside
        className="relative flex h-full w-full max-w-2xl flex-col border-l border-white/[0.1] bg-[#08080a] shadow-[-24px_0_64px_rgba(0,0,0,0.8)] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Inspector Header */}
        <div className="border-b border-white/[0.08] bg-[#0e0e11] px-4 pt-4 sm:px-6 space-y-3 shrink-0">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <RuntimeBadge runtime={activeSession.runtime} />
                <StatusBadge status={activeSession.status} />
                {showPrivateContent && activeSession.tmuxSession && (
                  <span className="font-mono text-[11px] text-zinc-400 truncate max-w-[180px]">
                    tmux:{activeSession.tmuxSession}
                  </span>
                )}
                {activeSession.isQuarantined && (
                  <span className="inline-flex items-center gap-1 font-mono text-[11px] text-amber-400">
                    <Lock className="h-3 w-3 shrink-0" />
                    Sensitive
                  </span>
                )}
              </div>

              <h2 className="line-clamp-2 text-[16px] font-semibold tracking-tight leading-snug text-zinc-50 sm:text-[17px] break-words">
                {displayTitle}
              </h2>

              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 font-mono text-[11px] text-zinc-500">
                {showPrivateContent && (
                  <span className="min-w-0 break-all text-zinc-300">
                    {formatWorkspace(activeSession.repoHint, activeSession.cwd)}
                  </span>
                )}
                {showPrivateContent && activeSession.branch && (
                  <span className="inline-flex items-center gap-1">
                    <GitBranch className="h-3 w-3 text-zinc-600 shrink-0" />
                    <span className="truncate max-w-[150px]">{activeSession.branch}</span>
                  </span>
                )}
                <span className="truncate max-w-[150px]">{activeSession.model}</span>
                <span>{formatIdle(activeSession.idleSec)}</span>
                {showPrivateContent && nameSourceLabel && <span>{nameSourceLabel}</span>}
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => void handleCopySessionId()}
                aria-label="Copy session ID"
                title={`Copy session ID: ${activeSession.sessionId}`}
                className="inline-flex h-9 items-center justify-center gap-1.5 rounded-[7px] border border-white/[0.1] bg-[#141418] px-2.5 font-mono text-[11px] font-medium text-zinc-300 transition-colors hover:border-white/[0.2] hover:text-white cursor-pointer"
              >
                {copiedId ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
                    <span className="text-emerald-400 hidden sm:inline">Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5 text-zinc-400 shrink-0" />
                    <span className="hidden sm:inline">Copy ID</span>
                  </>
                )}
              </button>

              <button
                type="button"
                onClick={onClose}
                aria-label="Close session inspector"
                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[7px] border border-white/[0.1] bg-[#141418] text-zinc-400 transition-colors hover:border-white/[0.2] hover:text-white cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          {/* Hierarchy Controls: Parent + Prev/Next Siblings + Subagents Shortcut */}
          {(parentId || childIds.length > 0) && (
            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              {parentId && (
                <button
                  type="button"
                  onClick={() => onSelectSession(parentId)}
                  className="inline-flex h-8 max-w-full items-center gap-1.5 rounded-[6px] border border-white/[0.1] bg-[#141418] px-2.5 text-[11.5px] font-medium text-zinc-200 transition-colors hover:border-white/[0.2] hover:text-white cursor-pointer"
                >
                  <span className="font-mono text-[10.5px] text-zinc-500 shrink-0">
                    Parent:
                  </span>
                  <span className="truncate max-w-[200px]">{parentTitle}</span>
                </button>
              )}

              {siblingIndex >= 0 && siblingSessions.length > 1 && (
                <div className="inline-flex items-center rounded-[6px] border border-white/[0.1] bg-[#0a0a0d]">
                  <button
                    type="button"
                    aria-label="Previous sibling subagent"
                    onClick={() => {
                      const prevIdx =
                        (siblingIndex - 1 + siblingSessions.length) %
                        siblingSessions.length;
                      onSelectSession(siblingSessions[prevIdx].sessionId);
                    }}
                    className="inline-flex h-8 w-8 items-center justify-center text-zinc-400 hover:bg-[#141418] hover:text-white cursor-pointer"
                  >
                    <ChevronLeft className="h-3.5 w-3.5" />
                  </button>
                  <span className="border-x border-white/[0.08] px-2 font-mono text-[11px] text-zinc-300 tabular-nums">
                    {siblingIndex + 1} / {siblingSessions.length} siblings
                  </span>
                  <button
                    type="button"
                    aria-label="Next sibling subagent"
                    onClick={() => {
                      const nextIdx = (siblingIndex + 1) % siblingSessions.length;
                      onSelectSession(siblingSessions[nextIdx].sessionId);
                    }}
                    className="inline-flex h-8 w-8 items-center justify-center text-zinc-400 hover:bg-[#141418] hover:text-white cursor-pointer"
                  >
                    <ChevronRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}

              {childSessions.length > 0 && (
                <button
                  type="button"
                  onClick={() => setActiveTab("timeline")}
                  className="inline-flex h-8 items-center gap-1.5 rounded-[6px] border border-white/[0.1] bg-[#141418] px-2.5 font-mono text-[11px] font-medium text-zinc-200 transition-colors hover:border-white/[0.2] hover:text-white cursor-pointer"
                >
                  <span>{childSessions.length} subagents -&gt;</span>
                </button>
              )}
            </div>
          )}

          <div
            role="tablist"
            aria-label="Session Inspector Sections"
            className="-mb-px grid grid-cols-3 items-stretch gap-1 pt-1"
          >
            {([
              { id: "summary", label: "Summary & Receipts" },
              { id: "transcript", label: "Transcript" },
              { id: "timeline", label: "Timeline & Subagents" },
            ] as const).map(({ id, label }) => {
              const active = activeTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  aria-label={label}
                  onClick={() => setActiveTab(id)}
                  className={`min-h-10 min-w-0 border-b-2 px-1 py-1.5 text-[11px] font-medium leading-tight transition-colors cursor-pointer sm:px-3 sm:text-[12px] ${
                    active
                      ? "border-zinc-100 text-zinc-50"
                      : "border-transparent text-zinc-500 hover:border-white/[0.15] hover:text-zinc-200"
                  }`}
                >
                  {label}
                  {id === "transcript" && (
                    <span aria-hidden="true" className="ml-1 font-mono text-[10px] text-zinc-500 tabular-nums">
                      {turnCountBadge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {/* Scrollable Inspector Body */}
        <div className="min-w-0 flex-1 overflow-x-hidden overflow-y-auto px-4 py-5 sm:px-6 space-y-6">
          {activeTab === "summary" && (
            <>
              <dl className="grid grid-cols-4 gap-px overflow-hidden rounded-[8px] border border-white/[0.08] bg-white/[0.07] sm:grid-cols-[1fr_1fr_0.8fr_0.9fr_1.4fr]">
                {[
                  { label: "Turns", value: `${activeSession.humanTurns}H / ${activeSession.aiTurns}A` },
                  {
                    label: "Tools / Errors",
                    value: (
                      <>
                        {activeSession.toolCalls} /{" "}
                        <span className={activeSession.shellErrors > 0 ? "text-red-400" : "text-zinc-500"}>
                          {activeSession.shellErrors}
                        </span>
                      </>
                    ),
                  },
                  { label: "Host", value: host === "mac" ? "Mac" : host },
                  {
                    label: "Scope",
                    value: refs ? (refs.scopeHint === "company" ? "Company" : "Personal") : undefined,
                  },
                  {
                    label: "Interaction Mode",
                    value: activeSession.interactionMode && INTERACTION_MODE_LABEL[activeSession.interactionMode],
                  },
                ].map(({ label, value }) => (
                  <div key={label} className="min-w-0 bg-[#0e0e11] px-2 py-2 last:col-span-4 sm:px-2.5 sm:last:col-span-1">
                    <dt className="font-mono text-[10px] text-zinc-500">{label}</dt>
                    <dd className="mt-0.5 font-mono text-[11px] font-medium text-zinc-100 tabular-nums sm:text-[12px]">
                      {value ?? "Unknown"}
                    </dd>
                  </div>
                ))}
              </dl>

              <section className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className={SECTION_HEADING}>Session Narrative</h3>
                  {showPrivateContent && (
                    <span className="font-mono text-[10.5px] text-zinc-500">
                      {detailLoading ? "Syncing arc..." : `${DOMAIN_LABEL[activeSession.dominantDomain]} · ${AGENCY_LABEL[activeSession.dominantAgency]}`}
                    </span>
                  )}
                </div>

                {!showPrivateContent ? (
                  <div className="flex items-center gap-2.5 rounded-[8px] border border-amber-500/25 bg-amber-500/[0.05] p-3 text-xs text-amber-300">
                    <Lock className="h-4 w-4 shrink-0" />
                    Sensitive session content is masked.
                  </div>
                ) : (
                  <>
                    {detailLoading && !fullArcSummary ? (
                      <div className="space-y-2 animate-pulse">
                        <div className="h-3.5 w-5/6 rounded bg-white/[0.08]" />
                        <div className="h-3.5 w-full rounded bg-white/[0.08]" />
                        <div className="h-3.5 w-2/3 rounded bg-white/[0.08]" />
                      </div>
                    ) : (
                      <p className="whitespace-pre-wrap text-[13.5px] leading-relaxed text-zinc-100 [overflow-wrap:anywhere]">
                        {fullArcSummary || "No narrative recorded yet."}
                      </p>
                    )}

                    {hasSeparateLatestWindow && (
                      <div className="space-y-1 border-l-2 border-zinc-700 py-0.5 pl-3.5">
                        <h4 className="font-mono text-[10.5px] font-medium text-zinc-400">Latest Window</h4>
                        <p className="text-[12.5px] leading-relaxed text-zinc-300 [overflow-wrap:anywhere]">
                          {activeSession.whatHappenedNow}
                        </p>
                      </div>
                    )}

                    {(activeSession.entityCues.length > 0 || activeSession.configAndRuleEdits.length > 0) && (
                      <div className="space-y-1.5 pt-1">
                        <h4 className="font-mono text-[10.5px] font-medium text-zinc-400">Entity &amp; Config Cues</h4>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {activeSession.entityCues.map((cue) => (
                            <span key={cue} title={cue} className={CHIP_CLASS}>
                              <FileCode2 className="h-3 w-3 shrink-0 text-zinc-500" />
                              <span className="truncate">{cue}</span>
                            </span>
                          ))}
                          {activeSession.configAndRuleEdits.map((edit) => (
                            <span key={edit} title={edit} className={CHIP_CLASS}>
                              <Terminal className="h-3 w-3 shrink-0 text-zinc-400" />
                              <span className="truncate">{edit}</span>
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                  </>
                )}
              </section>

              {showPrivateContent && refs && (
                <section className="space-y-2.5 border-t border-white/[0.08] pt-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className={SECTION_HEADING}>Shipped &amp; Evidence Receipts</h3>
                    <FulfillmentBadge signal={refs.fulfillmentSignal} />
                  </div>
                  <SessionEvidenceChips session={activeSession} showBranches />
                  {childAlert && (
                    <button
                      type="button"
                      onClick={() => onSelectSession(childAlert.childSessionId, "summary")}
                      className="flex w-full items-start gap-2 rounded-[7px] border border-amber-500/20 bg-amber-500/[0.06] p-2.5 text-left text-[11.5px] text-amber-200 hover:border-amber-500/40 cursor-pointer"
                    >
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                        <span className="block font-medium">Active subagent alert</span>
                        <span>{showChildAlert ? childAlert.handle : "Quarantined subagent"}</span>
                        {showChildAlert && childAlert.frictionCue && (
                          <span className="block text-zinc-300">{childAlert.frictionCue}</span>
                        )}
                      </span>
                      <ChevronRight className="h-3.5 w-3.5 shrink-0" />
                    </button>
                  )}
                </section>
              )}

              {showPrivateContent && policy && (
                <section className="space-y-2.5 border-t border-white/[0.08] pt-4">
                  <h3 className={SECTION_HEADING}>Policy Compliance Checklist</h3>
                  <ul className="grid grid-cols-1 gap-px overflow-hidden rounded-[8px] border border-white/[0.08] bg-white/[0.07] sm:grid-cols-2">
                    {Object.values(policy.checks).map((check) => {
                      const { label, tone } = POLICY_CHECK_META[check.status];
                      return (
                        <li key={check.ruleId} className="min-w-0 space-y-2 bg-[#0e0e11] p-2.5">
                          <div className="flex items-start justify-between gap-2">
                            <span className="text-[11.5px] font-medium leading-snug text-zinc-200">{check.label}</span>
                            <span className={`shrink-0 rounded-[4px] border px-1.5 py-0.5 font-mono text-[10px] tabular-nums ${tone}`}>
                              {label}{check.count > 0 ? ` · ${check.count}` : ""}
                            </span>
                          </div>
                          {check.status !== "pass" && check.examples.map((example, index) => (
                            <blockquote key={index} className="border-l border-white/[0.12] pl-2 font-mono text-[10.5px] leading-relaxed text-zinc-400 whitespace-pre-wrap [overflow-wrap:anywhere]">
                              {example}
                            </blockquote>
                          ))}
                        </li>
                      );
                    })}
                  </ul>
                </section>
              )}

              {showPrivateContent && recapHits.length > 0 && (
                <section className="space-y-2.5 border-t border-white/[0.08] pt-4">
                  <h3 className={SECTION_HEADING}>Matched Chat Recap Watch Hits</h3>
                  <ul className="space-y-2">
                    {recapHits.map((hit) => {
                      const tone = hit.priority === "P0"
                        ? "border-amber-500/25 bg-amber-500/[0.06] text-amber-300"
                        : "border-violet-500/25 bg-violet-500/[0.06] text-violet-300";
                      return (
                        <li key={hit.id} className={`space-y-1.5 rounded-[7px] border p-2.5 ${tone}`}>
                          <div className="flex items-start gap-2">
                            <span className="shrink-0 font-mono text-[10.5px] font-semibold">{hit.priority}</span>
                            <span className="min-w-0 text-[12px] font-semibold text-zinc-100 [overflow-wrap:anywhere]">
                              {hit.title}
                            </span>
                          </div>
                          {hit.patternHint && (
                            <p className="text-[11.5px] leading-relaxed text-zinc-300 [overflow-wrap:anywhere]">{hit.patternHint}</p>
                          )}
                          {hit.matchedCues.length > 0 && (
                            <div className="flex flex-wrap gap-1">
                              {hit.matchedCues.map((cue) => (
                                <span key={cue} className={CHIP_CLASS}>
                                  <span className="truncate">{cue}</span>
                                </span>
                              ))}
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </section>
              )}

              {showPrivateContent && (hasActiveSignals ? (
                <section className="space-y-2.5 border-t border-white/[0.08] pt-4">
                  <h3 className={SECTION_HEADING}>Active Signals</h3>
                  <ul className="divide-y divide-white/[0.08] rounded-[8px] border border-white/[0.08] bg-[#0e0e11]">
                    {spiral && (
                      <li className="space-y-1 px-3 py-2">
                        <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] font-semibold text-amber-300 tabular-nums">
                          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                          <span>{spiral.badgeLabel}</span>
                          <span>{formatPct(spiral.calibratedProbPct)}</span>
                        </div>
                        <p className="text-[12px] leading-relaxed text-zinc-300 [overflow-wrap:anywhere]">
                          {spiral.mechanisticReason}
                        </p>
                      </li>
                    )}
                    {metricReasons.map(({ key, label, reason }) => (
                      <li key={key} className="space-y-0.5 px-3 py-2">
                        <h4 className="font-mono text-[10.5px] font-medium text-amber-300">{label}</h4>
                        <p className="text-[12px] leading-relaxed text-zinc-300 [overflow-wrap:anywhere]">{reason}</p>
                      </li>
                    ))}
                    {hasActiveFrictionCue && (
                      <li className="space-y-0.5 px-3 py-2">
                        <h4 className="font-mono text-[10.5px] font-medium text-amber-300">Workflow Friction</h4>
                        <p className="text-[12px] leading-relaxed text-zinc-300 [overflow-wrap:anywhere]">{frictionCue}</p>
                      </li>
                    )}
                    {activeSession.shellErrors > 0 && (
                      <li className="px-3 py-2 font-mono text-[11px] text-red-300 tabular-nums">
                        {activeSession.shellErrors} shell {activeSession.shellErrors === 1 ? "error" : "errors"} recorded
                      </li>
                    )}
                  </ul>
                </section>
              ) : !childAlert && refs?.fulfillmentSignal !== "blocked_or_unaddressed" && activeSession.status !== "needs_human" ? (
                <div className="flex items-center gap-2 rounded-[7px] border border-white/[0.08] bg-[#0e0e11] px-2.5 py-2 font-mono text-[10.5px] text-zinc-400 tabular-nums">
                  <Check className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                  <span>Clean run: 0 unresolved errors, 0 active blockers</span>
                </div>
              ) : null)}

              <section className="space-y-2.5 border-t border-white/[0.08] pt-4">
                <div className="flex items-center justify-between gap-2">
                  <h3 className={SECTION_HEADING}>Verified Human Spans</h3>
                  <span className="font-mono text-[11px] text-zinc-500 tabular-nums">
                    {showPrivateContent ? `${verifiedSpans.length} spans` : "Masked"}
                  </span>
                </div>

                {showPrivateContent && (verifiedSpans.length === 0 ? (
                  <p className="text-xs text-zinc-500">No verified human spans recorded.</p>
                ) : (
                  <div className="divide-y divide-white/[0.07] rounded-[8px] border border-white/[0.08] bg-[#0e0e11]">
                    {verifiedSpans.map((span) => (
                      <div key={span.spanId} className="space-y-2 p-3.5 [overflow-wrap:anywhere]">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-mono text-[11px] font-medium text-zinc-300 tabular-nums">
                            {SPAN_KIND_LABEL[span.spanKind]} · Turn #{span.turnIdx}
                          </span>
                          <span className="inline-flex items-center gap-1 font-mono text-[10.5px] text-emerald-400">
                            <CheckCircle2 className="h-3 w-3" />
                            Verified
                          </span>
                        </div>
                        <blockquote className="border-l-2 border-zinc-600 pl-3 font-mono text-[12px] leading-relaxed text-zinc-100">
                          {span.verbatimHumanAnchor}
                        </blockquote>
                        <div className="space-y-1 text-[12px] text-zinc-400">
                          <div><span className="text-zinc-500">AI reaction: </span>{span.aiReactionGist}</div>
                          <div><span className="text-zinc-500">Evidence: </span>{span.factualNote}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                ))}
              </section>
            </>
          )}

          {activeTab === "transcript" && (
            <div className="space-y-4">
              {!showPrivateContent ? (
                <div className="flex items-start gap-3 rounded-[8px] border border-amber-500/25 bg-amber-500/[0.05] p-4">
                  <Lock className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                  <div className="space-y-1 text-xs">
                    <div className="font-semibold text-amber-300">
                      {maskPrivate ? "Transcript Masked" : "Transcript Masked Outside Localhost"}
                    </div>
                    <p className="leading-relaxed text-zinc-400">
                      {maskPrivate
                        ? "Sensitive message history is hidden while privacy masking is on."
                        : "View this session on localhost to read the full message history."}
                    </p>
                  </div>
                </div>
              ) : (
                <>
                  {/* Sticky Transcript Controls */}
                  <div className="sticky top-0 z-10 -mx-4 border-b border-white/[0.07] bg-[#0a0a0d]/95 px-4 pb-3 pt-0.5 backdrop-blur-xs sm:-mx-6 sm:px-6 space-y-2.5">
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                      <div className="relative flex-1 min-w-0">
                        <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
                        <input
                          type="search"
                          value={transcriptQuery}
                          onChange={(e) => setTranscriptQuery(e.target.value)}
                          placeholder="Search messages or tools..."
                          aria-label="Search transcript messages"
                          className="h-9 w-full rounded-[7px] border border-white/[0.09] bg-[#060608] pl-9 pr-3 text-xs text-zinc-100 placeholder:text-zinc-600 focus:border-white/[0.24] focus:outline-none"
                        />
                      </div>

                      <button
                        type="button"
                        onClick={() =>
                          transcriptBottomRef.current?.scrollIntoView({
                            behavior: "smooth",
                            block: "end",
                          })
                        }
                        className="inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-[7px] border border-white/[0.1] bg-[#141418] px-3 font-mono text-[11px] font-medium text-zinc-200 transition-colors hover:border-white/[0.2] hover:text-white cursor-pointer"
                      >
                        <ArrowDownToLine className="h-3.5 w-3.5 text-zinc-400 shrink-0" />
                        <span>Jump to Founding (#0)</span>
                      </button>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {(
                        [
                          { id: "all", label: `All (${turns.length})` },
                          {
                            id: "human",
                            label: `Human (${turns.filter((t) => t.role === "human").length})`,
                          },
                          {
                            id: "errors",
                            label: `Errors (${turns.filter((t) => t.shellErrorCount > 0).length})`,
                          },
                          {
                            id: "tools",
                            label: `Tools (${turns.filter((t) => t.toolCallCount > 0 || t.toolNames.length > 0).length})`,
                          },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setTranscriptFilter(opt.id)}
                          className={`inline-flex h-7 items-center rounded-[5px] border px-2.5 font-mono text-[11px] font-medium transition-colors cursor-pointer ${
                            transcriptFilter === opt.id
                              ? "border-white/[0.16] bg-zinc-100 text-zinc-950"
                              : "border-white/[0.07] bg-[#111115] text-zinc-400 hover:text-zinc-200"
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {detailLoading && turns.length === 0 ? (
                    <div className="space-y-3">
                      {[0, 1, 2, 3].map((i) => (
                        <div key={i} className="ah-well p-4 space-y-2 animate-pulse">
                          <div className="h-3 w-28 rounded bg-white/[0.08]" />
                          <div className="h-3.5 w-full rounded bg-white/[0.08]" />
                          <div className="h-3.5 w-4/5 rounded bg-white/[0.08]" />
                        </div>
                      ))}
                    </div>
                  ) : detailError && turns.length === 0 ? (
                    <div className="ah-well p-5 space-y-3 text-xs leading-relaxed text-zinc-300">
                      <div className="flex items-center gap-2 font-medium text-amber-300">
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                        <span>{detailError}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setDetailError(null);
                          setDetailLoading(true);
                          setRetryNonce((n) => n + 1);
                        }}
                        className="inline-flex h-8 items-center rounded-[6px] border border-white/[0.14] bg-[#141418] px-3 font-mono text-[11px] font-medium text-zinc-100 hover:bg-[#1c1c22] cursor-pointer"
                      >
                        Retry Loading Transcript
                      </button>
                    </div>
                  ) : turns.length === 0 ? (
                    <div className="ah-well p-5 text-xs leading-relaxed text-zinc-400">
                      No raw transcript turns are cached for this session yet. Try refreshing
                      the local daemon or open Timeline &amp; Subagents to inspect recorded windows.
                    </div>
                  ) : filteredTurns.length === 0 ? (
                    <div className="ah-well p-5 text-center space-y-3">
                      <div className="text-xs text-zinc-400">
                        No messages match your search or filter.
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setTranscriptQuery("");
                          setTranscriptFilter("all");
                        }}
                        className="inline-flex h-9 items-center rounded-[7px] border border-white/[0.12] bg-[#141418] px-3.5 font-mono text-[11px] font-medium text-zinc-200 cursor-pointer"
                      >
                        Reset Transcript Filters
                      </button>
                    </div>
                  ) : (
                    <div className="divide-y divide-white/[0.06] rounded-[8px] border border-white/[0.08] bg-[#0e0e11]">
                      {filteredTurns.map((turn) => {
                        if (turn.role === "system") {
                          const sysOpen = Boolean(expandedSystemTurns[turn.turnIdx]);
                          return (
                            <div key={turn.turnIdx} className="px-3.5 py-2.5 space-y-2">
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedSystemTurns((prev) => ({
                                    ...prev,
                                    [turn.turnIdx]: !prev[turn.turnIdx],
                                  }))
                                }
                                className="flex min-h-[32px] w-full items-center justify-between gap-2 text-left cursor-pointer"
                              >
                                <div className="flex items-center gap-2 min-w-0">
                                  {sysOpen ? (
                                    <ChevronDown className="h-3.5 w-3.5 text-zinc-500 shrink-0" />
                                  ) : (
                                    <ChevronRight className="h-3.5 w-3.5 text-zinc-500 shrink-0" />
                                  )}
                                  <span className="font-mono text-[11px] text-zinc-400">
                                    System / Delegated Prompt (#{turn.turnIdx})
                                  </span>
                                </div>
                                <span className="font-mono text-[10.5px] text-zinc-600 shrink-0 tabular-nums">
                                  {formatTurnTime(turn.ts)}
                                </span>
                              </button>
                              {sysOpen && (
                                <pre className="whitespace-pre-wrap break-words border-l-2 border-zinc-700 pl-3 font-sans text-xs leading-relaxed text-zinc-400">
                                  {turn.text}
                                </pre>
                              )}
                            </div>
                          );
                        }

                        const isHuman = turn.role === "human";
                        const hasReceipts =
                          !isHuman &&
                          Array.isArray(turn.toolReceipts) &&
                          turn.toolReceipts.length > 0;
                        const textDuplicatesReceipts =
                          hasReceipts &&
                          turn.toolReceipts!.slice(0, 5).join(" · ") === turn.text.trim();
                        const isLongAi =
                          !isHuman && !textDuplicatesReceipts && turn.text.length > 600;
                        const isExpanded = Boolean(expandedTurns[turn.turnIdx]);
                        const visibleText =
                          isLongAi && !isExpanded
                            ? `${turn.text.slice(0, 600).trimEnd()}...`
                            : turn.text;
                        const shownTools = turn.toolNames.slice(0, 4);

                        return (
                          <div
                            key={turn.turnIdx}
                            className={`p-3.5 space-y-2 border-l-2 ${
                              isHuman ? "border-l-zinc-200" : "border-l-zinc-700"
                            }`}
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-2">
                                <span
                                  className={`font-mono text-[11.5px] font-semibold ${
                                    isHuman ? "text-zinc-100" : "text-zinc-400"
                                  }`}
                                >
                                  {isHuman ? "Human" : "Agent"}
                                </span>
                                <span className="font-mono text-[11px] text-zinc-600 tabular-nums">
                                  #{turn.turnIdx}
                                </span>

                                {!isHuman &&
                                  shownTools.map((toolName) => (
                                    <span
                                      key={toolName}
                                      className="inline-flex items-center gap-1 rounded-[4px] border border-white/[0.07] bg-[#141418] px-1.5 py-0.5 font-mono text-[10px] text-zinc-400"
                                    >
                                      <Wrench className="h-2.5 w-2.5 text-zinc-500 shrink-0" />
                                      {toolName}
                                    </span>
                                  ))}

                                {!isHuman && turn.toolCallCount > 0 && (
                                  <span className="font-mono text-[10.5px] text-zinc-500 tabular-nums">
                                    {turn.toolCallCount} tools
                                  </span>
                                )}

                                {turn.shellErrorCount > 0 && (
                                  <span className="font-mono text-[10.5px] font-medium text-red-400 tabular-nums">
                                    {turn.shellErrorCount} err
                                  </span>
                                )}
                              </div>

                              <span className="font-mono text-[10.5px] text-zinc-600 tabular-nums">
                                {formatTurnTime(turn.ts)}
                              </span>
                            </div>

                            {!textDuplicatesReceipts && (
                              <div className="whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-zinc-200">
                                {visibleText || "(tool call turn)"}
                              </div>
                            )}

                            {hasReceipts && (
                              <div className="flex flex-wrap gap-1.5 pt-0.5">
                                {turn.toolReceipts!.slice(0, 6).map((rcpt, rIdx) => {
                                  const isOk = rcpt.startsWith("OK(");
                                  const isErr = rcpt.startsWith("ERR(");
                                  return (
                                    <span
                                      key={`${turn.turnIdx}-rcpt-${rIdx}`}
                                      className={`max-w-full truncate rounded-[4px] border px-2 py-0.5 font-mono text-[10px] ${
                                        isOk
                                          ? "border-emerald-500/25 bg-emerald-500/[0.07] text-emerald-300"
                                          : isErr
                                            ? "border-red-500/30 bg-red-500/[0.08] text-red-300"
                                            : "border-white/[0.07] bg-[#141418] text-zinc-400"
                                      }`}
                                      title={rcpt}
                                    >
                                      {rcpt}
                                    </span>
                                  );
                                })}
                              </div>
                            )}

                            {isLongAi && (
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedTurns((prev) => ({
                                    ...prev,
                                    [turn.turnIdx]: !prev[turn.turnIdx],
                                  }))
                                }
                                className="inline-flex h-8 items-center rounded-[6px] border border-white/[0.09] bg-[#141418] px-2.5 font-mono text-[11px] font-medium text-zinc-300 transition-colors hover:border-white/[0.18] hover:text-white cursor-pointer"
                              >
                                {isExpanded
                                  ? "Collapse message"
                                  : `Show full message (${turn.text.length} chars)`}
                              </button>
                            )}
                          </div>
                        );
                      })}
                      <div ref={transcriptBottomRef} />
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {activeTab === "timeline" && (
            <>
              {childSessions.length > 0 && (
                <section className="space-y-2.5">
                  <h3 className={SECTION_HEADING}>Spawned Subagents ({childSessions.length})</h3>
                  <ul className="divide-y divide-white/[0.08] rounded-[8px] border border-white/[0.08] bg-[#0e0e11]">
                    {childSessions.map((child) => {
                      const masked = privacyEnabled && child.isQuarantined;
                      const title = masked ? "Quarantined subagent" : formatDisplayTitle(child);
                      return (
                        <li key={child.sessionId} className="flex flex-wrap items-start gap-2 p-3">
                          <button
                            type="button"
                            aria-label={`Open summary for ${title}`}
                            onClick={() => onSelectSession(child.sessionId, "summary")}
                            className="min-w-0 flex-1 space-y-1.5 rounded-[4px] text-left hover:text-white focus-visible:outline-2 focus-visible:outline-zinc-200 cursor-pointer"
                          >
                            <span className="block text-[13px] font-semibold text-zinc-100 [overflow-wrap:anywhere]">{title}</span>
                            <span className="flex flex-wrap items-center gap-1.5">
                              <RuntimeBadge runtime={child.runtime} compact />
                              <StatusBadge status={child.status} />
                              <span className="font-mono text-[10.5px] text-zinc-400 tabular-nums">
                                {child.toolCalls} tools / <span className={child.shellErrors > 0 ? "text-red-400" : ""}>{child.shellErrors} err</span>
                              </span>
                              {!masked && <FulfillmentBadge signal={child.evidenceRefs?.fulfillmentSignal} compact />}
                            </span>
                            <span className="line-clamp-1 text-[12px] text-zinc-400 [overflow-wrap:anywhere]">
                              {masked ? "Summary masked." : child.sessionSummary || child.whatHappenedNow || "No summary recorded."}
                            </span>
                          </button>
                          <button
                            type="button"
                            aria-label={`Open transcript for ${title}`}
                            onClick={() => onSelectSession(child.sessionId, "transcript")}
                            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-[5px] border border-white/[0.08] bg-[#141418] px-2 font-mono text-[10px] text-zinc-300 hover:border-white/[0.24] hover:text-white cursor-pointer"
                          >
                            Transcript <ArrowUpRight className="h-3 w-3" />
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              )}

              <section className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className={SECTION_HEADING}>Window Chapter Log</h3>
                  {showPrivateContent && (
                    <span className="font-mono text-[10.5px] text-zinc-500 tabular-nums">
                      {detailLoading ? "Syncing..." : `${windowsList.length} windows`}
                    </span>
                  )}
                </div>

                {!showPrivateContent ? (
                  <div className="ah-well p-4 text-xs text-zinc-400">Window history is masked.</div>
                ) : windowsList.length === 0 ? (
                  <div className="ah-well p-4 text-xs text-zinc-400">No window history recorded yet.</div>
                ) : (
                  <ol className="divide-y divide-white/[0.08] rounded-[8px] border border-white/[0.08] bg-[#0e0e11]">
                    {windowsList.map((win) => (
                      <li key={win.windowSeq} className="space-y-2 p-3">
                        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 font-mono text-[11px] tabular-nums">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-semibold text-zinc-200">Window #{win.windowSeq}</span>
                            <time dateTime={win.observedAt} title={win.observedAt} className="text-zinc-500">
                              {Number.isFinite(Date.parse(win.observedAt))
                                ? new Date(win.observedAt).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })
                                : win.observedAt}
                            </time>
                          </div>
                          <span className="text-zinc-400">
                            {win.toolCallCount} tools / <span className={win.shellErrorCount > 0 ? "text-red-400" : ""}>{win.shellErrorCount} err</span>
                          </span>
                        </div>
                        <p className="text-[12.5px] leading-relaxed text-zinc-200 [overflow-wrap:anywhere]">{win.whatHappened}</p>
                        {win.entityCues.length > 0 && (
                          <div className="flex flex-wrap gap-1.5">
                            {win.entityCues.map((cue) => (
                              <span key={cue} title={cue} className={CHIP_CLASS}>
                                <span className="truncate">{cue}</span>
                              </span>
                            ))}
                          </div>
                        )}
                        {hasNonSmoothFriction(win.workflowFrictionCue) && (
                          <div className="flex items-start gap-2 border-l-2 border-amber-500/70 py-0.5 pl-2.5 text-[11.5px] text-amber-300/90">
                            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                            <span className="min-w-0 [overflow-wrap:anywhere]">{win.workflowFrictionCue}</span>
                          </div>
                        )}
                      </li>
                    ))}
                  </ol>
                )}
              </section>
            </>
          )}
        </div>
      </aside>
    </div>
  );
}
