"use client";

import React, { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { RefreshCw, Settings2, Shield } from "lucide-react";
import { HarnessMark } from "@/components/chrome/SiteChrome";
import { formatRelativeIso, getRedactionTotal } from "@/components/ui/tokens";
import type { LiveHarnessSnapshot } from "@/lib/engine/types";
import { GuardsAndInsightsView } from "./GuardsAndInsightsView";
import { discoveredHosts, displayHost, getAttentionCounts, isPrivateSession, OverviewView } from "./OverviewView";
import { ReceiptDrawer, type InspectorTab } from "./ReceiptDrawer";
import { SetupWizardModal } from "./SetupWizardModal";
import { SwarmMapView } from "./SwarmMapView";
import { useLiveSnapshot } from "./useLiveSnapshot";

type CockpitMode = "overview" | "swarms" | "guards";
export type CockpitViewId = CockpitMode | "triage" | "swarm" | "steering" | "runtimes" | "wallboard";

export interface CockpitWorkspaceProps {
  initialView?: CockpitViewId;
  initialSessionId?: string | null;
}

const VIEW_TABS: Array<{ id: CockpitMode; label: string; shortLabel: string }> = [
  { id: "overview", label: "Overview", shortLabel: "Overview" },
  { id: "swarms", label: "Swarms", shortLabel: "Swarms" },
  { id: "guards", label: "Guards & Insights", shortLabel: "Guards" },
];

const MASK_KEY = "harness.screen-share-mask";

function resolveMode(view: CockpitViewId): CockpitMode {
  switch (view) {
    case "swarm":
    case "swarms":
      return "swarms";
    case "steering":
    case "runtimes":
    case "guards":
      return "guards";
    default:
      return "overview";
  }
}

function maskSwarmSnapshot(snapshot: LiveHarnessSnapshot): LiveHarnessSnapshot {
  const privateIds = new Set(snapshot.sessions.filter((session) => isPrivateSession(session, true)).map((session) => session.sessionId));
  if (!privateIds.size) return snapshot;
  return {
    ...snapshot,
    sessions: snapshot.sessions.map((session) => {
      if (!privateIds.has(session.sessionId)) return session;
      return {
        ...session,
        isQuarantined: true,
        title: "Private session",
        repoHint: "Private workspace",
        cwd: "",
        branch: "",
        tmuxSession: null,
        threadLabel: null,
        sessionSummary: "Details masked for screen sharing.",
        whatHappenedNow: "",
        workflowFrictionCue: "",
        entityCues: [],
        evidenceRefs: undefined,
        notableSpans: [],
        recentWindows: [],
        recapWatchHits: [],
        spiralEscalation: null,
      };
    }),
    threads: snapshot.threads.map((thread) => thread.sessionIds.some((id) => privateIds.has(id))
      ? { ...thread, label: "Private work thread", summary: "Details masked for screen sharing.", collisionNote: "Work overlap observed." }
      : thread),
    edges: snapshot.edges.map((edge) => privateIds.has(edge.parentSessionId) || privateIds.has(edge.childSessionId)
      ? { ...edge, label: undefined }
      : edge),
  };
}

export function CockpitWorkspace({
  initialView = "overview",
  initialSessionId = null,
}: CockpitWorkspaceProps) {
  const {
    snapshot,
    isLoading,
    usingFallback,
    briefingRunning,
    briefingMessage,
    refreshBriefing: triggerBriefing,
    refetchNow,
    saveSetupProfile,
  } = useLiveSnapshot(4000);
  const [activeView, setActiveView] = useState<CockpitMode>(() => resolveMode(initialView));
  const [selectedSessionId, setSelectedSessionId] = useState(initialSessionId);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("summary");
  const [inspectorVisit, setInspectorVisit] = useState(0);
  const [maskOverride, setMaskOverride] = useState<boolean | null>(null);
  const [isLocalhost, setIsLocalhost] = useState(false);
  const [setupStep, setSetupStep] = useState<1 | 3 | null>(null);
  const [setupSaved, setSetupSaved] = useState(false);
  const [setupCalloutDismissed, setSetupCalloutDismissed] = useState(false);

  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("setup") === "1") setSetupStep(1);
  }, []);

  useEffect(() => {
    if (!setupSaved || setupStep !== null) return;
    const timer = window.setTimeout(() => setSetupSaved(false), 4000);
    return () => window.clearTimeout(timer);
  }, [setupSaved, setupStep]);

  useEffect(() => {
    const { hostname, search } = window.location;
    setIsLocalhost(["localhost", "127.0.0.1", "[::1]"].includes(hostname));
    try {
      const stored = window.sessionStorage.getItem(MASK_KEY);
      if (stored === "true" || stored === "false") setMaskOverride(stored === "true");
    } catch {
      // The mask remains usable when session storage is unavailable.
    }
    const params = new URLSearchParams(search);
    const requestedView = params.get("view") ?? params.get("mode");
    const matchingTab = VIEW_TABS.find(({ id }) => id === requestedView);
    setActiveView(matchingTab?.id ?? resolveMode(initialView));
  }, [initialView]);

  const maskPrivate = maskOverride ?? (!isLocalhost && snapshot.settings.quarantineWallboard);
  const displayedSnapshot = useMemo(() => maskPrivate ? maskSwarmSnapshot(snapshot) : snapshot, [maskPrivate, snapshot]);
  const drawerSessions = useMemo(() => maskPrivate ? snapshot.sessions.map((session) =>
    !session.isQuarantined && isPrivateSession(session, true) ? { ...session, isQuarantined: true } : session,
  ) : snapshot.sessions, [maskPrivate, snapshot.sessions]);
  const toggleMask = () => {
    const next = !maskPrivate;
    setMaskOverride(next);
    try {
      window.sessionStorage.setItem(MASK_KEY, String(next));
    } catch {
      // The current view still uses the selected setting.
    }
  };

  const handleSelectSession = (sessionId: string, tab: InspectorTab = "summary") => {
    if (sessionId === selectedSessionId && tab === inspectorTab) setInspectorVisit((visit) => visit + 1);
    setInspectorTab(tab);
    setSelectedSessionId(sessionId);
  };

  const selectedSession = drawerSessions.find((session) => session.sessionId === selectedSessionId) ?? null;
  const attention = useMemo(() => getAttentionCounts(snapshot.sessions), [snapshot.sessions]);
  const tabCounts: Record<CockpitMode, number> = {
    overview: attention.needsHuman + attention.activeSpiral + attention.policyViolationActive + attention.recapWatchActive,
    swarms: snapshot.fleetCounts.collisionThreads,
    guards: Object.values(snapshot.policyCompliance?.rules ?? {}).reduce((total, rule) => total + rule.violationCount, 0),
  };
  const hostCounts = discoveredHosts(snapshot).map((host) =>
    `${snapshot.sessions.filter((session) => session.evidenceRefs?.host === host).length} ${displayHost(host)}`,
  ).join(" · ");
  const totalScrubbed = getRedactionTotal(snapshot.redaction);
  const isLive = snapshot.mode === "live";
  const setupConfirmed = snapshot.setupProfile?.curationMode === "user_confirmed";
  const setupNeeded = isLive && !setupConfirmed;
  const openSetup = (step: 1 | 3 = 1) => {
    setSetupSaved(false);
    setSetupStep(step);
  };

  return (
    <div className="min-h-screen w-full bg-[#08080a] text-zinc-100">
      <header className="sticky top-0 z-30 border-b border-white/[0.08] bg-[#08080a]/95 backdrop-blur-md">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-x-5 gap-y-1 px-4 py-1.5 sm:px-6">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5">
            <Link href="/" className="inline-flex min-h-11 items-center gap-2 font-mono text-[13px] font-semibold tracking-tight hover:text-white">
              <HarnessMark size="sm" />
              Agent Harness
            </Link>
            <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-zinc-300">
              <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${isLive ? "ah-pulse-dot bg-emerald-400 motion-reduce:animate-none" : "bg-zinc-500"}`} />
              {isLive ? "Live" : "Demo"}
            </span>
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] tabular-nums text-zinc-400 max-sm:basis-full">
              <span className="max-w-[12rem] truncate" title={snapshot.hostLabel}>{snapshot.hostLabel}</span>
              {hostCounts && <span className="max-w-full break-words">{hostCounts}</span>}
              <span className="whitespace-nowrap text-zinc-500">Synced {formatRelativeIso(snapshot.generatedAt)}</span>
            </div>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 font-mono text-[11px]">
            <button
              type="button"
              aria-label={`Screen-Share Mask, ${totalScrubbed} scrubbed`}
              aria-pressed={maskPrivate}
              title="Screen-Share Mask"
              onClick={toggleMask}
              className={`inline-flex min-h-11 items-center gap-1.5 rounded-md border bg-[#0e0e11] px-2.5 tabular-nums ${maskPrivate ? "border-amber-400/30 text-amber-300" : "border-white/[0.08] text-zinc-400 hover:text-zinc-100"}`}
            >
              <Shield aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
              {totalScrubbed} scrubbed
              {maskPrivate && <span>· Mask on</span>}
            </button>
            <button
              type="button"
              disabled={briefingRunning}
              onClick={() => void triggerBriefing()}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-md border border-white/[0.08] bg-[#0e0e11] px-2.5 text-zinc-200 hover:bg-white/[0.07] disabled:opacity-60"
            >
              <RefreshCw aria-hidden="true" className={`h-3.5 w-3.5 shrink-0 text-zinc-400 ${briefingRunning ? "motion-safe:animate-spin" : ""}`} />
              {briefingRunning ? "Refreshing..." : "Refresh Insights"}
            </button>
            <button
              type="button"
              aria-haspopup="dialog"
              onClick={() => openSetup()}
              className={`inline-flex min-h-11 min-w-11 items-center gap-1.5 rounded-md border px-2.5 hover:bg-white/[0.07] ${setupNeeded ? "border-amber-400/20 bg-amber-400/[0.06] text-amber-300" : "border-transparent text-zinc-300 hover:text-white"}`}
            >
              {setupConfirmed ? (
                <>
                  <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-emerald-400" />
                  <span className="sr-only">Profile active. </span>
                </>
              ) : <Settings2 aria-hidden="true" className="size-3.5 shrink-0" />}
              {setupNeeded ? "Setup needed" : "Setup"}
            </button>
            <Link href="/docs" className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md text-zinc-400 hover:text-zinc-100">Docs</Link>
          </div>
        </div>
        <nav aria-label="Cockpit modes" className="border-t border-white/[0.06]">
          <div className="mx-auto -mb-px flex max-w-[1440px] gap-1 px-4 sm:px-6">
            {VIEW_TABS.map((tab) => {
              const active = activeView === tab.id;
              const count = tabCounts[tab.id];
              return (
                <button
                  key={tab.id}
                  type="button"
                  aria-current={active ? "page" : undefined}
                  onClick={() => setActiveView(tab.id)}
                  className={`inline-flex min-h-11 min-w-0 items-center gap-1.5 border-b-2 px-2.5 text-xs font-medium sm:px-3 ${active ? "border-zinc-100 text-zinc-50" : "border-transparent text-zinc-400 hover:border-white/[0.15] hover:text-zinc-100"}`}
                >
                  <span className="hidden sm:inline">{tab.label}</span>
                  <span className="sm:hidden">{tab.shortLabel}</span>
                  {(count > 0 || tab.id === "overview") && <span className={`font-mono text-[11px] tabular-nums ${count > 0 ? "text-amber-300" : "text-zinc-500"}`}>{count}</span>}
                </button>
              );
            })}
          </div>
        </nav>
      </header>

      <main className="mx-auto w-full max-w-[1440px] space-y-4 px-4 py-4 sm:px-6 sm:py-5">
        {(briefingMessage || (usingFallback && !isLoading) || (setupSaved && setupStep === null)) && (
          <p role="status" className="rounded-md border border-white/[0.08] bg-[#0e0e11] px-3 py-2 text-xs text-zinc-300">
            {briefingMessage ?? (usingFallback ? "Showing the last available snapshot while the live API reconnects." : "Setup profile activated.")}
          </p>
        )}
        {activeView === "overview" && <OverviewView snapshot={snapshot} maskPrivate={maskPrivate} selectedSessionId={selectedSessionId} onSelectSession={handleSelectSession} onOpenSetup={openSetup} setupCalloutDismissed={setupCalloutDismissed} onDismissSetupCallout={() => setSetupCalloutDismissed(true)} />}
        {activeView === "swarms" && <SwarmMapView snapshot={displayedSnapshot} selectedSessionId={selectedSessionId} onSelectSession={handleSelectSession} />}
        {activeView === "guards" && <GuardsAndInsightsView snapshot={snapshot} maskPrivate={maskPrivate} isLocalhost={isLocalhost} onSelectSession={handleSelectSession} onSnapshotRefresh={refetchNow} onOpenSetup={() => openSetup(3)} />}
      </main>

      <ReceiptDrawer
        key={inspectorVisit}
        session={selectedSession}
        settings={snapshot.settings}
        allSessions={drawerSessions}
        initialTab={inspectorTab}
        maskPrivate={maskPrivate}
        onClose={() => setSelectedSessionId(null)}
        onSelectSession={handleSelectSession}
      />
      {setupStep !== null && (
        <SetupWizardModal
          initialStep={setupStep}
          maskPrivate={maskPrivate}
          onClose={() => setSetupStep(null)}
          onSaved={() => setSetupSaved(true)}
          saveSetupProfile={saveSetupProfile}
        />
      )}
    </div>
  );
}
