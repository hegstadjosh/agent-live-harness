"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ElkNode } from "elkjs/lib/elk-api";
import {
  Activity,
  AlertOctagon,
  ArrowUpRight,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  FileCode2,
  GitBranch,
  Layers,
  LocateFixed,
  Maximize2,
  Minimize2,
  Network,
  RotateCcw,
  Search,
  Terminal,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import type {
  LiveHarnessSnapshot,
  LiveSessionSummary,
  RuntimeSource,
  SessionEdge,
  WorkThreadCluster,
} from "@/lib/engine/types";
import {
  DOMAIN_LABEL,
  formatIdle,
  formatPct,
  HEAD_META,
  RUNTIME_META,
  STATUS_META,
} from "@/components/ui/tokens";
import { RuntimeBadge, StatusBadge } from "@/components/ui/OpticalPrimitives";

import {
  FulfillmentBadge,
  hasNonSmoothFriction,
  SessionEvidenceChips,
  type InspectorTab,
} from "./ReceiptDrawer";

export interface SwarmMapViewProps {
  snapshot: LiveHarnessSnapshot;
  selectedSessionId: string | null;
  onSelectSession: (sessionId: string, tab?: InspectorTab) => void;
}

type ExplorerViewMode = "wave_graph" | "waterfall" | "all_swarms";
type RuntimeFilter = "all" | RuntimeSource;

interface SwarmWave {
  waveIndex: number; // 1-based chronological wave number
  waveId: string;
  startedMs: number;
  endedMs: number;
  wallDurationSec: number;
  isParallel: boolean;
  totalTools: number;
  totalErrors: number;
  liveCount: number;
  sessions: LiveSessionSummary[];
}

interface SwarmTree {
  swarmId: string;
  root: LiveSessionSummary;
  members: LiveSessionSummary[];
  descendants: LiveSessionSummary[];
  waves: SwarmWave[];
  totalAgents: number;
  liveAgents: number;
  totalTools: number;
  totalErrors: number;
  totalHumanTurns: number;
  latestActivityMs: number;
  earliestStartMs: number;
}

interface WaveGraphNode {
  session: LiveSessionSummary;
  x: number;
  y: number;
  width: number;
  height: number;
  isRoot?: boolean;
  waveId?: string;
}

interface WaveBoxRect {
  wave: SwarmWave;
  x: number;
  y: number;
  width: number;
  height: number;
  folded: boolean;
}

interface SvgEdgePath {
  id: string;
  pathD: string;
  kind: "spine" | "branch" | "message" | "collision";
  label?: string;
  labelX?: number;
  labelY?: number;
  fromId?: string;
  toId?: string;
}

interface WaveCanvasLayout {
  width: number;
  height: number;
  rootNode: WaveGraphNode;
  waveBoxes: WaveBoxRect[];
  subNodes: WaveGraphNode[];
  edges: SvgEdgePath[];
}

interface MacroSwarmNode {
  swarm: SwarmTree;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface MacroCanvasLayout {
  width: number;
  height: number;
  nodes: MacroSwarmNode[];
  edges: SvgEdgePath[];
}

const SUB_W = 304;
const SUB_H = 166;
const ROOT_W = 660;
const ROOT_H = 178;
const WAVE_PAD_X = 20;
const WAVE_HEADER_H = 44;
const WAVE_GAP_X = 16;
const WAVE_GAP_Y = 16;
const WAVE_FOLDED_H = 54;
const MACRO_W = 344;
const MACRO_H = 254;

const DEFAULT_WAVE_ZOOM = 0.88;

function NodeSignalBadges({ session, isRoot }: { session: LiveSessionSummary; isRoot?: boolean }) {
  const policy = session.policyCompliance;
  const spiral = session.spiralEscalation;
  const showSpiral = isRoot && !session.parentSessionId && session.interactionMode !== "autonomous_worker" && spiral?.active;
  if (!session.evidenceRefs?.fulfillmentSignal && !policy && !showSpiral) return null;

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1">
      <FulfillmentBadge signal={session.evidenceRefs?.fulfillmentSignal} compact />
      {policy && (
        <span className={`rounded-[5px] border px-1.5 py-0.5 font-mono text-[10px] tabular-nums ${
          policy.overallClean
            ? "border-white/[0.08] bg-[#141418] text-zinc-300"
            : "border-red-500/25 bg-red-500/10 text-red-300"
        }`}>
          {policy.overallClean ? "Clean" : `${policy.violationCount} ${policy.violationCount === 1 ? "violation" : "violations"}`}
        </span>
      )}
      {showSpiral && (
        <span className="rounded-[5px] border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] text-amber-300">
          {spiral.badgeLabel}
        </span>
      )}
    </div>
  );
}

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

function isLiveOrAttention(s: LiveSessionSummary): boolean {
  return (
    s.status === "active" ||
    s.status === "needs_human" ||
    s.status === "drift_alert" ||
    s.status === "loop_alert"
  );
}

function isAlertStatus(s: LiveSessionSummary): boolean {
  return (
    s.status === "needs_human" ||
    s.status === "drift_alert" ||
    s.status === "loop_alert"
  );
}

function isRecentlyLive(s: LiveSessionSummary): boolean {
  return isLiveOrAttention(s) && s.idleSec <= 1800;
}

function parseMs(iso?: string | null): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function formatDurationSec(sec: number): string {
  const clean = Math.max(0, Math.round(sec));
  if (clean < 60) return `${clean}s`;
  const mins = Math.floor(clean / 60);
  const remS = clean % 60;
  if (mins < 60) return remS > 0 && mins < 10 ? `${mins}m ${remS}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remM = mins % 60;
  if (hrs < 24) return remM > 0 ? `${hrs}h ${remM}m` : `${hrs}h`;
  const days = Math.floor(hrs / 24);
  return `${days}d ${hrs % 24}h`;
}

function getSessionDurationSec(s: LiveSessionSummary): number {
  const start = parseMs(s.startedAt);
  const end = parseMs(s.lastActivityAt);
  if (start > 0 && end >= start) {
    return Math.max(1, Math.round((end - start) / 1000));
  }
  return 0;
}

function formatClockTime(ms: number): string {
  if (!ms || !Number.isFinite(ms)) return "";
  try {
    return new Date(ms).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  } catch {
    return "";
  }
}

function formatOffsetLabel(deltaMs: number): string {
  if (!Number.isFinite(deltaMs) || deltaMs < 60_000) return "start";
  return `+${formatDurationSec(deltaMs / 1000)}`;
}

function cleanOutcomeSummary(s: LiveSessionSummary): string {
  const primary = (s.sessionSummary || s.whatHappenedNow || "").trim();
  if (primary) return primary;
  return `${s.toolCalls} tool actions recorded in ${formatWorkspace(s.repoHint, s.cwd)}.`;
}

function roundedOrthogonalPath(
  pts: Array<{ x: number; y: number }>,
  radius = 7,
): string {
  if (pts.length < 2) return "";
  if (pts.length === 2) {
    return `M ${Math.round(pts[0].x)} ${Math.round(pts[0].y)} L ${Math.round(pts[1].x)} ${Math.round(pts[1].y)}`;
  }

  const cmds: string[] = [`M ${Math.round(pts[0].x)} ${Math.round(pts[0].y)}`];
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1];
    const curr = pts[i];
    const next = pts[i + 1];

    const dx1 = curr.x - prev.x;
    const dy1 = curr.y - prev.y;
    const len1 = Math.hypot(dx1, dy1);

    const dx2 = next.x - curr.x;
    const dy2 = next.y - curr.y;
    const len2 = Math.hypot(dx2, dy2);

    if (len1 < 2 || len2 < 2) {
      cmds.push(`L ${Math.round(curr.x)} ${Math.round(curr.y)}`);
      continue;
    }

    const r = Math.min(radius, len1 / 2, len2 / 2);
    const x1 = curr.x - (dx1 / len1) * r;
    const y1 = curr.y - (dy1 / len1) * r;
    const x2 = curr.x + (dx2 / len2) * r;
    const y2 = curr.y + (dy2 / len2) * r;

    cmds.push(`L ${Math.round(x1)} ${Math.round(y1)}`);
    cmds.push(
      `Q ${Math.round(curr.x)} ${Math.round(curr.y)} ${Math.round(x2)} ${Math.round(y2)}`,
    );
  }

  const last = pts[pts.length - 1];
  cmds.push(`L ${Math.round(last.x)} ${Math.round(last.y)}`);
  return cmds.join(" ");
}

function buildWavesForDescendants(
  swarmId: string,
  descendants: LiveSessionSummary[],
): SwarmWave[] {
  if (descendants.length === 0) return [];
  const sorted = descendants.slice().sort((a, b) => {
    const sa = parseMs(a.startedAt) || parseMs(a.lastActivityAt);
    const sb = parseMs(b.startedAt) || parseMs(b.lastActivityAt);
    if (sa !== sb) return sa - sb;
    return formatDisplayTitle(a).localeCompare(formatDisplayTitle(b));
  });

  const WAVE_WINDOW_MS = 4 * 60_000;
  const rawGroups: LiveSessionSummary[][] = [];
  let current: LiveSessionSummary[] = [];
  let waveStartMs = 0;

  for (const s of sorted) {
    const st = parseMs(s.startedAt) || parseMs(s.lastActivityAt);
    if (current.length === 0) {
      current = [s];
      waveStartMs = st;
      continue;
    }
    if (st - waveStartMs <= WAVE_WINDOW_MS) {
      current.push(s);
    } else {
      rawGroups.push(current);
      current = [s];
      waveStartMs = st;
    }
  }
  if (current.length > 0) rawGroups.push(current);

  return rawGroups.map((group, idx) => {
    const startedMs = group.reduce(
      (min, s) => {
        const ms = parseMs(s.startedAt) || parseMs(s.lastActivityAt);
        return ms > 0 && (min === 0 || ms < min) ? ms : min;
      },
      0,
    );
    const endedMs = group.reduce(
      (max, s) => Math.max(max, parseMs(s.lastActivityAt) || parseMs(s.startedAt)),
      0,
    );
    const wallDurationSec =
      startedMs > 0 && endedMs >= startedMs
        ? Math.max(1, Math.round((endedMs - startedMs) / 1000))
        : 0;
    const totalTools = group.reduce((acc, s) => acc + s.toolCalls, 0);
    const totalErrors = group.reduce((acc, s) => acc + s.shellErrors, 0);
    const liveCount = group.filter((s) => isRecentlyLive(s)).length;

    return {
      waveIndex: idx + 1,
      waveId: `${swarmId}::w${idx + 1}`,
      startedMs,
      endedMs,
      wallDurationSec,
      isParallel: group.length >= 2,
      totalTools,
      totalErrors,
      liveCount,
      sessions: group,
    };
  });
}

function buildWaveCanvasLayout(
  swarm: SwarmTree,
  foldedWaveIds: Set<string>,
  newestWavesFirst: boolean,
  crossEdges: SessionEdge[],
): WaveCanvasLayout {
  const orderedWaves = newestWavesFirst
    ? swarm.waves.slice().reverse()
    : swarm.waves.slice();

  const maxColsInAnyWave = orderedWaves.reduce((m, w) => {
    if (foldedWaveIds.has(w.waveId)) return m;
    return Math.max(m, Math.min(3, w.sessions.length));
  }, 1);

  const waveWidth = Math.max(
    ROOT_W,
    maxColsInAnyWave * SUB_W +
      Math.max(0, maxColsInAnyWave - 1) * WAVE_GAP_X +
      WAVE_PAD_X * 2,
  );

  const padX = 40;
  const padY = 32;
  const canvasWidth = waveWidth + padX * 2;
  const centerX = Math.round(canvasWidth / 2);

  const rootNode: WaveGraphNode = {
    session: swarm.root,
    x: Math.round(centerX - ROOT_W / 2),
    y: padY,
    width: ROOT_W,
    height: ROOT_H,
    isRoot: true,
  };

  const waveBoxes: WaveBoxRect[] = [];
  const subNodes: WaveGraphNode[] = [];
  const edges: SvgEdgePath[] = [];
  const nodeRectById = new Map<string, WaveGraphNode>();
  nodeRectById.set(swarm.root.sessionId, rootNode);

  let curY = rootNode.y + rootNode.height + 44;
  let prevAnchorY = rootNode.y + rootNode.height;
  const rootStartMs = parseMs(swarm.root.startedAt);

  for (const wave of orderedWaves) {
    const folded = foldedWaveIds.has(wave.waveId);
    const cols = Math.min(3, Math.max(1, wave.sessions.length));
    const rows = folded ? 0 : Math.ceil(wave.sessions.length / cols);
    const boxH = folded
      ? WAVE_FOLDED_H
      : WAVE_HEADER_H +
        14 +
        rows * SUB_H +
        Math.max(0, rows - 1) * WAVE_GAP_Y +
        18;
    const boxX = Math.round(centerX - waveWidth / 2);
    const boxY = curY;

    waveBoxes.push({
      wave,
      x: boxX,
      y: boxY,
      width: waveWidth,
      height: boxH,
      folded,
    });

    const offsetStr =
      rootStartMs > 0 && wave.startedMs > rootStartMs
        ? formatOffsetLabel(wave.startedMs - rootStartMs)
        : formatClockTime(wave.startedMs);

    edges.push({
      id: `spine-${wave.waveId}`,
      kind: "spine",
      pathD: roundedOrthogonalPath([
        { x: centerX, y: prevAnchorY },
        { x: centerX, y: boxY },
      ]),
      label: offsetStr || `Wave ${wave.waveIndex}`,
      labelX: centerX,
      labelY: Math.round((prevAnchorY + boxY) / 2),
    });

    if (!folded) {
      const innerStartY = boxY + WAVE_HEADER_H + 14;
      const isSoloWave = wave.sessions.length === 1;
      const cardW = isSoloWave
        ? Math.min(waveWidth - WAVE_PAD_X * 2, 560)
        : SUB_W;
      wave.sessions.forEach((sess, i) => {
        const row = Math.floor(i / cols);
        const col = i % cols;
        const rowItems = Math.min(cols, wave.sessions.length - row * cols);
        const rowW = rowItems * cardW + Math.max(0, rowItems - 1) * WAVE_GAP_X;
        const rowStartX = Math.round(centerX - rowW / 2);
        const nx = rowStartX + col * (cardW + WAVE_GAP_X);
        const ny = innerStartY + row * (SUB_H + WAVE_GAP_Y);

        const node: WaveGraphNode = {
          session: sess,
          x: nx,
          y: ny,
          width: cardW,
          height: SUB_H,
          waveId: wave.waveId,
        };
        subNodes.push(node);
        nodeRectById.set(sess.sessionId, node);

        // Subtle branch from wave header bar into top row cards
        if (row === 0) {
          const sx = centerX;
          const sy = boxY + WAVE_HEADER_H;
          const tx = Math.round(nx + cardW / 2);
          const ty = ny;
          const midY = Math.round(sy + (ty - sy) * 0.5);
          edges.push({
            id: `br-${wave.waveId}-${sess.sessionId}`,
            kind: "branch",
            fromId: swarm.root.sessionId,
            toId: sess.sessionId,
            pathD: roundedOrthogonalPath([
              { x: sx, y: sy },
              { x: sx, y: midY },
              { x: tx, y: midY },
              { x: tx, y: ty },
            ]),
          });
        }
      });
    }

    prevAnchorY = boxY + boxH;
    curY = prevAnchorY + 40;
  }

  // Render any message or collision edges between visible nodes inside this swarm
  for (let i = 0; i < crossEdges.length; i++) {
    const e = crossEdges[i];
    if (e.edgeKind === "spawn") continue;
    const src = nodeRectById.get(e.parentSessionId);
    const dst = nodeRectById.get(e.childSessionId);
    if (!src || !dst) continue;
    const sx = src.x + src.width;
    const sy = src.y + src.height / 2;
    const tx = dst.x + dst.width;
    const ty = dst.y + dst.height / 2;
    const laneX = Math.max(sx, tx) + 28 + (i % 3) * 14;
    edges.push({
      id: `cross-${i}-${e.parentSessionId}-${e.childSessionId}`,
      kind: e.edgeKind === "collision" ? "collision" : "message",
      fromId: e.parentSessionId,
      toId: e.childSessionId,
      pathD: roundedOrthogonalPath([
        { x: sx, y: sy },
        { x: laneX, y: sy },
        { x: laneX, y: ty },
        { x: tx, y: ty },
      ]),
      label:
        e.edgeKind === "collision"
          ? `${Math.round(e.similarity ?? 0)}% overlap`
          : "msg",
      labelX: laneX,
      labelY: Math.round((sy + ty) / 2),
    });
  }

  const totalHeight = Math.max(360, prevAnchorY + 44);
  return {
    width: canvasWidth,
    height: totalHeight,
    rootNode,
    waveBoxes,
    subNodes,
    edges,
  };
}

function buildFallbackMacroLayout(
  swarms: SwarmTree[],
  crossEdges: Array<{ fromSwarmId: string; toSwarmId: string; edge: SessionEdge }>,
): MacroCanvasLayout {
  const cols = Math.min(3, Math.max(1, swarms.length));
  const gapX = 28;
  const gapY = 28;
  const pad = 32;
  const nodes: MacroSwarmNode[] = swarms.map((swarm, i) => ({
    swarm,
    x: pad + (i % cols) * (MACRO_W + gapX),
    y: pad + Math.floor(i / cols) * (MACRO_H + gapY),
    width: MACRO_W,
    height: MACRO_H,
  }));
  const map = new Map(nodes.map((n) => [n.swarm.swarmId, n]));
  const edges: SvgEdgePath[] = [];
  crossEdges.forEach((ce, idx) => {
    const src = map.get(ce.fromSwarmId);
    const dst = map.get(ce.toSwarmId);
    if (!src || !dst || src === dst) return;
    const sx = src.x + src.width / 2;
    const sy = src.y + src.height / 2;
    const tx = dst.x + dst.width / 2;
    const ty = dst.y + dst.height / 2;
    const midY = Math.round((sy + ty) / 2);
    edges.push({
      id: `macro-${idx}-${ce.fromSwarmId}-${ce.toSwarmId}`,
      kind: ce.edge.edgeKind === "collision" ? "collision" : "message",
      fromId: ce.fromSwarmId,
      toId: ce.toSwarmId,
      pathD: roundedOrthogonalPath([
        { x: sx, y: sy },
        { x: sx, y: midY },
        { x: tx, y: midY },
        { x: tx, y: ty },
      ]),
      label:
        ce.edge.edgeKind === "collision"
          ? `${Math.round(ce.edge.similarity ?? 0)}% overlap`
          : "msg",
      labelX: Math.round((sx + tx) / 2),
      labelY: midY,
    });
  });

  const width =
    nodes.length > 0
      ? nodes.reduce((m, n) => Math.max(m, n.x + n.width), 0) + pad
      : 720;
  const height =
    nodes.length > 0
      ? nodes.reduce((m, n) => Math.max(m, n.y + n.height), 0) + pad
      : 420;
  return { width, height, nodes, edges };
}

interface CompressedTimeSegment {
  startMs: number;
  endMs: number;
  pctStart: number;
  pctEnd: number;
  gapBeforeSec: number;
}

function buildCompressedTimeline(
  items: Array<{ startMs: number; endMs: number }>,
): {
  segments: CompressedTimeSegment[];
  mapMsToPct: (ms: number) => number;
} {
  const valid = items
    .filter((i) => i.startMs > 0)
    .map((i) => ({
      startMs: i.startMs,
      endMs: Math.max(i.startMs + 30_000, i.endMs || i.startMs + 30_000),
    }))
    .sort((a, b) => a.startMs - b.startMs);

  if (valid.length === 0) {
    return { segments: [], mapMsToPct: () => 0 };
  }

  // Merge overlapping or close (< 25 min) active spans into bursts so dead multi-hour gaps compress
  const GAP_COMPRESS_MS = 25 * 60_000;
  const bursts: Array<{ startMs: number; endMs: number; gapBeforeSec: number }> = [];
  for (const v of valid) {
    if (bursts.length === 0) {
      bursts.push({ startMs: v.startMs, endMs: v.endMs, gapBeforeSec: 0 });
      continue;
    }
    const prev = bursts[bursts.length - 1];
    if (v.startMs - prev.endMs <= GAP_COMPRESS_MS) {
      prev.endMs = Math.max(prev.endMs, v.endMs);
    } else {
      bursts.push({
        startMs: v.startMs,
        endMs: v.endMs,
        gapBeforeSec: Math.round((v.startMs - prev.endMs) / 1000),
      });
    }
  }

  const gapSlots = Math.max(0, bursts.length - 1);
  const gapPctEach = gapSlots > 0 ? Math.min(6, 20 / gapSlots) : 0;
  const usablePct = Math.max(40, 100 - gapSlots * gapPctEach);
  const totalActiveMs = bursts.reduce(
    (sum, b) => sum + Math.max(60_000, b.endMs - b.startMs),
    0,
  );

  let cursor = 0;
  const segments: CompressedTimeSegment[] = bursts.map((b, idx) => {
    if (idx > 0) cursor += gapPctEach;
    const span = Math.max(60_000, b.endMs - b.startMs);
    const widthPct = (span / totalActiveMs) * usablePct;
    const seg: CompressedTimeSegment = {
      startMs: b.startMs,
      endMs: b.endMs,
      pctStart: cursor,
      pctEnd: cursor + widthPct,
      gapBeforeSec: b.gapBeforeSec,
    };
    cursor += widthPct;
    return seg;
  });

  const mapMsToPct = (ms: number): number => {
    if (!segments.length || !ms) return 0;
    if (ms <= segments[0].startMs) return segments[0].pctStart;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (ms >= seg.startMs && ms <= seg.endMs) {
        const span = Math.max(1, seg.endMs - seg.startMs);
        return seg.pctStart + ((ms - seg.startMs) / span) * (seg.pctEnd - seg.pctStart);
      }
      if (i + 1 < segments.length && ms > seg.endMs && ms < segments[i + 1].startMs) {
        const gapSpan = Math.max(1, segments[i + 1].startMs - seg.endMs);
        const frac = (ms - seg.endMs) / gapSpan;
        return seg.pctEnd + frac * (segments[i + 1].pctStart - seg.pctEnd);
      }
    }
    return segments[segments.length - 1].pctEnd;
  };

  return { segments, mapMsToPct };
}

export function SwarmMapView({
  snapshot,
  selectedSessionId,
  onSelectSession,
}: SwarmMapViewProps) {
  const [viewMode, setViewMode] = useState<ExplorerViewMode>("wave_graph");
  const [activeSwarmId, setActiveSwarmId] = useState<string | null>(null);
  const [inspectedNodeId, setInspectedNodeId] = useState<string | null>(
    selectedSessionId,
  );
  const [runtimeFilter, setRuntimeFilter] = useState<RuntimeFilter>("all");
  const [search, setSearch] = useState("");
  const [newestWavesFirst, setNewestWavesFirst] = useState(true);
  const [showStandaloneList, setShowStandaloneList] = useState(false);
  const [focusedThreadId, setFocusedThreadId] = useState<string | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [foldedWaveMap, setFoldedWaveMap] = useState<Record<string, boolean>>({});

  // Canvas pan/zoom physics (exact unrounded system-map-engine.js model)
  const [zoom, setZoom] = useState(DEFAULT_WAVE_ZOOM);
  const [pan, setPan] = useState({ x: 24, y: 24 });
  const viewStateRef = useRef({ zoom: DEFAULT_WAVE_ZOOM, pan: { x: 24, y: 24 } });
  viewStateRef.current = { zoom, pan };
  const userViewportLockedRef = useRef(false);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchRef = useRef<{
    dist: number;
    zoom: number;
    pan: { x: number; y: number };
  } | null>(null);
  const dragRef = useRef<{
    active: boolean;
    moved: boolean;
    onBg: boolean;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  }>({
    active: false,
    moved: false,
    onBg: false,
    startX: 0,
    startY: 0,
    origX: 0,
    origY: 0,
  });

  const zoomAt = useCallback((factor: number, cx: number, cy: number) => {
    const cur = viewStateRef.current;
    const nextZoom = Math.max(0.15, Math.min(3.5, cur.zoom * factor));
    const ratio = nextZoom / cur.zoom;
    const nextPan = {
      x: cx - (cx - cur.pan.x) * ratio,
      y: cy - (cy - cur.pan.y) * ratio,
    };
    userViewportLockedRef.current = true;
    viewStateRef.current = { zoom: nextZoom, pan: nextPan };
    setZoom(nextZoom);
    setPan(nextPan);
  }, []);

  const sessionMap = useMemo(() => {
    const map = new Map<string, LiveSessionSummary>();
    snapshot.sessions.forEach((s) => map.set(s.sessionId, s));
    return map;
  }, [snapshot.sessions]);

  // Build clean SwarmTree partitions & standalone sessions
  const { swarms, standaloneSessions, swarmBySessionId, parentByChild } = useMemo(() => {
    const filteredSessions = snapshot.sessions.filter((s) => {
      if (runtimeFilter !== "all" && s.runtime !== runtimeFilter) return false;
      return true;
    });
    const allowedSet = new Set(filteredSessions.map((s) => s.sessionId));

    const pByC = new Map<string, string>();
    const childrenMap = new Map<string, Set<string>>();
    const addLink = (parentId: string, childId: string) => {
      if (!parentId || !childId || parentId === childId) return;
      if (!allowedSet.has(parentId) || !allowedSet.has(childId)) return;
      const p = sessionMap.get(parentId);
      const c = sessionMap.get(childId);
      if (!p || !c) return;
      if (c.humanTurns >= 2 && !c.parentSessionId) return;
      const pStart = parseMs(p.startedAt);
      const cStart = parseMs(c.startedAt);
      if (pStart > 0 && cStart > 0 && cStart < pStart - 10_000) return;

      if (!pByC.has(childId)) pByC.set(childId, parentId);
      const set = childrenMap.get(parentId) ?? new Set<string>();
      set.add(childId);
      childrenMap.set(parentId, set);
    };

    for (const s of filteredSessions) {
      if (s.parentSessionId) addLink(s.parentSessionId, s.sessionId);
      s.childSessionIds?.forEach((cid) => addLink(s.sessionId, cid));
    }
    for (const e of snapshot.edges) {
      if (e.edgeKind === "spawn") addLink(e.parentSessionId, e.childSessionId);
    }

    // Find true root of every node
    const rootOf = (sid: string): string => {
      let cur = sid;
      const seen = new Set<string>();
      while (pByC.has(cur) && !seen.has(cur)) {
        seen.add(cur);
        cur = pByC.get(cur)!;
      }
      return cur;
    };

    const groupedByRoot = new Map<string, LiveSessionSummary[]>();
    for (const s of filteredSessions) {
      const r = rootOf(s.sessionId);
      const arr = groupedByRoot.get(r) ?? [];
      arr.push(s);
      groupedByRoot.set(r, arr);
    }

    const builtSwarms: SwarmTree[] = [];
    const standalones: LiveSessionSummary[] = [];
    const bySession = new Map<string, SwarmTree>();

    for (const [rootId, members] of groupedByRoot.entries()) {
      const rootSess = sessionMap.get(rootId) ?? members[0];
      if (members.length < 2) {
        standalones.push(rootSess);
        continue;
      }
      const descendants = members.filter((m) => m.sessionId !== rootSess.sessionId);
      const waves = buildWavesForDescendants(rootSess.sessionId, descendants);
      const liveAgents = members.filter((m) => isRecentlyLive(m)).length;
      const totalTools = members.reduce((sum, m) => sum + m.toolCalls, 0);
      const totalErrors = members.reduce((sum, m) => sum + m.shellErrors, 0);
      const totalHumanTurns = members.reduce((sum, m) => sum + m.humanTurns, 0);
      const latestActivityMs = members.reduce(
        (max, m) => Math.max(max, parseMs(m.lastActivityAt)),
        0,
      );
      const earliestStartMs = members.reduce((min, m) => {
        const ms = parseMs(m.startedAt);
        return ms > 0 && (min === 0 || ms < min) ? ms : min;
      }, 0);

      const tree: SwarmTree = {
        swarmId: rootSess.sessionId,
        root: rootSess,
        members,
        descendants,
        waves,
        totalAgents: members.length,
        liveAgents,
        totalTools,
        totalErrors,
        totalHumanTurns,
        latestActivityMs,
        earliestStartMs,
      };
      builtSwarms.push(tree);
      for (const m of members) {
        bySession.set(m.sessionId, tree);
      }
    }

    builtSwarms.sort((a, b) => {
      if (b.liveAgents !== a.liveAgents) return b.liveAgents - a.liveAgents;
      if (b.totalAgents !== a.totalAgents) return b.totalAgents - a.totalAgents;
      return b.latestActivityMs - a.latestActivityMs;
    });

    standalones.sort(
      (a, b) => parseMs(b.lastActivityAt) - parseMs(a.lastActivityAt),
    );

    return {
      swarms: builtSwarms,
      standaloneSessions: standalones,
      swarmBySessionId: bySession,
      parentByChild: pByC,
    };
  }, [snapshot.sessions, snapshot.edges, runtimeFilter, sessionMap]);

  // Auto-select top active swarm on mount or when active swarm vanishes
  const activeSwarm = useMemo(() => {
    if (activeSwarmId) {
      const found = swarms.find((sw) => sw.swarmId === activeSwarmId);
      if (found) return found;
    }
    return swarms[0] ?? null;
  }, [swarms, activeSwarmId]);

  useEffect(() => {
    if (!activeSwarmId && swarms.length > 0) {
      setActiveSwarmId(swarms[0].swarmId);
    }
  }, [activeSwarmId, swarms]);

  // Sync external selectedSessionId into swarm + inspector
  useEffect(() => {
    if (!selectedSessionId) return;
    setInspectedNodeId(selectedSessionId);
    const sw = swarmBySessionId.get(selectedSessionId);
    if (sw) setActiveSwarmId(sw.swarmId);
  }, [selectedSessionId, swarmBySessionId]);

  // Default inspected node to the active swarm's root if nothing selected
  const inspectedSession = useMemo(() => {
    if (inspectedNodeId && sessionMap.has(inspectedNodeId)) {
      return sessionMap.get(inspectedNodeId)!;
    }
    return activeSwarm?.root ?? standaloneSessions[0] ?? null;
  }, [inspectedNodeId, sessionMap, activeSwarm, standaloneSessions]);

  // Determine folded wave state (for large swarms > 12 descendants, keep 2 newest waves expanded initially)
  const effectiveFoldedWaves = useMemo(() => {
    const set = new Set<string>();
    if (!activeSwarm) return set;
    const totalDesc = activeSwarm.descendants.length;
    const totalWaves = activeSwarm.waves.length;
    for (const w of activeSwarm.waves) {
      const explicit = foldedWaveMap[w.waveId];
      if (explicit !== undefined) {
        if (explicit) set.add(w.waveId);
      } else if (totalDesc > 12 && w.waveIndex <= totalWaves - 2 && w.liveCount === 0) {
        set.add(w.waveId);
      }
    }
    return set;
  }, [activeSwarm, foldedWaveMap]);

  const toggleWaveFold = (waveId: string) => {
    const currentlyFolded = effectiveFoldedWaves.has(waveId);
    setFoldedWaveMap((prev) => ({ ...prev, [waveId]: !currentlyFolded }));
  };

  const expandAllWaves = () => {
    if (!activeSwarm) return;
    const next: Record<string, boolean> = { ...foldedWaveMap };
    for (const w of activeSwarm.waves) next[w.waveId] = false;
    setFoldedWaveMap(next);
  };

  const collapseOlderWaves = () => {
    if (!activeSwarm) return;
    const next: Record<string, boolean> = { ...foldedWaveMap };
    const totalWaves = activeSwarm.waves.length;
    for (const w of activeSwarm.waves) {
      next[w.waveId] = w.waveIndex <= totalWaves - 2 && w.liveCount === 0;
    }
    setFoldedWaveMap(next);
  };

  // Search matches across the active swarm or all swarms
  const searchQuery = search.trim().toLowerCase();
  const matchesSearch = useCallback(
    (s: LiveSessionSummary): boolean => {
      if (!searchQuery) return true;
      return (
        formatDisplayTitle(s).toLowerCase().includes(searchQuery) ||
        cleanOutcomeSummary(s).toLowerCase().includes(searchQuery) ||
        formatWorkspace(s.repoHint, s.cwd).toLowerCase().includes(searchQuery) ||
        (s.tmuxSession?.toLowerCase().includes(searchQuery) ?? false) ||
        s.entityCues.some((c) => c.toLowerCase().includes(searchQuery)) ||
        s.sessionId.toLowerCase().includes(searchQuery)
      );
    },
    [searchQuery],
  );

  // Build focused swarm Wave Graph layout
  const waveLayout = useMemo(() => {
    if (!activeSwarm) return null;
    const memberSet = new Set(activeSwarm.members.map((m) => m.sessionId));
    const relevantEdges = snapshot.edges.filter(
      (e) =>
        e.edgeKind !== "spawn" &&
        memberSet.has(e.parentSessionId) &&
        memberSet.has(e.childSessionId),
    );
    return buildWaveCanvasLayout(
      activeSwarm,
      effectiveFoldedWaves,
      newestWavesFirst,
      relevantEdges,
    );
  }, [activeSwarm, effectiveFoldedWaves, newestWavesFirst, snapshot.edges]);

  // Macro All-Swarms ELK layout
  const crossSwarmEdges = useMemo(() => {
    const out: Array<{ fromSwarmId: string; toSwarmId: string; edge: SessionEdge }> = [];
    const seen = new Set<string>();
    for (const e of snapshot.edges) {
      if (e.edgeKind === "spawn") continue;
      const sa = swarmBySessionId.get(e.parentSessionId);
      const sb = swarmBySessionId.get(e.childSessionId);
      if (!sa || !sb || sa.swarmId === sb.swarmId) continue;
      const key = `${sa.swarmId}->${sb.swarmId}:${e.edgeKind}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ fromSwarmId: sa.swarmId, toSwarmId: sb.swarmId, edge: e });
    }
    return out;
  }, [snapshot.edges, swarmBySessionId]);

  const [macroLayout, setMacroLayout] = useState<MacroCanvasLayout>(() =>
    buildFallbackMacroLayout(swarms, crossSwarmEdges),
  );

  const macroSig = useMemo(
    () =>
      swarms.map((s) => `${s.swarmId}:${s.totalAgents}`).join(",") +
      "|" +
      crossSwarmEdges.map((c) => `${c.fromSwarmId}>${c.toSwarmId}`).join(","),
    [swarms, crossSwarmEdges],
  );

  useEffect(() => {
    const fallback = buildFallbackMacroLayout(swarms, crossSwarmEdges);
    setMacroLayout(fallback);
    if (viewMode !== "all_swarms" || swarms.length === 0 || crossSwarmEdges.length === 0) {
      return;
    }
    let cancelled = false;
    const runElkMacro = async () => {
      try {
        const mod = await import("elkjs/lib/elk.bundled.js");
        const elk = new mod.default();
        const graph: ElkNode = {
          id: "macro-root",
          layoutOptions: {
            "elk.algorithm": "layered",
            "elk.direction": "DOWN",
            "elk.edgeRouting": "ORTHOGONAL",
            "elk.spacing.nodeNode": "28",
            "elk.layered.spacing.nodeNodeBetweenLayers": "48",
            "elk.padding": "[top=28,left=28,bottom=28,right=28]",
          },
          children: swarms.map((sw) => ({
            id: sw.swarmId,
            width: MACRO_W,
            height: MACRO_H,
          })),
          edges: crossSwarmEdges.map((ce, idx) => ({
            id: `me-${idx}`,
            sources: [ce.fromSwarmId],
            targets: [ce.toSwarmId],
          })),
        };
        const laid = (await elk.layout(graph)) as ElkNode;
        if (cancelled) return;
        const swarmById = new Map(swarms.map((s) => [s.swarmId, s]));
        const nodes: MacroSwarmNode[] = (laid.children ?? [])
          .map((c) => {
            const sw = swarmById.get(c.id);
            if (!sw) return null;
            return {
              swarm: sw,
              x: c.x ?? 0,
              y: c.y ?? 0,
              width: c.width ?? MACRO_W,
              height: c.height ?? MACRO_H,
            };
          })
          .filter((x): x is MacroSwarmNode => x !== null);
        const edges: SvgEdgePath[] = [];
        (laid.edges ?? []).forEach((e, idx) => {
          const orig = crossSwarmEdges[idx];
          const sec = e.sections?.[0];
          if (!orig || !sec) return;
          const pts = [sec.startPoint, ...(sec.bendPoints ?? []), sec.endPoint];
          const mid = pts[Math.floor(pts.length / 2)];
          edges.push({
            id: e.id,
            kind: orig.edge.edgeKind === "collision" ? "collision" : "message",
            fromId: orig.fromSwarmId,
            toId: orig.toSwarmId,
            pathD: roundedOrthogonalPath(pts, 7),
            label:
              orig.edge.edgeKind === "collision"
                ? `${Math.round(orig.edge.similarity ?? 0)}% overlap`
                : "msg",
            labelX: mid.x,
            labelY: mid.y,
          });
        });
        setMacroLayout({
          width: Math.max(laid.width ?? 720, 720),
          height: Math.max(laid.height ?? 420, 420),
          nodes,
          edges,
        });
      } catch {
        // Keep clean grid fallback
      }
    };
    void runElkMacro();
    return () => {
      cancelled = true;
    };
  }, [macroSig, viewMode, swarms, crossSwarmEdges]);

  const activeCanvasDimensions = useMemo(() => {
    if (viewMode === "all_swarms") {
      return { width: macroLayout.width, height: macroLayout.height };
    }
    if (waveLayout) {
      return { width: waveLayout.width, height: waveLayout.height };
    }
    return { width: 800, height: 480 };
  }, [viewMode, macroLayout.width, macroLayout.height, waveLayout]);

  const fitToViewport = useCallback(
    (w: number, h: number, preferDefaultZoom = false) => {
      const el = viewportRef.current;
      if (!el || w <= 0 || h <= 0) {
        const nextPan = { x: 24, y: 20 };
        viewStateRef.current = { zoom: DEFAULT_WAVE_ZOOM, pan: nextPan };
        setZoom(DEFAULT_WAVE_ZOOM);
        setPan(nextPan);
        return;
      }
      const vw = el.clientWidth;
      const vh = el.clientHeight;
      if (vw <= 0 || vh <= 0) return;

      const isNarrow = vw < 640;
      const widthFit = (vw - (isNarrow ? 24 : 40)) / w;
      const heightFit = (vh - 40) / h;
      const idealScale =
        viewMode === "wave_graph"
          ? isNarrow
            ? Math.min(1.0, Math.max(0.42, widthFit))
            : preferDefaultZoom
              ? DEFAULT_WAVE_ZOOM
              : Math.min(1.0, Math.max(0.42, Math.min(widthFit, heightFit)))
          : Math.min(1.0, Math.max(isNarrow ? 0.4 : 0.58, Math.min(widthFit, heightFit)));
      const scaledW = w * idealScale;
      const nextPan = {
        x: scaledW <= vw || (preferDefaultZoom && viewMode === "wave_graph")
          ? Math.round((vw - scaledW) / 2)
          : isNarrow ? 12 : 20,
        y: 20,
      };
      userViewportLockedRef.current = false;
      viewStateRef.current = { zoom: idealScale, pan: nextPan };
      setZoom(idealScale);
      setPan(nextPan);
    },
    [viewMode],
  );

  // Auto-fit when switching swarm, mode, wave folding, or fullscreen (never clobber user zoom on SSE ticks)
  const fitTrigger = `${viewMode}|${activeSwarm?.swarmId ?? ""}|${isFullscreen}|${effectiveFoldedWaves.size}|${newestWavesFirst}`;
  useEffect(() => {
    if (viewMode === "waterfall") return;
    userViewportLockedRef.current = false;
    const raf = window.requestAnimationFrame(() => {
      fitToViewport(activeCanvasDimensions.width, activeCanvasDimensions.height, true);
    });
    return () => window.cancelAnimationFrame(raf);
  }, [fitTrigger, fitToViewport, activeCanvasDimensions.width, activeCanvasDimensions.height, viewMode]);

  // Native trackpad pinch-to-zoom & two-finger pan
  const hasInteractiveCanvas = viewMode === "wave_graph" || viewMode === "all_swarms";
  useEffect(() => {
    if (!hasInteractiveCanvas) return;
    const el = viewportRef.current;
    if (!el) return;

    let inSafariGesture = false;
    let lastGestureScale = 1;

    const onWheel = (ev: WheelEvent) => {
      ev.preventDefault();
      const rect = el.getBoundingClientRect();
      const cx = ev.clientX - rect.left;
      const cy = ev.clientY - rect.top;
      if (ev.ctrlKey || ev.metaKey) {
        if (inSafariGesture) return;
        const delta = ev.deltaMode === 1 ? ev.deltaY * 16 : ev.deltaY;
        zoomAt(Math.exp(-delta * 0.012), cx, cy);
      } else {
        const cur = viewStateRef.current;
        const nextPan = { x: cur.pan.x - ev.deltaX, y: cur.pan.y - ev.deltaY };
        userViewportLockedRef.current = true;
        viewStateRef.current = { zoom: cur.zoom, pan: nextPan };
        setPan(nextPan);
      }
    };

    const onGestureStart = (ev: Event) => {
      ev.preventDefault();
      inSafariGesture = true;
      const ge = ev as Event & { scale?: number };
      lastGestureScale = ge.scale ?? 1;
    };
    const onGestureChange = (ev: Event) => {
      ev.preventDefault();
      const ge = ev as Event & { scale?: number; clientX?: number; clientY?: number };
      const scale = ge.scale ?? 1;
      if (lastGestureScale > 0 && scale > 0) {
        const rect = el.getBoundingClientRect();
        const cx =
          typeof ge.clientX === "number" ? ge.clientX - rect.left : rect.width / 2;
        const cy =
          typeof ge.clientY === "number" ? ge.clientY - rect.top : rect.height / 2;
        zoomAt(scale / lastGestureScale, cx, cy);
      }
      lastGestureScale = scale;
    };
    const onGestureEnd = (ev: Event) => {
      ev.preventDefault();
      inSafariGesture = false;
      lastGestureScale = 1;
    };

    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("gesturestart", onGestureStart, { passive: false });
    el.addEventListener("gesturechange", onGestureChange, { passive: false });
    el.addEventListener("gestureend", onGestureEnd, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("gesturestart", onGestureStart);
      el.removeEventListener("gesturechange", onGestureChange);
      el.removeEventListener("gestureend", onGestureEnd);
    };
  }, [hasInteractiveCanvas, zoomAt]);

  // Keyboard navigation: Escape clears focus/exits fullscreen; arrows walk swarm members
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      const target = ev.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT")
      ) {
        return;
      }
      if (ev.key === "Escape" && !selectedSessionId) {
        if (focusedThreadId || (inspectedNodeId && inspectedNodeId !== activeSwarm?.root.sessionId)) {
          ev.preventDefault();
          setFocusedThreadId(null);
          setInspectedNodeId(activeSwarm?.root.sessionId ?? null);
          return;
        }
        if (isFullscreen) {
          ev.preventDefault();
          setIsFullscreen(false);
        }
        return;
      }
      if (!activeSwarm || selectedSessionId) return;
      const flat = [activeSwarm.root, ...activeSwarm.descendants];
      const idx = flat.findIndex((s) => s.sessionId === inspectedSession?.sessionId);
      if (idx < 0) return;
      if (ev.key === "ArrowRight" || ev.key === "ArrowDown") {
        ev.preventDefault();
        setInspectedNodeId(flat[(idx + 1) % flat.length].sessionId);
      } else if (ev.key === "ArrowLeft" || ev.key === "ArrowUp") {
        ev.preventDefault();
        setInspectedNodeId(flat[(idx - 1 + flat.length) % flat.length].sessionId);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    isFullscreen,
    selectedSessionId,
    focusedThreadId,
    inspectedNodeId,
    activeSwarm,
    inspectedSession,
  ]);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest("button, a")) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointersRef.current.size === 2) {
      const [a, b] = [...pointersRef.current.values()];
      pinchRef.current = {
        dist: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
        zoom: viewStateRef.current.zoom,
        pan: { ...viewStateRef.current.pan },
      };
      dragRef.current.active = false;
      e.currentTarget.setPointerCapture(e.pointerId);
      return;
    }
    dragRef.current = {
      active: true,
      moved: false,
      onBg: true,
      startX: e.clientX,
      startY: e.clientY,
      origX: viewStateRef.current.pan.x,
      origY: viewStateRef.current.pan.y,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (pointersRef.current.has(e.pointerId)) {
      pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }
    if (pinchRef.current && pointersRef.current.size === 2) {
      const [a, b] = [...pointersRef.current.values()];
      const el = viewportRef.current;
      const rect = el?.getBoundingClientRect();
      const dist = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
      const cx = rect ? (a.x + b.x) / 2 - rect.left : (a.x + b.x) / 2;
      const cy = rect ? (a.y + b.y) / 2 - rect.top : (a.y + b.y) / 2;
      viewStateRef.current = {
        zoom: pinchRef.current.zoom,
        pan: { ...pinchRef.current.pan },
      };
      zoomAt(dist / pinchRef.current.dist, cx, cy);
      return;
    }
    if (!dragRef.current.active) return;
    const dx = e.clientX - dragRef.current.startX;
    const dy = e.clientY - dragRef.current.startY;
    if (!dragRef.current.moved && (Math.abs(dx) > 4 || Math.abs(dy) > 4)) {
      dragRef.current.moved = true;
    }
    if (dragRef.current.moved) {
      const nextPan = { x: dragRef.current.origX + dx, y: dragRef.current.origY + dy };
      userViewportLockedRef.current = true;
      viewStateRef.current = { zoom: viewStateRef.current.zoom, pan: nextPan };
      setPan(nextPan);
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    pointersRef.current.delete(e.pointerId);
    if (pointersRef.current.size < 2) pinchRef.current = null;
    const wasClickOnBg =
      dragRef.current.active && dragRef.current.onBg && !dragRef.current.moved;
    dragRef.current.active = false;
    dragRef.current.onBg = false;
    dragRef.current.moved = false;
    if (wasClickOnBg) {
      setFocusedThreadId(null);
      if (activeSwarm) setInspectedNodeId(activeSwarm.root.sessionId);
    }
  };

  const handleZoomCenter = useCallback(
    (factor: number) => {
      const el = viewportRef.current;
      const cx = el ? el.clientWidth / 2 : 420;
      const cy = el ? el.clientHeight / 2 : 260;
      zoomAt(factor, cx, cy);
    },
    [zoomAt],
  );

  // Waterfall timeline computation for activeSwarm
  const waterfallData = useMemo(() => {
    if (!activeSwarm) return null;
    const orderedWaves = newestWavesFirst
      ? activeSwarm.waves.slice().reverse()
      : activeSwarm.waves.slice();
    const items = activeSwarm.descendants.map((s) => ({
      startMs: parseMs(s.startedAt) || parseMs(s.lastActivityAt),
      endMs: parseMs(s.lastActivityAt) || parseMs(s.startedAt),
    }));
    const timeline = buildCompressedTimeline(items);
    return { orderedWaves, timeline };
  }, [activeSwarm, newestWavesFirst]);

  // Peer / sibling stepping for the docked right inspector
  const inspectedContext = useMemo(() => {
    if (!inspectedSession) return null;
    const parentId =
      inspectedSession.parentSessionId ?? parentByChild.get(inspectedSession.sessionId) ?? null;
    const parent = parentId ? sessionMap.get(parentId) ?? null : null;
    const swarm = swarmBySessionId.get(inspectedSession.sessionId) ?? activeSwarm;
    const wave =
      swarm?.waves.find((w) =>
        w.sessions.some((s) => s.sessionId === inspectedSession.sessionId),
      ) ?? null;
    const siblings = swarm ? swarm.descendants : [];
    const siblingIdx = siblings.findIndex(
      (s) => s.sessionId === inspectedSession.sessionId,
    );
    const children = snapshot.sessions
      .filter(
        (s) =>
          s.parentSessionId === inspectedSession.sessionId ||
          parentByChild.get(s.sessionId) === inspectedSession.sessionId,
      )
      .sort((a, b) => parseMs(b.lastActivityAt) - parseMs(a.lastActivityAt));
    return { parent, swarm, wave, siblings, siblingIdx, children };
  }, [inspectedSession, parentByChild, sessionMap, swarmBySessionId, activeSwarm, snapshot.sessions]);

  const collisionThreads = snapshot.threads.filter((t) => t.hasCollision);
  const totalSwarmAgents = swarms.reduce((sum, sw) => sum + sw.totalAgents, 0);

  return (
    <div className="min-w-0 space-y-5">
      {/* Compact Collision Status Strip */}
      {collisionThreads.length > 0 ? (
        <div
          role="alert"
          className="ah-panel border-l-2 border-l-red-500 px-4 py-3 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex items-start gap-2.5 min-w-0">
            <AlertOctagon className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
            <div className="space-y-0.5 min-w-0">
              <div className="text-[13px] font-semibold text-zinc-100">
                Thread Collision Radar: {collisionThreads.length} active overlap detected
              </div>
              <p className="text-[12px] leading-relaxed text-zinc-400">
                {collisionThreads[0].label}: {collisionThreads[0].collisionNote}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              setFocusedThreadId(collisionThreads[0].threadId);
              setViewMode("all_swarms");
            }}
            className="inline-flex h-8 shrink-0 items-center justify-center rounded-[6px] border border-red-500/40 bg-red-500/10 px-3 font-mono text-[11px] font-medium text-red-300 hover:bg-red-500/20 cursor-pointer"
          >
            Inspect Overlap
          </button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-white/[0.07] bg-[#0e0e11] px-4 py-2 font-mono text-[11px] text-zinc-400">
          <span className="inline-flex items-center gap-2">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 shrink-0" />
            <span>
              {swarms.length} active multi-agent swarms ({totalSwarmAgents} agents) · 0 cross-swarm collisions
            </span>
          </span>
          <span className="text-zinc-500 tabular-nums">
            {standaloneSessions.length} standalone CLI runs separated
          </span>
        </div>
      )}

      {/* 3-Pane Swarm Explorer Shell (Supports True Full Screen) */}
      <section
        aria-label="Interactive Swarm Explorer"
        className={
          isFullscreen
            ? "fixed inset-0 z-50 flex flex-col bg-[#09090b] overflow-hidden"
            : "ah-panel overflow-hidden flex flex-col"
        }
      >
        {/* Top Instrument Toolbar */}
        <div className="border-b border-white/[0.08] bg-[#0e0e11] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2.5 shrink-0">
          {/* Left: View Mode Switcher */}
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <div
              role="tablist"
              aria-label="Swarm Explorer View Mode"
              className="inline-flex rounded-[6px] border border-white/[0.09] bg-[#09090b] p-0.5"
            >
              {(
                [
                  { id: "wave_graph", label: "Wave Topology", shortLabel: "Waves", icon: Network },
                  { id: "waterfall", label: "Execution Waterfall", shortLabel: "Waterfall", icon: Activity },
                  { id: "all_swarms", label: `All Swarms (${swarms.length})`, shortLabel: `All (${swarms.length})`, icon: Layers },
                ] as const
              ).map((m) => {
                const Icon = m.icon;
                const active = viewMode === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setViewMode(m.id)}
                    className={`inline-flex min-h-[30px] whitespace-nowrap items-center gap-1.5 rounded-[5px] px-2.5 text-[11.5px] font-medium transition-colors cursor-pointer ${
                      active
                        ? "bg-zinc-100 text-zinc-950 font-semibold"
                        : "text-zinc-400 hover:text-zinc-100"
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0" />
                    <span className="sm:hidden">{m.shortLabel}</span>
                    <span className="hidden sm:inline">{m.label}</span>
                  </button>
                );
              })}
            </div>

            {viewMode !== "all_swarms" && activeSwarm && (
              <div className="hidden xl:flex items-center gap-1.5 font-mono text-[11px] text-zinc-400">
                <button
                  type="button"
                  onClick={() => setNewestWavesFirst((p) => !p)}
                  className="inline-flex h-7 items-center gap-1 rounded-[5px] border border-white/[0.08] bg-[#141418] px-2 text-zinc-300 hover:border-white/[0.18] hover:text-white cursor-pointer"
                >
                  <Clock className="h-3 w-3 text-zinc-500" />
                  <span>{newestWavesFirst ? "Newest Waves Top" : "Chronological"}</span>
                </button>
                {viewMode === "wave_graph" && activeSwarm.waves.length > 2 && (
                  <button
                    type="button"
                    onClick={() =>
                      effectiveFoldedWaves.size > 0
                        ? expandAllWaves()
                        : collapseOlderWaves()
                    }
                    className="inline-flex h-7 items-center rounded-[5px] border border-white/[0.08] bg-[#141418] px-2 text-zinc-300 hover:border-white/[0.18] hover:text-white cursor-pointer"
                  >
                    {effectiveFoldedWaves.size > 0
                      ? `Expand All ${activeSwarm.waves.length} Waves`
                      : "Compact Older Waves"}
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Right: Search, Runtime Filter, Zoom Controls, Full Screen */}
          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
            <div className="relative w-full sm:w-52 min-w-0">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search agent, summary, file..."
                aria-label="Search swarm nodes"
                className="h-8 w-full rounded-[6px] border border-white/[0.09] bg-[#09090b] pl-8 pr-2.5 text-[11.5px] text-zinc-100 placeholder:text-zinc-500 focus:border-white/[0.24] focus:outline-none"
              />
            </div>

            <select
              aria-label="Filter swarms by runtime"
              value={runtimeFilter}
              onChange={(e) => setRuntimeFilter(e.target.value as RuntimeFilter)}
              className="h-8 rounded-[6px] border border-white/[0.09] bg-[#09090b] px-2 font-mono text-[11px] text-zinc-300 focus:border-white/[0.24] focus:outline-none cursor-pointer"
            >
              <option value="all">All Runtimes</option>
              <option value="antigravity">Antigravity</option>
              <option value="claude_code">Claude Code</option>
              <option value="codex">Codex</option>
            </select>

            {hasInteractiveCanvas && (
              <div className="inline-flex items-center rounded-[6px] border border-white/[0.09] bg-[#141418]">
                <button
                  type="button"
                  aria-label="Zoom out"
                  onClick={() => handleZoomCenter(0.84)}
                  className="inline-flex h-8 w-8 items-center justify-center text-zinc-300 hover:bg-white/[0.06] hover:text-white cursor-pointer"
                >
                  <ZoomOut className="h-3.5 w-3.5" />
                </button>
                <span className="px-1.5 font-mono text-[10.5px] text-zinc-400 tabular-nums border-x border-white/[0.07]">
                  {Math.round(zoom * 100)}%
                </span>
                <button
                  type="button"
                  aria-label="Zoom in"
                  onClick={() => handleZoomCenter(1.19)}
                  className="inline-flex h-8 w-8 items-center justify-center text-zinc-300 hover:bg-white/[0.06] hover:text-white cursor-pointer"
                >
                  <ZoomIn className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() =>
                    fitToViewport(
                      activeCanvasDimensions.width,
                      activeCanvasDimensions.height,
                    )
                  }
                  aria-label="Fit diagram to view"
                  className="inline-flex h-8 items-center gap-1 border-l border-white/[0.07] px-2 font-mono text-[10.5px] text-zinc-300 hover:bg-white/[0.06] hover:text-white cursor-pointer"
                >
                  <LocateFixed className="h-3 w-3" />
                  <span>Fit</span>
                </button>
              </div>
            )}

            {(search || focusedThreadId) && (
              <button
                type="button"
                onClick={() => {
                  setSearch("");
                  setFocusedThreadId(null);
                  setRuntimeFilter("all");
                }}
                className="inline-flex h-8 items-center gap-1 rounded-[6px] border border-white/[0.15] bg-[#141418] px-2.5 font-mono text-[11px] text-zinc-200 hover:text-white cursor-pointer"
              >
                <RotateCcw className="h-3 w-3" />
                <span>Reset</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setIsFullscreen((p) => !p)}
              className={`inline-flex h-8 items-center gap-1.5 rounded-[6px] border px-2.5 font-mono text-[11px] font-medium transition-colors cursor-pointer ${
                isFullscreen
                  ? "border-zinc-100 bg-zinc-100 text-zinc-950"
                  : "border-white/[0.1] bg-[#141418] text-zinc-200 hover:border-white/[0.2] hover:text-white"
              }`}
            >
              {isFullscreen ? (
                <>
                  <Minimize2 className="h-3.5 w-3.5 shrink-0" />
                  <span>Exit (Esc)</span>
                </>
              ) : (
                <>
                  <Maximize2 className="h-3.5 w-3.5 shrink-0" />
                  <span>Full Screen</span>
                </>
              )}
            </button>
          </div>
        </div>

        {/* Mobile / Tablet Compact Swarm Selector Strip (< lg) */}
        <div className="lg:hidden border-b border-white/[0.08] bg-[#0b0b0e] px-3 py-2 flex items-center gap-1.5 overflow-x-auto shrink-0">
          <button
            type="button"
            onClick={() => setViewMode("all_swarms")}
            className={`inline-flex shrink-0 h-8 items-center gap-1.5 rounded-[6px] border px-2.5 font-mono text-[11px] cursor-pointer ${
              viewMode === "all_swarms"
                ? "border-zinc-100 bg-zinc-100 text-zinc-950 font-semibold"
                : "border-white/[0.08] bg-[#141418] text-zinc-300"
            }`}
          >
            All ({swarms.length})
          </button>
          {swarms.map((sw) => {
            const isSel = viewMode !== "all_swarms" && activeSwarm?.swarmId === sw.swarmId;
            return (
              <button
                key={sw.swarmId}
                type="button"
                onClick={() => {
                  setActiveSwarmId(sw.swarmId);
                  setInspectedNodeId(sw.root.sessionId);
                  if (viewMode === "all_swarms") setViewMode("wave_graph");
                }}
                className={`inline-flex shrink-0 h-8 max-w-[210px] items-center gap-1.5 rounded-[6px] border px-2.5 text-[11.5px] cursor-pointer ${
                  isSel
                    ? "border-zinc-100 bg-zinc-100 text-zinc-950 font-semibold"
                    : "border-white/[0.08] bg-[#141418] text-zinc-300"
                }`}
              >
                <span className="truncate">{formatDisplayTitle(sw.root)}</span>
                <span className="font-mono text-[10px] opacity-75 shrink-0">
                  ({sw.totalAgents})
                </span>
              </button>
            );
          })}
        </div>

        {/* Main 3-Pane Body */}
        <div
          className={`flex flex-col xl:flex-row min-h-0 ${
            isFullscreen ? "flex-1" : "lg:h-[680px]"
          }`}
        >
          {/* PANE 1: Left Swarm Switcher Rail (lg+) */}
          <aside
            aria-label="Swarm Switcher"
            className="hidden lg:flex w-[256px] shrink-0 flex-col border-r border-white/[0.08] bg-[#0b0b0e] overflow-y-auto"
          >
            <div className="p-2.5 border-b border-white/[0.06]">
              <button
                type="button"
                onClick={() => setViewMode("all_swarms")}
                className={`w-full flex items-center justify-between rounded-[6px] border px-2.5 py-2 text-left transition-colors cursor-pointer ${
                  viewMode === "all_swarms"
                    ? "border-white/[0.22] bg-[#18181d] text-zinc-50"
                    : "border-white/[0.06] bg-[#0f0f13] text-zinc-300 hover:border-white/[0.14]"
                }`}
              >
                <div className="min-w-0">
                  <div className="text-[12px] font-semibold">All Swarms Map</div>
                  <div className="font-mono text-[10px] text-zinc-500 tabular-nums">
                    {swarms.length} swarms · {totalSwarmAgents} agents
                  </div>
                </div>
                <Layers className="h-3.5 w-3.5 text-zinc-400 shrink-0" />
              </button>
            </div>

            <div className="px-3 pt-2.5 pb-1 font-mono text-[10px] uppercase tracking-wider text-zinc-500">
              Swarm Trees ({swarms.length})
            </div>

            <div className="px-2 pb-2 space-y-1 flex-1">
              {swarms.map((sw) => {
                const isSel =
                  viewMode !== "all_swarms" && activeSwarm?.swarmId === sw.swarmId;
                const st = STATUS_META[sw.root.status];
                return (
                  <button
                    key={sw.swarmId}
                    type="button"
                    onClick={() => {
                      setActiveSwarmId(sw.swarmId);
                      setInspectedNodeId(sw.root.sessionId);
                      if (viewMode === "all_swarms") setViewMode("wave_graph");
                    }}
                    className={`w-full rounded-[6px] border px-2.5 py-2 text-left transition-colors cursor-pointer space-y-1 ${
                      isSel
                        ? "border-white/[0.24] bg-[#17171c] text-zinc-50"
                        : "border-transparent bg-transparent text-zinc-300 hover:border-white/[0.08] hover:bg-[#121216]"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1.5 min-w-0">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span
                          className="h-1.5 w-1.5 rounded-full shrink-0"
                          style={{ backgroundColor: st.hex }}
                        />
                        <span className="text-[12px] font-medium truncate">
                          {formatDisplayTitle(sw.root)}
                        </span>
                      </div>
                      <span className="font-mono text-[10px] text-zinc-400 tabular-nums shrink-0">
                        {sw.totalAgents}
                      </span>
                    </div>

                    <div className="flex items-center justify-between gap-1 font-mono text-[10px] text-zinc-500 tabular-nums">
                      <span>
                        {sw.waves.length}w · {sw.totalTools}T
                        {sw.totalErrors > 0 && (
                          <span className="text-red-400"> · {sw.totalErrors}e</span>
                        )}
                      </span>
                      <span className="flex items-center gap-1.5 shrink-0">
                        {sw.liveAgents > 0 && (
                          <span className="text-emerald-400">{sw.liveAgents} live</span>
                        )}
                        {sw.liveAgents === 0 && (
                          <span>{formatIdle(sw.root.idleSec)}</span>
                        )}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>

            {/* Standalone Runs Collapsible Drawer inside Left Rail */}
            {standaloneSessions.length > 0 && (
              <div className="border-t border-white/[0.08] p-2">
                <button
                  type="button"
                  onClick={() => setShowStandaloneList((p) => !p)}
                  className="w-full flex items-center justify-between rounded-[6px] px-2 py-1.5 font-mono text-[10.5px] text-zinc-400 hover:bg-[#141418] hover:text-zinc-200 cursor-pointer"
                >
                  <span>Standalone Runs ({standaloneSessions.length})</span>
                  {showStandaloneList ? (
                    <ChevronDown className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5" />
                  )}
                </button>
                {showStandaloneList && (
                  <div className="mt-1 space-y-1 max-h-48 overflow-y-auto">
                    {standaloneSessions.slice(0, 20).map((s) => (
                      <button
                        key={s.sessionId}
                        type="button"
                        onClick={() => setInspectedNodeId(s.sessionId)}
                        className={`w-full rounded-[5px] px-2 py-1.5 text-left text-[11px] flex items-center justify-between gap-2 cursor-pointer ${
                          inspectedSession?.sessionId === s.sessionId
                            ? "bg-[#1a1a20] text-zinc-100"
                            : "text-zinc-400 hover:bg-[#121216] hover:text-zinc-200"
                        }`}
                      >
                        <span className="truncate">{formatDisplayTitle(s)}</span>
                        <span className="font-mono text-[9.5px] text-zinc-500 shrink-0">
                          {formatIdle(s.idleSec)}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </aside>

          {/* PANE 2: Center Visualization Stage */}
          <div className="flex-1 min-w-0 min-h-[440px] flex flex-col bg-[#08080a] relative overflow-hidden">
            {/* MODE 1: WAVE TOPOLOGY */}
            {viewMode === "wave_graph" && waveLayout && activeSwarm && (
              <div
                ref={viewportRef}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerUp}
                className="relative flex-1 w-full overflow-hidden select-none touch-none cursor-grab active:cursor-grabbing"
                style={{
                  backgroundImage:
                    "radial-gradient(circle, rgba(255,255,255,0.065) 1px, transparent 1px)",
                  backgroundSize: "24px 24px",
                }}
              >
                <div
                  className="origin-top-left"
                  style={{
                    width: `${waveLayout.width}px`,
                    height: `${waveLayout.height}px`,
                    transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
                  }}
                >
                  {/* SVG Orthogonal Spine & Branch Layer */}
                  <svg
                    width={waveLayout.width}
                    height={waveLayout.height}
                    className="pointer-events-none absolute inset-0 overflow-visible"
                  >
                    {waveLayout.edges.map((ed) => {
                      const stroke =
                        ed.kind === "collision"
                          ? "#f87171"
                          : ed.kind === "message"
                            ? "#fbbf24"
                            : ed.kind === "spine"
                              ? "rgba(255,255,255,0.28)"
                              : "rgba(255,255,255,0.16)";
                      const dash =
                        ed.kind === "collision"
                          ? "6 4"
                          : ed.kind === "message"
                            ? "3 4"
                            : undefined;
                      return (
                        <g key={ed.id}>
                          <path
                            d={ed.pathD}
                            fill="none"
                            stroke={stroke}
                            strokeWidth={ed.kind === "spine" ? 1.75 : 1.35}
                            strokeDasharray={dash}
                          />
                          {ed.label && ed.labelX !== undefined && ed.labelY !== undefined && (
                            <g transform={`translate(${ed.labelX}, ${ed.labelY})`}>
                              <rect
                                x={-34}
                                y={-10}
                                width={68}
                                height={20}
                                rx={4}
                                fill="#0b0b0e"
                                stroke="rgba(255,255,255,0.14)"
                              />
                              <text
                                textAnchor="middle"
                                dominantBaseline="central"
                                fill="#a1a1aa"
                                fontSize={10}
                                fontFamily="monospace"
                              >
                                {ed.label}
                              </text>
                            </g>
                          )}
                        </g>
                      );
                    })}
                  </svg>

                  {/* Root Coordinator Super-Node */}
                  {(() => {
                    const rn = waveLayout.rootNode;
                    const s = rn.session;
                    const isSel = inspectedSession?.sessionId === s.sessionId;
                    const dimmed = searchQuery.length > 0 && !matchesSearch(s);
                    const duration = getSessionDurationSec(s);
                    return (
                      <article
                        style={{
                          left: `${rn.x}px`,
                          top: `${rn.y}px`,
                          width: `${rn.width}px`,
                          height: `${rn.height}px`,
                          opacity: dimmed ? 0.25 : 1,
                        }}
                        className={`absolute rounded-[9px] border bg-[#111115] p-3.5 text-left flex flex-col justify-between transition-colors ${
                          isSel
                            ? "border-zinc-100 ring-1 ring-zinc-100/25"
                            : "border-white/[0.16] hover:border-white/[0.3]"
                        }`}
                      >
                        <button
                          type="button"
                          aria-label={`Inspect ${formatDisplayTitle(s)}`}
                          aria-pressed={isSel}
                          onClick={() => setInspectedNodeId(s.sessionId)}
                          className="absolute inset-0 rounded-[inherit] focus-visible:outline-2 focus-visible:outline-zinc-200 cursor-pointer"
                        />
                        <div className="w-full flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="rounded-[4px] border border-white/[0.14] bg-white/[0.06] px-1.5 py-0.5 font-mono text-[9.5px] font-semibold uppercase tracking-wider text-zinc-200">
                              Root Coordinator
                            </span>
                            <RuntimeBadge runtime={s.runtime} compact />
                            {s.tmuxSession && (
                              <span className="font-mono text-[10px] text-zinc-400 truncate max-w-[130px]">
                                tmux:{s.tmuxSession}
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <StatusBadge status={s.status} />
                            <span className="font-mono text-[10px] text-zinc-400 tabular-nums">
                              {duration > 0 ? `${formatDurationSec(duration)} span · ` : ""}
                              {formatIdle(s.idleSec)}
                            </span>
                          </div>
                        </div>

                        <div className="space-y-1 min-w-0">
                          <div className="text-[14px] font-semibold text-zinc-50 truncate">
                            {formatDisplayTitle(s)}
                          </div>
                          <p className="line-clamp-2 text-[11.5px] leading-snug text-zinc-300">
                            {cleanOutcomeSummary(s)}
                          </p>
                        </div>

                        <div className="w-full flex items-center justify-between gap-2 border-t border-white/[0.07] pt-2 font-mono text-[10.5px] text-zinc-400 tabular-nums">
                          <span className="truncate">
                            {activeSwarm.descendants.length} subagents · {activeSwarm.waves.length} waves · {activeSwarm.totalTools} tools
                            {activeSwarm.totalErrors > 0 && (
                              <span className="text-red-400"> ({activeSwarm.totalErrors} err)</span>
                            )}
                          </span>
                          <NodeSignalBadges session={s} isRoot />
                        </div>
                        <div className="pointer-events-none relative z-10">
                          {s.evidenceRefs && <SessionEvidenceChips session={s} compact />}
                        </div>
                      </article>
                    );
                  })()}

                  {/* Collapsible Wave Boundary Boxes */}
                  {waveLayout.waveBoxes.map((wb) => {
                    const { wave, folded } = wb;
                    return (
                      <div
                        key={wave.waveId}
                        style={{
                          left: `${wb.x}px`,
                          top: `${wb.y}px`,
                          width: `${wb.width}px`,
                          height: `${wb.height}px`,
                        }}
                        className="absolute rounded-[9px] border border-white/[0.09] bg-[#0c0c10]/95 overflow-hidden"
                      >
                        <button
                          type="button"
                          onClick={() => toggleWaveFold(wave.waveId)}
                          className="w-full h-[44px] px-3.5 flex items-center justify-between gap-2 border-b border-white/[0.06] bg-[#111116] hover:bg-[#16161c] transition-colors cursor-pointer text-left"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            {folded ? (
                              <ChevronRight className="h-3.5 w-3.5 text-zinc-400 shrink-0" />
                            ) : (
                              <ChevronDown className="h-3.5 w-3.5 text-zinc-400 shrink-0" />
                            )}
                            <span className="font-mono text-[10.5px] font-semibold uppercase tracking-wider text-zinc-200">
                              Wave {wave.waveIndex}
                            </span>
                            <span className="font-mono text-[10.5px] text-zinc-500">
                              {formatClockTime(wave.startedMs)}
                            </span>
                            <span className="rounded-[4px] border border-white/[0.09] bg-[#0a0a0d] px-1.5 py-0.5 font-mono text-[9.5px] text-zinc-300">
                              {wave.isParallel
                                ? `${wave.sessions.length}x Parallel Fan-Out`
                                : "Sequential Step"}
                            </span>
                            {folded && (
                              <span className="truncate text-[11px] text-zinc-400">
                                {wave.sessions
                                  .slice(0, 3)
                                  .map((s) => formatDisplayTitle(s))
                                  .join(", ")}
                                {wave.sessions.length > 3 ? ` +${wave.sessions.length - 3}` : ""}
                              </span>
                            )}
                          </div>

                          <div className="flex items-center gap-2.5 font-mono text-[10.5px] text-zinc-400 tabular-nums shrink-0">
                            {wave.liveCount > 0 && (
                              <span className="text-emerald-400">{wave.liveCount} live</span>
                            )}
                            <span>{wave.totalTools}T</span>
                            {wave.totalErrors > 0 && (
                              <span className="text-red-400">{wave.totalErrors} err</span>
                            )}
                            {wave.wallDurationSec > 0 && (
                              <span className="text-zinc-500">
                                {formatDurationSec(wave.wallDurationSec)}
                              </span>
                            )}
                          </div>
                        </button>
                      </div>
                    );
                  })}

                  {/* Information-Rich Subagent Node Cards */}
                  {waveLayout.subNodes.map((sn) => {
                    const s = sn.session;
                    const isSel = inspectedSession?.sessionId === s.sessionId;
                    const dimmed = searchQuery.length > 0 && !matchesSearch(s);
                    const duration = getSessionDurationSec(s);
                    return (
                      <article
                        key={s.sessionId}
                        style={{
                          left: `${sn.x}px`,
                          top: `${sn.y}px`,
                          width: `${sn.width}px`,
                          height: `${sn.height}px`,
                          opacity: dimmed ? 0.22 : 1,
                        }}
                        className={`absolute rounded-[8px] border bg-[#121216] p-3 text-left flex flex-col justify-between transition-colors ${
                          isSel
                            ? "border-zinc-100 bg-[#18181e] ring-1 ring-zinc-100/20"
                            : "border-white/[0.09] hover:border-white/[0.22]"
                        }`}
                      >
                        <button
                          type="button"
                          aria-label={`Inspect ${formatDisplayTitle(s)}`}
                          aria-pressed={isSel}
                          onClick={() => setInspectedNodeId(s.sessionId)}
                          className="absolute inset-0 rounded-[inherit] focus-visible:outline-2 focus-visible:outline-zinc-200 cursor-pointer"
                        />
                        {/* Row 1: Runtime + Status + Duration */}
                        <div className="w-full flex items-center justify-between gap-1.5">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <RuntimeBadge runtime={s.runtime} compact />
                            <StatusBadge status={s.status} />
                          </div>
                          <span className="font-mono text-[10px] text-zinc-400 tabular-nums shrink-0">
                            {duration > 0 ? `${formatDurationSec(duration)} · ` : ""}
                            {formatIdle(s.idleSec)}
                          </span>
                        </div>

                        {/* Row 2 + 3: Role Title + 2-Line Outcome Deliverable */}
                        <div className="space-y-1 min-w-0">
                          <div className="text-[12.5px] font-semibold leading-snug text-zinc-100 line-clamp-1">
                            {formatDisplayTitle(s)}
                          </div>
                          <p className="line-clamp-2 text-[11px] leading-snug text-zinc-400">
                            {cleanOutcomeSummary(s)}
                          </p>
                        </div>

                        <div className="w-full flex items-center justify-between gap-2 border-t border-white/[0.06] pt-1.5 font-mono text-[10px] text-zinc-400 tabular-nums">
                          <span>
                            {s.toolCalls}T
                            {s.shellErrors > 0 ? (
                              <span className="text-red-400 font-medium">
                                {" "}
                                · {s.shellErrors} err
                              </span>
                            ) : (
                              <span className="text-zinc-600"> · 0 err</span>
                            )}
                          </span>
                          <NodeSignalBadges session={s} />
                        </div>
                        <div className="pointer-events-none relative z-10">
                          {s.evidenceRefs && <SessionEvidenceChips session={s} compact />}
                        </div>
                      </article>
                    );
                  })}
                </div>

                {/* Canvas Bottom Hint Bar */}
                <div className="pointer-events-none absolute bottom-2.5 left-3 right-3 flex items-center justify-between gap-2">
                  <div className="rounded-[6px] border border-white/[0.09] bg-[#09090b]/92 px-2.5 py-1 font-mono text-[10px] text-zinc-400">
                    Pinch to zoom · Two-finger pan · Click wave header to fold · Arrow keys to walk nodes
                  </div>
                  <span className="rounded-[6px] border border-white/[0.09] bg-[#09090b]/92 px-2 py-1 font-mono text-[10.5px] text-zinc-300 tabular-nums">
                    {Math.round(zoom * 100)}%
                  </span>
                </div>
              </div>
            )}

            {/* MODE 2: EXECUTION WATERFALL (GANTT TRACE) */}
            {viewMode === "waterfall" && activeSwarm && waterfallData && (
              <div className="flex-1 overflow-y-auto p-4 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.08] pb-3">
                  <div className="min-w-0">
                    <h3 className="text-[13.5px] font-semibold text-zinc-100 truncate">
                      {formatDisplayTitle(activeSwarm.root)} · Execution Waterfall
                    </h3>
                    <p className="font-mono text-[11px] text-zinc-500 tabular-nums">
                      {activeSwarm.descendants.length} subagents across {activeSwarm.waves.length} waves ·{" "}
                      {activeSwarm.totalTools} tools ({activeSwarm.totalErrors} err) · compressed idle gaps
                    </p>
                  </div>
                  <div className="flex items-center gap-3 font-mono text-[10.5px] text-zinc-400">
                    <span className="inline-flex items-center gap-1.5">
                      <span className="h-2 w-2 rounded-[2px] bg-emerald-500" />
                      Live
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <span className="h-2 w-2 rounded-[2px] bg-red-500" />
                      Flagged
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <span className="h-2 w-2 rounded-[2px] bg-zinc-400" />
                      Completed
                    </span>
                  </div>
                </div>

                {/* Timeline Axis Header (2-tier non-overlapping gap + clock axis) */}
                {waterfallData.timeline.segments.length > 0 && (() => {
                  const segs = waterfallData.timeline.segments;
                  let lastClockPct = -20;
                  let lastGapPct = -20;
                  return (
                    <div className="hidden md:grid md:grid-cols-12 gap-3 items-end font-mono text-[10px] text-zinc-500 px-2">
                      <div className="col-span-5 pb-1">SUBAGENT &amp; DELIVERABLE</div>
                      <div className="col-span-7 relative h-8 border-b border-white/[0.08]">
                        {segs.map((seg, i) => {
                          const prev = i > 0 ? segs[i - 1] : null;
                          const gapMid = prev ? (prev.pctEnd + seg.pctStart) / 2 : 0;
                          const showGapLabel =
                            prev !== null &&
                            seg.gapBeforeSec > 0 &&
                            gapMid - lastGapPct >= 14 &&
                            gapMid >= 6 &&
                            gapMid <= 94;
                          if (showGapLabel) lastGapPct = gapMid;

                          const clockLeft = Math.min(92, Math.max(0, seg.pctStart));
                          const showClock = clockLeft - lastClockPct >= 11;
                          if (showClock) lastClockPct = clockLeft;

                          return (
                            <React.Fragment key={i}>
                              {prev && seg.gapBeforeSec > 0 && (
                                <span
                                  title={`Compressed idle gap: ${formatDurationSec(seg.gapBeforeSec)}`}
                                  style={{ left: `${gapMid}%` }}
                                  className="absolute bottom-0 top-3.5 w-px border-l border-dashed border-zinc-700"
                                />
                              )}
                              {showGapLabel && (
                                <span
                                  style={{ left: `${gapMid}%` }}
                                  className="absolute top-0 -translate-x-1/2 whitespace-nowrap rounded-[3px] bg-[#141418] px-1 text-[8.5px] text-zinc-500"
                                >
                                  +{formatDurationSec(seg.gapBeforeSec)} gap
                                </span>
                              )}
                              {showClock && (
                                <span
                                  style={{ left: `${clockLeft}%` }}
                                  className="absolute bottom-1 whitespace-nowrap text-zinc-400"
                                >
                                  {formatClockTime(seg.startMs)}
                                </span>
                              )}
                            </React.Fragment>
                          );
                        })}
                      </div>
                    </div>
                  );
                })()}

                {/* Waves & Proportional Gantt Bars */}
                <div className="space-y-3">
                  {waterfallData.orderedWaves.map((wave) => {
                    const visibleWaveSessions = wave.sessions.filter(matchesSearch);
                    if (visibleWaveSessions.length === 0) return null;
                    return (
                      <div
                        key={wave.waveId}
                        className="rounded-[8px] border border-white/[0.08] bg-[#0e0e11] overflow-hidden"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.06] bg-[#121217] px-3 py-1.5 font-mono text-[10.5px]">
                          <div className="flex items-center gap-2 text-zinc-200">
                            <span className="font-semibold uppercase">Wave {wave.waveIndex}</span>
                            <span className="text-zinc-500">
                              {formatClockTime(wave.startedMs)}
                            </span>
                            <span className="rounded-[4px] border border-white/[0.08] bg-[#0a0a0d] px-1.5 py-0.5 text-[9.5px] text-zinc-300">
                              {wave.isParallel
                                ? `${wave.sessions.length}x parallel`
                                : "sequential"}
                            </span>
                          </div>
                          <span className="text-zinc-400 tabular-nums">
                            {wave.totalTools}T · {wave.totalErrors} err ·{" "}
                            {formatDurationSec(wave.wallDurationSec)} wall
                          </span>
                        </div>

                        <div className="divide-y divide-white/[0.05]">
                          {visibleWaveSessions.map((s) => {
                            const isSel = inspectedSession?.sessionId === s.sessionId;
                            const stMs = parseMs(s.startedAt) || parseMs(s.lastActivityAt);
                            const enMs = Math.max(
                              stMs + 20_000,
                              parseMs(s.lastActivityAt) || stMs + 20_000,
                            );
                            const leftPct = waterfallData.timeline.mapMsToPct(stMs);
                            const rightPct = waterfallData.timeline.mapMsToPct(enMs);
                            const widthPct = Math.max(2.5, rightPct - leftPct);
                            const dur = getSessionDurationSec(s);
                            const barColor = isAlertStatus(s)
                              ? "bg-red-500/80 border-red-400/60"
                              : isRecentlyLive(s)
                                ? "bg-emerald-500/80 border-emerald-400/60"
                                : "bg-zinc-400/75 border-zinc-300/50";

                            return (
                              <button
                                key={s.sessionId}
                                type="button"
                                onClick={() => setInspectedNodeId(s.sessionId)}
                                className={`w-full grid grid-cols-1 md:grid-cols-12 gap-2.5 items-center px-3 py-2.5 text-left transition-colors cursor-pointer ${
                                  isSel ? "bg-[#191920]" : "hover:bg-[#131318]"
                                }`}
                              >
                                <div className="md:col-span-5 min-w-0 space-y-0.5">
                                  <div className="flex items-center gap-2 min-w-0">
                                    <RuntimeBadge runtime={s.runtime} compact />
                                    <span className="text-[12px] font-medium text-zinc-100 truncate">
                                      {formatDisplayTitle(s)}
                                    </span>
                                  </div>
                                  <p className="line-clamp-1 text-[11px] text-zinc-400">
                                    {cleanOutcomeSummary(s)}
                                  </p>
                                </div>

                                <div className="md:col-span-7 flex items-center gap-2.5">
                                  <div className="relative flex-1 h-6 rounded-[4px] bg-[#09090b] border border-white/[0.06] overflow-hidden">
                                    <div
                                      style={{
                                        left: `${Math.min(96, leftPct)}%`,
                                        width: `${Math.min(100 - leftPct, widthPct)}%`,
                                      }}
                                      className={`absolute top-1 bottom-1 rounded-[3px] border ${barColor}`}
                                    />
                                  </div>
                                  <div className="w-28 shrink-0 text-right font-mono text-[10px] text-zinc-400 tabular-nums">
                                    <span className="text-zinc-200 font-medium">
                                      {formatDurationSec(dur)}
                                    </span>{" "}
                                    · {s.toolCalls}T
                                    {s.shellErrors > 0 && (
                                      <span className="text-red-400"> {s.shellErrors}e</span>
                                    )}
                                  </div>
                                </div>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* MODE 3: ALL SWARMS MACRO MAP */}
            {viewMode === "all_swarms" && (
              <div
                ref={viewportRef}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerUp}
                className="relative flex-1 w-full overflow-hidden select-none touch-none cursor-grab active:cursor-grabbing"
                style={{
                  backgroundImage:
                    "radial-gradient(circle, rgba(255,255,255,0.065) 1px, transparent 1px)",
                  backgroundSize: "24px 24px",
                }}
              >
                <div
                  className="origin-top-left"
                  style={{
                    width: `${macroLayout.width}px`,
                    height: `${macroLayout.height}px`,
                    transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
                  }}
                >
                  <svg
                    width={macroLayout.width}
                    height={macroLayout.height}
                    className="pointer-events-none absolute inset-0 overflow-visible"
                  >
                    {macroLayout.edges.map((ed) => (
                      <path
                        key={ed.id}
                        d={ed.pathD}
                        fill="none"
                        stroke={ed.kind === "collision" ? "#f87171" : "#fbbf24"}
                        strokeWidth={2}
                        strokeDasharray={ed.kind === "collision" ? "6 4" : "3 4"}
                      />
                    ))}
                  </svg>

                  {macroLayout.nodes.map(({ swarm, x, y, width, height }) => {
                    const s = swarm.root;
                    const dimmed =
                      searchQuery.length > 0 &&
                      !swarm.members.some((m) => matchesSearch(m));
                    const topSubs = swarm.descendants
                      .slice()
                      .sort((a, b) => parseMs(b.lastActivityAt) - parseMs(a.lastActivityAt))
                      .slice(0, 3);
                    return (
                      <div
                        key={swarm.swarmId}
                        style={{
                          left: `${x}px`,
                          top: `${y}px`,
                          width: `${width}px`,
                          height: `${height}px`,
                          opacity: dimmed ? 0.22 : 1,
                        }}
                        className="absolute rounded-[9px] border border-white/[0.11] bg-[#101014] p-3.5 flex flex-col justify-between hover:border-white/[0.24] transition-colors"
                      >
                        <div className="space-y-1.5 min-w-0">
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <RuntimeBadge runtime={s.runtime} compact />
                              <StatusBadge status={s.status} />
                            </div>
                            <span className="font-mono text-[10px] text-zinc-400 tabular-nums">
                              {swarm.descendants.length} subagents · {swarm.waves.length}w
                            </span>
                          </div>

                          <div className="text-[13px] font-semibold text-zinc-50 truncate">
                            {formatDisplayTitle(s)}
                          </div>
                          <p className="line-clamp-2 text-[11px] leading-snug text-zinc-400">
                            {cleanOutcomeSummary(s)}
                          </p>
                        </div>

                        <div className="space-y-1.5">
                          <NodeSignalBadges session={s} isRoot />
                          <SessionEvidenceChips session={s} compact />
                        </div>

                        <div className="space-y-1 border-t border-white/[0.06] pt-2">
                          {topSubs.map((sub) => (
                            <div
                              key={sub.sessionId}
                              className="flex items-center justify-between gap-2 font-mono text-[10px] text-zinc-400"
                            >
                              <span className="truncate text-zinc-300">
                                {formatDisplayTitle(sub)}
                              </span>
                              <span className="shrink-0 text-zinc-500 tabular-nums">
                                {sub.toolCalls}T
                              </span>
                            </div>
                          ))}
                        </div>

                        <div className="flex items-center justify-between gap-2 pt-1.5">
                          <span className="font-mono text-[10px] text-zinc-500 tabular-nums">
                            {swarm.totalTools}T · {swarm.totalErrors} err
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              setActiveSwarmId(swarm.swarmId);
                              setInspectedNodeId(swarm.root.sessionId);
                              setViewMode("wave_graph");
                            }}
                            className="inline-flex h-7 items-center gap-1 rounded-[5px] bg-zinc-100 px-2.5 font-mono text-[10.5px] font-semibold text-zinc-950 hover:bg-white cursor-pointer"
                          >
                            <span>Open Swarm</span>
                            <ArrowUpRight className="h-3 w-3" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* PANE 3: Docked Inline Node Inspector (Zero Modal Backdrop Blocking the Graph!) */}
          <aside
            aria-label="Selected Agent Inspector"
            className="w-full xl:w-[348px] shrink-0 border-t xl:border-t-0 xl:border-l border-white/[0.08] bg-[#0c0c10] flex flex-col overflow-x-hidden overflow-y-auto"
          >
            {inspectedSession ? (
              <div className="min-w-0 p-4 space-y-4 [overflow-wrap:anywhere]">
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 min-w-0">
                      <RuntimeBadge runtime={inspectedSession.runtime} />
                      <StatusBadge status={inspectedSession.status} />
                    </div>
                    <span className="font-mono text-[10.5px] text-zinc-500 tabular-nums">
                      {formatIdle(inspectedSession.idleSec)}
                    </span>
                  </div>

                  <h3 className="text-[14.5px] font-semibold leading-snug text-zinc-50 break-words">
                    {formatDisplayTitle(inspectedSession)}
                  </h3>

                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 font-mono text-[10.5px] text-zinc-400">
                    <span className="min-w-0 break-all">{formatWorkspace(inspectedSession.repoHint, inspectedSession.cwd)}</span>
                    {inspectedSession.branch && (
                      <span className="inline-flex min-w-0 max-w-full items-center gap-1">
                        <GitBranch className="h-3 w-3 shrink-0 text-zinc-500" />
                        <span className="truncate" title={inspectedSession.branch}>{inspectedSession.branch}</span>
                      </span>
                    )}
                    <span className="min-w-0 break-all">{inspectedSession.model}</span>
                  </div>
                </div>

                {(inspectedSession.evidenceRefs || inspectedSession.policyCompliance || inspectedSession.spiralEscalation?.active) && (
                  <div className="space-y-2">
                    <NodeSignalBadges session={inspectedSession} isRoot={!parentByChild.has(inspectedSession.sessionId)} />
                    <SessionEvidenceChips session={inspectedSession} />
                  </div>
                )}

                {/* Compact Telemetry Strip */}
                <div className="grid grid-cols-2 gap-px rounded-[6px] border border-white/[0.08] bg-white/[0.07] overflow-hidden font-mono">
                  <div className="bg-[#0e0e11] px-2.5 py-2">
                    <div className="text-[9.5px] uppercase text-zinc-500">Duration</div>
                    <div className="text-[12px] font-semibold text-zinc-100 tabular-nums">
                      {formatDurationSec(getSessionDurationSec(inspectedSession))}
                    </div>
                  </div>
                  <div className="bg-[#0e0e11] px-2.5 py-2">
                    <div className="text-[9.5px] uppercase text-zinc-500">Tools / Err</div>
                    <div className="text-[12px] font-semibold text-zinc-100 tabular-nums">
                      {inspectedSession.toolCalls}
                      {inspectedSession.shellErrors > 0 && (
                        <span className="text-red-400"> ({inspectedSession.shellErrors})</span>
                      )}
                    </div>
                  </div>
                </div>

                {/* Open the session transcript directly */}
                <button
                  type="button"
                  onClick={() => onSelectSession(inspectedSession.sessionId, "transcript")}
                  className="w-full inline-flex h-9 items-center justify-between rounded-[6px] bg-zinc-100 px-3 font-mono text-[11.5px] font-semibold text-zinc-950 hover:bg-white transition-colors cursor-pointer"
                >
                  <span>Open Transcript</span>
                  <ArrowUpRight className="h-4 w-4 shrink-0" />
                </button>

                {/* Tree Stepping Controls */}
                {inspectedContext &&
                  (inspectedContext.parent ||
                    inspectedContext.siblings.length > 1 ||
                    inspectedContext.wave) && (
                    <div className="space-y-1.5 border-t border-white/[0.07] pt-3">
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        {inspectedContext.wave && (
                          <span className="font-mono text-[10px] uppercase tracking-wider text-zinc-500">
                            Wave {inspectedContext.wave.waveIndex} ·{" "}
                            {formatClockTime(inspectedContext.wave.startedMs)}
                          </span>
                        )}
                        {inspectedContext.siblingIdx >= 0 &&
                          inspectedContext.siblings.length > 1 && (
                            <div className="inline-flex items-center rounded-[5px] border border-white/[0.09] bg-[#141418]">
                              <button
                                type="button"
                                aria-label="Previous swarm sibling"
                                onClick={() => {
                                  const prev =
                                    (inspectedContext.siblingIdx -
                                      1 +
                                      inspectedContext.siblings.length) %
                                    inspectedContext.siblings.length;
                                  setInspectedNodeId(
                                    inspectedContext.siblings[prev].sessionId,
                                  );
                                }}
                                className="inline-flex h-7 w-7 items-center justify-center text-zinc-300 hover:text-white cursor-pointer"
                              >
                                <ChevronLeft className="h-3.5 w-3.5" />
                              </button>
                              <span className="px-1.5 font-mono text-[10px] text-zinc-400 tabular-nums">
                                {inspectedContext.siblingIdx + 1} /{" "}
                                {inspectedContext.siblings.length}
                              </span>
                              <button
                                type="button"
                                aria-label="Next swarm sibling"
                                onClick={() => {
                                  const next =
                                    (inspectedContext.siblingIdx + 1) %
                                    inspectedContext.siblings.length;
                                  setInspectedNodeId(
                                    inspectedContext.siblings[next].sessionId,
                                  );
                                }}
                                className="inline-flex h-7 w-7 items-center justify-center text-zinc-300 hover:text-white cursor-pointer"
                              >
                                <ChevronRight className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          )}
                      </div>

                      {inspectedContext.parent && (
                        <button
                          type="button"
                          onClick={() =>
                            setInspectedNodeId(inspectedContext.parent!.sessionId)
                          }
                          className="w-full flex items-center justify-between gap-2 rounded-[5px] border border-white/[0.08] bg-[#121216] px-2.5 py-1.5 text-left text-[11.5px] text-zinc-200 hover:border-white/[0.18] cursor-pointer"
                        >
                          <span className="truncate">
                            <span className="font-mono text-[10px] text-zinc-500">Parent </span>
                            {formatDisplayTitle(inspectedContext.parent)}
                          </span>
                          <ChevronRight className="h-3 w-3 text-zinc-500 shrink-0" />
                        </button>
                      )}
                    </div>
                  )}

                {/* Whole-Session Outcome Summary */}
                <div className="space-y-1.5 border-t border-white/[0.07] pt-3">
                  <div className="font-mono text-[10px] uppercase tracking-wider text-zinc-500">
                    Deliverable &amp; Outcome Summary
                  </div>
                  <p className="text-[12.5px] leading-relaxed text-zinc-200">
                    {cleanOutcomeSummary(inspectedSession)}
                  </p>
                  {hasNonSmoothFriction(inspectedSession.workflowFrictionCue) && (
                    <div className="border-l-2 border-amber-500/70 pl-2.5 py-0.5 text-[11.5px] leading-relaxed text-amber-300/90">
                      {inspectedSession.workflowFrictionCue}
                    </div>
                  )}
                </div>

                {/* Receipt-backed signal reasons */}
                {inspectedSession.metricReasons &&
                  Object.keys(inspectedSession.metricReasons).length > 0 && (
                    <div className="space-y-1.5 border-t border-white/[0.07] pt-3">
                      <div className="font-mono text-[10px] uppercase tracking-wider text-zinc-500">
                        Signal Evidence
                      </div>
                      <div className="space-y-1.5">
                        {HEAD_META.map(({ key, label }) => {
                          const reason = inspectedSession.metricReasons?.[key];
                          if (!reason?.trim()) return null;
                          return (
                            <div
                              key={key}
                              className="rounded-[5px] border border-white/[0.07] bg-[#111116] px-2.5 py-2 space-y-0.5"
                            >
                              <div className="font-mono text-[10px] font-semibold text-amber-300">
                                {label}
                              </div>
                              <p className="text-[11px] leading-snug text-zinc-300">
                                {reason}
                              </p>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                {/* Touched Files & Config Edits */}
                {(inspectedSession.entityCues.length > 0 ||
                  inspectedSession.configAndRuleEdits.length > 0) && (
                  <div className="space-y-1.5 border-t border-white/[0.07] pt-3">
                    <div className="font-mono text-[10px] uppercase tracking-wider text-zinc-500">
                      Files, Systems &amp; Config Touched
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {inspectedSession.configAndRuleEdits.map((cfg) => (
                        <span
                          key={cfg}
                          className="inline-flex items-center gap-1 rounded-[4px] border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] text-amber-300"
                        >
                          <Terminal className="h-2.5 w-2.5 shrink-0" />
                          {cfg}
                        </span>
                      ))}
                      {inspectedSession.entityCues.map((cue) => (
                        <span
                          key={cue}
                          className="inline-flex items-center gap-1 rounded-[4px] border border-white/[0.08] bg-[#121216] px-1.5 py-0.5 font-mono text-[10px] text-zinc-300"
                        >
                          <FileCode2 className="h-2.5 w-2.5 text-zinc-500 shrink-0" />
                          {cue}
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                {/* Spawned Children Quick Jump (when inspecting a Coordinator) */}
                {inspectedContext && inspectedContext.children.length > 0 && (
                  <div className="space-y-1.5 border-t border-white/[0.07] pt-3">
                    <div className="font-mono text-[10px] uppercase tracking-wider text-zinc-500">
                      Spawned Subagents ({inspectedContext.children.length})
                    </div>
                    <div className="space-y-1 max-h-44 overflow-y-auto">
                      {inspectedContext.children.slice(0, 12).map((ch) => (
                        <button
                          key={ch.sessionId}
                          type="button"
                          onClick={() => setInspectedNodeId(ch.sessionId)}
                          className="w-full flex items-center justify-between gap-2 rounded-[5px] border border-white/[0.06] bg-[#101014] px-2.5 py-1.5 text-left text-[11px] text-zinc-300 hover:border-white/[0.16] hover:text-white cursor-pointer"
                        >
                          <span className="truncate">{formatDisplayTitle(ch)}</span>
                          <span className="font-mono text-[9.5px] text-zinc-500 tabular-nums shrink-0">
                            {ch.toolCalls}T · {formatIdle(ch.idleSec)}
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className="p-6 text-center text-[12px] text-zinc-500">
                Select any swarm root or subagent node to inspect its outcome and receipts.
              </div>
            )}
          </aside>
        </div>
      </section>

      {/* Work Thread Clusters Panel */}
      <section aria-label="Work Thread Clusters" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-mono text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
            Clustered Work Threads ({snapshot.threads.length})
          </h3>
          {focusedThreadId && (
            <button
              type="button"
              onClick={() => setFocusedThreadId(null)}
              className="inline-flex h-7 items-center gap-1 rounded-[6px] border border-white/[0.12] bg-[#141418] px-2.5 font-mono text-[11px] text-zinc-300 hover:text-white cursor-pointer"
            >
              <X className="h-3 w-3" />
              <span>Clear Thread Focus</span>
            </button>
          )}
        </div>

        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          {snapshot.threads.map((thread: WorkThreadCluster) => {
            const isThreadFocused = focusedThreadId === thread.threadId;
            return (
              <div
                key={thread.threadId}
                className={`ah-panel p-4 space-y-2.5 ${
                  thread.hasCollision
                    ? "border-l-2 border-l-red-500"
                    : isThreadFocused
                      ? "border-white/[0.25]"
                      : ""
                }`}
              >
                {thread.hasCollision && (
                  <div className="flex items-start gap-2 border-l-2 border-red-500/80 pl-2.5 py-0.5 text-[11.5px] text-red-300">
                    <AlertOctagon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-400" />
                    <div>
                      <span className="font-semibold">
                        Collision Warning ({formatPct(thread.collisionSimilarityPct)} similarity):{" "}
                      </span>
                      <span>{thread.collisionNote}</span>
                    </div>
                  </div>
                )}

                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="space-y-0.5 min-w-0">
                    <h4 className="text-[13.5px] font-semibold text-zinc-100">
                      {thread.label}
                    </h4>
                    <div className="font-mono text-[11px] text-zinc-500">
                      {DOMAIN_LABEL[thread.dominantDomain]} · {thread.totalTurns} turns
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => {
                      setFocusedThreadId((prev) =>
                        prev === thread.threadId ? null : thread.threadId,
                      );
                    }}
                    className={`inline-flex h-8 items-center rounded-[6px] border px-2.5 font-mono text-[11px] font-medium transition-colors cursor-pointer ${
                      isThreadFocused
                        ? "border-zinc-100 bg-zinc-100 text-zinc-950 font-semibold"
                        : "border-white/[0.08] bg-[#141418] text-zinc-300 hover:border-white/[0.18] hover:text-white"
                    }`}
                  >
                    {isThreadFocused ? "Focused" : "Highlight"}
                  </button>
                </div>

                <p className="text-[12px] leading-relaxed text-zinc-400">
                  {thread.summary}
                </p>

                <div className="flex flex-wrap gap-1.5 pt-1">
                  {thread.sessionIds.map((sid) => {
                    const sess = sessionMap.get(sid);
                    if (!sess) return null;
                    return (
                      <button
                        key={sid}
                        type="button"
                        onClick={() => {
                          const sw = swarmBySessionId.get(sid);
                          if (sw) {
                            setActiveSwarmId(sw.swarmId);
                            setViewMode("wave_graph");
                          }
                          setInspectedNodeId(sid);
                        }}
                        className="inline-flex h-8 min-w-0 max-w-full items-center gap-2 rounded-[6px] border border-white/[0.08] bg-[#0a0a0d] px-2.5 text-left transition-colors hover:border-white/[0.2] cursor-pointer"
                      >
                        <RuntimeBadge runtime={sess.runtime} compact />
                        <span className="max-w-[180px] truncate font-mono text-[11px] text-zinc-200">
                          {formatDisplayTitle(sess)}
                        </span>
                        <StatusBadge status={sess.status} />
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}
