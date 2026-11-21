import { createHash } from "node:crypto";

const semanticFields = [
  "id",
  "scope",
  "project_key",
  "kind",
  "subject",
  "content",
  "keywords",
  "confidence",
  "pinned",
  "status",
  "expires_at",
  "evidence_source",
  "evidence",
  "updated_at",
];

/** Return a semantic revision for a database row; recall telemetry does not invalidate it. */
export function fingerprint(row) {
  return createHash("sha256")
    .update(JSON.stringify(semanticFields.map((key) => row[key] ?? null)))
    .digest("hex");
}

/** Return bounded model-facing record metadata, without session paths or history. */
export function recordView(row) {
  return {
    id: row.id,
    scope: row.scope,
    projectKey: row.project_key,
    kind: row.kind,
    subject: row.subject,
    content: row.content,
    keywords: row.keywords,
    confidence: row.confidence,
    pinned: Boolean(row.pinned),
    status: row.status,
    expiresAt: row.expires_at,
    version: fingerprint(row),
  };
}

/** Execute synchronous SQLite work atomically; roll back and rethrow on any failure. */
export function transaction(db, work) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** Test the exact scope partition; similar worktree paths never share identity. */
export function sameSpace(left, right) {
  return (
    left.scope === right.scope &&
    (left.project_key ?? null) === (right.project_key ?? null)
  );
}

/** @typedef {{ mode: 'all'|'global'|'current', projectKey?: string, includeLegacyProjectRows?: boolean }} MemoryRange */
const GLOBAL_SCOPES = Object.freeze(["user", "env"]);

function projectPartition(range) {
  if (range.mode !== "current" || typeof range.projectKey !== "string") return undefined;
  return {
    key: range.projectKey,
    requiredScope: range.includeLegacyProjectRows ? undefined : "project",
  };
}

/**
 * Test the exact scope partition of a stored row.
 * @param {{ scope: string, project_key?: string|null }} row Stored identity fields.
 * @param {MemoryRange} range Runtime-owned range. Expiry is independent of scope.
 * @returns {boolean} Whether the row belongs to that range.
 */
export function inRange(row, range) {
  if (range.mode === "all" || GLOBAL_SCOPES.includes(row.scope)) return true;
  const project = projectPartition(range);
  return Boolean(project && row.project_key === project.key &&
    (project.requiredScope === undefined || row.scope === project.requiredScope));
}

/**
 * Compile the same range into a parameterized filter for active rows.
 * @param {MemoryRange} range Runtime-owned range and legacy row policy.
 * @param {{ now?: string, qualified?: boolean }} options Exclude expiry at the supplied ISO time; qualify columns with m for FTS joins.
 * @returns {{ where: string, params: string[] }} SQL filter and positional bindings.
 */
export function activeMemoryFilter(range, { now, qualified = false } = {}) {
  const prefix = qualified ? "m." : "";
  const clauses = [`${prefix}status = 'active'`];
  const params = [];
  if (now !== undefined) {
    clauses.push(`(${prefix}expires_at IS NULL OR ${prefix}expires_at > ?)`);
    params.push(now);
  }
  if (range.mode !== "all") {
    const scopes = GLOBAL_SCOPES.map(() => "?").join(", ");
    const parts = [`${prefix}scope IN (${scopes})`];
    params.push(...GLOBAL_SCOPES);
    const project = projectPartition(range);
    if (project?.requiredScope !== undefined) {
      parts.push(`(${prefix}scope = ? AND ${prefix}project_key = ?)`);
      params.push(project.requiredScope, project.key);
    } else if (project) {
      parts.push(`${prefix}project_key = ?`);
      params.push(project.key);
    }
    clauses.push(`(${parts.join(" OR ")})`);
  }
  return { where: clauses.join(" AND "), params };
}

function terms(text) {
  const words = text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((x) => x.length >= 3);
  const result = new Set(
    words.filter(
      (x) =>
        ![
          "user",
          "prefers",
          "project",
          "default",
          "current",
          "uses",
          "the",
          "and",
          "for",
        ].includes(x),
    ),
  );
  for (const word of words) {
    if (/\p{Script=Han}/u.test(word))
      for (let i = 0; i < word.length - 1; i++)
        result.add(word.slice(i, i + 2));
  }
  return result;
}

/** Find possible duplicate topics, never a decision to overwrite; return at most eight candidates. */
export function findCandidates(db, memory, now) {
  const incoming = terms(
    `${memory.subject} ${memory.content} ${memory.keywords}`,
  );
  const topic = terms(memory.subject);
  const rows = db
    .prepare(
      "SELECT * FROM memories WHERE status='active' AND scope=? AND IFNULL(project_key,'')=IFNULL(?,'') AND (expires_at IS NULL OR expires_at>?)",
    )
    .all(memory.scope, memory.project_key, now);
  return rows
    .map((row) => {
      const other = terms(`${row.subject} ${row.content} ${row.keywords}`);
      const otherTopic = terms(row.subject);
      const overlap = [...incoming].filter((x) => other.has(x)).length;
      const topicOverlap = [...topic].filter((x) => otherTopic.has(x)).length;
      const ratio = overlap / Math.max(1, Math.min(incoming.size, other.size));
      return {
        row,
        score: ratio + topicOverlap,
        match:
          row.content === memory.content ||
          topicOverlap >= 2 ||
          (overlap >= 3 && ratio >= 0.45),
      };
    })
    .filter((x) => x.match)
    .sort((a, b) => b.score - a.score || a.row.id - b.row.id)
    .slice(0, 8)
    .map((x) => x.row);
}

