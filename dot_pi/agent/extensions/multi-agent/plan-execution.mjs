import * as fs from "node:fs";
import * as path from "node:path";
import { createPlanAuthorization, readAuthorizationRecord } from "./plan-authorization.mjs";

const GRANT_CONTEXT_VERSION = 2;
const MAX_SCOPES = 256;

const inside = (root, target) => target === root || target.startsWith(root + path.sep);
const lexical = value => typeof value === "string" && path.isAbsolute(value) && path.normalize(value) === value && !value.includes("\0") && value.length <= 8192;
const text = (value, max = 8192) => typeof value === "string" && value.trim().length > 0 && value.length <= max;
const hex = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

function exactKeys(value, expected) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).sort().join(",") === [...expected].sort().join(",");
}

/**
 * Resolve the canonical Git common directory of a worktree or checkout.
 *
 * Child processes and supervisors use this to prove that a delegated worktree
 * really belongs to the approved project instead of trusting a model or a
 * stored label. A missing or malformed `.git` returns undefined, which callers
 * treat as an identity mismatch.
 *
 * @param {string} root Existing checkout or linked worktree root.
 * @returns {string | undefined} Canonical common directory, or undefined.
 */
export function gitCommonDirOf(root) {
  try {
    const dotGit = path.join(root, ".git");
    const stat = fs.lstatSync(dotGit);
    if (stat.isSymbolicLink()) return undefined;
    if (stat.isDirectory()) return fs.realpathSync.native(dotGit);
    if (!stat.isFile()) return undefined;
    const raw = fs.readFileSync(dotGit, "utf8").trim();
    if (!raw.startsWith("gitdir:")) return undefined;
    const gitDir = fs.realpathSync.native(path.resolve(root, raw.slice("gitdir:".length).trim()));
    const commonFile = path.join(gitDir, "commondir");
    if (fs.existsSync(commonFile)) {
      return fs.realpathSync.native(path.resolve(gitDir, fs.readFileSync(commonFile, "utf8").trim()));
    }
    return gitDir;
  } catch {
    return undefined;
  }
}

function validateScopes(value, projectRoot) {
  if (!Array.isArray(value) || value.length > MAX_SCOPES) throw new Error("Invalid plan grant write scopes");
  return value.map(item => {
    if (!exactKeys(item, ["path", "type"]) || !lexical(item.path) || !["file", "directory"].includes(item.type)) throw new Error("Invalid plan grant write scope");
    if (!inside(projectRoot, item.path)) throw new Error("Plan grant write scope escapes the project");
    return { path: item.path, type: item.type };
  });
}

/**
 * Validate one runtime-owned plan grant reference.
 *
 * This is schema validation only: authority still comes from the persistent
 * authorization record re-read at each admission. Rejecting unknown fields
 * prevents a model or copied file from smuggling extra approvals.
 *
 * @param {unknown} value Candidate grant reference.
 * @returns {object} Frozen normalized grant reference.
 * @throws {Error} If the reference is malformed.
 */
export function validatePlanGrant(value) {
  const fields = ["version", "storeDir", "key", "familyKey", "decisionId", "digest", "kind", "workId",
    "scopeRevision", "projectRoot", "workspace", "sourceRoot", "writableRoot",
    "gitCommonDir", "writeScopes", "workspacePolicy"];
  if (!exactKeys(value, fields) || value.version !== GRANT_CONTEXT_VERSION) throw new Error("Invalid plan grant schema");
  if (!hex(value.key) || !hex(value.familyKey) || value.familyKey === value.key || !hex(value.digest) || !text(value.decisionId, 256) ||
      !["plan", "light"].includes(value.kind) || !text(value.workId, 256) || !text(value.scopeRevision, 256)) {
    throw new Error("Invalid plan grant identity");
  }
  for (const candidate of [value.storeDir, value.projectRoot, value.sourceRoot, value.writableRoot]) {
    if (!lexical(candidate)) throw new Error("Invalid plan grant path");
  }
  if (!["project", "worktree"].includes(value.workspace)) throw new Error("Invalid plan grant workspace");
  if (value.workspace === "worktree" ? !lexical(value.gitCommonDir) : !(value.gitCommonDir === null || lexical(value.gitCommonDir))) {
    throw new Error("Invalid plan grant Git identity");
  }
  if (!Array.isArray(value.workspacePolicy) || !value.workspacePolicy.length ||
      value.workspacePolicy.some(item => !["project", "worktree"].includes(item)) ||
      !value.workspacePolicy.includes(value.workspace)) {
    throw new Error("Invalid plan grant workspace policy");
  }
  const writeScopes = validateScopes(value.writeScopes, value.projectRoot);
  return Object.freeze({
    ...value,
    writeScopes: Object.freeze(writeScopes),
    workspacePolicy: Object.freeze([...value.workspacePolicy]),
  });
}

