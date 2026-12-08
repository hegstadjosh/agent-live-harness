import {
  getSettingsFromStore,
  saveSettingsToStore,
} from "@/lib/engine/store";
import type { HarnessSettings } from "@/lib/engine/types";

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
  const settings = getSettingsFromStore();
  return Response.json({ ok: true, settings }, { status: 200, headers: CORS_HEADERS });
}

export async function POST(request: Request) {
  let body: Partial<HarnessSettings>;
  try {
    const parsed = (await request.json()) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return Response.json(
        { ok: false, error: "Settings payload must be a JSON object" },
        { status: 400, headers: CORS_HEADERS },
      );
    }
    body = parsed as Partial<HarnessSettings>;
  } catch {
    return Response.json(
      { ok: false, error: "Invalid JSON body" },
      { status: 400, headers: CORS_HEADERS },
    );
  }

  const settings = saveSettingsToStore(body);

  // Best-effort sync to local daemon if active
  const daemonUrl =
    process.env.HARNESS_DAEMON_URL || "http://127.0.0.1:4318";
  try {
    await fetch(`${daemonUrl}/api/settings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(settings),
      signal: AbortSignal.timeout(450),
    });
  } catch {
    // Daemon offline or running on serverless
  }

  return Response.json(
    { ok: true, settings },
    { status: 200, headers: CORS_HEADERS },
  );
}
