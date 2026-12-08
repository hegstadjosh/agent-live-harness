import { getLiveSnapshot } from "@/lib/engine/store";
import type {
  LiveHarnessSnapshot,
  RuntimeSource,
  SessionStatus,
} from "@/lib/engine/types";

export const dynamic = "force-dynamic";

const MCP_PROTOCOL_VERSION = "2025-03-26";
const MCP_SERVER_INFO = {
  name: "agent-live-harness-semantic-mcp",
  version: "1.0.0",
};

const SEMANTIC_MCP_TOOLS = [
  {
    name: "get_semantic_fleet",
    description:
      "List tracked coding agent sessions with Stage 2 semantic posteriors, derailment risk, status, and thread metadata.",
    inputSchema: {
      type: "object",
      properties: {
        runtime: {
          type: "string",
          enum: ["claude_code", "codex", "antigravity"],
          description: "Optional filter by runtime.",
        },
        status: {
          type: "string",
          enum: [
            "active",
            "needs_human",
            "drift_alert",
            "loop_alert",
            "idle",
            "completed",
          ],
          description: "Optional filter by live status.",
        },
        includeQuarantined: {
          type: "boolean",
          description: "Whether to include quarantined sessions (default false).",
        },
      },
    },
  },
  {
    name: "get_drift_and_collisions",
    description:
      "Return Stage 3 thread collision alerts, overlapping root sessions, JS-divergence drift scores, and calibrated derailment hazard summary.",
    inputSchema: {
      type: "object",
      properties: {
        minRiskPct: {
          type: "number",
          description: "Minimum derailmentRisk (0..100) threshold for flagged sessions.",
        },
      },
    },
  },
  {
    name: "get_steering_telemetry",
    description:
      "Return operator loaded indices, steering summary, runtime Wilson-CI benchmarks, stakes-vs-effort points, and Stage 4 rule prescriptions.",
    inputSchema: {
      type: "object",
      properties: {
        runtime: {
          type: "string",
          enum: ["claude_code", "codex", "antigravity"],
          description: "Optional filter on runtime benchmark and scatter rows.",
        },
      },
    },
  },
  {
    name: "inspect_session_receipts",
    description:
      "Inspect a single session by sessionId (or titleMatch), returning verified verbatim human spans, recent semantic windows, and DAG edges.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "Exact sessionId to inspect.",
        },
        titleMatch: {
          type: "string",
          description: "Case-insensitive substring match against session title.",
        },
      },
    },
  },
];

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id",
  "Cache-Control": "no-store",
};

function makeSuccess(id: string | number | null, result: unknown) {
  return { jsonrpc: "2.0" as const, id, result };
}

function makeError(
  id: string | number | null,
  code: number,
  message: string,
) {
  return { jsonrpc: "2.0" as const, id, error: { code, message } };
}

function makeToolResult(payload: unknown, isError = false) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    isError,
  };
}

async function resolveCurrentSnapshot(): Promise<LiveHarnessSnapshot> {
  if (process.env.HARNESS_DB_PATH && !process.env.HARNESS_DAEMON_URL) {
    return getLiveSnapshot();
  }
  const daemonUrl =
    process.env.HARNESS_DAEMON_URL || "http://127.0.0.1:4318";
  try {
    const res = await fetch(`${daemonUrl}/api/live`, {
      cache: "no-store",
      signal: AbortSignal.timeout(350),
    });
    if (res.ok) {
      const json = (await res.json()) as LiveHarnessSnapshot;
      if (json && Array.isArray(json.sessions)) {
        return { ...json, daemonOnline: true };
      }
    }
  } catch {
    // Fall back to direct SQLite / demo snapshot
  }
  return getLiveSnapshot();
}