/**
 * Build the runtime-owned grant reference carried into one child execution.
 *
 * The approved scope, decision, and digest are copied from the persistent
 * record; deployment targets are deliberately omitted because they stay
 * parent-only. The immutable snapshot key binds the child's authority, while the
 * family key lets whole-work completion and revocation reach every approved
 * revision. A worktree must prove the same Git common directory as the approved
 * project, otherwise the grant is not usable there. The returned workspace is
 * the authorization-policy location, which may be a worktree even when the job
 * uses project mode inside an already-created linked checkout.
 *
 * @param {object} record Active authorization record returned by the manager.
 * @param {object} workspace Prepared workspace for the delegated job.
 * @param {string} storeDir Private authorization store directory.
 * @returns {object} Frozen grant reference for the child record and context file.
 * @throws {Error} If the record, workspace, or Git identity cannot be trusted.
 */
export function createPlanGrant(record, workspace, storeDir) {
  if (!record?.scope || record.state !== "active" || record.scope.kind === undefined) throw new Error("Plan grant requires an active authorization record");
  if (!record.familyReference?.key) throw new Error("Plan grant requires a stable family reference");
  if (!workspace || !lexical(workspace.writableRoot ?? "")) throw new Error("Plan grant requires a writable workspace");
  const writeScopes = validateScopes(record.scope.writeScopes, record.scope.projectRoot);
  const writableRoot = fs.realpathSync.native(workspace.writableRoot);
  const projectRoot = fs.realpathSync.native(record.scope.projectRoot);
  const projectCommon = gitCommonDirOf(projectRoot);
  let gitCommonDir = null;
  if (workspace.mode === "project") {
    if (writableRoot !== projectRoot) {
      const workspaceCommon = gitCommonDirOf(writableRoot);
      if (!projectCommon || !workspaceCommon || projectCommon !== workspaceCommon) {
        throw new Error("Plan grant project workspace does not match the approved project");
      }
      gitCommonDir = workspaceCommon;
    } else {
      gitCommonDir = projectCommon ?? null;
    }
  } else if (workspace.mode === "worktree") {
    const workspaceCommon = workspace.record?.gitCommonDir
      ? fs.realpathSync.native(workspace.record.gitCommonDir)
      : gitCommonDirOf(writableRoot);
    if (!projectCommon || !workspaceCommon || projectCommon !== workspaceCommon) {
      throw new Error("Plan grant worktree identity does not match the approved project");
    }
    if (writableRoot === projectRoot) throw new Error("Plan grant worktree is not disjoint from the project");
    gitCommonDir = workspaceCommon;
  } else {
    throw new Error("Plan grant workspaces must be project or worktree");
  }
  return validatePlanGrant({
    version: GRANT_CONTEXT_VERSION,
    storeDir,
    key: record.reference?.key ?? record.key,
    familyKey: record.familyReference?.key,
    decisionId: record.decisionId,
    digest: record.digest,
    kind: record.scope.kind,
    workId: record.scope.workId,
    scopeRevision: record.scope.scopeRevision,
    projectRoot: record.scope.projectRoot,
    workspace: writableRoot !== projectRoot ? "worktree" : workspace.mode,
    sourceRoot: workspace.sourceRoot,
    writableRoot,
    gitCommonDir,
    writeScopes,
    workspacePolicy: record.scope.workspacePolicy,
  });
}

/**
 * Persist the frozen grant context for one delegated job.
 *
 * @param {string} runtimeRoot Private job runtime directory.
 * @param {object} options Job identity and validated grant reference.
 * @returns {Promise<string>} Absolute context path.
 * @throws {Error} If the runtime directory escapes the job or the grant is invalid.
 */
export async function writePlanGrantContext(runtimeRoot, options) {
  const expected = { version: GRANT_CONTEXT_VERSION, jobId: options.jobId, role: options.role, mode: options.mode, grant: validatePlanGrant(options.grant) };
  fs.mkdirSync(runtimeRoot, { recursive: true, mode: 0o700 });
  const root = fs.realpathSync.native(runtimeRoot);
  const file = path.join(root, "plan-grant.json");
  await fs.promises.writeFile(file, `${JSON.stringify(expected, null, 2)}\n`, { encoding: "utf8", mode: 0o400 });
  return file;
}

/**
 * Read and validate a child's frozen grant context.
 *
 * @param {string | undefined} contextPath Context file named by the runtime environment.
 * @param {string | undefined} runtimeRoot Private job runtime directory.
 * @param {object} expected Actual environment identity: jobId, role, mode, sourceRoot, writableRoot.
 * @returns {object | undefined} Frozen context, or undefined when unavailable or mismatched.
 */
