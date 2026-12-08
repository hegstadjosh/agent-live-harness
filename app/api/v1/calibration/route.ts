import {
  getCalibrationSummary,
  getDefaultDbPath,
  insertCalibrationLabels,
  listCalibrationLabels,
  openHarnessDb,
} from "@/lib/engine/db";
import type { CalibrationLabelInput } from "@/lib/engine/types";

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

export async function GET(request: Request) {
  const url = new URL(request.url);
  const limit = Number(url.searchParams.get("limit") || "100") || 100;
  let db = null;
  try {
    db = openHarnessDb(getDefaultDbPath());
    const summary = getCalibrationSummary(db);
    const labels = listCalibrationLabels(db, limit);
    return Response.json(
      { ok: true, summary, labels },
      { status: 200, headers: CORS_HEADERS },
    );
  } catch (err) {
    return Response.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : "Failed to read calibration labels",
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
    const body = (await request.json()) as
      | CalibrationLabelInput
      | CalibrationLabelInput[]
      | { labels?: CalibrationLabelInput[] };
    const items: CalibrationLabelInput[] = Array.isArray(body)
      ? body
      : Array.isArray((body as { labels?: CalibrationLabelInput[] })?.labels)
        ? ((body as { labels: CalibrationLabelInput[] }).labels)
        : body && typeof body === "object" && "sessionId" in body
          ? [body as CalibrationLabelInput]
          : [];

    if (!items.length) {
      return Response.json(
        { ok: false, error: "Provide a calibration label object or { labels: [...] } array." },
        { status: 400, headers: CORS_HEADERS },
      );
    }

    db = openHarnessDb(getDefaultDbPath());
    const inserted = insertCalibrationLabels(db, items);
    const summary = getCalibrationSummary(db);
    return Response.json(
      { ok: true, insertedCount: inserted.length, inserted, summary },
      { status: 200, headers: CORS_HEADERS },
    );
  } catch (err) {
    return Response.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : "Invalid calibration payload",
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
