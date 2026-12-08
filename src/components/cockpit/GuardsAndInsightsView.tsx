"use client";

import React, { useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, Upload } from "lucide-react";
import { RuntimeBadge } from "@/components/ui/OpticalPrimitives";
import { formatPct, formatRelativeIso, RUNTIME_META } from "@/components/ui/tokens";
import type { LiveHarnessSnapshot, RecapProfileSummary, RuntimeSource } from "@/lib/engine/types";
import { displaySessionTitle, isPrivateSession } from "./OverviewView";
import type { InspectorTab } from "./ReceiptDrawer";

interface GuardsAndInsightsViewProps {
  snapshot: LiveHarnessSnapshot;
  maskPrivate: boolean;
  isLocalhost: boolean;
  onSelectSession: (id: string, tab?: InspectorTab) => void;
  onSnapshotRefresh: () => Promise<void>;
  onOpenSetup: () => void;
}

const RUNTIMES: RuntimeSource[] = ["claude_code", "codex", "antigravity"];
const MODEL_FAMILIES = [["gemini", "Gemini"], ["claude", "Claude"], ["openai_codex", "Codex"]] as const;
const FRICTION_ROWS = [["smooth", "Smooth"], ["corrective", "Corrective"], ["heated_clash", "Heated clash"]] as const;
const PANEL = "min-w-0 rounded-lg border border-white/[0.08] bg-[#0e0e11]";
const BUTTON = "inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-md border border-white/[0.08] bg-[#08080a] px-3 text-xs font-medium text-zinc-200 hover:bg-white/[0.07] disabled:opacity-50";
const RECEIPT = "flex min-h-11 w-full min-w-0 items-center justify-between gap-2 rounded-md px-2 text-left text-xs text-zinc-300 hover:bg-white/[0.06] hover:text-white";
const MISSING = "n/a";
const asPct = (number: number | null | undefined) => number == null ? MISSING : formatPct(number);
const isRecent = (idleSec: number) => idleSec <= 30 * 60;

