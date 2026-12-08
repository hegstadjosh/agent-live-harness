"use client";

import React, { useState } from "react";
import { Check, Copy } from "lucide-react";
import type { RuntimeSource, SessionStatus } from "@/lib/engine/types";
import { clampIntPct, RUNTIME_META, STATUS_META } from "./tokens";

export function RuntimeBadge({
  runtime,
  compact = false,
}: {
  runtime: RuntimeSource;
  compact?: boolean;
}) {
  const meta = RUNTIME_META[runtime];
  if (compact) {
    return (
      <span
        title={meta.label}
        className="inline-flex items-center justify-center rounded-[4px] border border-white/[0.1] bg-white/[0.04] px-1.5 py-0.5 font-mono text-[10px] font-medium tracking-tight text-zinc-300 whitespace-nowrap"
      >
        {meta.code}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-medium tracking-tight text-zinc-300 whitespace-nowrap">
      <span className="inline-flex h-4 min-w-[20px] items-center justify-center rounded-[3px] border border-white/[0.1] bg-white/[0.04] px-1 text-[9.5px] font-semibold text-zinc-200">
        {meta.code}
      </span>
      <span>{meta.label}</span>
    </span>
  );
}

export function StatusBadge({ status }: { status: SessionStatus }) {
  const meta = STATUS_META[status];
  const isQuiet = status === "idle" || status === "completed";
  return (
    <span
      className={`inline-flex items-center gap-1.5 font-mono text-[11px] font-medium tracking-tight whitespace-nowrap ${meta.textClass}`}
    >
      <span
        className={`h-1.5 w-1.5 rounded-full shrink-0 ${
          isQuiet
            ? "border border-zinc-500 bg-transparent"
            : meta.dotClass
        } ${status === "active" ? "ah-pulse-dot" : ""}`}
      />
      <span>{meta.label}</span>
    </span>
  );
}

export function RiskMeter({
  label,
  value,
  threshold,
  compact = false,
}: {
  label: string;
  value: number;
  threshold?: number;
  compact?: boolean;
}) {
  const pct = clampIntPct(value);
  const breached = threshold !== undefined && pct >= threshold;
  const barColor =
    pct >= 72 || breached
      ? "bg-red-500"
      : pct >= 52
        ? "bg-amber-400"
        : "bg-zinc-400";
  const textColor =
    pct >= 72 || breached
      ? "text-red-400"
      : pct >= 52
        ? "text-amber-400"
        : "text-zinc-200";

  return (
    <div className="flex flex-col gap-1.5 min-w-0">
      <div className="flex items-center justify-between gap-2 text-[11px]">
        <span className="truncate text-zinc-400 font-medium">{label}</span>
        <span className={`font-mono font-semibold tabular-nums shrink-0 ${textColor}`}>
          {pct}%
        </span>
      </div>
      <div
        className={`relative w-full overflow-hidden rounded-[2px] bg-white/[0.06] ${
          compact ? "h-[3px]" : "h-[4px]"
        }`}
      >
        <div
          className={`h-full transition-all duration-200 ${barColor}`}
          style={{ width: `${pct}%` }}
        />
        {threshold !== undefined && (
          <div
            aria-hidden="true"
            title={`Alert threshold: ${clampIntPct(threshold)}%`}
            className="absolute top-0 bottom-0 w-px bg-white/45"
            style={{ left: `${clampIntPct(threshold)}%` }}
          />
        )}
      </div>
    </div>
  );
}

export function CopyButton({
  text,
  label = "Copy",
  copiedLabel = "Copied",
  className = "",
}: {
  text: string;
  label?: string;
  copiedLabel?: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard API unavailable
    }
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      className={`inline-flex min-h-[36px] items-center justify-center gap-1.5 rounded-[7px] border border-white/[0.12] bg-[#141418] px-3 py-1.5 font-mono text-[11px] font-medium text-zinc-200 transition-colors hover:border-white/[0.22] hover:bg-[#1b1b20] hover:text-white cursor-pointer shrink-0 ${className}`}
    >
      {copied ? (
        <>
          <Check className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
          <span className="text-emerald-400">{copiedLabel}</span>
        </>
      ) : (
        <>
          <Copy className="h-3.5 w-3.5 text-zinc-400 shrink-0" />
          <span>{label}</span>
        </>
      )}
    </button>
  );
}