/** Bind a distinct-topic decision to the exact candidate versions the model reviewed. */
export function candidateToken(rows) {
  return createHash("sha256")
    .update(
      rows
        .map((row) => `${row.id}:${fingerprint(row)}`)
        .sort()
        .join("|"),
    )
    .digest("hex");
}

/** Persist validated fields on an existing ID; keep identity, project and creation metadata. */
export function updateRow(
  db,
  row,
  memory,
  now,
  sourceSession = null,
  preserveProvenance = false,
) {
  db.prepare(
    `UPDATE memories SET kind=?, content=?, keywords=?, confidence=?, expires_at=?,
    evidence_source=?, evidence=?, source_session=?, source_entry_ids=?, updated_at=?, last_seen_at=? WHERE id=?`,
  ).run(
    memory.kind,
    memory.content,
    memory.keywords,
    memory.confidence,
    memory.expires_at,
    memory.evidence_source,
    memory.evidence,
    preserveProvenance ? row.source_session : sourceSession,
    preserveProvenance ? row.source_entry_ids : "[]",
    now,
    now,
    row.id,
  );
}

/** Save an already validated memory with identity/version checks; return a write or ambiguity receipt. */
export function saveRecord(db, memory, request, now, sourceSession) {
  return transaction(db, () => {
    const exact = db
      .prepare(
        "SELECT * FROM memories WHERE status='active' AND scope=? AND IFNULL(project_key,'')=IFNULL(?,'') AND lower(subject)=lower(?) ORDER BY id",
      )
      .all(memory.scope, memory.project_key, memory.subject);
    if (exact.length > 1)
      return {
        status: "needs_maintenance",
        candidates: exact.slice(0, 8).map(recordView),
      };
    let old;
    if (request.targetId !== undefined) {
      old = db
        .prepare("SELECT * FROM memories WHERE id=?")
        .get(request.targetId);
      if (!old || old.status !== "active" || !sameSpace(old, memory))
        throw new Error(
          "Update target is missing or outside the requested scope.",
        );
      if (
        typeof request.expectedVersion !== "string" ||
        fingerprint(old) !== request.expectedVersion
      )
        throw new Error("Memory changed; search again before updating.");
    } else {
      if (request.expectedVersion !== undefined)
        throw new Error("expectedVersion requires targetId.");
      old = exact[0];
    }
    if (old) {
      const assertionUnchanged = [
        "kind",
        "content",
        "keywords",
        "confidence",
        "expires_at",
      ].every((key) => old[key] === memory[key]);
      // An idempotent save may omit provenance. Keep unspecified fields when
      // applying a correction to the evidence for the same assertion.
      const next = assertionUnchanged
        ? {
            ...memory,
            evidence_source: request.evidenceSource === undefined
              ? old.evidence_source
              : memory.evidence_source,
            evidence: request.evidence === undefined ? old.evidence : memory.evidence,
          }
        : memory;
      const unchanged = assertionUnchanged &&
        old.evidence_source === next.evidence_source && old.evidence === next.evidence;
      if (!unchanged) {
        updateRow(db, old, next, now, sourceSession);
        event(db, old.id, "updated", { subject: old.subject }, now);
      }
      return {
        status: unchanged ? "unchanged" : "updated",
        memory: recordView(
          db.prepare("SELECT * FROM memories WHERE id=?").get(old.id),
        ),
        id: old.id,
      };
    }
    const candidates = findCandidates(db, memory, now);
    if (
      candidates.length &&
      (request.candidateToken !== candidateToken(candidates) ||
        typeof request.distinctReason !== "string" ||
        request.distinctReason.trim().length < 8)
    ) {
      return {
        status: "needs_resolution",
        candidates: candidates.map(recordView),
        candidateToken: candidateToken(candidates),
      };
    }
    const result = db
      .prepare(
        `INSERT INTO memories(scope,project_key,kind,subject,content,keywords,confidence,status,
      evidence_source,evidence,source_session,created_at,updated_at,last_seen_at,expires_at)
      VALUES(?,?,?,?,?,?,?,'active',?,?,?,?,?,?,?)`,
      )
      .run(
        memory.scope,
        memory.project_key,
        memory.kind,
        memory.subject,
        memory.content,
        memory.keywords,
        memory.confidence,
        memory.evidence_source,
        memory.evidence,
        sourceSession,
        now,
        now,
        now,
        memory.expires_at,
      );
    const id = Number(result.lastInsertRowid);
    event(
      db,
      id,
      "created",
      {
        subject: memory.subject,
        distinctReason: request.distinctReason ?? null,
      },
      now,
    );
    return {
      status: "created",
      id,
      memory: recordView(
        db.prepare("SELECT * FROM memories WHERE id=?").get(id),
      ),
    };
  });
}