function executeSemanticTool(
  id: string | number | null,
  name: string,
  args: Record<string, unknown>,
  snapshot: LiveHarnessSnapshot,
) {
  if (name === "get_semantic_fleet") {
    const runtime =
      typeof args.runtime === "string"
        ? (args.runtime as RuntimeSource)
        : undefined;
    const status =
      typeof args.status === "string"
        ? (args.status as SessionStatus)
        : undefined;
    const includeQuarantined = args.includeQuarantined === true;

    const filtered = snapshot.sessions.filter((s) => {
      if (!includeQuarantined && s.isQuarantined) return false;
      if (runtime && s.runtime !== runtime) return false;
      if (status && s.status !== status) return false;
      return true;
    });

    return makeSuccess(
      id,
      makeToolResult({
        mode: snapshot.mode,
        generatedAt: snapshot.generatedAt,
        daemonOnline: snapshot.daemonOnline,
        fleetCounts: snapshot.fleetCounts,
        totalMatching: filtered.length,
        sessions: filtered.map((s) => ({
          sessionId: s.sessionId,
          runtime: s.runtime,
          title: s.title,
          repoHint: s.repoHint,
          status: s.status,
          idleSec: s.idleSec,
          threadId: s.threadId,
          threadLabel: s.threadLabel,
          parentSessionId: s.parentSessionId,
          whatHappenedNow: s.whatHappenedNow,
          workflowFrictionCue: s.workflowFrictionCue,
          scores: s.scores,
        })),
      }),
    );
  }

  if (name === "get_drift_and_collisions") {
    const minRiskPct =
      typeof args.minRiskPct === "number" && Number.isFinite(args.minRiskPct)
        ? args.minRiskPct
        : snapshot.settings.alertThresholds.derailmentRiskPct;

    const collisionThreads = snapshot.threads.filter((t) => t.hasCollision);
    const collisionEdges = snapshot.edges.filter(
      (e) => e.edgeKind === "collision",
    );
    const flaggedSessions = snapshot.sessions
      .filter(
        (s) =>
          !s.isQuarantined &&
          (s.scores.derailmentRisk >= minRiskPct ||
            s.status === "drift_alert" ||
            s.status === "loop_alert"),
      )
      .sort((a, b) => b.scores.derailmentRisk - a.scores.derailmentRisk)
      .map((s) => ({
        sessionId: s.sessionId,
        runtime: s.runtime,
        title: s.title,
        status: s.status,
        derailmentRisk: s.scores.derailmentRisk,
        intentDrift: s.scores.intentDrift,
        spinOrApologyLoop: s.scores.spinOrApologyLoop,
        jsDriftPct: s.scores.jsDriftPct,
        workflowFrictionCue: s.workflowFrictionCue,
      }));

    return makeSuccess(
      id,
      makeToolResult({
        mode: snapshot.mode,
        generatedAt: snapshot.generatedAt,
        hazardCalibrationNote: snapshot.operatorSummary.hazardCalibrationNote,
        labeledTransitionsCount:
          snapshot.operatorSummary.labeledTransitionsCount,
        collisionCount: collisionThreads.length,
        collisionThreads,
        collisionEdges,
        flaggedCount: flaggedSessions.length,
        flaggedSessions,
      }),
    );
  }

  if (name === "get_steering_telemetry") {
    const runtime =
      typeof args.runtime === "string"
        ? (args.runtime as RuntimeSource)
        : undefined;

    const runtimeBenchmarks = runtime
      ? snapshot.runtimeBenchmarks.filter((r) => r.runtime === runtime)
      : snapshot.runtimeBenchmarks;
    const stakesEffort = runtime
      ? snapshot.stakesEffort.filter((p) => p.runtime === runtime)
      : snapshot.stakesEffort;

    return makeSuccess(
      id,
      makeToolResult({
        mode: snapshot.mode,
        generatedAt: snapshot.generatedAt,
        loadedComposite: snapshot.loadedComposite,
        operatorSummary: snapshot.operatorSummary,
        runtimeBenchmarks,
        stakesEffort,
        heatTimeline: snapshot.heatTimeline,
        spend: snapshot.spend,
        rulePrescriptions: snapshot.briefing?.rulePrescriptions ?? [],
        executiveSummary: snapshot.briefing?.executiveSummary ?? null,
      }),
    );
  }

  if (name === "inspect_session_receipts") {
    const sessionId =
      typeof args.sessionId === "string" ? args.sessionId.trim() : "";
    const titleMatch =
      typeof args.titleMatch === "string"
        ? args.titleMatch.trim().toLowerCase()
        : "";

    if (!sessionId && !titleMatch) {
      return makeError(
        id,
        -32602,
        "inspect_session_receipts requires sessionId or titleMatch",
      );
    }

    const found = snapshot.sessions.find((s) => {
      if (sessionId && s.sessionId === sessionId) return true;
      if (titleMatch && s.title.toLowerCase().includes(titleMatch)) return true;
      return false;
    });

    if (!found) {
      return makeSuccess(
        id,
        makeToolResult(
          {
            found: false,
            message: `No session matched sessionId=${sessionId || "none"} titleMatch=${titleMatch || "none"}`,
          },
          true,
        ),
      );
    }

    const relatedEdges = snapshot.edges.filter(
      (e) =>
        e.parentSessionId === found.sessionId ||
        e.childSessionId === found.sessionId,
    );

    const safeSession =
      found.isQuarantined && snapshot.settings.quarantineWallboard
        ? {
            ...found,
            title: "[Quarantined session]",
            whatHappenedNow: "[Hidden by privacy quarantine]",
            notableSpans: [],
            recentWindows: [],
          }
        : found;

    return makeSuccess(
      id,
      makeToolResult({
        found: true,
        mode: snapshot.mode,
        generatedAt: snapshot.generatedAt,
        session: safeSession,
        relatedEdges,
      }),
    );
  }

  return makeError(id, -32602, `Unknown tool: ${name}`);
}

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const endpoint = `${url.origin}/api/mcp`;

  return Response.json(
    {
      ok: true,
      protocolVersion: MCP_PROTOCOL_VERSION,
      serverInfo: MCP_SERVER_INFO,
      transport: "http-jsonrpc-2.0",
      endpoint,
      tools: SEMANTIC_MCP_TOOLS,
      instructions: {
        initialize: `POST ${endpoint} with {"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`,
        listTools: `POST ${endpoint} with {"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`,
        callTool: `POST ${endpoint} with {"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_semantic_fleet","arguments":{}}}`,
      },
    },
    { status: 200, headers: CORS_HEADERS },
  );
}

