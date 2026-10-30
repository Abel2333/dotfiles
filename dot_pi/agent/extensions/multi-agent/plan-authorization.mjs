import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { acquireLease, releaseLease } from "./lease.mjs";

const BEGIN = "<!-- plan-authorization-scope:begin -->";
const END = "<!-- plan-authorization-scope:end -->";
const hash = value => createHash("sha256").update(value).digest("hex");
const json = value => JSON.stringify(value);
const inside = (root, target) => target === root || target.startsWith(root + path.sep);
const keys = (value, expected) => value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).sort().join(",") === [...expected].sort().join(",");
const text = value => typeof value === "string" && value.trim().length > 0 && value.length <= 8192;
const hex = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const familyKey = scope => `0${hash(json(["family", scope.workId, scope.projectRoot])).slice(1)}`;
const snapshotKey = (family, epoch, decision) => `1${hash(json(["snapshot", family, epoch, decision])).slice(1)}`;
const rights = scope => json([scope.objective, scope.constraints, scope.verification, scope.writeScopes, scope.deploymentTargets, scope.workspacePolicy]);

function lexicalPath(value) {
  if (typeof value !== "string" || !path.isAbsolute(value) || value.includes("\0") || path.normalize(value) !== value || value.length > 8192) throw new Error("Path must be absolute and normalized");
  return value;
}

function checkedPath(value, existing = false) {
  lexicalPath(value);
  let current = path.parse(value).root;
  let missing = false;
  for (const part of value.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if (missing) continue;
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) throw new Error(`Symlink is not allowed: ${current}`);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      missing = true;
    }
  }
  if (existing && missing) { const error = new Error(`Path does not exist: ${value}`); error.code = "ENOENT"; throw error; }
  return value;
}

/**
 * Validate an actual native-write path before mapping it to an approved checkout.
 * @param {string} value Absolute normalized path; its final components may not exist.
 * @returns {string} The validated path, without granting authorization.
 * @throws {Error} If the path is malformed or any existing component is a symlink.
 */
export function validateAuthorizationPath(value) {
  return checkedPath(value);
}

function normalize(input, kind, planPath = null, live = true) {
  const fields = ["workId", "projectRoot", "scopeRevision", "title", "objective", "constraints", "verification", "writeScopes", "deploymentTargets", "workspacePolicy"];
  if (!keys(input, fields) || !["plan", "light"].includes(kind)) throw new Error("Invalid scope schema or kind");
  if (![input.workId, input.scopeRevision, input.title, input.objective].every(text) || input.workId.length > 256 || input.scopeRevision.length > 256) throw new Error("Invalid scope identity or description");
  for (const field of ["constraints", "verification"]) if (!Array.isArray(input[field]) || (field === "verification" && !input[field].length) || input[field].length > 128 || !input[field].every(text)) throw new Error(`Invalid ${field}`);
  const root = live ? checkedPath(input.projectRoot, true) : lexicalPath(input.projectRoot);
  if (live && !fs.statSync(root).isDirectory()) throw new Error("Project root must be a directory");
  if (!Array.isArray(input.workspacePolicy) || !input.workspacePolicy.length || input.workspacePolicy.some(x => !["project", "worktree"].includes(x)) || new Set(input.workspacePolicy).size !== input.workspacePolicy.length) throw new Error("Invalid workspace policy");
  const scopes = (values, deployment) => {
    if (!Array.isArray(values) || values.length > 256) throw new Error("Invalid path scopes");
    return values.map(item => {
      if (!keys(item, ["path", "type"]) || !["file", "directory"].includes(item.type)) throw new Error("Invalid path scope");
      const target = live ? checkedPath(item.path) : lexicalPath(item.path);
      if (!deployment && !inside(root, target)) throw new Error("Write scope escapes project root");
      if (live && fs.existsSync(target)) {
        const stat = fs.statSync(target);
        if (item.type === "file" ? !stat.isFile() : !stat.isDirectory()) throw new Error("Path scope type mismatch");
      }
      return { path: target, type: item.type };
    }).sort((a, b) => json(a) < json(b) ? -1 : json(a) > json(b) ? 1 : 0);
  };
  const result = { kind, workId: input.workId, projectRoot: root, scopeRevision: input.scopeRevision, title: input.title, objective: input.objective, constraints: [...input.constraints], verification: [...input.verification], writeScopes: scopes(input.writeScopes, false), deploymentTargets: scopes(input.deploymentTargets, true), workspacePolicy: [...input.workspacePolicy].sort(), planPath };
  if (planPath !== null) live ? checkedPath(planPath, true) : lexicalPath(planPath);
  return result;
}

