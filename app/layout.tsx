import type { Metadata, Viewport } from "next";
import { Inter, JetBrains_Mono } from "next/font/google";
import "./globals.css";

const inter = Inter({
  subsets: ["latin"],
  variable: "--font-sans",
  display: "swap",
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  variable: "--font-mono",
  display: "swap",
});

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#09090b",
};

export const metadata: Metadata = {
  metadataBase: new URL(
    process.env.VERCEL_PROJECT_PRODUCTION_URL
      ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
      : "https://agent-live-harness.vercel.app",
  ),
  title: "Agent Harness | Semantic Telemetry for Live Coding Agents",
  description:
    "4-stage live semantic telemetry across Claude Code, Codex, and Antigravity. Local redaction, 28-head Jev scoring, embedding collision radar, next-turn derailment hazard, Prometheus metrics, and native MCP.",
  openGraph: {
    title: "Agent Harness | Semantic Telemetry for Live Coding Agents",
    description:
      "Live 4-stage semantic telemetry cockpit for Claude Code, Codex, and Antigravity: drift & loop detection, ELKjs thread collision radar, operator steering diagnostics, and verified rule prescriptions.",
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    title: "Agent Harness | Semantic Telemetry for Live Coding Agents",
    description:
      "Live semantic mission control for Claude Code, Codex, and Antigravity. 4-stage pipeline, ELKjs collision radar, Recharts operator steering, Prometheus /api/metrics, and native MCP.",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className={`${inter.variable} ${jetbrainsMono.variable} dark`}>
      <body className="min-h-screen bg-[#09090b] text-zinc-100 antialiased selection:bg-zinc-100/20 selection:text-white">
        {children}
      </body>
    </html>
  );
}
