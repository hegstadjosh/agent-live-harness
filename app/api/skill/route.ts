import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const dynamic = "force-dynamic";

const FALLBACK_SKILL_MD = `---
name: agent-live-harness
description: Run a 100% local live observability and predictive risk cockpit for Claude Code, Codex, Cursor, and Antigravity with direct Chat Recap historical import.
---

# Agent Live Harness

Visit https://agent-live-harness.vercel.app/docs for install instructions and https://agent-live-harness.vercel.app/live for the interactive demo.
`;

export async function GET() {
  let content = FALLBACK_SKILL_MD;
  try {
    const skillPath = join(
      process.cwd(),
      "skills",
      "agent-live-harness",
      "SKILL.md",
    );
    if (existsSync(/*turbopackIgnore: true*/ skillPath)) {
      content = readFileSync(/*turbopackIgnore: true*/ skillPath, "utf8");
    }
  } catch {
    // Fallback cleanly
  }

  return new Response(content, {
    status: 200,
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      "Content-Disposition": 'inline; filename="SKILL.md"',
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "public, max-age=300",
    },
  });
}