function readScope(request) {
  if (!request || !["plan", "light"].includes(request.kind)) throw new Error("Invalid authorization request");
  if (request.kind === "light") {
    if (!keys(request, ["kind", "brief"])) throw new Error("Invalid light request");
    return normalize(request.brief, "light");
  }
  if (!keys(request, ["kind", "planPath"])) throw new Error("Invalid plan request");
  const planPath = checkedPath(request.planPath, true);
  const contents = fs.readFileSync(planPath, "utf8");
  if (contents.length > 1024 * 1024) throw new Error("Plan file exceeds size limit");
  const start = contents.indexOf(BEGIN), end = contents.indexOf(END);
  if (start < 0 || end < start || contents.indexOf(BEGIN, start + BEGIN.length) !== -1 || contents.indexOf(END, end + END.length) !== -1) throw new Error("Plan must contain exactly one authorization scope block");
  let data;
  try { data = JSON.parse(contents.slice(start + BEGIN.length, end)); } catch { throw new Error("Invalid authorization scope JSON"); }
  return normalize(data, "plan", planPath);
}

function checkStore(storeDir) {
  checkedPath(storeDir, true);
  const stat = fs.statSync(storeDir);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || (typeof process.getuid === "function" && stat.uid !== process.getuid())) throw new Error("Store directory must be private and owned by the current user");
}

function readFileRecord(storeDir, key) {
  const file = path.join(storeDir, `${key}.json`);
  try {
    checkedPath(file, true);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 1024 * 1024 || (stat.mode & 0o077) !== 0 || (typeof process.getuid === "function" && stat.uid !== process.getuid())) throw new Error("Unsafe authorization record");
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error(`Cannot read authorization record: ${error.message}`);
  }
}

function validateFamily(family, key) {
  const fields = ["version", "type", "key", "workId", "projectRoot", "epoch", "generation", "state", "createdAt", "updatedAt", "snapshots"];
  if (!keys(family, fields) || family.version !== 2 || family.type !== "family" || family.key !== key || !text(family.workId) || family.workId.length > 256 || !text(family.createdAt) || !text(family.updatedAt) || !Number.isSafeInteger(family.epoch) || family.epoch < 1 || !Number.isSafeInteger(family.generation) || family.generation < 1 || !["active", "completed", "revoked"].includes(family.state) || !Array.isArray(family.snapshots) || family.snapshots.length > 256) throw new Error("Invalid authorization record schema or version");
  lexicalPath(family.projectRoot);
  if (familyKey(family) !== key || (family.state === "active" && family.snapshots.length === 0)) throw new Error("Authorization record identity mismatch");
  const seen = new Set();
  for (const item of family.snapshots) {
    const fields = ["key", "decisionId", "generation", "epoch", "state", "scope", "digest", "createdAt", "updatedAt"];
    if (!keys(item, fields) || !hex(item.key) || seen.has(item.key) || !text(item.decisionId) || !Number.isSafeInteger(item.generation) || item.generation < 1 || !Number.isSafeInteger(item.epoch) || item.epoch < 1 || item.epoch > family.epoch || !["active", "completed", "revoked"].includes(item.state) || !text(item.createdAt) || !text(item.updatedAt) || item.key !== snapshotKey(key, item.epoch, item.decisionId)) throw new Error("Invalid authorization snapshot record");
    seen.add(item.key);
    if (item.state === "active" && (family.state !== "active" || item.epoch !== family.epoch)) throw new Error("Invalid authorization snapshot epoch");
    const scope = item.scope;
    if (!keys(scope, ["kind", "workId", "projectRoot", "scopeRevision", "title", "objective", "constraints", "verification", "writeScopes", "deploymentTargets", "workspacePolicy", "planPath"])) throw new Error("Invalid stored scope");
    const { kind, planPath, ...brief } = scope;
    if ((kind === "plan" && typeof planPath !== "string") || (kind === "light" && planPath !== null)) throw new Error("Invalid stored plan path");
    const normalized = normalize(brief, kind, planPath, false);
    if (json(normalized) !== json(scope) || scope.workId !== family.workId || scope.projectRoot !== family.projectRoot || hash(json(scope)) !== item.digest) throw new Error("Authorization record digest or identity mismatch");
  }
  if (family.state === "active" && !family.snapshots.some(item => item.state === "active")) throw new Error("Invalid authorization family state");
  return family;
}

