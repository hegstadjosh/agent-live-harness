"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import Link from "next/link";
import { ArrowRight, ArrowUpRight, Lock, Terminal } from "lucide-react";
import { useLiveSnapshot } from "@/components/cockpit/useLiveSnapshot";
import { CopyButton, RuntimeBadge } from "@/components/ui/OpticalPrimitives";
import { formatIdle } from "@/components/ui/tokens";
import type { SessionEvidenceRefs } from "@/lib/engine/types";

const GITHUB_REPO = "https://github.com/hegstadjosh/agent-live-harness";

const CONNECT_COMMANDS = [
  {
    id: "setup",
    label: "Setup & Harvest",
    cmd: `git clone ${GITHUB_REPO}.git && cd agent-live-harness && npm ci && npm run setup`,
    hint: "Scan local agent logs, workspaces, and CLAUDE.md or AGENTS.md files.",
  },
  {
    id: "recap",
    label: "Import Chat Recap",
    cmd: "node ./bin/agent-live-harness.mjs import ~/Downloads/harness-preset.json",
    hint: "Carry your confirmed projects and guardrails over from an agent-live-harness-preset-v1 file.",
  },
  {
    id: "skill",
    label: "Install Shareable Skill",
    cmd: "mkdir -p ~/.agents/skills/agent-live-harness\ncurl -fsSL https://agent-live-harness.vercel.app/api/skill -o ~/.agents/skills/agent-live-harness/SKILL.md",
    hint: "Save the portable skill where your agent can load it.",
  },
] as const;