export function GuardsAndInsightsView({ snapshot, maskPrivate, isLocalhost, onSelectSession, onSnapshotRefresh, onOpenSetup }: GuardsAndInsightsViewProps) {
  const { sessions, policyCompliance, predictiveValidation, calibration } = snapshot;
  const rules = Object.values(policyCompliance?.rules ?? {});
  const profileRuleIds = new Set(snapshot.setupProfile?.guardrails.map((rule) => rule.id));
  const [importedProfile, setImportedProfile] = useState<RecapProfileSummary | null>(null);
  const profile = importedProfile && (!snapshot.recapProfile || importedProfile.importedAt > snapshot.recapProfile.importedAt)
    ? importedProfile
    : snapshot.recapProfile;
  const sessionsById = new Map(sessions.map((session) => [session.sessionId, session]));
  const watchHits = sessions.filter((session) => isRecent(session.idleSec)).flatMap((session) =>
    (session.recapWatchHits ?? []).map((hit) => ({ session, hit })),
  ).sort((a, b) => a.hit.priority.localeCompare(b.hit.priority) || a.session.idleSec - b.session.idleSec);
  const currentWindowStart = (Date.parse(snapshot.generatedAt) || Date.now()) - 24 * 60 * 60 * 1000;
  const today = sessions.filter((session) => Date.parse(session.lastActivityAt) >= currentWindowStart);
  const runtimeActivity = RUNTIMES.map((runtime) => {
    const group = today.filter((session) => session.runtime === runtime);
    const active = group.filter((session) => isRecent(session.idleSec) && session.status !== "idle" && session.status !== "completed").length;
    const humanTurns = group.reduce((sum, session) => sum + session.humanTurns, 0);
    const tools = group.reduce((sum, session) => sum + session.toolCalls, 0);
    const shipped = group.filter((session) => session.evidenceRefs?.fulfillmentSignal === "shipped_milestones").length;
    return { runtime, sessions: group.length, active, humanTurns, tools, shipped };
  });
  const hasValidation = predictiveValidation?.method === "5-fold-session-grouped-cv";

  return (
    <div className="min-w-0 space-y-7">
      <section aria-labelledby="policy-title" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <h2 id="policy-title" className="text-base font-semibold tracking-tight">Policy Compliance Ledger</h2>
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            {policyCompliance && policyCompliance.evaluatedSessions > 0 && (
              <p className="font-mono text-[11px] tabular-nums text-zinc-400">
                <span className={policyCompliance.cleanPct === 100 ? "text-emerald-300" : "text-amber-300"}>{formatPct(policyCompliance.cleanPct)} clean</span>
                <span> · {policyCompliance.cleanSessions}/{policyCompliance.evaluatedSessions} sessions</span>
              </p>
            )}
            <button type="button" aria-haspopup="dialog" onClick={onOpenSetup} className={BUTTON}>Curate Projects &amp; Guardrails</button>
          </div>
        </div>
        {!rules.length && <p className="text-xs text-zinc-400">No policy checks in the current snapshot.</p>}
        <div className="grid gap-2.5 sm:grid-cols-2 xl:grid-cols-4">
          {rules.map((rule, index) => {
            const ruleMasked = maskPrivate && profileRuleIds.has(rule.ruleId);
            return (
              <article key={rule.ruleId} className={`${PANEL} flex min-w-0 flex-col gap-2 p-3.5`}>
                <div className="flex min-w-0 items-start justify-between gap-2">
                  <h3 className="min-w-0 text-xs font-semibold leading-relaxed text-zinc-200 [overflow-wrap:anywhere]">{ruleMasked ? `Guardrail ${index + 1}` : rule.label}</h3>
                  <span className={`shrink-0 font-mono text-sm font-semibold tabular-nums ${rule.violationCount ? "text-amber-300" : "text-zinc-200"}`}>
                    {rule.totalEvaluated ? formatPct(rule.compliancePct) : MISSING}
                  </span>
                </div>
                <p className="font-mono text-[10px] tabular-nums text-zinc-400">{rule.passCount} pass · {rule.violationCount} violations · {rule.observedCount} observed</p>
                {rule.recentViolations.length > 0 && (
                  <ul className="divide-y divide-white/[0.06] border-t border-white/[0.06] pt-1">
                    {rule.recentViolations.map((violation) => {
                      const session = sessionsById.get(violation.sessionId);
                      const masked = maskPrivate && (!session || isPrivateSession(session, true));
                      const title = masked ? "Private session" : violation.title;
                      return (
                        <li key={violation.sessionId}>
                          <button type="button" disabled={!session} onClick={() => onSelectSession(violation.sessionId, "summary")} className={`${RECEIPT} py-1.5 disabled:opacity-60`}>
                            <span className="min-w-0">
                              <span className="block truncate font-medium" title={title}>{title}</span>
                              <span className="block font-mono text-[10px] tabular-nums text-zinc-400">{violation.count} {violation.count === 1 ? "match" : "matches"} · {formatRelativeIso(violation.lastActivityAt)}</span>
                              {!masked && !ruleMasked && violation.example && <span className="block truncate text-[11px] text-zinc-400" title={violation.example}>{violation.example}</span>}
                            </span>
                            <ArrowUpRight aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </article>
            );
          })}
        </div>
      </section>

      <section aria-labelledby="recap-title" className="space-y-3">
        <h2 id="recap-title" className="text-base font-semibold tracking-tight">Chat Recap Bridge &amp; Personal Watchlist</h2>
        <div className="grid min-w-0 gap-2.5 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          <article className={`${PANEL} space-y-2.5 p-3.5`}>
            {profile ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold text-zinc-200">Imported profile</h3>
                  <span className="max-w-full break-all rounded border border-white/[0.08] px-2 py-1 font-mono text-[10px] text-zinc-400">{profile.sourceKind}</span>
                </div>
                {profile.builderHeadline && !maskPrivate && <p className="break-words text-sm leading-relaxed text-zinc-200">{profile.builderHeadline}</p>}
                <p className="font-mono text-[11px] tabular-nums text-zinc-400">{profile.conversationsImported} conversations · {profile.transitionsExtracted} transitions</p>
              </>
            ) : <p className="text-sm text-zinc-400">Import a Chat Recap export to load the watchlist and historical baseline.</p>}
          </article>
          <RecapImport isLocalhost={isLocalhost} maskPrivate={maskPrivate} onImported={setImportedProfile} onSnapshotRefresh={onSnapshotRefresh} />
        </div>

        <div className="grid min-w-0 gap-2.5 lg:grid-cols-2">
          <article className={`${PANEL} p-3.5`}>
            <h3 className="mb-2 text-xs font-semibold text-zinc-200">Active Recap Watch Hits <span className="ml-1 font-mono tabular-nums text-zinc-400">{watchHits.length}</span></h3>
            {watchHits.length ? (
              <ul className="divide-y divide-white/[0.06]">
                {watchHits.map(({ session, hit }) => {
                  const masked = isPrivateSession(session, maskPrivate);
                  return (
                    <li key={`${session.sessionId}-${hit.id}`}>
                      <button type="button" onClick={() => onSelectSession(session.sessionId, "summary")} className={`${RECEIPT} py-2`}>
                        <span className="min-w-0 flex-1">
                          <span className="flex min-w-0 items-center gap-2">
                            <PriorityBadge priority={hit.priority} />
                            <span className="min-w-0 truncate font-medium">{masked ? "Private watch hit" : hit.title}</span>
                          </span>
                          <span className="mt-1 flex min-w-0 items-center gap-2">
                            <RuntimeBadge runtime={session.runtime} compact />
                            <span className="truncate text-[11px] text-zinc-400">{displaySessionTitle(session, masked)}</span>
                          </span>
                        </span>
                        <ArrowUpRight aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : <p className="text-xs text-zinc-400">No recent sessions matched a watch trigger.</p>}
          </article>
          <article className={`${PANEL} p-3.5`}>
            <h3 className="mb-2 text-xs font-semibold text-zinc-200">Watch triggers {profile && <span className="ml-1 font-mono tabular-nums text-zinc-400">{profile.watchTriggerCount}</span>}</h3>
            {profile?.watchTriggers.length ? (
              <ul className="divide-y divide-white/[0.06]">
                {[...profile.watchTriggers].sort((a, b) => a.priority.localeCompare(b.priority)).map((trigger) => (
                  <li key={trigger.id} className="flex min-w-0 items-start gap-2 py-2 text-xs">
                    <PriorityBadge priority={trigger.priority} />
                    <div className="min-w-0 break-words">
                      <p className="font-medium text-zinc-200">{maskPrivate ? "Private watch trigger" : trigger.title}</p>
                      {!maskPrivate && trigger.patternHint && trigger.patternHint !== trigger.title && <p className="mt-0.5 leading-relaxed text-zinc-400">{trigger.patternHint}</p>}
                    </div>
                  </li>
                ))}
              </ul>
            ) : <p className="text-xs text-zinc-400">No watch triggers in the current profile.</p>}
            {profile && profile.watchTriggerCount > profile.watchTriggers.length && <p className="mt-2 font-mono text-[11px] text-zinc-400">Showing {profile.watchTriggers.length} of {profile.watchTriggerCount} triggers.</p>}
          </article>
        </div>

        <div className="grid min-w-0 gap-2.5 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          <AuditTable title="Runtime Footprint" headers={["Source", "1-year episodes", "1-year human messages", "1-year human words", "Sessions (24h)"]} rows={footprintRows(profile, runtimeActivity)} />
          <AuditTable title="Friction Shares" headers={["Friction", "1-year baseline", "Sessions (24h)"]} rows={FRICTION_ROWS.map(([key, label]) => {
            const shares = profile?.baselineFrictionShares;
            const usesFractions = shares && Object.values(shares).every((value) => value <= 1);
            const baseline = shares ? shares[key] * (usesFractions ? 100 : 1) : null;
            return { key, cells: [label, asPct(baseline), today.filter((session) => session.dominantFriction === key).length] };
          })} />
        </div>
      </section>

      <section aria-labelledby="audit-title" className="space-y-3">
        <h2 id="audit-title" className="text-base font-semibold tracking-tight">Calibrated ML &amp; Gold Verifier Audit</h2>
        <div className="grid min-w-0 gap-2.5 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          <article className={`${PANEL} space-y-3 p-3.5`}>
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-zinc-200">5-fold session-grouped CV</h3>
              {hasValidation && <span className={`rounded border px-2 py-1 font-mono text-[10px] ${predictiveValidation.beatsBaseline ? "border-emerald-400/25 text-emerald-300" : "border-amber-400/25 text-amber-300"}`}>{predictiveValidation.beatsBaseline ? "Beats baseline" : "Baseline advantage unverified"}</span>}
            </div>
            <dl className="grid grid-cols-3 gap-2">
              <AuditStat label="AUROC" value={hasValidation && predictiveValidation.cvAuroc != null ? asPct(predictiveValidation.cvAuroc * 100) : MISSING} />
              <AuditStat label="Brier skill" value={hasValidation && predictiveValidation.brierSkillPct != null ? `${Math.round(predictiveValidation.brierSkillPct)}%` : MISSING} />
              <AuditStat label="Labeled transitions" value={predictiveValidation?.labeledTransitions ?? MISSING} />
            </dl>
            {!hasValidation && <p className="text-xs text-zinc-400">Insufficient labeled data for grouped cross-validation.</p>}
          </article>
          <article className={`${PANEL} space-y-3 p-3.5`}>
            <h3 className="text-xs font-semibold text-zinc-200">Verifier Benchmark</h3>
            <dl className="grid grid-cols-2 gap-3">
              <AuditStat label="Passive tail-window agreement" value={asPct(calibration?.agreementPct)} detail={`${calibration?.totalLabels ?? 0} verifier labels`} />
              <AuditStat label="V2 Directive-to-Receipt Episode agreement" value={asPct(calibration?.episodeReceiptAgreementPct)} detail={`${calibration?.matchedLocalSessions ?? 0} matched local sessions`} />
            </dl>
          </article>
        </div>
        <AuditTable title="Model Family Calibration" headers={["Model family", "Transitions", "Actual repair", "Calibrated prediction", "Calibration bias", "Platt shift (milli-log-odds)"]} rows={MODEL_FAMILIES.map(([family, label]) => {
          const row = predictiveValidation?.byModelFamily.find((item) => item.modelFamily === family);
          const shift = row?.plattInterceptShift;
          return {
            key: family,
            cells: [label, row?.labeledTransitions ?? MISSING, asPct(row?.actualRepairRatePct), asPct(row?.calibratedPredRatePct), row?.calibrationBiasPp == null ? MISSING : `${row.calibrationBiasPp.toFixed(1)} pp`, shift == null ? MISSING : Math.round(shift * 1000)],
          };
        })} />
        <AuditTable title="Runtime Activity (24h)" headers={["Runtime", "Sessions", "Active", "Human turns", "Tool calls", "Tools per 100 human turns", "Shipped sessions"]} rows={runtimeActivity.map((row) => ({
          key: row.runtime,
          cells: [RUNTIME_META[row.runtime].label, row.sessions, row.active, row.humanTurns, row.tools, row.humanTurns > 0 ? Math.round(row.tools * 100 / row.humanTurns) : MISSING, row.shipped],
        }))} />
      </section>
    </div>
  );
}

function footprintRows(profile: RecapProfileSummary | null | undefined, activity: { runtime: RuntimeSource; sessions: number }[]) {
  const sources = new Map(Object.entries(profile?.runtimeFootprint ?? {}).map(([source, values]) => [source.toLowerCase().replaceAll("-", "_"), values]));
  const present: { key: string; cells: (string | number)[] }[] = activity.map(({ runtime, sessions }) => {
    const year = sources.get(runtime);
    sources.delete(runtime);
    return { key: runtime, cells: [RUNTIME_META[runtime].label, year?.episodes ?? MISSING, year?.humanMessages ?? MISSING, year?.humanWords ?? MISSING, sessions] };
  });
  for (const [source, year] of sources) {
    present.push({ key: source, cells: [source, year.episodes, year.humanMessages, year.humanWords, MISSING] });
  }
  return present;
}

function PriorityBadge({ priority }: { priority: "P0" | "P1" | "P2" }) {
  const tone = { P0: "border-red-400/25 text-red-300", P1: "border-amber-400/25 text-amber-300", P2: "border-white/[0.12] text-zinc-400" };
  return <span className={`shrink-0 rounded border px-1.5 py-0.5 font-mono text-[10px] tabular-nums ${tone[priority]}`}>{priority}</span>;
}

function AuditStat({ label, value, detail }: { label: string; value: string | number; detail?: string }) {
  return (
    <div className="min-w-0 space-y-1">
      <dt className="text-[11px] leading-snug text-zinc-400">{label}</dt>
      <dd className="break-words font-mono text-base font-semibold tabular-nums text-zinc-100">{value}</dd>
      {detail && <dd className="font-mono text-[10px] tabular-nums text-zinc-400">{detail}</dd>}
    </div>
  );
}

function AuditTable({ title, headers, rows }: { title: string; headers: string[]; rows: { key: string; cells: ReactNode[] }[] }) {
  return (
    <table className={`${PANEL} block w-full table-fixed border-separate border-spacing-0 text-left text-xs md:table`}>
      <caption className="px-3.5 py-2.5 text-left text-xs font-semibold text-zinc-200">{title}</caption>
      <thead className="sr-only md:not-sr-only md:table-header-group">
        <tr>{headers.map((header) => <th key={header} scope="col" className="break-words border-b border-white/[0.08] px-2.5 py-2 text-[10px] font-medium text-zinc-400">{header}</th>)}</tr>
      </thead>
      <tbody className="block md:table-row-group">
        {rows.map((row) => (
          <tr key={row.key} className="grid min-w-0 grid-cols-2 gap-x-2 border-t border-white/[0.06] p-2.5 md:table-row md:border-0 md:p-0 [&:not(:first-child)>*]:md:border-t [&:not(:first-child)>*]:md:border-white/[0.06]">
            <th scope="row" className="col-span-2 min-w-0 break-words px-1 pb-1 text-left text-[11px] font-semibold text-zinc-200 md:px-2.5 md:py-2.5">{row.cells[0]}</th>
            {row.cells.slice(1).map((cell, index) => (
              <td key={headers[index + 1]} className="min-w-0 break-words px-1 py-1 font-mono text-[11px] tabular-nums text-zinc-300 md:px-2.5 md:py-2.5">
                <span aria-hidden="true" className="mr-1 font-sans text-[10px] text-zinc-400 md:hidden">{headers[index + 1]}</span>
                {cell}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function RecapImport({ isLocalhost, maskPrivate, onImported, onSnapshotRefresh }: {
  isLocalhost: boolean;
  maskPrivate: boolean;
  onImported: (profile: RecapProfileSummary) => void;
  onSnapshotRefresh: () => Promise<void>;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const submitting = useRef(false);
  const [filePath, setFilePath] = useState("");
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ error: boolean; text: string } | null>(null);

  const submit = async (input: File | { filePath: string }) => {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setFeedback(null);
    try {
      let payload: unknown = input;
      if (input instanceof File) {
        if (!/\.json$/i.test(input.name)) throw new Error("Choose a .json Recap export.");
        try {
          payload = JSON.parse(await input.text());
        } catch {
          throw new Error("The selected file contains invalid JSON.");
        }
        if (!payload || typeof payload !== "object" || Array.isArray(payload) || "filePath" in payload) {
          throw new Error("Choose a JSON Recap preset or report object.");
        }
      }
      const response = await fetch("/api/v1/recap-import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const result = await response.json().catch(() => null) as { ok?: boolean; profile?: RecapProfileSummary; error?: string } | null;
      if (!response.ok || !result?.ok || !result.profile) {
        throw new Error(result?.error || `Recap import failed (HTTP ${response.status}).`);
      }
      onImported({ ...result.profile, watchTriggerCount: result.profile.watchTriggers.length });
      setFilePath("");
      setFeedback({ error: false, text: "Recap imported." });
      await onSnapshotRefresh();
    } catch (error) {
      setFeedback({ error: true, text: error instanceof Error ? error.message : "Recap import failed." });
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  return (
    <div className={`${PANEL} min-w-0 space-y-2 p-3.5`}>
      <input ref={picker} type="file" accept=".json,application/json" aria-label="Recap JSON file" className="hidden" onChange={(event) => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (file) void submit(file);
      }} />
      <button
        type="button"
        disabled={busy}
        onClick={() => picker.current?.click()}
        onDragOver={(event) => { event.preventDefault(); if (!busy) setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          const file = event.dataTransfer.files[0];
          if (file) void submit(file);
        }}
        className={`${BUTTON} w-full border-dashed px-2 text-center ${dragging ? "border-emerald-400/60 bg-emerald-400/10 text-emerald-200" : ""}`}
      >
        <Upload aria-hidden="true" className="h-4 w-4 shrink-0" />
        <span className="min-w-0 [overflow-wrap:anywhere]">{busy ? "Importing Recap..." : "Import agent-live-harness-preset-v1 (harness-preset.json) or ReportV2"}</span>
      </button>
      {isLocalhost && !maskPrivate && (
        <form className="flex min-w-0 flex-wrap items-center gap-2" onSubmit={(event) => {
          event.preventDefault();
          if (filePath.trim()) void submit({ filePath: filePath.trim() });
        }}>
          <input type="text" aria-label="Local Recap file path" placeholder="Local JSON file path" value={filePath} onChange={(event) => setFilePath(event.target.value)} disabled={busy} className="min-h-11 min-w-0 flex-1 basis-36 rounded-md border border-white/[0.08] bg-[#08080a] px-2.5 font-mono text-xs text-zinc-200" />
          <button type="submit" className={BUTTON} disabled={busy || !filePath.trim()}>Import path</button>
        </form>
      )}
      {feedback && <p role={feedback.error ? "alert" : "status"} className={`break-words text-xs ${feedback.error ? "text-red-300" : "text-emerald-300"}`}>{maskPrivate && feedback.error ? "Recap import failed. Check the JSON file and try again." : feedback.text}</p>}
    </div>
  );
}