function readFamily(storeDir, key) {
  const family = readFileRecord(storeDir, key);
  if (family === null) return null;
  if (family.type === "tombstone") {
    if (!keys(family, ["version", "type", "key", "generation", "state", "createdAt", "updatedAt"]) || family.version !== 2 || family.key !== key || !Number.isSafeInteger(family.generation) || family.generation < 1 || !["completed", "revoked"].includes(family.state) || !text(family.createdAt) || !text(family.updatedAt)) throw new Error("Invalid authorization tombstone record");
    return family;
  }
  validateFamily(family, key);
  for (const item of family.snapshots) {
    const pointer = readFileRecord(storeDir, item.key);
    if (!keys(pointer, ["version", "type", "key", "familyKey"]) || pointer.version !== 2 || pointer.type !== "snapshot" || pointer.key !== item.key || pointer.familyKey !== key) throw new Error("Authorization snapshot index is missing or invalid");
  }
  return family;
}

function lookupRecord(storeDir, key) {
  if (!hex(key)) throw new Error("Invalid authorization reference");
  const first = readFileRecord(storeDir, key);
  if (!first) return { family: null, item: null, familyKey: key };
  if (first.type === "family" || first.type === "tombstone") {
    const family = readFamily(storeDir, key);
    return { family, item: family.snapshots?.at(-1) ?? null, familyKey: key };
  }
  if (!keys(first, ["version", "type", "key", "familyKey"]) || first.version !== 2 || first.type !== "snapshot" || first.key !== key || !hex(first.familyKey) || first.familyKey === key) throw new Error("Invalid authorization record schema or version");
  const family = readFamily(storeDir, first.familyKey);
  const item = family?.snapshots.find(snapshot => snapshot.key === key);
  if (!item) throw new Error("Authorization snapshot index is not published");
  return { family, item, familyKey: first.familyKey };
}

function publicRecord(family, item, presentation) {
  if (!family) return null;
  if (!item) return { version: 2, key: family.key, decisionId: null, generation: family.generation, state: family.state, familyState: family.state, scope: null, digest: null, createdAt: family.createdAt, updatedAt: family.updatedAt, reference: { key: family.key }, familyReference: { key: family.key }, epoch: family.epoch ?? 1 };
  return { version: 2, ...item, familyState: family.state, reference: { key: item.key }, familyReference: { key: family.key }, ...(presentation ? { presentation: { kind: presentation.kind, planPath: presentation.planPath, title: presentation.title, scopeRevision: presentation.scopeRevision } } : {}) };
}

/**
 * Read a published snapshot or family record for cross-process monitoring.
 * @param {string} storeDir Existing private authorization store directory.
 * @param {string} key Bounded family or snapshot reference key.
 * @returns {object | null} Validated record, or null if the key is absent.
 * @throws {Error} On an invalid store, record, index, or reference; performs no writes.
 */
export function readAuthorizationRecord(storeDir, key) {
  checkStore(storeDir);
  const { family, item } = lookupRecord(storeDir, key);
  return publicRecord(family, item);
}

/**
 * Create a durable scope authorization manager; this is not an OS sandbox.
 * @param {object} options Private existing storeDir, trusted confirm(scope), and optional ISO clock.
 * @returns {object} scope, reference, match, family, authorize, status, active, admit, admitReference, complete and revoke operations.
 *   reference(request) identifies the family; authorize returns a snapshot reference and familyReference.
 *   match(request) returns an equivalent active snapshot without confirmation, or null.
 *   family(ref) returns the family state, epoch and snapshot records for lifecycle coordination.
 *   An equivalent scope returns the immutable original snapshot and request presentation metadata.
 *   Closing either reference closes every active snapshot in the family. Returned state is the snapshot's historical state;
 *   familyState is the current whole-family state. A pre-grant tombstone is terminal.
 *   active and admitReference require a trusted actual project root and validate live paths.
 * @throws {Error} If storage, input, confirmation or admission is invalid. Operations may acquire leases and write private records.
 */