export function LocalConnect({ className = "" }: { className?: string }) {
  const id = useId();
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  const [selected, setSelected] = useState(0);
  const command = CONNECT_COMMANDS[selected];

  function moveTab(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const last = CONNECT_COMMANDS.length - 1;
    let next: number;
    switch (event.key) {
      case "ArrowLeft": next = index === 0 ? last : index - 1; break;
      case "ArrowRight": next = index === last ? 0 : index + 1; break;
      case "Home": next = 0; break;
      case "End": next = last; break;
      default: return;
    }
    event.preventDefault();
    setSelected(next);
    tabs.current[next]?.focus();
  }

  return (
    <div className={`ah-panel min-w-0 overflow-hidden ${className}`}>
      <div className="flex items-center gap-1.5 border-b border-white/[0.07] bg-[#0c0c0f] px-3.5 py-2 font-mono text-[11px] text-zinc-400">
        <Terminal className="h-3.5 w-3.5" />
        Local Connect
      </div>
      <div role="tablist" aria-label="Local connect commands" className="flex flex-wrap gap-1 border-b border-white/[0.07] p-2">
        {CONNECT_COMMANDS.map((item, index) => (
          <button
            key={item.id}
            id={`${id}-${item.id}`}
            ref={(node) => { tabs.current[index] = node; }}
            type="button"
            role="tab"
            aria-selected={selected === index}
            aria-controls={`${id}-panel-${item.id}`}
            tabIndex={selected === index ? 0 : -1}
            onClick={() => setSelected(index)}
            onKeyDown={(event) => moveTab(event, index)}
            className={`min-h-8 cursor-pointer rounded-[5px] px-2 text-left text-xs font-medium transition-colors ${
              selected === index
                ? "bg-[#1b1b20] text-zinc-100"
                : "text-zinc-400 hover:bg-[#141418] hover:text-zinc-100"
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>
      {CONNECT_COMMANDS.map((item) => (
        <div
          key={item.id}
          id={`${id}-panel-${item.id}`}
          role="tabpanel"
          aria-labelledby={`${id}-${item.id}`}
          hidden={item !== command}
        >
          <div className="flex min-w-0 items-start justify-between gap-2 bg-[#060608] p-3">
            <code className="min-w-0 whitespace-pre-wrap break-all font-mono text-xs text-zinc-200">{item.cmd}</code>
            <CopyButton text={item.cmd} label="Copy" />
          </div>
          <div className="space-y-1 px-3.5 py-2.5 text-xs leading-relaxed text-zinc-400">
            <p>{item.hint}</p>
            {item.id === "setup" && (
              <p>
                Run <code>npm run harness</code> to start the cockpit.{" "}
                <a href={GITHUB_REPO} className="underline underline-offset-2 hover:text-white">View on GitHub</a>
              </p>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

function shipmentReceipts(evidence?: SessionEvidenceRefs) {
  if (!evidence || evidence.fulfillmentSignal !== "shipped_milestones") return [];
  const scope = evidence.projectSlug ?? evidence.branches[0] ?? "";
  return [
    ...evidence.prNumbers.map((pr) => ({
      key: `pr:${scope}:${pr}`,
      label: `PR #${pr}`,
      full: `Pull request #${pr}`,
    })),
    ...(evidence.commitShas ?? []).map((sha) => ({
      key: `commit:${sha}`,
      label: `Commit ${sha.slice(0, 7)}`,
      full: sha,
    })),
    ...evidence.deployedUrls.map((url) => ({
      key: `url:${url}`,
      label: `URL ${url.replace(/^https?:\/\//, "")}`,
      full: url,
    })),
    ...evidence.notionPageIds.map((id) => ({
      key: `notion:${id}`,
      label: `Notion ${id.slice(0, 8)}`,
      full: id,
    })),
  ];
}

export function LandingPage() {
  const { snapshot } = useLiveSnapshot(4000);
  const [isLocalhost, setIsLocalhost] = useState(false);

  useEffect(() => {
    setIsLocalhost(["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname));
  }, []);

  const isLive = snapshot.mode === "live";
  const activeRoots = snapshot.sessions.filter(
    (session) =>
      !session.parentSessionId && session.status !== "completed" && session.status !== "idle",
  ).length;
  const rows = snapshot.sessions.map((session) => {
    const visible = isLocalhost || !session.isQuarantined;
    return {
      session,
      visible,
      receipts: visible ? shipmentReceipts(session.evidenceRefs) : [],
      replan: visible && session.spiralEscalation?.active === true &&
        session.spiralEscalation.badgeLabel === "Re-plan Candidate",
    };
  });
  const receiptCount = new Set(rows.flatMap((row) => row.receipts.map(({ key }) => key))).size;
  const previewRows = rows
    .sort(
      (a, b) =>
        Number(b.visible) - Number(a.visible) ||
        Number(b.replan) - Number(a.replan) ||
        Number(b.receipts.length > 0) - Number(a.receipts.length > 0) ||
        Date.parse(b.session.lastActivityAt) - Date.parse(a.session.lastActivityAt),
    )
    .slice(0, 3);
  const compliance = snapshot.policyCompliance;
  const kpis = [
    { label: "Active Roots", value: activeRoots },
    { label: "Shipped Receipts", value: receiptCount },
    {
      label: "Policy Clean",
      value: compliance?.evaluatedSessions ? `${Math.round(compliance.cleanPct)}%` : "Pending",
    },
    { label: "Recap Watchlist", value: snapshot.recapProfile?.watchTriggerCount ?? "None" },
  ];

  return (
    <div className="w-full overflow-x-hidden bg-[#09090b]">
      <section className="mx-auto max-w-[1360px] px-4 pt-10 pb-14 sm:px-6 lg:pt-14 lg:pb-20">
        <div className="grid grid-cols-1 gap-10 lg:grid-cols-12 lg:grid-rows-[auto_1fr] lg:items-start lg:gap-y-6">
          <div className="min-w-0 space-y-6 lg:col-span-5">
            <div className="space-y-3">
              <h1 className="text-3xl font-semibold tracking-[-0.03em] text-zinc-50 sm:text-4xl lg:text-[46px] lg:leading-[1.06]">
                See what your agents shipped.
              </h1>
              <p className="max-w-lg text-[15px] leading-relaxed text-zinc-300">
                Track pull requests, commits, deploys, and guardrail checks across Claude Code,
                Codex, and Antigravity in one local cockpit.
              </p>
            </div>

            <Link
              href="/live"
              className="inline-flex h-10 items-center justify-center gap-2 rounded-[7px] bg-zinc-100 px-4 text-[13px] font-semibold text-zinc-950 transition-colors hover:bg-white"
            >
              <span>Open Cockpit</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </Link>
          </div>

          <div className="min-w-0 space-y-2 lg:col-span-5 lg:row-start-2">
            <LocalConnect />
            <Link href="/docs#setup" className="text-xs text-zinc-300 underline underline-offset-2 hover:text-white">Setup guide</Link>
          </div>

          <div className="ah-panel min-w-0 overflow-hidden lg:col-span-7 lg:col-start-6 lg:row-span-2 lg:row-start-1">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.08] bg-[#111115] px-4 py-3 font-mono text-[11px]">
              <div className="flex min-w-0 items-center gap-2.5">
                <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${isLive ? "bg-emerald-500" : "bg-zinc-400"}`} />
                <span className="shrink-0 font-medium text-zinc-200">{isLive ? "Live preview" : "Demo preview"}</span>
                <span className="truncate text-zinc-400">{snapshot.hostLabel}</span>
              </div>
              <Link href="/live" className="inline-flex items-center gap-1 text-zinc-300 hover:text-white">
                Full Cockpit
                <ArrowUpRight className="h-3.5 w-3.5" />
              </Link>
            </div>

            <dl className="grid grid-cols-2 gap-px border-b border-white/[0.07] bg-white/[0.07] sm:grid-cols-4">
              {kpis.map(({ label, value }) => (
                <div key={label} className="space-y-0.5 bg-[#0e0e11] px-3.5 py-3">
                  <dt className="text-[11px] font-medium text-zinc-400">{label}</dt>
                  <dd className="font-mono text-lg font-semibold tabular-nums text-zinc-100">{value}</dd>
                </div>
              ))}
            </dl>

            <div className="divide-y divide-white/[0.06] bg-[#0b0b0e]">
              {previewRows.map(({ session, visible, receipts, replan }) => {
                const evidence = session.evidenceRefs;
                const workspace = evidence?.projectSlug || session.repoHint.split("/").filter(Boolean).at(-1);
                const policy = session.policyCompliance;
                const visibleReceipts = receipts.slice(0, 4);
                return (
                  <Link
                    key={session.sessionId}
                    href={visible ? `/live?session=${encodeURIComponent(session.sessionId)}` : "/live"}
                    className="block space-y-2 px-4 py-3.5 transition-colors hover:bg-[#131317]"
                  >
                    <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-zinc-400">
                      <RuntimeBadge runtime={session.runtime} compact />
                      {visible && workspace && <span className="truncate">{workspace}</span>}
                      <span className="ml-auto tabular-nums">{formatIdle(session.idleSec)}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
                      <span className="text-[13.5px] font-medium text-zinc-100">
                        {visible ? session.title : "Quarantined session"}
                      </span>
                      {replan && (
                        <span className="rounded border border-amber-400/25 bg-amber-400/10 px-1.5 py-0.5 text-[11px] font-medium text-amber-200">
                          Re-plan Candidate
                        </span>
                      )}
                    </div>

                    {visible ? (
                      <>
                        <p className="line-clamp-2 text-[12px] text-zinc-400">
                          {(replan && session.spiralEscalation?.mechanisticReason) ||
                            session.sessionSummary || session.whatHappenedNow}
                        </p>
                        <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
                          <span className={`rounded border border-white/10 px-1.5 py-0.5 ${
                            !policy ? "text-zinc-400" : policy.overallClean ? "text-emerald-300" : "text-amber-200"
                          }`}>
                            {policy ? policy.overallClean ? "Policy clean" : "Policy violation" : "Policy pending"}
                          </span>
                          {visibleReceipts.map((receipt) => (
                            <span key={receipt.key} title={receipt.full} className="max-w-full truncate rounded border border-white/10 bg-white/[0.04] px-1.5 py-0.5 text-zinc-300">
                              {receipt.label}
                            </span>
                          ))}
                          {receipts.length > visibleReceipts.length && (
                            <span className="text-zinc-400">+{receipts.length - visibleReceipts.length} receipts</span>
                          )}
                        </div>
                      </>
                    ) : (
                      <span className="inline-flex items-center gap-1.5 text-[11px] text-amber-300">
                        <Lock className="h-3 w-3" />
                        Sensitive details hidden
                      </span>
                    )}
                  </Link>
                );
              })}
            </div>
          </div>
        </div>
      </section>

    </div>
  );
}
