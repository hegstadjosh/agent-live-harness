import { existsSync } from "node:fs";
import { getDefaultDbPath, openHarnessDb } from "@/lib/engine/db";
import { createLiveGateway, SpendCapError } from "@/lib/engine/gateway";
import { runStage4Briefing } from "@/lib/engine/stage4-live";
import { getLiveSnapshot } from "@/lib/engine/store";

export const dynamic = "force-dynamic";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Cache-Control": "no-store",
};

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function GET() {
  const snapshot = getLiveSnapshot();
  return Response.json(
    {
      ok: true,
      mode: snapshot.mode,
      briefing: snapshot.briefing,
    },
    { status: 200, headers: CORS_HEADERS },
  );
}

export async function POST() {
  const daemonUrl =
    process.env.HARNESS_DAEMON_URL || "http://127.0.0.1:4318";
  try {
    const res = await fetch(`${daemonUrl}/api/briefing`, {
      method: "POST",
      signal: AbortSignal.timeout(15_000),
    });
    if (res.ok) {
      const json = (await res.json()) as Record<string, unknown>;
      return Response.json(json, { status: 200, headers: CORS_HEADERS });
    }
  } catch {
    // Fall through to direct SQLite or demo snapshot
  }

  const dbPath = getDefaultDbPath();
  if (existsSync(/*turbopackIgnore: true*/ dbPath)) {
    let db = null;
    try {
      db = openHarnessDb(dbPath);
      const gateway = createLiveGateway({ db });
      const briefing = await runStage4Briefing(db, gateway);
      if (briefing) {
        return Response.json(
          { ok: true, mode: "live", briefing },
          { status: 200, headers: CORS_HEADERS },
        );
      }
    } catch (e) {
      if (e instanceof SpendCapError) {
        return Response.json(
          { ok: false, error: e.message },
          { status: 402, headers: CORS_HEADERS },
        );
      }
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  const fallback = getLiveSnapshot();
  return Response.json(
    { ok: true, mode: fallback.mode, briefing: fallback.briefing },
    { status: 200, headers: CORS_HEADERS },
  );
}
