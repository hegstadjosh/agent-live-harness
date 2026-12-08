import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { extractSessionEvidenceRefs } from "./evidence";
import type {
  CalibrationLabelInput,
  CalibrationLabelRecord,
  CalibrationSummary,
  HarnessSettings,
  HarnessSetupProfile,
  JevLivePosteriors,
  RedactionSummary,
  RuntimeSource,
  SessionEdge,
  SessionEvidenceRefs,
  SessionPolicyCompliance,
  SessionStatus,
  SpendSummary,
  Stage4FleetBriefing,
  VerbatimSpan,
  WorkThreadCluster,
} from "./types";
import { DEFAULT_HARNESS_SETTINGS } from "./types";

export function getDefaultDbPath(): string {
  return (
    process.env.HARNESS_DB_PATH ||
    join(process.cwd(), ".data", "live-harness.sqlite")
  );
}

export interface SessionRow {
  session_id: string;
  runtime: RuntimeSource;
  source_path: string;
  byte_offset: number;
  last_ordinal: number;
  title: string;
  repo_hint: string;
  cwd: string;
  model: string;
  branch: string;
  status: SessionStatus;
  started_at: string;
  last_activity_at: string;
  human_turns: number;
  ai_turns: number;
  tool_calls: number;
  shell_errors: number;
  compactions: number;
  parent_session_id: string | null;
  thread_id: string | null;
  is_quarantined: number;
  redaction_json: string;
  embedding_json: string | null;
  session_summary?: string | null;
  session_summary_hash?: string | null;
  evidence_refs_json?: string | null;
  policy_compliance_json?: string | null;
  updated_at?: string;
}

export interface WindowObservationRow {
  id?: number;
  session_id: string;
  window_seq: number;
  content_hash: string;
  turn_start: number;
  turn_end: number;
  observed_at: string;
  what_happened: string;
  entity_cues_json: string;
  workflow_friction_cue: string;
  config_edits_json: string;
  notable_spans_json: string;
  posteriors_json: string;
  is_quarantined: number;
  js_drift: number;
  derailment_risk: number;
  next_turn_had_repair: number | null;
  next_turn_had_clash: number | null;
  human_chars: number;
  ai_chars: number;
  tool_call_count: number;
  shell_error_count: number;
  raw_excerpt: string;
}

export interface SpendLedgerEntry {
  recordedAt?: string;
  stage: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  usd: number;
}

export interface CachedEmbeddingRecord {
  summaryHash: string;
  vector: number[];
}

function enforcePermissions(dbPath: string): void {
  if (dbPath === ":memory:") return;
  try {
    if (existsSync(/*turbopackIgnore: true*/ dbPath)) {
      chmodSync(/*turbopackIgnore: true*/ dbPath, 0o600);
    }
  } catch {
    // Best effort on restrictive filesystems
  }
}