export function createPlanAuthorization({ storeDir, confirm, clock = () => new Date().toISOString() }) {
  checkStore(storeDir);
  const pending = new Map();
  const reference = request => ({ key: familyKey(readScope(request)) });
  const lookup = value => {
    if (value && Object.hasOwn(value, "key")) {
      if (!keys(value, ["key"]) || !hex(value.key)) throw new Error("Invalid authorization reference");
      return value.key;
    }
    return familyKey(readScope(value));
  };
  const now = () => { const value = clock(); if (!text(value) || !Number.isFinite(Date.parse(value))) throw new Error("Clock must return an ISO timestamp"); return value; };
  const save = (key, record, exclusive = false) => {
    checkStore(storeDir);
    const data = `${json(record)}\n`;
    if (Buffer.byteLength(data) > 1024 * 1024) throw new Error("Authorization record exceeds size limit");
    const file = path.join(storeDir, `${key}.json`), temp = path.join(storeDir, `.${key}.${randomUUID()}.tmp`);
    checkedPath(file);
    try {
      const fd = fs.openSync(temp, "wx", 0o600);
      try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      if (exclusive) fs.linkSync(temp, file); else fs.renameSync(temp, file);
    } finally { try { fs.unlinkSync(temp); } catch (error) { if (error.code !== "ENOENT") throw error; } }
  };
  const locked = async (id, fn, type = "metadata", waitMs = 5000) => {
    checkStore(storeDir);
    const lock = path.join(storeDir, `${id}.${type}.lock`);
    checkedPath(lock);
    const lease = await acquireLease(lock, { name: `plan-authorization:${id}:${type}`, waitMs });
    try { return await fn(); } finally { await releaseLease(lease); }
  };
  const resolve = key => lookupRecord(storeDir, key);
  const close = async (request, state) => {
    const key = lookup(request), first = resolve(key);
    return locked(first.familyKey, () => {
      const current = resolve(key), time = now();
      if (current.familyKey !== first.familyKey) throw new Error("Authorization reference changed");
      if (!current.family) {
        if (!key.startsWith("0")) throw new Error("Cannot close a missing authorization snapshot index");
        // Unpublished family references have no recoverable identity; preserve their key as a terminal fence.
        save(key, { version: 2, type: "tombstone", key, generation: 1, state, createdAt: time, updatedAt: time });
        return { version: 2, key, decisionId: null, generation: 1, state, familyState: state, scope: null, digest: null, createdAt: time, updatedAt: time, reference: { key }, familyReference: { key }, epoch: 1 };
      }
      if (current.family.type === "tombstone") {
        const tombstone = { ...current.family, generation: current.family.generation + 1, updatedAt: time };
        save(key, tombstone);
        return publicRecord(tombstone, null);
      }
      const family = { ...current.family, state: current.family.state === "active" ? state : current.family.state, generation: current.family.generation + 1, updatedAt: time, snapshots: current.family.snapshots.map(item => item.state === "active" ? { ...item, state, updatedAt: time } : item) };
      save(family.key, family);
      return publicRecord(family, family.snapshots.find(item => item.key === key) ?? family.snapshots.at(-1));
    });
  };
  return {
    scope: readScope,
    reference,
    async match(request) {
      const scope = readScope(request), id = familyKey(scope);
      return locked(id, () => {
        const family = readFamily(storeDir, id);
        const item = family?.snapshots?.find(value => value.state === "active" && rights(value.scope) === rights(scope));
        return item ? publicRecord(family, item, scope) : null;
      });
    },
    async family(ref) {
      const key = lookup(ref), initial = resolve(key);
      return locked(initial.familyKey, () => {
        const { family } = resolve(key);
        if (!family) return null;
        return { reference: { key: family.key }, state: family.state, epoch: family.epoch ?? 1, snapshots: (family.snapshots ?? []).map(item => publicRecord(family, item)) };
      });
    },
    async status(request) { const key = lookup(request), initial = resolve(key); return locked(initial.familyKey, () => { const result = resolve(key); return publicRecord(result.family, result.item); }); },
    async authorize(request, { signal } = {}) {
      if (signal?.aborted) throw new Error("Authorization cancelled");
      const scope = readScope(request), id = familyKey(scope), requestedDigest = hash(json(scope));
      const pendingKey = `${id}:${hash(rights(scope))}`;
      if (pending.has(pendingKey)) {
        const result = await pending.get(pendingKey);
        if (signal?.aborted) throw new Error("Authorization cancelled");
        if (hash(json(readScope(request))) !== requestedDigest) throw new Error("Authorization scope changed during confirmation");
        return { ...result, presentation: { kind: scope.kind, planPath: scope.planPath, title: scope.title, scopeRevision: scope.scopeRevision } };
      }
      const operation = locked(id, async () => {
        const before = await locked(id, () => readFamily(storeDir, id));
        if (signal?.aborted) throw new Error("Authorization cancelled");
        if (before?.type === "tombstone") throw new Error("Authorization has a terminal tombstone");
        const matching = before?.snapshots.find(item => item.state === "active" && rights(item.scope) === rights(scope));
        if (matching) return publicRecord(before, matching, scope);
        if (signal?.aborted || typeof confirm !== "function") throw new Error("Trusted confirmation unavailable or cancelled");
        const frozen = JSON.parse(json(scope));
        const deepFreeze = value => { if (value && typeof value === "object") { Object.values(value).forEach(deepFreeze); Object.freeze(value); } return value; };
        const decision = await confirm(deepFreeze(frozen), { signal });
        if (decision !== true || signal?.aborted) throw new Error("Authorization denied or cancelled");
        if (hash(json(readScope(request))) !== requestedDigest) throw new Error("Authorization scope changed during confirmation");
        return locked(id, () => {
          const current = readFamily(storeDir, id);
          if (json(current) !== json(before)) throw new Error("Authorization changed during confirmation");
          if (signal?.aborted) throw new Error("Authorization cancelled");
          if (hash(json(readScope(request))) !== requestedDigest) throw new Error("Authorization scope changed during confirmation");
          if (current && current.snapshots.length >= 256) throw new Error("Authorization snapshot limit reached");
          const time = now(), epoch = current ? current.epoch + (current.state === "active" ? 0 : 1) : 1;
          const decisionId = randomUUID(), key = snapshotKey(id, epoch, decisionId);
          const item = { key, decisionId, generation: (current?.generation ?? 0) + 1, epoch, state: "active", scope, digest: requestedDigest, createdAt: time, updatedAt: time };
          const family = { version: 2, type: "family", key: id, workId: scope.workId, projectRoot: scope.projectRoot, epoch, generation: item.generation, state: "active", createdAt: current?.createdAt ?? time, updatedAt: time, snapshots: [...(current?.snapshots ?? []), item] };
          if (Buffer.byteLength(`${json(family)}\n`) > 1024 * 1024) throw new Error("Authorization record exceeds size limit");
          save(key, { version: 2, type: "snapshot", key, familyKey: id }, true);
          save(id, family);
          return publicRecord(family, item, scope);
        });
      }, "confirmation", 5000);
      pending.set(pendingKey, operation);
      try { const result = await operation; if (signal?.aborted) throw new Error("Authorization cancelled"); return result; }
      finally { pending.delete(pendingKey); }
    },
    async active(ref, projectRoot, workspace = "project") {
      const key = lookup(ref), initial = resolve(key);
      return locked(initial.familyKey, () => {
        const { family, item } = resolve(key);
        if (!item || item.state !== "active") throw new Error("No active authorization");
        const { kind, planPath, ...brief } = item.scope;
        const scope = normalize(brief, kind, null);
        if (checkedPath(projectRoot, true) !== scope.projectRoot || !scope.workspacePolicy.includes(workspace)) throw new Error("Authorization project or workspace mismatch");
        return publicRecord(family, item);
      });
    },
    async admitReference(ref, projectRoot, action, options = {}) {
      const key = lookup(ref), initial = resolve(key);
      if (!keys(options, ["includeDeploymentTargets"]) && Object.keys(options).length > 0) throw new Error("Unknown admission option");
      return locked(initial.familyKey, () => {
        const { family, item } = resolve(key);
        if (!item || item.state !== "active") throw new Error("No active authorization");
        const { kind, planPath, ...brief } = item.scope;
        const scope = normalize(brief, kind, null);
        if (checkedPath(projectRoot, true) !== scope.projectRoot) throw new Error("Authorization project mismatch");
        if (!keys(action, ["tool", "path", "workspace"]) || !["write", "edit"].includes(action.tool) || !scope.workspacePolicy.includes(action.workspace)) throw new Error("Unknown or unauthorized capability or workspace");
        const target = checkedPath(action.path);
        const allowed = options.includeDeploymentTargets === false ? scope.writeScopes : [...scope.writeScopes, ...scope.deploymentTargets];
        if (!allowed.some(item => item.type === "file" ? target === item.path : inside(item.path, target))) throw new Error("Path is outside authorized scopes");
        return publicRecord(family, item);
      });
    },
    async admit(request, action) {
      const scope = readScope(request), id = familyKey(scope);
      return locked(id, () => {
        const family = readFamily(storeDir, id);
        const item = family?.snapshots?.find(value => value.state === "active" && rights(value.scope) === rights(scope));
        if (!item) throw new Error("No active matching authorization scope");
        if (!keys(action, ["tool", "path", "workspace"]) || !["write", "edit"].includes(action.tool) || !scope.workspacePolicy.includes(action.workspace)) throw new Error("Unknown or unauthorized capability or workspace");
        const target = checkedPath(action.path);
        if (![...scope.writeScopes, ...scope.deploymentTargets].some(value => value.type === "file" ? target === value.path : inside(value.path, target))) throw new Error("Path is outside authorized scopes");
        return publicRecord(family, item);
      });
    },
    complete: request => close(request, "completed"),
    revoke: request => close(request, "revoked"),
  };
}
