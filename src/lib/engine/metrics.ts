import type { LiveHarnessSnapshot, LoadedIndexKey } from "./types";

function escapeLabelValue(val: string): string {
  return String(val ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/"/g, '\\"');
}

function formatLabels(labels: Record<string, string>): string {
  const entries = Object.entries(labels).map(
    ([k, v]) => `${k}="${escapeLabelValue(v)}"`,
  );
  return entries.length ? `{${entries.join(",")}}` : "";
}

export function renderPrometheusMetrics(snapshot: LiveHarnessSnapshot): string {
  const lines: string[] = [];
  const wallboardQuarantine = snapshot.settings?.quarantineWallboard ?? true;

  // 1. agent_harness_sessions_total{runtime,status}
  lines.push(
    "# HELP agent_harness_sessions_total Total tracked coding agent sessions by runtime and status.",
  );
  lines.push("# TYPE agent_harness_sessions_total gauge");
  const countByRuntimeStatus = new Map<
    string,
    { runtime: string; status: string; count: number }
  >();
  for (const s of snapshot.sessions) {
    const key = `${s.runtime}::${s.status}`;
    const existing = countByRuntimeStatus.get(key) ?? {
      runtime: s.runtime,
      status: s.status,
      count: 0,
    };
    existing.count += 1;
    countByRuntimeStatus.set(key, existing);
  }
  for (const row of countByRuntimeStatus.values()) {
    lines.push(
      `agent_harness_sessions_total${formatLabels({ runtime: row.runtime, status: row.status })} ${row.count}`,
    );
  }

  // Filter out quarantined sessions from per-session label metrics if wallboard quarantine is on
  const visibleSessions = snapshot.sessions.filter(
    (s) => !(wallboardQuarantine && s.isQuarantined),
  );

  // 2. agent_harness_session_derailment_risk
  lines.push(
    "# HELP agent_harness_session_derailment_risk Predicted next-turn derailment hazard score (0 to 100).",
  );
  lines.push("# TYPE agent_harness_session_derailment_risk gauge");
  for (const s of visibleSessions) {
    lines.push(
      `agent_harness_session_derailment_risk${formatLabels({
        session_id: s.sessionId,
        runtime: s.runtime,
        repo: s.repoHint,
      })} ${s.scores.derailmentRisk}`,
    );
  }

  // 3. agent_harness_session_intent_drift
  lines.push(
    "# HELP agent_harness_session_intent_drift Agent intent drift probability score (0 to 100).",
  );
  lines.push("# TYPE agent_harness_session_intent_drift gauge");
  for (const s of visibleSessions) {
    lines.push(
      `agent_harness_session_intent_drift${formatLabels({
        session_id: s.sessionId,
        runtime: s.runtime,
        repo: s.repoHint,
      })} ${s.scores.intentDrift}`,
    );
  }

  // 4. agent_harness_session_apology_loop
  lines.push(
    "# HELP agent_harness_session_apology_loop Agent spin or apology loop probability score (0 to 100).",
  );
  lines.push("# TYPE agent_harness_session_apology_loop gauge");
  for (const s of visibleSessions) {
    lines.push(
      `agent_harness_session_apology_loop${formatLabels({
        session_id: s.sessionId,
        runtime: s.runtime,
        repo: s.repoHint,
      })} ${s.scores.spinOrApologyLoop}`,
    );
  }

  // 5. agent_harness_session_unverified_claim
  lines.push(
    "# HELP agent_harness_session_unverified_claim Unverified claim signal score (0 to 100).",
  );
  lines.push("# TYPE agent_harness_session_unverified_claim gauge");
  for (const s of visibleSessions) {
    lines.push(
      `agent_harness_session_unverified_claim${formatLabels({
        session_id: s.sessionId,
        runtime: s.runtime,
        repo: s.repoHint,
      })} ${s.scores.unverifiedClaim}`,
    );
  }

  // 6. agent_harness_session_needs_human
  lines.push(
    "# HELP agent_harness_session_needs_human Needs human decision signal score (0 to 100).",
  );
  lines.push("# TYPE agent_harness_session_needs_human gauge");
  for (const s of visibleSessions) {
    lines.push(
      `agent_harness_session_needs_human${formatLabels({
        session_id: s.sessionId,
        runtime: s.runtime,
        repo: s.repoHint,
      })} ${s.scores.needsHumanDecision}`,
    );
  }

  // 7. agent_harness_thread_collisions_total
  lines.push(
    "# HELP agent_harness_thread_collisions_total Count of active thread clusters with colliding root sessions.",
  );
  lines.push("# TYPE agent_harness_thread_collisions_total gauge");
  lines.push(
    `agent_harness_thread_collisions_total ${snapshot.fleetCounts.collisionThreads}`,
  );

  // 8. agent_harness_runtime_repair_rate_per_100
  lines.push(
    "# HELP agent_harness_runtime_repair_rate_per_100 Repair interventions per 100 turns by runtime.",
  );
  lines.push("# TYPE agent_harness_runtime_repair_rate_per_100 gauge");
  for (const r of snapshot.runtimeBenchmarks) {
    lines.push(
      `agent_harness_runtime_repair_rate_per_100${formatLabels({ runtime: r.runtime })} ${r.repairRatePer100}`,
    );
  }

  // 9. agent_harness_runtime_resolution_pct
  lines.push(
    "# HELP agent_harness_runtime_resolution_pct Resolved session percentage by runtime.",
  );
  lines.push("# TYPE agent_harness_runtime_resolution_pct gauge");
  for (const r of snapshot.runtimeBenchmarks) {
    lines.push(
      `agent_harness_runtime_resolution_pct${formatLabels({ runtime: r.runtime })} ${r.resolutionPct}`,
    );
  }

  // 10. agent_harness_operator_loaded_index
  lines.push(
    "# HELP agent_harness_operator_loaded_index Composite operator loaded steering indices (0 to 100).",
  );
  lines.push("# TYPE agent_harness_operator_loaded_index gauge");
  const indexKeys: LoadedIndexKey[] = [
    "careAndCraft",
    "bsDetection",
    "nuanceIndex",
    "constraintPrecision",
    "vocabularyRange",
  ];
  for (const k of indexKeys) {
    lines.push(
      `agent_harness_operator_loaded_index${formatLabels({ index: k })} ${snapshot.loadedComposite[k] ?? 0}`,
    );
  }

  // 11. agent_harness_spend_usd_total & agent_harness_spend_remaining_usd
  lines.push(
    "# HELP agent_harness_spend_usd_total Cumulative semantic engine API spend in USD.",
  );
  lines.push("# TYPE agent_harness_spend_usd_total counter");
  lines.push(`agent_harness_spend_usd_total ${snapshot.spend.totalUsd}`);

  lines.push(
    "# HELP agent_harness_spend_remaining_usd Remaining USD before the hard circuit breaker cap.",
  );
  lines.push("# TYPE agent_harness_spend_remaining_usd gauge");
  lines.push(
    `agent_harness_spend_remaining_usd ${snapshot.spend.remainingUsd}`,
  );

  // 12. agent_harness_redactions_total{kind}
  lines.push(
    "# HELP agent_harness_redactions_total Total scrubbed patterns at the ingest boundary by kind.",
  );
  lines.push("# TYPE agent_harness_redactions_total counter");
  const redactionEntries: Array<[string, number]> = [
    ["secret", snapshot.redaction.secret],
    ["email", snapshot.redaction.email],
    ["phone", snapshot.redaction.phone],
    ["path_user", snapshot.redaction.path_user],
    ["card", snapshot.redaction.card],
    ["id_number", snapshot.redaction.id_number],
    ["paste_folded", snapshot.redaction.paste_folded],
    ["slurs_masked", snapshot.redaction.slurs_masked],
    ["quarantined_sessions", snapshot.redaction.quarantined_sessions],
  ];
  for (const [kind, count] of redactionEntries) {
    lines.push(
      `agent_harness_redactions_total${formatLabels({ kind })} ${count}`,
    );
  }

  return lines.join("\n") + "\n";
}
