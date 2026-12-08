import { getDemoSnapshot } from "@/lib/engine/demo-snapshot";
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

async function tryLocalDaemonSnapshot(): Promise<LiveHarnessSnapshot | null> {
  if (process.env.HARNESS_DB_PATH && !process.env.HARNESS_DAEMON_URL) {
    return null;
  }
  const daemonUrl =
    process.env.HARNESS_DAEMON_URL || "http://127.0.0.1:4318";
  try {
    const res = await fetch(`${daemonUrl}/api/live`, {
      cache: "no-store",
      signal: AbortSignal.timeout(450),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as LiveHarnessSnapshot;
    if (json && Array.isArray(json.sessions) && json.fleetCounts) {
      return { ...json, daemonOnline: true };
    }
    return null;
  } catch {
    return null;
  }
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const forcedMode = url.searchParams.get("mode")?.trim();

  if (forcedMode === "demo") {
    const demo = getDemoSnapshot();
    return Response.json(demo, { status: 200, headers: CORS_HEADERS });
  }

  const fromDaemon = await tryLocalDaemonSnapshot();
  if (fromDaemon) {
    return Response.json(fromDaemon, { status: 200, headers: CORS_HEADERS });
  }

  const snapshot = getLiveSnapshot();
  return Response.json(snapshot, { status: 200, headers: CORS_HEADERS });
}
