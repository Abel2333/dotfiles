import { createHash } from "node:crypto";

/** Hash canonical JSONL history entries without a session header; used for immutable inherited-prefix checks. */
export function historySha256(history) {
  const hash = createHash("sha256");
  for (const entry of history) hash.update(JSON.stringify(entry) + "\n");
  return hash.digest("hex");
}

/** Build bounded provenance for already validated nonempty history; never retain transcript content. */
export function buildContinuationProvenance(jobId, sessionId, history) {
  return { version: 1, sourceJobId: jobId, sourceSessionId: sessionId,
    inheritedEntries: history.length, inheritedLeafId: history.at(-1).id,
    historySha256: historySha256(history) };
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;

/**
 * Select bounded provenance without transcript content or paths.
 * @param {unknown} value Persisted continuation metadata.
 * @returns {object | undefined} Valid version-1 fields, or undefined for invalid/legacy metadata.
 */
export function continuationProvenance(value) {
  if (!value || value.version !== 1 || !SAFE_ID.test(value.sourceJobId ?? "") ||
      value.sourceSessionId !== value.sourceJobId ||
      !Number.isSafeInteger(value.inheritedEntries) || value.inheritedEntries < 1 || value.inheritedEntries > 50000 ||
      typeof value.inheritedLeafId !== "string" || !/^[A-Za-z0-9-]{1,128}$/.test(value.inheritedLeafId) ||
      typeof value.historySha256 !== "string" || !/^[a-f0-9]{64}$/.test(value.historySha256)) return undefined;
  return {
    version: 1, sourceJobId: value.sourceJobId, sourceSessionId: value.sourceSessionId,
    inheritedEntries: value.inheritedEntries, inheritedLeafId: value.inheritedLeafId,
    historySha256: value.historySha256,
  };
}

/**
 * Create a per-file predicate excluding inherited entries; malformed boundaries fail closed.
 * @param {unknown} continuation Persisted provenance, or undefined for a legacy job.
 * @param {string} sessionId Expected new session ID.
 * @returns {(entry: object) => boolean} Stateful predicate; legacy jobs pass all entries.
 */
export function newExecutionEntryFilter(continuation, sessionId) {
  if (continuation === undefined) return () => true;
  const provenance = continuationProvenance(continuation);
  let header = false;
  let count = 0;
  let verified = false;
  let invalid = !provenance;
  const hash = createHash("sha256");
  return (entry) => {
    if (invalid) return false;
    if (!header) {
      header = entry?.type === "session" && entry.version === 3 && entry.id === sessionId;
      invalid = !header;
      return false;
    }
    if (entry?.type === "session") { invalid = true; return false; }
    if (verified) return true;
    hash.update(JSON.stringify(entry) + "\n");
    count += 1;
    if (count === provenance.inheritedEntries) {
      verified = entry.id === provenance.inheritedLeafId && hash.digest("hex") === provenance.historySha256;
      invalid = !verified;
    }
    return false;
  };
}
