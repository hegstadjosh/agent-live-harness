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
  const perSession = snapshot.sessions.map((s) => ({
    sessionId: s.sessionId,
    title: s.title,
    runtime: s.runtime,
    lastActivityAt: s.lastActivityAt,
    host: s.evidenceRefs?.host ?? "mac",
    scopeHint: s.evidenceRefs?.scopeHint ?? "company",
    policyCompliance: s.policyCompliance ?? null,
  }));

  return Response.json(
    {
      ok: true,
      mode: snapshot.mode,
      generatedAt: snapshot.generatedAt,
      summary: snapshot.policyCompliance ?? null,
      predictiveValidation: snapshot.predictiveValidation ?? null,
      sessions: perSession,
    },
    { status: 200, headers: CORS_HEADERS },
  );
}