export function initSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      session_id TEXT PRIMARY KEY,
      runtime TEXT,
      source_path TEXT,
      byte_offset INTEGER,
      last_ordinal INTEGER,
      title TEXT,
      repo_hint TEXT,
      cwd TEXT,
      model TEXT,
      branch TEXT,
      status TEXT,
      started_at TEXT,
      last_activity_at TEXT,
      human_turns INTEGER,
      ai_turns INTEGER,
      tool_calls INTEGER,
      shell_errors INTEGER,
      compactions INTEGER,
      parent_session_id TEXT,
      thread_id TEXT,
      is_quarantined INTEGER,
      redaction_json TEXT,
      embedding_json TEXT,
      session_summary TEXT,
      session_summary_hash TEXT,
      evidence_refs_json TEXT,
      policy_compliance_json TEXT,
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS session_edges (
      parent_session_id TEXT,
      child_session_id TEXT,
      edge_kind TEXT,
      similarity REAL,
      label TEXT,
      PRIMARY KEY (parent_session_id, child_session_id, edge_kind)
    );

    CREATE TABLE IF NOT EXISTS window_observations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT,
      window_seq INTEGER,
      content_hash TEXT,
      turn_start INTEGER,
      turn_end INTEGER,
      observed_at TEXT,
      what_happened TEXT,
      entity_cues_json TEXT,
      workflow_friction_cue TEXT,
      config_edits_json TEXT,
      notable_spans_json TEXT,
      posteriors_json TEXT,
      is_quarantined INTEGER,
      js_drift REAL,
      derailment_risk INTEGER,
      next_turn_had_repair INTEGER,
      next_turn_had_clash INTEGER,
      human_chars INTEGER,
      ai_chars INTEGER,
      tool_call_count INTEGER,
      shell_error_count INTEGER,
      raw_excerpt TEXT,
      UNIQUE(session_id, window_seq)
    );

    CREATE TABLE IF NOT EXISTS threads (
      thread_id TEXT PRIMARY KEY,
      label TEXT,
      summary TEXT,
      session_ids_json TEXT,
      active_root_ids_json TEXT,
      has_collision INTEGER,
      collision_note TEXT,
      collision_similarity_pct INTEGER,
      dominant_domain TEXT,
      total_turns INTEGER,
      max_risk_score INTEGER,
      last_activity_at TEXT,
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS briefings (
      briefing_id TEXT PRIMARY KEY,
      generated_at TEXT,
      model_used TEXT,
      windows_inspected INTEGER,
      verified_quote_count INTEGER,
      payload_json TEXT
    );

    CREATE TABLE IF NOT EXISTS spend_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      recorded_at TEXT,
      stage TEXT,
      provider TEXT,
      model TEXT,
      input_tokens INTEGER,
      output_tokens INTEGER,
      usd REAL
    );

    CREATE TABLE IF NOT EXISTS harness_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT,
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS calibration_labels (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      window_seq INTEGER NOT NULL DEFAULT 0,
      metric_key TEXT NOT NULL,
      verified_label TEXT NOT NULL,
      passive_label TEXT,
      agreed INTEGER NOT NULL DEFAULT 0,
      verifier_model TEXT NOT NULL,
      receipt TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS recap_profiles (
      profile_id TEXT PRIMARY KEY,
      imported_at TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      conversations_imported INTEGER NOT NULL DEFAULT 0,
      transitions_extracted INTEGER NOT NULL DEFAULT 0,
      payload_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS setup_profiles (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      payload_json TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_activity ON sessions(last_activity_at DESC);
    CREATE INDEX IF NOT EXISTS idx_windows_session_seq ON window_observations(session_id, window_seq);
    CREATE INDEX IF NOT EXISTS idx_spend_stage ON spend_ledger(stage);
    CREATE INDEX IF NOT EXISTS idx_calibration_session_metric ON calibration_labels(session_id, metric_key);
  `);

  // Idempotent dedupe before enforcing UNIQUE(session_id, window_seq, metric_key)
  db.exec(`
    DELETE FROM calibration_labels
    WHERE id NOT IN (
      SELECT MAX(id)
      FROM calibration_labels
      GROUP BY session_id, window_seq, metric_key
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_calibration_unique_key
      ON calibration_labels(session_id, window_seq, metric_key);
  `);

  // Idempotent additive migration for existing SQLite databases
  const sessionCols = db
    .prepare("PRAGMA table_info(sessions)")
    .all() as Array<{ name?: string }>;
  const colNames = new Set(sessionCols.map((c) => String(c.name || "")));
  if (!colNames.has("session_summary")) {
    db.exec("ALTER TABLE sessions ADD COLUMN session_summary TEXT;");
  }
  if (!colNames.has("session_summary_hash")) {
    db.exec("ALTER TABLE sessions ADD COLUMN session_summary_hash TEXT;");
  }
  if (!colNames.has("evidence_refs_json")) {
    db.exec("ALTER TABLE sessions ADD COLUMN evidence_refs_json TEXT;");
  }
  if (!colNames.has("policy_compliance_json")) {
    db.exec("ALTER TABLE sessions ADD COLUMN policy_compliance_json TEXT;");
  }
}

export function openHarnessDb(
  dbPath: string = getDefaultDbPath(),
  opts: { readOnly?: boolean } = {},
): DatabaseSync {
  const isMemory = dbPath === ":memory:";
  if (!isMemory && !opts.readOnly) {
    const dir = dirname(dbPath);
    if (!existsSync(/*turbopackIgnore: true*/ dir)) {
      mkdirSync(/*turbopackIgnore: true*/ dir, { recursive: true, mode: 0o700 });
    }
    try {
      chmodSync(/*turbopackIgnore: true*/ dir, 0o700);
    } catch {
      // Best effort
    }
  }

  const db = new DatabaseSync(dbPath, opts.readOnly ? { readOnly: true } : {});
  if (!opts.readOnly) {
    if (!isMemory) {
      db.exec("PRAGMA journal_mode = WAL;");
    }
    db.exec("PRAGMA busy_timeout = 5000;");
    initSchema(db);
    enforcePermissions(dbPath);
  } else {
    db.exec("PRAGMA busy_timeout = 5000;");
  }
  return db;
}

export function hasWindowHash(
  db: DatabaseSync,
  sessionId: string,
  windowSeq: number,
  contentHash: string,
): boolean {
  const row = db
    .prepare(
      "SELECT content_hash FROM window_observations WHERE session_id = ? AND window_seq = ? LIMIT 1",
    )
    .get(sessionId, windowSeq) as { content_hash?: string } | undefined;
  return Boolean(row && row.content_hash === contentHash);
}

export function getWindowObservation(
  db: DatabaseSync,
  sessionId: string,
  windowSeq: number,
): WindowObservationRow | null {
  const row = db
    .prepare(
      "SELECT * FROM window_observations WHERE session_id = ? AND window_seq = ? LIMIT 1",
    )
    .get(sessionId, windowSeq) as WindowObservationRow | undefined;
  return row ?? null;
}

export function upsertSession(db: DatabaseSync, s: SessionRow): void {
  db.prepare(
    `INSERT INTO sessions (
      session_id, runtime, source_path, byte_offset, last_ordinal, title,
      repo_hint, cwd, model, branch, status, started_at, last_activity_at,
      human_turns, ai_turns, tool_calls, shell_errors, compactions,
      parent_session_id, thread_id, is_quarantined, redaction_json,
      embedding_json, session_summary, session_summary_hash, evidence_refs_json,
      policy_compliance_json, updated_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?
    )
    ON CONFLICT(session_id) DO UPDATE SET
      runtime = excluded.runtime,
      source_path = excluded.source_path,
      byte_offset = excluded.byte_offset,
      last_ordinal = excluded.last_ordinal,
      title = excluded.title,
      repo_hint = excluded.repo_hint,
      cwd = excluded.cwd,
      model = excluded.model,
      branch = excluded.branch,
      status = excluded.status,
      started_at = excluded.started_at,
      last_activity_at = excluded.last_activity_at,
      human_turns = excluded.human_turns,
      ai_turns = excluded.ai_turns,
      tool_calls = excluded.tool_calls,
      shell_errors = excluded.shell_errors,
      compactions = excluded.compactions,
      parent_session_id = excluded.parent_session_id,
      thread_id = COALESCE(excluded.thread_id, sessions.thread_id),
      is_quarantined = MAX(COALESCE(sessions.is_quarantined, 0), excluded.is_quarantined),
      redaction_json = excluded.redaction_json,
      embedding_json = COALESCE(excluded.embedding_json, sessions.embedding_json),
      session_summary = COALESCE(excluded.session_summary, sessions.session_summary),
      session_summary_hash = COALESCE(excluded.session_summary_hash, sessions.session_summary_hash),
      evidence_refs_json = COALESCE(excluded.evidence_refs_json, sessions.evidence_refs_json),
      policy_compliance_json = COALESCE(excluded.policy_compliance_json, sessions.policy_compliance_json),
      updated_at = excluded.updated_at`,
  ).run(
    s.session_id,
    s.runtime,
    s.source_path,
    s.byte_offset,
    s.last_ordinal,
    s.title,
    s.repo_hint,
    s.cwd,
    s.model,
    s.branch,
    s.status,
    s.started_at,
    s.last_activity_at,
    s.human_turns,
    s.ai_turns,
    s.tool_calls,
    s.shell_errors,
    s.compactions,
    s.parent_session_id,
    s.thread_id,
    s.is_quarantined,
    s.redaction_json,
    s.embedding_json,
    s.session_summary ?? null,
    s.session_summary_hash ?? null,
    s.evidence_refs_json ?? null,
    s.policy_compliance_json ?? null,
    s.updated_at ?? new Date().toISOString(),
  );
}

export function updateSessionEvidenceRefs(
  db: DatabaseSync,
  sessionId: string,
  refs: SessionEvidenceRefs,
): void {
  db.prepare(
    "UPDATE sessions SET evidence_refs_json = ?, updated_at = ? WHERE session_id = ?",
  ).run(JSON.stringify(refs), new Date().toISOString(), sessionId);
}

export function updateSessionPolicyCompliance(
  db: DatabaseSync,
  sessionId: string,
  compliance: SessionPolicyCompliance,
): void {
  db.prepare(
    "UPDATE sessions SET policy_compliance_json = ?, updated_at = ? WHERE session_id = ?",
  ).run(JSON.stringify(compliance), new Date().toISOString(), sessionId);
}

export function updateSessionSummary(
  db: DatabaseSync,
  sessionId: string,
  summary: string,
  summaryHash: string,
): void {
  db.prepare(
    `UPDATE sessions
     SET session_summary = ?, session_summary_hash = ?, updated_at = ?
     WHERE session_id = ?`,
  ).run(summary, summaryHash, new Date().toISOString(), sessionId);
}

export function getSessionOffsets(
  db: DatabaseSync,
): Map<string, { byteOffset: number; lastOrdinal: number; sourcePath: string }> {
  const rows = db
    .prepare(
      "SELECT session_id, source_path, byte_offset, last_ordinal FROM sessions",
    )
    .all() as Array<{
    session_id: string;
    source_path: string;
    byte_offset: number;
    last_ordinal: number;
  }>;
  const out = new Map<
    string,
    { byteOffset: number; lastOrdinal: number; sourcePath: string }
  >();
  for (const r of rows) {
    out.set(r.session_id, {
      byteOffset: Number(r.byte_offset ?? 0),
      lastOrdinal: Number(r.last_ordinal ?? 0),
      sourcePath: String(r.source_path ?? ""),
    });
  }
  return out;
}

export function upsertSessionEdge(db: DatabaseSync, edge: SessionEdge): void {
  db.prepare(
    `INSERT INTO session_edges (
      parent_session_id, child_session_id, edge_kind, similarity, label
    ) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(parent_session_id, child_session_id, edge_kind) DO UPDATE SET
      similarity = COALESCE(excluded.similarity, session_edges.similarity),
      label = COALESCE(excluded.label, session_edges.label)`,
  ).run(
    edge.parentSessionId,
    edge.childSessionId,
    edge.edgeKind,
    edge.similarity ?? null,
    edge.label ?? null,
  );
}

export function resetObservationsKeepSpend(db: DatabaseSync): void {
  db.exec(`
    DELETE FROM window_observations;
    DELETE FROM threads;
    DELETE FROM briefings;
    DELETE FROM session_edges;
    DELETE FROM sessions;
  `);
}

export function clearEdgesByKind(
  db: DatabaseSync,
  edgeKind: SessionEdge["edgeKind"],
): void {
  db.prepare("DELETE FROM session_edges WHERE edge_kind = ?").run(edgeKind);
}

export function upsertWindowObservation(
  db: DatabaseSync,
  obs: WindowObservationRow,
): void {
  db.prepare(
    `INSERT INTO window_observations (
      session_id, window_seq, content_hash, turn_start, turn_end,
      observed_at, what_happened, entity_cues_json, workflow_friction_cue,
      config_edits_json, notable_spans_json, posteriors_json, is_quarantined,
      js_drift, derailment_risk, next_turn_had_repair, next_turn_had_clash,
      human_chars, ai_chars, tool_call_count, shell_error_count, raw_excerpt
    ) VALUES (
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?, ?
    )
    ON CONFLICT(session_id, window_seq) DO UPDATE SET
      content_hash = excluded.content_hash,
      turn_start = excluded.turn_start,
      turn_end = excluded.turn_end,
      observed_at = excluded.observed_at,
      what_happened = excluded.what_happened,
      entity_cues_json = excluded.entity_cues_json,
      workflow_friction_cue = excluded.workflow_friction_cue,
      config_edits_json = excluded.config_edits_json,
      notable_spans_json = excluded.notable_spans_json,
      posteriors_json = excluded.posteriors_json,
      is_quarantined = excluded.is_quarantined,
      js_drift = excluded.js_drift,
      derailment_risk = excluded.derailment_risk,
      next_turn_had_repair = COALESCE(excluded.next_turn_had_repair, window_observations.next_turn_had_repair),
      next_turn_had_clash = COALESCE(excluded.next_turn_had_clash, window_observations.next_turn_had_clash),
      human_chars = excluded.human_chars,
      ai_chars = excluded.ai_chars,
      tool_call_count = excluded.tool_call_count,
      shell_error_count = excluded.shell_error_count,
      raw_excerpt = excluded.raw_excerpt`,
  ).run(
    obs.session_id,
    obs.window_seq,
    obs.content_hash,
    obs.turn_start,
    obs.turn_end,
    obs.observed_at,
    obs.what_happened,
    obs.entity_cues_json,
    obs.workflow_friction_cue,
    obs.config_edits_json,
    obs.notable_spans_json,
    obs.posteriors_json,
    obs.is_quarantined,
    obs.js_drift,
    obs.derailment_risk,
    obs.next_turn_had_repair,
    obs.next_turn_had_clash,
    obs.human_chars,
    obs.ai_chars,
    obs.tool_call_count,
    obs.shell_error_count,
    obs.raw_excerpt,
  );
}

export function updateWindowTransitionLabels(
  db: DatabaseSync,
  sessionId: string,
  windowSeq: number,
  nextTurnHadRepair: number,
  nextTurnHadClash: number,
): void {
  db.prepare(
    `UPDATE window_observations
     SET next_turn_had_repair = ?, next_turn_had_clash = ?
     WHERE session_id = ? AND window_seq = ?`,
  ).run(nextTurnHadRepair, nextTurnHadClash, sessionId, windowSeq);
}

export function updateWindowRiskAndDrift(
  db: DatabaseSync,
  sessionId: string,
  windowSeq: number,
  jsDrift: number,
  derailmentRisk: number,
): void {
  db.prepare(
    `UPDATE window_observations
     SET js_drift = ?, derailment_risk = ?
     WHERE session_id = ? AND window_seq = ?`,
  ).run(jsDrift, derailmentRisk, sessionId, windowSeq);
}

export function updateSessionThreadAndQuarantine(
  db: DatabaseSync,
  sessionId: string,
  threadId: string | null,
  isQuarantined: number,
  status?: SessionStatus,
): void {
  if (status) {
    db.prepare(
      `UPDATE sessions
       SET thread_id = ?, is_quarantined = ?, status = ?, updated_at = ?
       WHERE session_id = ?`,
    ).run(
      threadId,
      isQuarantined,
      status,
      new Date().toISOString(),
      sessionId,
    );
  } else {
    db.prepare(
      `UPDATE sessions
       SET thread_id = ?, is_quarantined = ?, updated_at = ?
       WHERE session_id = ?`,
    ).run(threadId, isQuarantined, new Date().toISOString(), sessionId);
  }
}

export function setSessionEmbedding(
  db: DatabaseSync,
  sessionId: string,
  rec: CachedEmbeddingRecord,
): void {
  db.prepare("UPDATE sessions SET embedding_json = ? WHERE session_id = ?").run(
    JSON.stringify(rec),
    sessionId,
  );
}

export function listSessions(
  db: DatabaseSync,
  sinceIso?: string,
): SessionRow[] {
  if (sinceIso) {
    return db
      .prepare(
        "SELECT * FROM sessions WHERE last_activity_at >= ? ORDER BY last_activity_at DESC, session_id ASC",
      )
      .all(sinceIso) as unknown as SessionRow[];
  }
  return db
    .prepare(
      "SELECT * FROM sessions ORDER BY last_activity_at DESC, session_id ASC",
    )
    .all() as unknown as SessionRow[];
}

export function listWindowObservations(
  db: DatabaseSync,
  sessionId?: string,
): WindowObservationRow[] {
  if (sessionId) {
    return db
      .prepare(
        "SELECT * FROM window_observations WHERE session_id = ? ORDER BY window_seq ASC",
      )
      .all(sessionId) as unknown as WindowObservationRow[];
  }
  return db
    .prepare(
      "SELECT * FROM window_observations ORDER BY session_id ASC, window_seq ASC",
    )
    .all() as unknown as WindowObservationRow[];
}

export function listSessionEdges(db: DatabaseSync): SessionEdge[] {
  const rows = db
    .prepare(
      "SELECT parent_session_id, child_session_id, edge_kind, similarity, label FROM session_edges",
    )
    .all() as Array<{
    parent_session_id: string;
    child_session_id: string;
    edge_kind: SessionEdge["edgeKind"];
    similarity: number | null;
    label: string | null;
  }>;
  return rows.map((r) => ({
    parentSessionId: r.parent_session_id,
    childSessionId: r.child_session_id,
    edgeKind: r.edge_kind,
    ...(r.similarity != null ? { similarity: r.similarity } : {}),
    ...(r.label != null ? { label: r.label } : {}),
  }));
}

export function replaceThreads(
  db: DatabaseSync,
  threads: WorkThreadCluster[],
): void {
  db.exec("DELETE FROM threads;");
  const stmt = db.prepare(
    `INSERT INTO threads (
      thread_id, label, summary, session_ids_json, active_root_ids_json,
      has_collision, collision_note, collision_similarity_pct, dominant_domain,
      total_turns, max_risk_score, last_activity_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const nowIso = new Date().toISOString();
  for (const t of threads) {
    stmt.run(
      t.threadId,
      t.label,
      t.summary,
      JSON.stringify(t.sessionIds),
      JSON.stringify(t.activeRootIds),
      t.hasCollision ? 1 : 0,
      t.collisionNote,
      t.collisionSimilarityPct,
      t.dominantDomain,
      t.totalTurns,
      t.maxRiskScore,
      t.lastActivityAt,
      nowIso,
    );
  }
}

export function listThreads(db: DatabaseSync): WorkThreadCluster[] {
  const rows = db
    .prepare(
      "SELECT * FROM threads ORDER BY has_collision DESC, max_risk_score DESC, last_activity_at DESC",
    )
    .all() as Array<{
    thread_id: string;
    label: string;
    summary: string;
    session_ids_json: string;
    active_root_ids_json: string;
    has_collision: number;
    collision_note: string;
    collision_similarity_pct: number;
    dominant_domain: WorkThreadCluster["dominantDomain"];
    total_turns: number;
    max_risk_score: number;
    last_activity_at: string;
  }>;

  return rows.map((r) => ({
    threadId: r.thread_id,
    label: r.label,
    summary: r.summary,
    sessionIds: safeParseJson<string[]>(r.session_ids_json, []),
    activeRootIds: safeParseJson<string[]>(r.active_root_ids_json, []),
    hasCollision: Boolean(r.has_collision),
    collisionNote: r.collision_note,
    collisionSimilarityPct: Number(r.collision_similarity_pct ?? 0),
    dominantDomain: r.dominant_domain,
    totalTurns: Number(r.total_turns ?? 0),
    maxRiskScore: Number(r.max_risk_score ?? 0),
    lastActivityAt: r.last_activity_at,
  }));
}

export function saveBriefing(
  db: DatabaseSync,
  briefing: Stage4FleetBriefing,
): void {
  db.prepare(
    `INSERT INTO briefings (
      briefing_id, generated_at, model_used, windows_inspected, verified_quote_count, payload_json
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(briefing_id) DO UPDATE SET
      generated_at = excluded.generated_at,
      model_used = excluded.model_used,
      windows_inspected = excluded.windows_inspected,
      verified_quote_count = excluded.verified_quote_count,
      payload_json = excluded.payload_json`,
  ).run(
    briefing.briefingId,
    briefing.generatedAt,
    briefing.modelUsed,
    briefing.windowsInspected,
    briefing.verifiedQuoteCount,
    JSON.stringify(briefing),
  );
}

export function getLatestBriefing(
  db: DatabaseSync,
): Stage4FleetBriefing | null {
  const row = db
    .prepare(
      "SELECT payload_json FROM briefings ORDER BY generated_at DESC LIMIT 1",
    )
    .get() as { payload_json?: string } | undefined;
  if (!row?.payload_json) return null;
  return safeParseJson<Stage4FleetBriefing | null>(row.payload_json, null);
}

export function recordSpend(
  db: DatabaseSync,
  entry: SpendLedgerEntry,
): void {
  db.prepare(
    `INSERT INTO spend_ledger (
      recorded_at, stage, provider, model, input_tokens, output_tokens, usd
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    entry.recordedAt ?? new Date().toISOString(),
    entry.stage,
    entry.provider,
    entry.model,
    Math.max(0, Math.trunc(entry.inputTokens)),
    Math.max(0, Math.trunc(entry.outputTokens)),
    Math.max(0, Number(entry.usd) || 0),
  );
}

export function getTotalSpendUsd(db: DatabaseSync): number {
  const row = db
    .prepare("SELECT COALESCE(SUM(usd), 0) AS total FROM spend_ledger")
    .get() as { total?: number } | undefined;
  return Number(row?.total ?? 0);
}

export function getSpendSummary(
  db: DatabaseSync,
  opts: {
    capUsd?: number;
    readerModel?: string;
    classifierModel?: string;
    embedModel?: string;
    investigatorModel?: string;
  } = {},
): SpendSummary {
  const capUsd = opts.capUsd ?? 9.5;
  const rows = db
    .prepare(
      "SELECT stage, COUNT(*) AS calls, COALESCE(SUM(usd), 0) AS usd FROM spend_ledger GROUP BY stage",
    )
    .all() as Array<{ stage: string; calls: number; usd: number }>;

  let totalUsd = 0;
  let callsCount = 0;
  const byStage: Record<string, number> = {};
  for (const r of rows) {
    const usd = Number(r.usd ?? 0);
    totalUsd += usd;
    callsCount += Number(r.calls ?? 0);
    byStage[r.stage] = Number(usd.toFixed(6));
  }

  return {
    totalUsd: Number(totalUsd.toFixed(6)),
    capUsd,
    remainingUsd: Number(Math.max(0, capUsd - totalUsd).toFixed(6)),
    callsCount,
    byStage,
    readerModel: opts.readerModel ?? "gpt-6-luna",
    classifierModel: opts.classifierModel ?? "jev-1.13.0",
    embedModel: opts.embedModel ?? "text-embedding-3-small",
    investigatorModel: opts.investigatorModel ?? "gpt-6.2-sol",
  };
}

export function getHarnessSettings(db: DatabaseSync): HarnessSettings {
  const row = db
    .prepare("SELECT value_json FROM harness_settings WHERE key = ? LIMIT 1")
    .get("default") as { value_json?: string } | undefined;
  if (!row?.value_json) {
    return cloneDefaultSettings();
  }
  const parsed = safeParseJson<Partial<HarnessSettings>>(row.value_json, {});
  return mergeHarnessSettings(parsed);
}

export function saveHarnessSettings(
  db: DatabaseSync,
  settings: Partial<HarnessSettings>,
): HarnessSettings {
  const merged = mergeHarnessSettings(settings, getHarnessSettings(db));
  db.prepare(
    `INSERT INTO harness_settings (key, value_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value_json = excluded.value_json,
       updated_at = excluded.updated_at`,
  ).run("default", JSON.stringify(merged), new Date().toISOString());
  return merged;
}

export function cloneDefaultSettings(): HarnessSettings {
  return {
    enabledHeads: { ...DEFAULT_HARNESS_SETTINGS.enabledHeads },
    enabledLoadedIndices: { ...DEFAULT_HARNESS_SETTINGS.enabledLoadedIndices },
    alertThresholds: { ...DEFAULT_HARNESS_SETTINGS.alertThresholds },
    quarantineWallboard: DEFAULT_HARNESS_SETTINGS.quarantineWallboard,
    briefingCadenceMin: DEFAULT_HARNESS_SETTINGS.briefingCadenceMin,
    backfillHours: DEFAULT_HARNESS_SETTINGS.backfillHours,
  };
}

export function mergeHarnessSettings(
  incoming: Partial<HarnessSettings>,
  base: HarnessSettings = cloneDefaultSettings(),
): HarnessSettings {
  return {
    enabledHeads: {
      ...base.enabledHeads,
      ...(incoming.enabledHeads ?? {}),
    },
    enabledLoadedIndices: {
      ...base.enabledLoadedIndices,
      ...(incoming.enabledLoadedIndices ?? {}),
    },
    alertThresholds: {
      ...base.alertThresholds,
      ...(incoming.alertThresholds ?? {}),
    },
    quarantineWallboard:
      typeof incoming.quarantineWallboard === "boolean"
        ? incoming.quarantineWallboard
        : base.quarantineWallboard,
    briefingCadenceMin:
      typeof incoming.briefingCadenceMin === "number" &&
      Number.isFinite(incoming.briefingCadenceMin)
        ? Math.max(1, Math.min(240, Math.round(incoming.briefingCadenceMin)))
        : base.briefingCadenceMin,
    backfillHours:
      typeof incoming.backfillHours === "number" &&
      Number.isFinite(incoming.backfillHours)
        ? Math.max(1, Math.min(168, Math.round(incoming.backfillHours)))
        : base.backfillHours,
  };
}

export function insertCalibrationLabels(
  db: DatabaseSync,
  inputs: CalibrationLabelInput[],
): CalibrationLabelRecord[] {
  if (!inputs.length) return [];
  const stmt = db.prepare(
    `INSERT INTO calibration_labels (
      session_id, window_seq, metric_key, verified_label, passive_label,
      agreed, verifier_model, receipt, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id, window_seq, metric_key) DO UPDATE SET
      verified_label = excluded.verified_label,
      passive_label = excluded.passive_label,
      agreed = excluded.agreed,
      verifier_model = excluded.verifier_model,
      receipt = excluded.receipt,
      created_at = excluded.created_at`,
  );
  const nowIso = new Date().toISOString();
  const out: CalibrationLabelRecord[] = [];
  for (const item of inputs) {
    const sessionId = String(item.sessionId || "").trim();
    const metricKey = String(item.metricKey || "").trim();
    const verifierModel = String(item.verifierModel || "unknown").trim();
    const receipt = String(item.receipt || "").trim().slice(0, 1200);
    if (!sessionId || !metricKey) continue;
    const windowSeq = Math.max(0, Math.round(Number(item.windowSeq ?? 0) || 0));
    const verifiedLabel = String(item.verifiedLabel ?? "").trim().slice(0, 200);
    const passiveLabel =
      item.passiveLabel === undefined || item.passiveLabel === null
        ? null
        : String(item.passiveLabel).trim().slice(0, 200);
    const agreed = item.agreed ? 1 : 0;
    const res = stmt.run(
      sessionId,
      windowSeq,
      metricKey,
      verifiedLabel,
      passiveLabel,
      agreed,
      verifierModel,
      receipt,
      nowIso,
    );
    out.push({
      id: Number(res.lastInsertRowid ?? 0),
      sessionId,
      windowSeq,
      metricKey,
      verifiedLabel,
      passiveLabel,
      agreed: Boolean(agreed),
      verifierModel,
      receipt,
      createdAt: nowIso,
    });
  }
  return out;
}

export function listCalibrationLabels(
  db: DatabaseSync,
  limit = 100,
): CalibrationLabelRecord[] {
  try {
    const rows = db
      .prepare(
        `SELECT id, session_id, window_seq, metric_key, verified_label, passive_label,
                agreed, verifier_model, receipt, created_at
         FROM calibration_labels
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(Math.max(1, Math.min(500, limit))) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id ?? 0),
      sessionId: String(r.session_id ?? ""),
      windowSeq: Number(r.window_seq ?? 0),
      metricKey: String(r.metric_key ?? ""),
      verifiedLabel: String(r.verified_label ?? ""),
      passiveLabel:
        r.passive_label === null || r.passive_label === undefined
          ? null
          : String(r.passive_label),
      agreed: Number(r.agreed ?? 0) > 0,
      verifierModel: String(r.verifier_model ?? ""),
      receipt: String(r.receipt ?? ""),
      createdAt: String(r.created_at ?? ""),
    }));
  } catch {
    return [];
  }
}

export function getCalibrationSummary(db: DatabaseSync): CalibrationSummary {
  try {
    const rows = db
      .prepare(
        `SELECT metric_key, COUNT(*) AS total, SUM(agreed) AS agreed, MAX(created_at) AS latest
         FROM calibration_labels
         GROUP BY metric_key`,
      )
      .all() as Array<{
      metric_key: string;
      total: number;
      agreed: number;
      latest: string | null;
    }>;
    let totalLabels = 0;
    let agreedCount = 0;
    let lastRecordedAt: string | null = null;
    const byMetric: CalibrationSummary["byMetric"] = {};
    for (const r of rows) {
      const t = Number(r.total ?? 0);
      const a = Number(r.agreed ?? 0);
      totalLabels += t;
      agreedCount += a;
      if (r.latest && (!lastRecordedAt || r.latest > lastRecordedAt)) {
        lastRecordedAt = r.latest;
      }
      if (t > 0) {
        byMetric[r.metric_key] = {
          total: t,
          agreed: a,
          agreementPct: Math.round((a / t) * 100),
        };
      }
    }
    // Episode-receipt fulfillment benchmark on matched local intent_fulfillment gold rows
    let matchedLocalSessions = 0;
    let episodeReceiptAgreedCount = 0;
    try {
      const matched = db
        .prepare(
          `SELECT c.verified_label, s.session_id, s.source_path, s.repo_hint, s.cwd,
                  s.branch, s.title, s.session_summary, s.evidence_refs_json
           FROM calibration_labels c
           JOIN sessions s
             ON s.session_id = c.session_id
             OR s.session_id = 'agy-' || c.session_id
             OR s.session_id = 'cc-' || c.session_id
           WHERE c.metric_key = 'intent_fulfillment'`,
        )
        .all() as Array<{
        verified_label: string;
        session_id: string;
        source_path: string;
        repo_hint: string;
        cwd: string;
        branch: string;
        title: string;
        session_summary: string;
        evidence_refs_json: string;
      }>;
      for (const m of matched) {
        matchedLocalSessions++;
        const refs = extractSessionEvidenceRefs({
          sessionId: m.session_id,
          sourcePath: m.source_path,
          repoHint: m.repo_hint,
          cwd: m.cwd,
          branch: m.branch,
          title: m.title,
          sessionSummary: m.session_summary,
        });
        const storedRefs = safeParseJson<Partial<SessionEvidenceRefs> | null>(
          m.evidence_refs_json,
          null,
        );
        const hasShippedArtifacts =
          refs.fulfillmentSignal === "shipped_milestones" ||
          (storedRefs?.deployedUrls?.length ?? 0) > 0 ||
          (storedRefs?.prNumbers?.length ?? 0) > 0 ||
          (storedRefs?.commitShas?.length ?? 0) > 0;
        const predLabel = hasShippedArtifacts
          ? "shipped"
          : refs.fulfillmentSignal === "in_flight_active"
            ? "in_flight"
            : "unaddressed";
        if (predLabel === String(m.verified_label || "").trim().toLowerCase()) {
          episodeReceiptAgreedCount++;
        }
      }
    } catch {
      // Best-effort episode receipt benchmark
    }

    return {
      totalLabels,
      agreedCount,
      agreementPct:
        totalLabels > 0 ? Math.round((agreedCount / totalLabels) * 100) : null,
      byMetric,
      lastRecordedAt,
      matchedLocalSessions,
      episodeReceiptAgreedCount,
      episodeReceiptAgreementPct:
        matchedLocalSessions > 0
          ? Math.round((episodeReceiptAgreedCount / matchedLocalSessions) * 100)
          : null,
    };
  } catch {
    return {
      totalLabels: 0,
      agreedCount: 0,
      agreementPct: null,
      byMetric: {},
      lastRecordedAt: null,
    };
  }
}

export interface StoredRecapProfileRow {
  profile_id: string;
  imported_at: string;
  source_kind: string;
  conversations_imported: number;
  transitions_extracted: number;
  payload_json: string;
}

export function getSetupProfile(db: DatabaseSync): HarnessSetupProfile | null {
  // Read-only callers may still be looking at a database from before setup.
  const table = db.prepare("SELECT name FROM sqlite_master WHERE name = 'setup_profiles'").get();
  if (!table) return null;
  const row = db.prepare("SELECT payload_json FROM setup_profiles WHERE id = 1")
    .get() as { payload_json: string } | undefined;
  return safeParseJson<HarnessSetupProfile | null>(row?.payload_json, null);
}

export function getHarnessDbLocation(db: DatabaseSync): string | null {
  const main = (db.prepare("PRAGMA database_list").all() as Array<{ name: string; file: string }>)
    .find((entry) => entry.name === "main");
  return main?.file || null;
}

export function saveSetupProfile(db: DatabaseSync, profile: HarnessSetupProfile): HarnessSetupProfile {
  const json = JSON.stringify(profile, null, 2);
  const location = getHarnessDbLocation(db);
  const filePath = location ? join(dirname(location), "harness-profile.json") : null;
  if (location && location === filePath) throw new Error("The setup profile path is reserved");
  const tempPath = filePath ? `${filePath}.${randomUUID()}.tmp` : null;

  db.exec("BEGIN IMMEDIATE");
  try {
    const saved = profile.curationMode === "auto" ? getSetupProfile(db) : null;
    if (saved && (saved.curationMode === "user_confirmed" || saved.updatedAt > profile.updatedAt)) {
      db.exec("COMMIT");
      return saved;
    }
    if (tempPath) {
      writeFileSync(/*turbopackIgnore: true*/ tempPath, json + "\n", {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
    }
    db.prepare(
      `INSERT INTO setup_profiles (id, payload_json) VALUES (1, ?)
       ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json`,
    ).run(json);
    if (tempPath && filePath) {
      renameSync(/*turbopackIgnore: true*/ tempPath, /*turbopackIgnore: true*/ filePath);
    }
    db.exec("COMMIT");
    return profile;
  } catch (error) {
    db.exec("ROLLBACK");
    if (tempPath) rmSync(/*turbopackIgnore: true*/ tempPath, { force: true });
    throw error;
  }
}

export function upsertRecapProfile(
  db: DatabaseSync,
  row: StoredRecapProfileRow,
): void {
  db.prepare(
    `INSERT INTO recap_profiles (
      profile_id, imported_at, source_kind, conversations_imported,
      transitions_extracted, payload_json
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(profile_id) DO UPDATE SET
      imported_at = excluded.imported_at,
      source_kind = excluded.source_kind,
      conversations_imported = excluded.conversations_imported,
      transitions_extracted = excluded.transitions_extracted,
      payload_json = excluded.payload_json`,
  ).run(
    row.profile_id,
    row.imported_at,
    row.source_kind,
    row.conversations_imported,
    row.transitions_extracted,
    row.payload_json,
  );
}

export function getLatestRecapProfile(
  db: DatabaseSync,
): StoredRecapProfileRow | null {
  try {
    const row = db
      .prepare(
        `SELECT profile_id, imported_at, source_kind, conversations_imported,
                transitions_extracted, payload_json
         FROM recap_profiles
         ORDER BY imported_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get() as StoredRecapProfileRow | undefined;
    return row ?? null;
  } catch {
    return null;
  }
}

export function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export type {
  JevLivePosteriors,
  RedactionSummary,
  SessionEdge,
  Stage4FleetBriefing,
  VerbatimSpan,
};