export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json(
      makeError(null, -32700, "Parse error: invalid JSON"),
      { status: 400, headers: CORS_HEADERS },
    );
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return Response.json(
      makeError(null, -32600, "Invalid JSON-RPC 2.0 request object"),
      { status: 200, headers: CORS_HEADERS },
    );
  }

  const req = body as Record<string, unknown>;
  const id =
    typeof req.id === "string" || typeof req.id === "number" ? req.id : null;
  if (req.jsonrpc !== "2.0" || typeof req.method !== "string") {
    return Response.json(
      makeError(id, -32600, "Invalid JSON-RPC 2.0 envelope"),
      { status: 200, headers: CORS_HEADERS },
    );
  }

  const method = req.method;
  const params =
    req.params && typeof req.params === "object" && !Array.isArray(req.params)
      ? (req.params as Record<string, unknown>)
      : {};

  if (method === "initialize") {
    return Response.json(
      makeSuccess(id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: MCP_SERVER_INFO,
      }),
      { status: 200, headers: CORS_HEADERS },
    );
  }

  if (method === "notifications/initialized" || method === "ping") {
    return Response.json(makeSuccess(id, {}), {
      status: 200,
      headers: CORS_HEADERS,
    });
  }

  if (method === "tools/list") {
    return Response.json(makeSuccess(id, { tools: SEMANTIC_MCP_TOOLS }), {
      status: 200,
      headers: CORS_HEADERS,
    });
  }

  if (method === "tools/call") {
    const toolName =
      typeof params.name === "string" ? params.name.trim() : "";
    if (!toolName) {
      return Response.json(
        makeError(id, -32602, "Missing tool name in params.name"),
        { status: 200, headers: CORS_HEADERS },
      );
    }

    const args =
      params.arguments &&
      typeof params.arguments === "object" &&
      !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>)
        : {};
    const snapshot = await resolveCurrentSnapshot();
    const rpcResponse = executeSemanticTool(id, toolName, args, snapshot);
    return Response.json(rpcResponse, { status: 200, headers: CORS_HEADERS });
  }

  return Response.json(makeError(id, -32601, `Method not found: ${method}`), {
    status: 200,
    headers: CORS_HEADERS,
  });
}
