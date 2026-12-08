import { getDefaultDbPath, openHarnessDb, saveSetupProfile } from "@/lib/engine/db";
import { parseCuratedSetup, readSetup } from "@/lib/engine/setup-harvest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = { "Cache-Control": "no-store" };

function crossOriginRequest(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site");
  return site === "cross-site" || site === "same-site";
}

export async function GET(request: Request) {
  if (crossOriginRequest(request)) {
    return Response.json({ ok: false, error: "Setup requests must use the same origin" }, { status: 403, headers });
  }
  let db;
  try {
    db = openHarnessDb(getDefaultDbPath());
    const fresh = new URL(request.url).searchParams.get("harvest") === "1";
    return Response.json(readSetup(db, fresh), { headers });
  } catch {
    return Response.json({ ok: false, error: "Could not read setup profile" }, { status: 500, headers });
  } finally {
    db?.close();
  }
}

export async function POST(request: Request) {
  if (crossOriginRequest(request)) {
    return Response.json({ ok: false, error: "Setup requests must use the same origin" }, { status: 403, headers });
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400, headers });
  }
  const profile = parseCuratedSetup(body);
  if (!profile) {
    return Response.json({ ok: false, error: "Invalid setup profile" }, { status: 400, headers });
  }

  let db;
  try {
    db = openHarnessDb(getDefaultDbPath());
    saveSetupProfile(db, profile);
    return Response.json({ ok: true, profile }, { headers });
  } catch {
    return Response.json({ ok: false, error: "Could not save setup profile" }, { status: 500, headers });
  } finally {
    db?.close();
  }
}