function event(db, id, action, details, now) {
  db.prepare(
    "INSERT INTO memory_events(memory_id,action,details,created_at) VALUES(?,?,?,?)",
  ).run(id, action, JSON.stringify(details), now);
}

/** Build an exact bounded batch preview from reviewed IDs; throws before any write on invalid input.
 * validate(row, patch) returns safe normalized storage fields. range is runtime-owned.
 */
export function prepareBatch(db, operations, range, validate) {
  if (!Array.isArray(operations) || operations.length > 128)
    throw new Error("Use at most 128 operations per batch.");
  const used = new Set();
  const get = (ref) => {
    if (!Number.isSafeInteger(ref?.id) || ref.id < 1 || used.has(ref.id))
      throw new Error("Missing, invalid or repeated target ID.");
    const row = db.prepare("SELECT * FROM memories WHERE id=?").get(ref.id);
    if (!row || row.status !== "active" || !inRange(row, range))
      throw new Error(
        "Target is inactive, missing or outside the maintenance range.",
      );
    if (typeof ref.version !== "string" || ref.version !== fingerprint(row))
      throw new Error(
        "Memory changed; inventory again before proposing a batch.",
      );
    used.add(ref.id);
    if (used.size > 256)
      throw new Error("A batch can affect at most 256 memories.");
    return row;
  };
  const actions = operations.map((op) => {
    if (
      !op ||
      !["update", "merge", "archive"].includes(op.action) ||
      typeof op.reason !== "string" ||
      !op.reason.trim() ||
      op.reason.length > 600
    )
      throw new Error(
        "Each operation needs a valid action and a bounded reason.",
      );
    const row = get(op.target);
    if (op.action === "archive") {
      if (op.patch || op.sources?.length)
        throw new Error("Archive has no patch or sources.");
      return { action: "archive", row, reason: op.reason, sources: [] };
    }
    const next = validate(row, op.patch);
    const sources = op.action === "merge" ? op.sources : [];
    if (op.action === "merge" && (!Array.isArray(sources) || !sources.length))
      throw new Error("Merge needs source references.");
    if (op.action === "update" && op.sources?.length)
      throw new Error("Update cannot hide merge sources.");
    const sourceRows = sources.map(get);
    if (sourceRows.some((source) => !sameSpace(source, row)))
      throw new Error("Merges must stay in the same exact scope and project.");
    return {
      action: op.action,
      row,
      next,
      sources: sourceRows,
      reason: op.reason,
    };
  });
  const preview = actions.map((item) => ({
    action: item.action,
    reason: item.reason,
    before: recordView(item.row),
    after: item.next
      ? recordView({ ...item.row, ...item.next })
      : { id: item.row.id, status: "stale" },
    sources: item.sources.map(recordView),
  }));
  const text = JSON.stringify(preview, null, 2);
  if (Buffer.byteLength(text) > 256 * 1024)
    throw new Error(
      "Preview exceeds 256 KiB; use a smaller maintenance batch.",
    );
  return { actions, preview, text };
}

/** Apply an immutable confirmed batch atomically after rechecking every semantic revision.
 * Throws and rolls back all writes on a missing/out-of-scope/concurrently edited row or SQLite error.
 */
export function applyBatch(db, batch, range, now, sourceSession) {
  return transaction(db, () => {
    for (const item of batch.actions)
      for (const old of [item.row, ...item.sources]) {
        const current = db
          .prepare("SELECT * FROM memories WHERE id=?")
          .get(old.id);
        if (
          !current ||
          current.status !== "active" ||
          !inRange(current, range) ||
          fingerprint(current) !== fingerprint(old)
        )
          throw new Error(
            "Memory changed during confirmation; no changes applied.",
          );
      }
    let updated = 0,
      archived = 0;
    for (const item of batch.actions) {
      if (item.next) {
        updateRow(db, item.row, item.next, now, sourceSession, true);
        event(
          db,
          item.row.id,
          item.action,
          { reason: item.reason, sourceIds: item.sources.map((row) => row.id) },
          now,
        );
        updated++;
      }
      for (const row of item.action === "archive" ? [item.row] : item.sources) {
        const status = item.action === "archive" ? "stale" : "superseded";
        db.prepare("UPDATE memories SET status=?,updated_at=? WHERE id=?").run(
          status,
          now,
          row.id,
        );
        event(
          db,
          row.id,
          status,
          {
            reason: item.reason,
            replacementId: item.next ? item.row.id : null,
          },
          now,
        );
        archived++;
      }
    }
    db.prepare(
      "INSERT INTO memory_fts(memory_fts,rank) VALUES('integrity-check',1)",
    ).run();
    return { status: "applied", updated, archived };
  });
}
