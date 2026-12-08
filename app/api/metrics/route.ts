import { renderPrometheusMetrics } from "@/lib/engine/metrics";
import { getLiveSnapshot } from "@/lib/engine/store";
import type { LiveHarnessSnapshot } from "@/lib/engine/types";

export const dynamic = "force-dynamic";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Cache-Control": "no-store",
};

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function GET() {
  let snapshot: LiveHarnessSnapshot | null = null;
  const daemonUrl =
    process.env.HARNESS_DAEMON_URL || "http://127.0.0.1:4318";
  try {
    const res = await fetch(`${daemonUrl}/api/live`, {
      cache: "no-store",
      signal: AbortSignal.timeout(450),
    });
    if (res.ok) {
      const json = (await res.json()) as LiveHarnessSnapshot;
      if (json && Array.isArray(json.sessions)) {
        snapshot = json;
      }
    }
  } catch {
    // Use local SQLite / demo fallback
  }

  const body = renderPrometheusMetrics(snapshot ?? getLiveSnapshot());
  return new Response(body, {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
    },
  });
}
