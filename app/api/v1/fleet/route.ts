import { getLiveSnapshot } from "@/lib/engine/store";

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
  const snapshot = getLiveSnapshot();
  return Response.json(
    { ok: true, snapshot },
    { status: 200, headers: CORS_HEADERS },
  );
}