export function readPlanGrantContext(contextPath, runtimeRoot, expected) {
  if (!contextPath || !runtimeRoot) return undefined;
  try {
    const root = fs.realpathSync.native(runtimeRoot);
    const candidate = fs.realpathSync.native(contextPath);
    if (!inside(root, candidate)) return undefined;
    const value = JSON.parse(fs.readFileSync(candidate, "utf8"));
    if (!exactKeys(value, ["version", "jobId", "role", "mode", "grant"]) || value.version !== GRANT_CONTEXT_VERSION) return undefined;
    if (value.jobId !== expected.jobId || value.role !== expected.role || value.mode !== expected.mode) return undefined;
    const grant = validatePlanGrant(value.grant);
    const virtualRoot = fs.realpathSync.native(expected.writableRoot);
    const sourceRoot = fs.realpathSync.native(expected.sourceRoot);
    if (grant.writableRoot !== virtualRoot || grant.sourceRoot !== sourceRoot) return undefined;
    const policyWorkspace = virtualRoot === fs.realpathSync.native(grant.projectRoot) ? "project" : "worktree";
    if (grant.workspace !== policyWorkspace) return undefined;
    return Object.freeze({ version: GRANT_CONTEXT_VERSION, jobId: value.jobId, role: value.role, mode: value.mode, grant });
  } catch {
    return undefined;
  }
}

/**
 * Report why an in-flight grant closure must stop its own execution.
 *
 * Supervisors poll this so cross-process revocation is observed without the
 * parent's memory or a second approval prompt. Corrupt or missing evidence
 * fails closed.
 *
 * @param {object} grant Validated grant reference.
 * @returns {string | undefined} Closure reason, or undefined while active.
 */
export function planGrantClosureReason(grant) {
  try {
    const record = readAuthorizationRecord(grant.storeDir, grant.key);
    if (!record) return "Plan authorization record is missing";
    if (record.state !== "active") return `Plan authorization is ${record.state}`;
    if (record.decisionId !== grant.decisionId || record.digest !== grant.digest) return "Plan authorization record changed";
    if (!record.scope || record.scope.workId !== grant.workId || record.scope.scopeRevision !== grant.scopeRevision) return "Plan authorization scope changed";
    if (record.familyReference?.key !== grant.familyKey) return "Plan authorization family changed";
    return undefined;
  } catch (error) {
    return `Plan authorization record is unavailable: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * Admit one child native write/edit inside the approved scope.
 *
 * The caller has already enforced the role, writable root, and protected-path
 * rules. This check maps the actual workspace target back to the approved
 * project path, re-reads the persistent record, and excludes parent-only
 * deployment targets. Shell and Python execution remain outside this check by
 * design; they are not an OS filesystem sandbox.
 *
 * @param {object} options Context, canonical absolute target, and native tool name.
 * @returns {Promise<string | null>} Block reason, or null when admitted.
 */
export async function checkPlanGrantNativeWrite(options) {
  const { context, target, tool } = options;
  if (!context) return "Plan authorization context is unavailable";
  if (!["write", "edit"].includes(tool) || typeof target !== "string" || !path.isAbsolute(target)) return "Unknown delegated native write";
  const { grant } = context;
  let writable;
  try {
    writable = fs.realpathSync.native(grant.writableRoot);
  } catch {
    return "Plan authorization workspace is unavailable";
  }
  if (grant.workspace === "worktree") {
    if (!grant.gitCommonDir || gitCommonDirOf(writable) !== fs.realpathSync.native(grant.gitCommonDir)) {
      return "Plan authorization workspace identity does not match the approved project";
    }
  } else if (writable !== fs.realpathSync.native(grant.projectRoot)) {
    if (!grant.gitCommonDir || gitCommonDirOf(writable) !== fs.realpathSync.native(grant.gitCommonDir)) {
      return "Plan authorization workspace identity does not match the approved project";
    }
  }
  if (!inside(writable, target)) return "Write target is outside the plan grant workspace";
  const mapped = path.join(grant.projectRoot, path.relative(writable, target));
  try {
    const record = await createPlanAuthorization({ storeDir: grant.storeDir }).admitReference(
      { key: grant.key },
      grant.projectRoot,
      { tool, path: mapped, workspace: grant.workspace },
      { includeDeploymentTargets: false },
    );
    if (record.decisionId !== grant.decisionId || record.digest !== grant.digest ||
        record.scope?.workId !== grant.workId || record.scope?.scopeRevision !== grant.scopeRevision ||
        record.familyReference?.key !== grant.familyKey) {
      return "Plan authorization record changed";
    }
    return null;
  } catch (error) {
    return `Plan authorization denied: ${error instanceof Error ? error.message : String(error)}`;
  }
}
