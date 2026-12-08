import { getDefaultDbPath, openHarnessDb } from "@/lib/engine/db";
import {
  importRecapFileIntoDb,
  loadImportedRecapProfile,
  saveRecapPayloadToDb,
} from "@/lib/engine/recap-import";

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
  let db = null;
  try {
    db = openHarnessDb(getDefaultDbPath());
    const profile = loadImportedRecapProfile(db);
    if (!profile) {
      return Response.json(
        { ok: true, imported: false, profile: null },
        { status: 200, headers: CORS_HEADERS },
      );
    }
    const { historicalSamples, ...summary } = profile;
    return Response.json(
      {
        ok: true,
        imported: true,
        profile: {
          ...summary,
          historicalSamplesCount: historicalSamples.length,
        },
      },
      { status: 200, headers: CORS_HEADERS },
    );
  } catch (err) {
    return Response.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : "Failed to read Recap profile",
      },
      { status: 500, headers: CORS_HEADERS },
    );
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

export async function POST(request: Request) {
  let db = null;
  try {
    const body = (await request.json()) as Record<string, unknown>;
    db = openHarnessDb(getDefaultDbPath());
    const profile =
      typeof body?.filePath === "string" && body.filePath.trim()
        ? importRecapFileIntoDb(db, body.filePath.trim())
        : saveRecapPayloadToDb(db, body);
    const { historicalSamples, ...summary } = profile;
    return Response.json(
      {
        ok: true,
        imported: true,
        profile: {
          ...summary,
          historicalSamplesCount: historicalSamples.length,
        },
      },
      { status: 200, headers: CORS_HEADERS },
    );
  } catch (err) {
    return Response.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : "Invalid Chat Recap payload",
      },
      { status: 400, headers: CORS_HEADERS },
    );
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}
