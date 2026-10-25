import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { MULTI_AGENT_STATE_DIR, MULTI_AGENT_LEASE_DIR } from "./lease-scope.mjs";
import { acquireLease, releaseLease } from "./lease.mjs";
import { readResumeBytes, parseResumeJson } from "./resume-history";
import type { SubagentJobRecord, PreparedWorkspace, LeaseHandle } from "./types";

const CAP = 1024 * 1024;
const MAX_PATHS = 4096;
function directory(value: string) {
  if (!path.isAbsolute(value) || fs.realpathSync(value) !== value || !fs.lstatSync(value).isDirectory()) throw new Error("Redirected or missing resume workspace");
  const stat = fs.lstatSync(value, { bigint: true });
  return [value, String(stat.dev), String(stat.ino), String(stat.mode)];
}
function git(cwd: string, args: string[]): string {
  const bytes = execFileSync("git", ["--no-optional-locks", "-C", cwd, ...args], {
    maxBuffer: CAP, timeout: 5000, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
  });
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}
function relative(root: string, value: string): string {
  const rel = path.relative(root, value);
  if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) throw new Error("Escaped resume cwd/path");
  return rel;
}
function openDirectory(value: string): number {
  return fs.openSync(value, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
}
function statMetadata(rel: string, stat: fs.BigIntStats) {
  if (!stat.isFile() && !stat.isDirectory() && !stat.isSymbolicLink()) throw new Error("Unsupported resume artifact type");
  return [rel, ...[stat.dev, stat.ino, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].map(String)];
}
function metadata(root: string, rel: string) {
  const parts = rel.split(path.sep);
  if (!rel || path.isAbsolute(rel) || parts.some(p => !p || p === "." || p === "..")) throw new Error("Unsupported resume artifact path");
  const descriptors = [openDirectory(root)];
  try {
    for (let i = 0; i < parts.length; i++) {
      const anchored = `/proc/self/fd/${descriptors.at(-1)}/${parts[i]}`;
      try {
        if (i === parts.length - 1) return statMetadata(rel, fs.lstatSync(anchored, { bigint: true }));
        descriptors.push(openDirectory(anchored));
      } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return [rel, "missing"]; throw error; }
    }
  } finally { for (const fd of descriptors.reverse()) fs.closeSync(fd); }
}
function artifacts(root: string) {
  const result: unknown[] = [];
  const visit = (fd: number, parent: string, depth: number) => {
    if (depth > 64) throw new Error("Resume artifact depth bounds exceeded");
    const anchored = `/proc/self/fd/${fd}`;
    const names = fs.readdirSync(anchored, { encoding: "buffer" });
    if (names.length + result.length > MAX_PATHS) throw new Error("Resume artifact bounds exceeded");
    for (const raw of names.sort(Buffer.compare)) {
      const name = new TextDecoder("utf-8", { fatal: true }).decode(raw);
      const file = `${anchored}/${name}`;
      const rel = parent ? path.join(parent, name) : name;
      const stat = fs.lstatSync(file, { bigint: true });
      result.push(statMetadata(rel, stat));
      if (result.length > MAX_PATHS) throw new Error("Resume artifact bounds exceeded");
      if (stat.isDirectory()) {
        const child = openDirectory(file);
        try {
          const current = fs.fstatSync(child, { bigint: true });
          if (current.dev !== stat.dev || current.ino !== stat.ino) throw new Error("Resume artifact directory changed");
          visit(child, rel, depth + 1);
        } finally { fs.closeSync(child); }
      }
    }
  };
  const fd = openDirectory(root);
  try { visit(fd, "", 0); } finally { fs.closeSync(fd); }
  if (Buffer.byteLength(JSON.stringify(result)) > CAP) throw new Error("Resume artifact metadata bounds exceeded");
  return result;
}
function repository(cwd: string, expectedRoot: string) {
  directory(cwd);
  const root = git(cwd, ["rev-parse", "--show-toplevel"]).trimEnd();
  if (root !== expectedRoot) throw new Error("Resume repository identity mismatch");
  const rootIdentity = directory(root);
  const commonDir = path.resolve(root, git(root, ["rev-parse", "--git-common-dir"]).trimEnd());
  const commonIdentity = directory(commonDir);
  const gitDir = path.resolve(root, git(root, ["rev-parse", "--absolute-git-dir"]).trimEnd());
  const gitIdentity = directory(gitDir);
  if (gitDir !== commonDir) {
    const backlink = new TextDecoder("utf-8", { fatal: true }).decode(readResumeBytes(path.join(gitDir, "gitdir"), 4096)).trimEnd();
    if (backlink !== path.join(root, ".git")) throw new Error("Resume worktree Git backlink mismatch");
  }
  const registrations = git(root, ["worktree", "list", "--porcelain", "-z"]).split("\0");
  if (registrations.filter(field => field === `worktree ${root}`).length !== 1) throw new Error("Resume Git worktree is not uniquely registered");
  const head = git(root, ["rev-parse", "--verify", "HEAD"]).trimEnd();
  const headRef = git(root, ["rev-parse", "--symbolic-full-name", "HEAD"]).trimEnd();
  if (!/^[a-f0-9]{40,64}$/.test(head)) throw new Error("Unsupported resume HEAD");
  const status = git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"]);
  const fields = status ? status.split("\0") : [];
  if (fields.length && fields.pop() !== "") throw new Error("Truncated resume Git status");
  const paths: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (field.length < 4 || field[2] !== " ") throw new Error("Unsupported resume Git status");
    paths.push(field.slice(3));
    if (/[RC]/.test(field.slice(0, 2))) {
      if (!fields[++i]) throw new Error("Truncated resume rename status");
      paths.push(fields[i]);
    }
  }
  if (paths.length > MAX_PATHS) throw new Error("Resume changed-path bounds exceeded");
  const index = path.resolve(root, git(root, ["rev-parse", "--git-path", "index"]).trimEnd());
  let indexHash = "missing";
  try { indexHash = createHash("sha256").update(readResumeBytes(index, 8 * CAP)).digest("hex"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  return { rootIdentity, commonDir, commonIdentity, gitIdentity, head, headRef, indexHash, status,
    changed: [...new Set(paths)].sort().map(rel => metadata(root, rel)) };
}

/**
 * Observe bounded current workspace identity and metadata without reading file contents or changing Git.
 * @param job Verified frozen source job; registry creator metadata must agree exactly for borrowed workspaces.
 * @returns Derived workspace and an opaque current-state fingerprint, not an interruption-time snapshot.
 * @throws On missing, redirected, oversized or unsupported state. Never creates a replacement workspace.
 */
export function observeResumeWorkspace(job: SubagentJobRecord) {
  const cwdIdentity = directory(job.cwd);
  const sourceIdentity = directory(job.sourceRoot);
  const workspace: PreparedWorkspace = { mode: job.mode, cwd: job.cwd, sourceRoot: job.sourceRoot };
  let state: unknown;
  if (job.mode === "scratch" || job.mode === "worktree") {
    const record = job.workspace;
    if (!record || record.mode !== job.mode || !/^[A-Za-z0-9-]{1,128}$/.test(record.id) || !record.jobId || record.sourceRoot !== job.sourceRoot) throw new Error("Missing resume workspace creator metadata");
    const registry = parseResumeJson(new TextDecoder("utf-8", { fatal: true }).decode(readResumeBytes(path.join(MULTI_AGENT_STATE_DIR, "workspaces.json"), CAP)));
    if (!Array.isArray(registry) || registry.length > MAX_PATHS) throw new Error("Unsupported resume workspace registry");
    const matches = registry.filter(item => item.id === record.id || item.path === record.path);
    if (matches.length !== 1 || JSON.stringify(matches[0]) !== JSON.stringify(record)) throw new Error("Resume workspace registry mismatch");
    const rootIdentity = directory(record.path);
    const relativeCwd = relative(record.path, job.cwd);
    workspace.record = record;
    workspace.borrowed = true;
    workspace.writableRoot = record.path;
    if (job.mode === "scratch") state = { rootIdentity, relativeCwd, artifacts: artifacts(record.path), record };
    else {
      if (record.repoRoot !== job.sourceRoot || !record.gitCommonDir) throw new Error("Missing resume worktree repository metadata");
      const source = repository(job.sourceRoot, job.sourceRoot);
      const worktree = repository(job.cwd, record.path);
      if (source.commonDir !== record.gitCommonDir || worktree.commonDir !== record.gitCommonDir || record.path === job.sourceRoot) throw new Error("Resume Git common-directory mismatch");
      state = { rootIdentity, relativeCwd, source, worktree, record };
    }
  } else {
    if (job.workspace) throw new Error("Unexpected resume workspace record");
    relative(job.sourceRoot, job.cwd);
    let isGit = true;
    try { git(job.cwd, ["rev-parse", "--show-toplevel"]); }
    catch (error) {
      if (!(error as any).stderr?.toString().includes("not a git repository")) throw error;
      isGit = false;
    }
    if (job.mode === "project" && !isGit) throw new Error("Resume project requires a Git repository");
    if (!isGit && job.cwd !== job.sourceRoot) throw new Error("Unverifiable non-Git research root");
    state = isGit ? repository(job.cwd, job.sourceRoot) : artifacts(job.sourceRoot);
    if (job.mode === "project") workspace.writableRoot = job.sourceRoot;
  }
  return { workspace, fingerprint: createHash("sha256").update(JSON.stringify({ cwdIdentity, sourceIdentity, state })).digest("hex") };
}

/** Borrow a verified registered workspace under its existing lifecycle lease; never update creator metadata or delete it on failure. */
export async function borrowResumeWorkspace(job: SubagentJobRecord, jobId: string, signal?: AbortSignal): Promise<PreparedWorkspace> {
  const before = observeResumeWorkspace(job);
  const workspace = before.workspace;
  if (!workspace.record) return workspace;
  workspace.lease = await acquireLease(path.join(MULTI_AGENT_LEASE_DIR, `workspace-${workspace.record.id}.lock`), {
    name: `workspace:${workspace.record.id}`, jobId, signal, waitMs: 0, canRecover: async () => false,
  }) as LeaseHandle;
  try {
    if (observeResumeWorkspace(job).fingerprint !== before.fingerprint) throw new Error("Resume workspace changed while acquiring lease");
    return workspace;
  } catch (error) { await releaseLease(workspace.lease); throw error; }
}
