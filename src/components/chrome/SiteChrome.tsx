"use client";

import { useState } from "react";
import Link from "next/link";
import { ArrowRight, Menu, X } from "lucide-react";

interface NavItem {
  label: string;
  href: string;
  matchPath?: "/" | "/live" | "/docs";
}

const NAV_ITEMS: NavItem[] = [
  { label: "Cockpit", href: "/live", matchPath: "/live" },
  { label: "Architecture", href: "/#architecture" },
  { label: "Docs & MCP", href: "/docs", matchPath: "/docs" },
];

export function HarnessMark({ size = "md" }: { size?: "sm" | "md" }) {
  const dim = size === "sm" ? "h-7 w-7" : "h-8 w-8";
  const svgSize = size === "sm" ? 15 : 16;
  return (
    <span
      className={`relative inline-flex ${dim} shrink-0 items-center justify-center rounded-[7px] border border-white/[0.12] bg-[#141418]`}
    >
      <svg
        width={svgSize}
        height={svgSize}
        viewBox="0 0 18 18"
        fill="none"
        aria-hidden="true"
        className="shrink-0"
      >
        <path
          d="M2.5 6V2.5H6M12 2.5H15.5V6M15.5 12V15.5H12M6 15.5H2.5V12"
          stroke="#e4e4e7"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
        <rect x="6.5" y="6.5" width="5" height="5" rx="1" fill="#22c55e" />
      </svg>
    </span>
  );
}

export function SiteHeader({
  currentPath,
}: {
  currentPath: "/" | "/live" | "/docs";
}) {
  const [menuOpen, setMenuOpen] = useState(false);

  return (
    <header className="sticky top-0 z-40 w-full border-b border-white/[0.08] bg-[#09090b]/90 backdrop-blur-md">
      <div className="mx-auto flex h-14 max-w-[1360px] items-center justify-between gap-4 px-4 sm:px-6">
        <div className="flex items-center gap-7 min-w-0">
          <Link
            href="/"
            className="flex min-h-[40px] min-w-0 items-center gap-2.5 text-zinc-100 transition-opacity hover:opacity-85"
          >
            <HarnessMark size="sm" />
            <span className="truncate font-mono text-[13px] font-semibold tracking-tight text-zinc-100">
              Agent Harness
            </span>
          </Link>

          <nav
            aria-label="Primary navigation"
            className="hidden items-center gap-1 md:flex"
          >
            {NAV_ITEMS.map((item) => {
              const isActive = item.matchPath === currentPath;
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  aria-current={isActive ? "page" : undefined}
                  className={`inline-flex h-8 items-center whitespace-nowrap rounded-[6px] px-2.5 text-[13px] font-medium transition-colors ${
                    isActive
                      ? "bg-white/[0.07] text-zinc-50"
                      : "text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-100"
                  }`}
                >
                  {item.label}
                </Link>
              );
            })}
          </nav>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <Link
            href="/live"
            className="hidden h-8 items-center justify-center gap-1.5 whitespace-nowrap rounded-[7px] bg-zinc-100 px-3.5 text-[12px] font-semibold text-zinc-950 transition-colors hover:bg-white md:inline-flex"
          >
            <span>Open Cockpit</span>
            <ArrowRight className="h-3.5 w-3.5" />
          </Link>

          <button
            type="button"
            onClick={() => setMenuOpen((open) => !open)}
            aria-expanded={menuOpen}
            aria-label={menuOpen ? "Close navigation menu" : "Open navigation menu"}
            className="inline-flex h-10 min-h-[40px] w-10 min-w-[40px] items-center justify-center rounded-[7px] border border-white/[0.1] bg-[#141418] text-zinc-200 transition-colors hover:border-white/[0.2] md:hidden cursor-pointer"
          >
            {menuOpen ? <X className="h-4 w-4" /> : <Menu className="h-4 w-4" />}
          </button>
        </div>
      </div>

      {menuOpen && (
        <div className="border-t border-white/[0.08] bg-[#09090b] px-4 py-3 md:hidden">
          <nav aria-label="Mobile navigation" className="flex flex-col gap-1.5">
            {NAV_ITEMS.map((item) => {
              const isActive = item.matchPath === currentPath;
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  onClick={() => setMenuOpen(false)}
                  aria-current={isActive ? "page" : undefined}
                  className={`flex min-h-[44px] w-full items-center justify-between rounded-[7px] border px-3.5 py-2 text-sm font-medium transition-colors ${
                    isActive
                      ? "border-white/[0.14] bg-[#141418] text-zinc-50"
                      : "border-transparent text-zinc-300 hover:bg-[#141418] hover:text-white"
                  }`}
                >
                  <span>{item.label}</span>
                  <ArrowRight className="h-4 w-4 text-zinc-500" />
                </Link>
              );
            })}
          </nav>
        </div>
      )}
    </header>
  );
}

export function SiteFooter() {
  return (
    <footer className="border-t border-white/[0.08] bg-[#09090b] text-zinc-400">
      <div className="mx-auto max-w-[1360px] px-4 py-10 sm:px-6">
        <div className="grid grid-cols-1 gap-8 md:grid-cols-12">
          <div className="min-w-0 space-y-3 md:col-span-5">
            <div className="flex items-center gap-2.5">
              <HarnessMark size="sm" />
              <span className="font-mono text-[13px] font-semibold tracking-tight text-zinc-100">
                Agent Harness
              </span>
            </div>
            <p className="max-w-md text-[13px] leading-relaxed text-zinc-400">
              A local cockpit for Claude Code, Codex, and Antigravity. Follow
              agent handoffs, check shipment receipts, and catch recurring
              failures with your Chat Recap watchlist.
            </p>
          </div>

          <div className="min-w-0 space-y-2.5 md:col-span-3">
            <div className="font-mono text-[11px] font-medium uppercase tracking-wider text-zinc-500">
              Surfaces
            </div>
            <ul className="space-y-2 text-[13px]">
              <li>
                <Link href="/live" className="text-zinc-400 transition-colors hover:text-zinc-100">
                  Live Cockpit
                </Link>
              </li>
              <li>
                <Link href="/#architecture" className="text-zinc-400 transition-colors hover:text-zinc-100">
                  Pipeline Architecture
                </Link>
              </li>
              <li>
                <Link href="/docs" className="text-zinc-400 transition-colors hover:text-zinc-100">
                  Technical Reference &amp; MCP
                </Link>
              </li>
            </ul>
          </div>

          <div className="min-w-0 space-y-2.5 md:col-span-4">
            <div className="font-mono text-[11px] font-medium uppercase tracking-wider text-zinc-500">
              Integrations
            </div>
            <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 font-mono text-[12px] text-zinc-400">
              <span>Claude Code</span>
              <span>MCP /api/mcp</span>
              <span>Codex CLI</span>
              <span>Metrics /api/metrics</span>
              <span>Antigravity</span>
              <span>Terminal status feed</span>
            </div>
          </div>
        </div>

        <div className="mt-8 flex flex-col gap-2 border-t border-white/[0.06] pt-6 font-mono text-[11px] text-zinc-500 sm:flex-row sm:items-center sm:justify-between">
          <span>Local SQLite with transcript redaction</span>
          <span>127.0.0.1:4318 loopback / Vercel demo stream</span>
        </div>
      </div>
    </footer>
  );
}
