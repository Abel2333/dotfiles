import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { testChildEnv } from "./child-env.mjs";

const EXTENSION_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const INDEX_PATH = path.join(EXTENSION_ROOT, "index.ts");

function runDriver(root, source) {
  const driver = path.join(root, "task-authorization-driver.ts");
  const output = path.join(root, "task-authorization-result.json");
  fs.writeFileSync(driver, source.replaceAll("__OUTPUT__", JSON.stringify(output)));
  const result = spawnSync(
    "pi",
    ["--no-extensions", "--extension", driver, "--list-models"],
    {
      env: testChildEnv({
        PI_CODING_AGENT_DIR: path.join(root, "agent"),
        PI_OFFLINE: "1",
      }),
      encoding: "utf8",
      timeout: 60_000,
    },
  );
  assert.equal(result.error, undefined, String(result.error));
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(fs.existsSync(output), true, result.stderr || result.stdout || `driver did not write ${output}`);
  const evidence = JSON.parse(fs.readFileSync(output, "utf8"));
  if (evidence.error) throw new Error(evidence.error);
}

/**
 * Migrated parent/child integration contract for persistent scope grants.
 *
 * The legacy file asserted one editor plus one decision per execution and that
 * lifecycle events such as goal revision or a branch advance revoked parent
 * authority. Under the approved plan-level model that is intentionally the
 * opposite contract: one short decision covers the frozen scope across phases,
 * sessions, implementer launches, follow-ups and resumes, while each execution
 * still validates its actual workspace, model, leases and branch before
 * dispatch. This test keeps the pre-approval, denial, symlink, scope change,
 * dispatch race, selection isolation and completion/revocation regressions.
 */
test("persistent scope grants drive startup, parent guard, sessions and commands", { concurrency: 1 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-task-auth-integration-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  runDriver(root, `
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createMultiAgent } from ${JSON.stringify(INDEX_PATH)};
import { procStartToken } from ${JSON.stringify(path.join(EXTENSION_ROOT, "lease.mjs"))};
import { writePlanGrantContext, readPlanGrantContext, checkPlanGrantNativeWrite } from ${JSON.stringify(path.join(EXTENSION_ROOT, "plan-execution.mjs"))};
import { createPlanAuthorization } from ${JSON.stringify(path.join(EXTENSION_ROOT, "plan-authorization.mjs"))};

const root = ${JSON.stringify(root)};
const output = __OUTPUT__;
const save = (value) => fs.writeFileSync(output, JSON.stringify(value));
try {
  const repo = path.join(root, "repo");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.mkdirSync(path.join(repo, "plans"), { recursive: true });
  fs.writeFileSync(path.join(repo, "plans", "plan.md"), "# Fixture plan\\n");
  fs.writeFileSync(path.join(repo, "src", "existing.mjs"), "export {};\\n");
  const git = (args) => {
    const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git(["init", "--quiet"]);
  git(["add", "."]);
  git(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "fixture"]);

  const agentDir = path.join(root, "agent");
  const storeDir = path.join(agentDir, "multi-agent", "plan-approvals");
  fs.mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(storeDir, 0o700);
  const now = "2026-01-01T00:00:00.000Z";
  const sessions = [];
  const newSession = () => { const manager = SessionManager.inMemory(repo); sessions.push(manager); return manager; };
  assert.notEqual(newSession().getSessionId?.(), newSession().getSessionId?.());

  const harness = (manager, options = {}) => {
    const harnessRoot = options.cwd ?? repo;
    const tools = new Map(), commands = new Map(), handlers = new Map(), notices = [], uiCalls = [];
    const state = { selects: 0, editors: 0, starts: [], nextSelect: "Approve", pendingSelect: undefined, beforeStart: undefined };
    const ui = {
      async select(_title, choices) {
        state.selects += 1;
        uiCalls.push({ kind: "select", choices });
        if (typeof state.nextSelect === "function") return await state.nextSelect();
        return state.nextSelect;
      },
      async editor() { state.editors += 1; throw new Error("the plan authorization flow must not open an editor"); },
      notify(message, level) { notices.push({ message, level }); },
      setStatus() {}, setWidget() {},
    };
    const ctx = {
      cwd: harnessRoot, hasUI: true, mode: "tui", sessionManager: manager,
      isIdle: () => true, hasPendingMessages: () => false,
      model: { provider: "test", id: "parent" },
      modelRegistry: { find(provider, id) { return { provider, id, reasoning: false }; } },
      ui,
    };
    const snapshotFor = options => {
      const jobDir = path.join(agentDir, "subagent-sessions", options.id);
      fs.mkdirSync(path.join(jobDir, "sessions"), { recursive: true });
      return {
        job: { version: 1, id: options.id, agent: options.task.agent, task: options.task.task, summary: options.task.summary,
          mode: options.task.workspace, model: options.model, state: "completed", cwd: options.workspace.cwd,
          sourceRoot: options.workspace.sourceRoot, jobDir, sessionDir: path.join(jobDir, "sessions"),
          createdAt: now, updatedAt: now, planGrant: options.planGrant },
        live: { jobId: options.id, state: "completed", updatedAt: now, lastEventAt: now, activitySeq: 0, activity: "done",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 } },
        elapsedMs: 0, supervisorIdentity: "dead", childIdentity: "dead", pendingApprovals: [],
      };
    };
    createMultiAgent({
      on(name, handler) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
      registerTool(tool) { tools.set(tool.name, tool); },
      registerCommand(name, command) { commands.set(name, command); },
      appendEntry(type, data) { manager.appendCustomEntry(type, data); },
    }, {
      findAgent(agent) { return { name: agent, description: "fixture", systemPrompt: "fixture", filePath: "fixture" }; },
      async hasActiveFeasibilityJob() { return false; },
      async acquireFeasibilityLease() { return undefined; },
      async acquireImplementerLeases() { return []; },
      async prepareWorkspace(mode, cwd) {
        if (mode === "worktree") {
          const artifact = path.join(root, "worktree-" + Math.random().toString(16).slice(2));
          fs.mkdirSync(artifact, { recursive: true });
          return { mode, cwd: artifact, sourceRoot: harnessRoot, writableRoot: artifact, record: { id: path.basename(artifact), mode, path: artifact, sourceRoot: harnessRoot, repoRoot: harnessRoot, gitCommonDir: path.join(repo, ".git"), createdAt: now, task: "fixture", jobId: undefined } };
        }
        return { mode, cwd, sourceRoot: harnessRoot, writableRoot: mode === "project" ? harnessRoot : undefined };
      },
      async startJob(startOptions) {
        if (state.beforeStart) await state.beforeStart(startOptions);
        await startOptions.beforeDispatch();
        state.starts.push(startOptions);
        return snapshotFor(startOptions);
      },
      async releasePreparedWorkspaceLease() {}, async releaseUnstartedLeases() {}, async releaseUnstartedLease() {},
      async findJobUsingWorkspace() { return undefined; }, async cleanupWorkspace() {},
    });
    return {
      ctx, tools, commands, state, notices, uiCalls,
      async event(name, event) { let value; for (const handler of handlers.get(name) ?? []) value = await handler(event, ctx); return value; },
      call(name, input, signal) { return tools.get(name).execute("call", input, signal, undefined, ctx); },
      command(name, args = "") { return commands.get(name).handler(args, ctx); },
      retained(snapshot) {
        manager.appendMessage({ role: "toolResult", toolCallId: "retain-" + snapshot.job.id, toolName: "subagent_start",
          content: [], isError: false, timestamp: 1, details: { action: "start", jobs: [snapshot] } });
      },
    };
  };

  const blocked = async (h, toolName, input, label = toolName) => {
    const value = await h.event("tool_call", { toolName, input });
    assert.equal(value?.block, true, label);
    return value;
  };
  const allowed = async (h, toolName, input, label = toolName) => {
    assert.equal(await h.event("tool_call", { toolName, input }), undefined, label);
  };
  const contextFor = async (grant, name, roots = { sourceRoot: repo, writableRoot: repo }) => {
    const runtime = path.join(root, "runtime-" + name);
    const file = await writePlanGrantContext(runtime, { jobId: name, role: "implementer", mode: grant.workspace, grant });
    return readPlanGrantContext(file, runtime, { jobId: name, role: "implementer", mode: grant.workspace, sourceRoot: roots.sourceRoot, writableRoot: roots.writableRoot });
  };

  const implementer = { agent: "implementer", workspace: "project",
    task: "Implement the approved scoped change and verify it", summary: "Scoped implementation", model: "test/model" };
  const startProject = async (h, task = implementer.task) => h.call("subagent_start", { ...implementer, task });
  const deferredSelect = h => {
    let release, markOpened;
    const opened = new Promise(resolve => { markOpened = resolve; });
    h.state.nextSelect = () => { markOpened(); return new Promise(resolve => { release = resolve; }); };
    return { opened, release: value => { h.state.nextSelect = "Approve"; release(value); } };
  };
  const brief = (patch = {}) => ({
    workId: "scoped-task", scopeRevision: "1", title: "Scoped task", objective: "Implement scoped change",
    constraints: ["Keep scope"], verification: ["node --test"],
    writeScopes: [{ path: "src", type: "directory" }, { path: "plans", type: "directory" }],
    deploymentTargets: [{ path: path.join(root, "deploy"), type: "file" }],
    workspacePolicy: ["project", "worktree"], ...patch,
  });

  const first = harness(newSession());
  assert(first.tools.has("agent_plan_authorize"));
  assert(first.commands.has("agent-plan"));

  // Pre-approval exploration stays available; formal parent and implementer
  // effects require the real decision.
  await blocked(first, "edit", { path: "src/new.mjs" }, "unapproved edit");
  await blocked(first, "write", { path: "src/new.mjs" }, "unapproved write");
  // Shell and Python exploration is a known pre-approval capability; it is not
  // an operating-system filesystem sandbox.
  await allowed(first, "bash", { command: "touch src/new" }, "pre-approval shell exploration");
  await allowed(first, "python", { code: "print(1)" }, "pre-approval Python exploration");
  await blocked(first, "unknown_nested_tool", {}, "unknown effect");
  await blocked(first, "memory_delete", {}, "unknown memory-like effect");
  await allowed(first, "memory_save", { scope: "user", kind: "preference", subject: "fixture", content: "A durable user preference." });
  await allowed(first, "read", { path: "src" });
  await allowed(first, "grep", { pattern: "existing", path: "src" });
  await allowed(first, "find", { pattern: "*.mjs", path: "src" });
  await allowed(first, "ls", { path: "src" });
  await allowed(first, "memory_search", { query: "project conventions" });
  await allowed(first, "exa_search", { query: "read only research" });
  await allowed(first, "write", { path: "plans/plan.md" });
  await allowed(first, "bash", { command: "pwd" });
  await allowed(first, "bash", { command: "node --check src/existing.mjs" });
  await allowed(first, "agent_goal", {});
  await allowed(first, "subagent_metrics", {});
  await allowed(first, "subagent_start", { agent: "scout", task: "Inspect only", summary: "Inspect", model: "test/model" });
  await assert.rejects(startProject(first), /No active/);

  // Missing UI, denial, editor and scope escape never create authority.
  first.ctx.hasUI = false;
  await assert.rejects(first.call("agent_task_authorize", brief()), /confirmation|denied/);
  first.ctx.hasUI = true;
  first.state.nextSelect = "Cancel";
  await assert.rejects(first.call("agent_task_authorize", brief()), /denied|cancelled/);
  first.state.nextSelect = "Approve";
  await assert.rejects(first.call("agent_task_authorize", brief({ writeScopes: [{ path: path.join(root, "outside"), type: "directory" }] })), /escapes/);
  assert.equal(first.state.editors, 0);
  await blocked(first, "write", { path: "src/denied.mjs" });
  first.state.selects = 0;

  // One short structured decision (no Markdown, no editor) covers the frozen
  // scope. Deployment targets authorize the parent only.
  const grant = await first.call("agent_task_authorize", brief());
  assert.equal(first.state.selects, 1);
  assert.equal(first.state.editors, 0);
  assert.equal(grant.details.scope.kind, "light");
  assert.equal(grant.details.scope.workId, "scoped-task");
  const grantKey = grant.details.reference.key;
  await allowed(first, "edit", { path: "src/new.mjs" });
  await allowed(first, "write", { path: "src/nested/new.mjs" });
  await blocked(first, "write", { path: "outside.mjs" });
  await blocked(first, "write", { path: "src/../outside.mjs" });
  await allowed(first, "edit", { path: path.join(root, "deploy") }, "parent deployment target");
  fs.mkdirSync(path.join(root, "outside"), { recursive: true });
  fs.symlinkSync(path.join(root, "outside"), path.join(repo, "src", "link"));
  // Redirected targets are denied by the manager; the parent guard reports a
  // generic denial, and plan-authorization.test asserts the symlink reason.
  await blocked(first, "write", { path: "src/link/escape.mjs" }, "symlink escape");
  fs.unlinkSync(path.join(repo, "src", "link"));

  // Two implementer launches reuse the same decision; the runtime-owned grant
  // reference (not model text) is propagated to each child launch.
  await startProject(first);
  await startProject(first, "Implement a second approved scoped change and verify it");
  assert.equal(first.state.starts.length, 2);
  assert.equal(first.state.selects, 1);
  const grants = first.state.starts.map(start => start.planGrant);
  for (const propagated of grants) {
    assert(propagated, "child launch carries the runtime-owned grant");
    assert.equal(propagated.key, grantKey);
    assert.equal(propagated.decisionId, grant.details.decisionId);
    assert.equal(propagated.digest, grant.details.digest);
    assert.equal(propagated.workId, "scoped-task");
    assert.equal(propagated.projectRoot, repo);
    assert.equal(propagated.workspace, "project");
    assert.deepEqual(propagated.writeScopes.map(item => item.path), [path.join(repo, "plans"), path.join(repo, "src")]);
    assert.equal(Object.hasOwn(propagated, "deploymentTargets"), false, "deployment targets stay parent-only");
  }
  assert.equal(grants[0].key, grants[1].key);
  await assert.rejects(first.call("agent_task_authorize", { ...brief(), approved: true }), /Invalid/);

  // Status, ordinary settlement and goal/branch progress do not expire or
  // re-approve the grant; a second identical request stays silent.
  await first.command("agent-task");
  assert.match(first.notices.at(-1).message, /scoped-task/);
  await first.command("agent-task", "status scoped-task");
  assert.match(first.notices.at(-1).message, /active/);
  await first.event("agent_settled", { aborted: false });
  await allowed(first, "write", { path: "src/after-settle.mjs" });
  await first.call("agent_goal_set", { goalId: "plan-progress", objective: "Keep authority", constraints: [], requirements: [{ id: "AC-1", description: "Keep authority" }] });
  await first.call("agent_goal_revise", { expectedRevision: 1, objective: "Revised progress", constraints: [], requirements: [{ id: "AC-1", description: "Keep authority" }] });
  await allowed(first, "write", { path: "src/after-goal-revise.mjs" });
  git(["checkout", "-b", "progress-branch"]);
  await allowed(first, "write", { path: "src/after-branch.mjs" });
  git(["checkout", "-"]);
  await first.call("agent_task_authorize", brief());
  assert.equal(first.state.selects, 1);

  // Reload of the same session restores the selected grant with no prompt.
  const reloaded = harness(first.ctx.sessionManager);
  await allowed(reloaded, "write", { path: "src/after-reload.mjs" });
  await startProject(reloaded, "Implement after reload");
  assert.equal(reloaded.state.selects, 0);
  assert.equal(reloaded.state.starts[0].planGrant.key, grantKey);

  // Another session cannot hijack the same grant while the first controller is
  // live, and its own selection never changes the first session's selection.
  const secondSession = harness(newSession());
  await assert.rejects(secondSession.call("agent_task_authorize", brief()), /controlled by another live session/);
  const otherPlan = { workId: "other-task", scopeRevision: "1", title: "Other", objective: "Other scoped change", constraints: [],
    verification: ["node --test"], writeScopes: [{ path: "src/other", type: "directory" }], deploymentTargets: [], workspacePolicy: ["project"] };
  fs.mkdirSync(path.join(repo, "src", "other"), { recursive: true });
  const otherGrant = await secondSession.call("agent_task_authorize", otherPlan);
  await allowed(secondSession, "write", { path: "src/other/file.mjs" });
  await blocked(secondSession, "write", { path: "src/not-other.mjs" });
  await startProject(secondSession, "Implement the other scoped change");
  assert.equal(secondSession.state.starts[0].planGrant.key, otherGrant.details.reference.key);
  await allowed(first, "write", { path: "src/first-session-still-mine.mjs" });
  assert.notEqual(grantKey, otherGrant.details.reference.key);

  // A scope amendment prompts once; until the decision the new path stays
  // denied and the old grant is unchanged.
  let deferred = deferredSelect(first);
  const amended = first.call("agent_task_authorize", brief({ scopeRevision: "2", writeScopes: [{ path: "tests", type: "directory" }] }));
  await deferred.opened;
  fs.mkdirSync(path.join(repo, "tests"), { recursive: true });
  await blocked(first, "write", { path: "tests/new.mjs" }, "unapproved amended scope");
  deferred.release("Approve");
  const amendedGrant = await amended;
  assert.equal(first.state.selects, 2);
  await allowed(first, "write", { path: "tests/new.mjs" });
  await blocked(first, "write", { path: "src/new.mjs" }, "old scope no longer selected");

  // Selecting another plan keeps the unconfirmed earlier work addressable.
  fs.mkdirSync(path.join(repo, "src", "later"), { recursive: true });
  const laterGrant = await first.call("agent_task_authorize", {
    ...brief(), workId: "later-task", objective: "Later scoped work",
    writeScopes: [{ path: "src/later", type: "directory" }], deploymentTargets: [],
  });
  assert.notEqual(laterGrant.details.reference.key, amendedGrant.details.reference.key);
  first.notices.length = 0;
  await first.command("agent-task");
  assert.match(first.notices.at(-1).message, /scoped-task/);
  assert.match(first.notices.at(-1).message, /later-task/);
  await first.command("agent-task", "status scoped-task");
  assert.match(first.notices.at(-1).message, /scoped-task/);
  await first.command("agent-task", "revoke scoped-task");
  await allowed(first, "write", { path: "src/later/kept.mjs" });
  await blocked(first, "write", { path: "tests/new.mjs" }, "revoked retained grant");

  // A wrong-kind command never aborts the other kind's pending decision.
  deferred = deferredSelect(first);
  const pendingLight = first.call("agent_task_authorize", { ...brief(), workId: "pending-light", objective: "Pending light work" });
  await deferred.opened;
  first.notices.length = 0;
  await first.command("agent-plan", "revoke");
  assert.match(first.notices.at(-1).message, /No selected plan authorization/);
  deferred.release("Approve");
  const pendingGrant = await pendingLight;
  assert.equal(pendingGrant.details.scope.workId, "pending-light");

  // Revocation closes admission for the addressed family only. A first pending
  // decision of another family stays alive, and a later approval publishes.
  deferred = deferredSelect(first);
  const late = first.call("agent_task_authorize", { ...brief(), workId: "late-task", objective: "Late decision" });
  await deferred.opened;
  await first.command("agent-task", "revoke later-task");
  deferred.release("Approve");
  const lateGrant = await late;
  assert.equal(lateGrant.details.scope.workId, "late-task");
  await first.command("agent-task", "revoke late-task");
  await blocked(first, "write", { path: "tests/new.mjs" }, "revoked grant");
  await assert.rejects(startProject(first, "Implement after revocation"), /No active/);

  // Revoking the same family fences a pending amendment even when the amendment
  // is presented as a local plan, and closes every approved revision of that
  // family. Another work's pending window is not aborted.
  deferred = deferredSelect(first);
  const pendingPlanPath = path.join(repo, "plans", "pending-light.md");
  const pendingPlanScope = { workId: "pending-light", projectRoot: repo, scopeRevision: "2", title: "Pending light plan", objective: "Amended scope",
    constraints: ["Keep scope"], verification: ["node --test"], writeScopes: [{ path: path.join(repo, "plans"), type: "directory" }], deploymentTargets: [], workspacePolicy: ["project", "worktree"] };
  fs.writeFileSync(pendingPlanPath, "<!-- plan-authorization:ready -->\\n<!-- plan-authorization-scope:begin -->\\n" + JSON.stringify(pendingPlanScope) + "\\n<!-- plan-authorization-scope:end -->\\n");
  const amendment = first.call("agent_plan_authorize", { planPath: pendingPlanPath });
  await deferred.opened;
  first.notices.length = 0;
  await first.command("agent-task", "revoke pending-light");
  deferred.release("Approve");
  await assert.rejects(amendment, /cancelled|denied|changed/);
  await blocked(first, "write", { path: "plans/after-fence.mjs" }, "fenced amendment");

  // A dispatch-time workspace or cancellation change still rejects before any
  // job starts even though the scope grant is valid.
  const third = harness(newSession());
  const thirdGrant = await third.call("agent_task_authorize", { ...brief(), workId: "third-task", objective: "Third scoped work" });
  const baseStarts = third.state.starts.length;
  third.state.beforeStart = options => { options.workspace.cwd = path.join(repo, "src"); };
  await assert.rejects(startProject(third, "Implement with a changed cwd"), /changed/);
  assert.equal(third.state.starts.length, baseStarts);
  const controller = new AbortController();
  third.state.beforeStart = () => { controller.abort(); };
  await assert.rejects(third.call("subagent_start", { ...implementer, task: "Implement an aborted change" }, controller.signal), /changed|cancelled|aborted/);
  third.state.beforeStart = undefined;
  assert.equal(third.state.starts.length, baseStarts);

  // Completion requires no associated or branch-owned active work.
  const ownedJob = third.state.starts[0] ?? {
    job: { version: 1, id: "branch-owned", agent: "implementer", task: "Owned work", mode: "project", model: "test/model",
      state: "running", cwd: repo, sourceRoot: repo, jobDir: path.join(agentDir, "subagent-sessions", "branch-owned"),
      sessionDir: path.join(agentDir, "subagent-sessions", "branch-owned", "sessions"), createdAt: now, updatedAt: now },
    live: { jobId: "branch-owned", state: "running", updatedAt: now, lastEventAt: now, activitySeq: 0, activity: "running",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 } },
    elapsedMs: 0, supervisorIdentity: "dead", childIdentity: "dead", pendingApprovals: [],
  };
  ownedJob.job.state = "running";
  ownedJob.live.state = "running";
  third.retained(ownedJob);
  await assert.rejects(third.command("agent-task", "complete"), /unknown grant association|active, pending, or unconfirmed/);
  third.retained({ ...ownedJob, job: { ...ownedJob.job, state: "completed" }, live: { ...ownedJob.live, state: "completed" } });
  await third.command("agent-task", "complete");
  assert.match(third.notices.at(-1).message, /completed/);
  await blocked(third, "write", { path: "src/after-complete.mjs" }, "completed grant");
  await assert.rejects(startProject(third, "Implement after completion"), /No active/);

  // Releasing controller ownership at session shutdown is not a revocation:
  // a later session for the same plan reuses the active grant with no window.
  const leaseSession = harness(newSession());
  await leaseSession.call("agent_task_authorize", { ...brief(), workId: "lease-task", objective: "Lease handoff" });
  assert.equal(leaseSession.state.selects, 1);
  await leaseSession.event("session_shutdown", {});
  const restartedSession = harness(newSession());
  await restartedSession.call("agent_task_authorize", { ...brief(), workId: "lease-task", objective: "Lease handoff" });
  assert.equal(restartedSession.state.selects, 0, "an active grant survives controller release");
  await allowed(restartedSession, "write", { path: "src/lease.mjs" });

  // A plan file keeps the ready marker only for the first window; the plan and
  // light entries share the same decision backend and no editor.
  const planPath = path.join(repo, "plans", "scoped.md");
  const planScope = { workId: "plan-work", projectRoot: repo, scopeRevision: "1", title: "Plan work", objective: "Plan scoped change",
    constraints: [], verification: ["node --test"], writeScopes: [{ path: path.join(repo, "src"), type: "directory" }],
    deploymentTargets: [], workspacePolicy: ["project"] };
  const writePlan = ready => fs.writeFileSync(planPath, (ready ? "<!-- plan-authorization:ready -->\\n" : "") + "<!-- plan-authorization-scope:begin -->\\n" + JSON.stringify(planScope) + "\\n<!-- plan-authorization-scope:end -->\\n");
  const fourth = harness(newSession());
  writePlan(false);
  const draft = await fourth.call("agent_plan_authorize", { planPath });
  assert.equal(draft.details.discussion, true);
  assert.equal(fourth.state.selects, 0);
  writePlan(true);
  await fourth.call("agent_plan_authorize", { planPath });
  assert.equal(fourth.state.selects, 1);
  assert.equal(fourth.state.editors, 0);
  writePlan(false);
  await fourth.call("agent_plan_authorize", { planPath });
  assert.equal(fourth.state.selects, 1);
  await fourth.command("agent-plan", "revoke");
  await blocked(fourth, "write", { path: "src/after-plan-revoke.mjs" });

  // PA-REQ-005: a lease acquired only for a cancelled first window must be
  // released, while a failed amendment keeps an existing grant's owner.
  const leaseOwner = harness(newSession());
  const ownerGrant = await leaseOwner.call("agent_task_authorize", { ...brief(), workId: "lease-owner", objective: "Lease owner" });
  assert.equal(leaseOwner.state.selects, 1);
  deferred = deferredSelect(leaseOwner);
  const failedAmendment = leaseOwner.call("agent_task_authorize", { ...brief(), workId: "lease-owner", objective: "Lease owner", scopeRevision: "2", writeScopes: [{ path: "tests", type: "directory" }] });
  await deferred.opened;
  deferred.release("Cancel");
  await assert.rejects(failedAmendment, /denied|cancelled/);
  const hijack = harness(newSession());
  await assert.rejects(hijack.call("agent_task_authorize", { ...brief(), workId: "lease-owner", objective: "Lease owner" }), /controlled by another live session/);
  await leaseOwner.event("session_shutdown", {});
  const ownerRestarted = harness(newSession());
  const ownerReused = await ownerRestarted.call("agent_task_authorize", { ...brief(), workId: "lease-owner", objective: "Lease owner" });
  assert.equal(ownerRestarted.state.selects, 0, "a failed amendment keeps the valid owner and controller release restores reuse");
  assert.equal(ownerReused.details.reference.key, ownerGrant.details.reference.key);

  const cancelledOwner = harness(newSession());
  deferred = deferredSelect(cancelledOwner);
  const cancelledFirst = cancelledOwner.call("agent_task_authorize", { ...brief(), workId: "cancelled-first", objective: "Cancelled first" });
  await deferred.opened;
  deferred.release("Cancel");
  await assert.rejects(cancelledFirst, /denied|cancelled/);
  const nextOwner = harness(newSession());
  const nextGrant = await nextOwner.call("agent_task_authorize", { ...brief(), workId: "cancelled-first", objective: "Cancelled first" });
  assert.equal(nextOwner.state.selects, 1, "another session can request the scope after a cancelled first window");
  assert.equal(nextGrant.details.scope.workId, "cancelled-first");

  // PA-PARENT-001: a metadata-only light-to-plan upgrade reuses the same frozen
  // snapshot and decision, and presentation (not authority) becomes plan.
  const upgrade = harness(newSession());
  const upgradeBrief = { ...brief(), workId: "upgrade-task", objective: "Upgrade task" };
  const upgradeLight = await upgrade.call("agent_task_authorize", upgradeBrief);
  assert.equal(upgrade.state.selects, 1);
  const upgradePlanPath = path.join(repo, "plans", "upgrade.md");
  const upgradePlan = { workId: "upgrade-task", projectRoot: repo, scopeRevision: "1", title: "Upgraded plan", objective: "Upgrade task",
    constraints: ["Keep scope"], verification: ["node --test"],
    writeScopes: [{ path: path.join(repo, "src"), type: "directory" }, { path: path.join(repo, "plans"), type: "directory" }],
    deploymentTargets: [{ path: path.join(root, "deploy"), type: "file" }], workspacePolicy: ["project", "worktree"] };
  fs.writeFileSync(upgradePlanPath, "<!-- plan-authorization:ready -->\\n<!-- plan-authorization-scope:begin -->\\n" + JSON.stringify(upgradePlan) + "\\n<!-- plan-authorization-scope:end -->\\n");
  const upgraded = await upgrade.call("agent_plan_authorize", { planPath: upgradePlanPath });
  assert.equal(upgrade.state.selects, 1, "a metadata-only upgrade opens no second window");
  assert.equal(upgraded.details.reference.key, upgradeLight.details.reference.key);
  assert.equal(upgraded.details.scope.kind, "light", "the frozen snapshot keeps its original kind");
  await allowed(upgrade, "write", { path: "src/after-upgrade.mjs" });
  await startProject(upgrade, "Implement after the metadata-only upgrade");
  assert.equal(upgrade.state.starts[0].planGrant.key, upgradeLight.details.reference.key);
  assert.equal(upgrade.state.starts[0].planGrant.kind, "light");
  upgrade.notices.length = 0;
  await upgrade.command("agent-plan");
  assert.match(upgrade.notices.at(-1).message, /upgrade-task/, "the session selection follows presentation kind for commands");

  // PA-REQ-002: approved revisions keep independent scopes and jobs. An
  // amendment starts and stops nothing; the earlier in-flight snapshot remains
  // authorized; a family revoke closes every revision.
  const two = harness(newSession());
  const revisionOne = { ...brief(), workId: "two-revision", objective: "Two revisions" };
  const firstRevision = await two.call("agent_task_authorize", revisionOne);
  await startProject(two, "Implement revision one");
  const firstJobGrant = two.state.starts.at(-1).planGrant;
  assert.equal(firstJobGrant.key, firstRevision.details.reference.key);
  assert.equal(firstJobGrant.familyKey, firstRevision.details.familyReference.key);
  const revisionTwo = { ...revisionOne, scopeRevision: "2", writeScopes: [{ path: "tests", type: "directory" }] };
  const secondRevision = await two.call("agent_task_authorize", revisionTwo);
  assert.equal(two.state.selects, 2);
  assert.notEqual(secondRevision.details.reference.key, firstRevision.details.reference.key);
  assert.equal(secondRevision.details.familyReference.key, firstRevision.details.familyReference.key);
  assert.equal(two.state.starts.length, 1, "an amendment launches nothing and stops nothing");
  await startProject(two, "Implement revision two");
  const secondJobGrant = two.state.starts.at(-1).planGrant;
  assert.notEqual(secondJobGrant.key, firstJobGrant.key);
  const firstContext = await contextFor(firstJobGrant, "job-revision-one");
  const secondContext = await contextFor(secondJobGrant, "job-revision-two");
  assert.equal(await checkPlanGrantNativeWrite({ context: firstContext, target: path.join(repo, "src", "revision-one.mjs"), tool: "write" }), null, "the earlier approved revision stays authorized in flight");
  assert.match(await checkPlanGrantNativeWrite({ context: firstContext, target: path.join(repo, "tests", "revision-one.mjs"), tool: "write" }), /outside/);
  assert.equal(await checkPlanGrantNativeWrite({ context: secondContext, target: path.join(repo, "tests", "revision-two.mjs"), tool: "write" }), null);
  assert.match(await checkPlanGrantNativeWrite({ context: secondContext, target: path.join(repo, "src", "revision-two.mjs"), tool: "write" }), /outside/);
  two.notices.length = 0;
  await two.command("agent-task", "revoke two-revision");
  const familyInspector = createPlanAuthorization({ storeDir, confirm: async () => false });
  const familyState = await familyInspector.family({ key: firstRevision.details.familyReference.key });
  assert.deepEqual(familyState.snapshots.map((item) => item.reference.key), [firstRevision.details.reference.key, secondRevision.details.reference.key]);
  assert.equal(familyState.state, "revoked");
  assert.ok(familyState.snapshots.every((item) => item.state === "revoked"), "a family revoke closes every approved revision");
  assert.match(await checkPlanGrantNativeWrite({ context: firstContext, target: path.join(repo, "src", "revision-one.mjs"), tool: "write" }), /No active authorization/);
  await assert.rejects(startProject(two, "Implement after the family revoke"), /No active/);

  // PA-REQ-003: a new session in a linked worktree of the same repository
  // restores the approved plan without a window, maps native writes into the
  // approved scope, and denies outside or unrelated roots.
  const worktreePath = path.join(root, "linked", "worktree");
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  git(["worktree", "add", "--detach", worktreePath, "HEAD"]);
  fs.mkdirSync(path.join(worktreePath, "src"), { recursive: true });
  const worktreePlanPath = path.join(repo, "plans", "worktree.md");
  const worktreePlan = { workId: "worktree-plan", projectRoot: repo, scopeRevision: "1", title: "Worktree plan", objective: "Worktree scoped change",
    constraints: [], verification: ["node --test"], writeScopes: [{ path: path.join(repo, "src"), type: "directory" }], deploymentTargets: [{ path: path.join(root, "approved-deploy.mjs"), type: "file" }], workspacePolicy: ["project", "worktree"] };
  fs.writeFileSync(worktreePlanPath, "<!-- plan-authorization:ready -->\\n<!-- plan-authorization-scope:begin -->\\n" + JSON.stringify(worktreePlan) + "\\n<!-- plan-authorization-scope:end -->\\n");
  const worktreeAuthor = harness(newSession());
  const worktreeGrant = await worktreeAuthor.call("agent_plan_authorize", { planPath: worktreePlanPath });
  assert.equal(worktreeAuthor.state.selects, 1);
  await worktreeAuthor.event("session_shutdown", {});
  const worktreeSession = harness(newSession(), { cwd: worktreePath });
  const restored = await worktreeSession.call("agent_plan_authorize", { planPath: worktreePlanPath });
  assert.equal(worktreeSession.state.selects, 0, "the same-repository worktree restores the grant without a window");
  assert.equal(restored.details.reference.key, worktreeGrant.details.reference.key);
  await allowed(worktreeSession, "write", { path: "src/from-worktree.mjs" });
  await blocked(worktreeSession, "write", { path: "outside.mjs" }, "outside the approved worktree scope");
  await blocked(worktreeSession, "write", { path: path.join(root, "outside", "escape.mjs") }, "absolute path outside the project");
  const escapeTarget = path.join(root, "worktree-escape-target");
  fs.mkdirSync(escapeTarget);
  fs.symlinkSync(escapeTarget, path.join(worktreePath, "src", "escape"), "dir");
  await blocked(worktreeSession, "write", { path: "src/escape/escaped.mjs" }, "actual worktree symlinks are checked before scope mapping");
  await allowed(worktreeSession, "write", { path: path.join(root, "approved-deploy.mjs") });
  await blocked(worktreeSession, "write", { path: path.join(root, "linked", "approved-deploy.mjs") }, "outside targets cannot alias a deployment scope through relative mapping");
  await startProject(worktreeSession, "Implement from the linked worktree");
  const worktreeJobGrant = worktreeSession.state.starts.at(-1).planGrant;
  assert.equal(worktreeJobGrant.workspace, "worktree");
  assert.equal(worktreeJobGrant.projectRoot, repo);
  assert.equal(worktreeJobGrant.writableRoot, fs.realpathSync.native(worktreePath));
  const worktreeJobContext = await contextFor(worktreeJobGrant, "job-worktree", { sourceRoot: worktreePath, writableRoot: worktreePath });
  assert.equal(await checkPlanGrantNativeWrite({ context: worktreeJobContext, target: path.join(worktreePath, "src", "mapped.mjs"), tool: "write" }), null);
  assert.match(await checkPlanGrantNativeWrite({ context: worktreeJobContext, target: path.join(worktreePath, "other.mjs"), tool: "write" }), /outside authorized scopes/);
  const unrelatedRepo = path.join(root, "unrelated-repo");
  fs.mkdirSync(unrelatedRepo);
  const unrelatedGit = spawnSync("git", ["-C", unrelatedRepo, "init", "--quiet"], { encoding: "utf8" });
  assert.equal(unrelatedGit.status, 0, unrelatedGit.stderr);
  const unrelatedSession = harness(newSession(), { cwd: unrelatedRepo });
  await assert.rejects(unrelatedSession.call("agent_plan_authorize", { planPath: worktreePlanPath }), /outside the current project/);
  await blocked(unrelatedSession, "write", { path: "src/other.mjs" }, "unrelated repository");

  // Light work can restore its original scope from another permitted checkout
  // without manufacturing a Markdown plan or a second approval.
  const lightBrief = brief({ workId: "light-worktree", workspacePolicy: ["worktree"] });
  const lightAuthor = harness(newSession());
  const lightGrant = await lightAuthor.call("agent_task_authorize", lightBrief);
  assert.equal(lightAuthor.state.selects, 1);
  await blocked(lightAuthor, "write", { path: "src/project-denied.mjs" }, "worktree-only policy excludes the source checkout");
  await lightAuthor.event("session_shutdown", {});
  const lightTree = harness(newSession(), { cwd: worktreePath });
  lightTree.ctx.hasUI = false;
  const recoveredLight = await lightTree.call("agent_task_authorize", {
    ...lightBrief, projectRoot: lightGrant.details.scope.projectRoot,
  });
  assert.equal(lightTree.state.selects, 0);
  assert.equal(recoveredLight.details.reference.key, lightGrant.details.reference.key);
  assert.equal(recoveredLight.details.familyReference.key, lightGrant.details.familyReference.key);
  await allowed(lightTree, "write", { path: "src/restored-light.mjs" });
  await blocked(lightTree, "write", { path: "outside-light.mjs" });
  await blocked(lightTree, "write", { path: "src/escape/light-escape.mjs" });
  await startProject(lightTree, "Implement restored light work");
  assert.equal(lightTree.state.starts.at(-1).planGrant.workspace, "worktree");
  await assert.rejects(unrelatedSession.call("agent_task_authorize", { ...lightBrief, projectRoot: repo }), /outside the current project/);
  await lightTree.call("agent_authorization", { action: "revoke", kind: "light", workId: lightBrief.workId });
  await blocked(lightTree, "write", { path: "src/after-light-revoke.mjs" });

  const projectOnly = brief({ workId: "project-only", workspacePolicy: ["project"] });
  const projectOnlyAuthor = harness(newSession());
  await projectOnlyAuthor.call("agent_task_authorize", projectOnly);
  await projectOnlyAuthor.event("session_shutdown", {});
  const forbiddenTree = harness(newSession(), { cwd: worktreePath });
  await assert.rejects(forbiddenTree.call("agent_task_authorize", { ...projectOnly, projectRoot: repo }), /worktree/);
  assert.equal(forbiddenTree.state.selects, 0, "undeclared worktrees do not trigger a recovery approval");

  // PA-PARENT-002: the model-only management tool reuses the command validators,
  // cannot create or widen authority, opens no window, and leaves other targets
  // untouched on a wrong kind or work identity.
  const model = harness(newSession());
  const modelGrant = await model.call("agent_task_authorize", { ...brief(), workId: "model-close", objective: "Model close" });
  assert.equal(model.state.selects, 1);
  await startProject(model, "Implement the model close task");
  const modelJobGrant = model.state.starts.at(-1).planGrant;
  model.state.selects = 0;
  const modelStatus = await model.call("agent_authorization", { action: "status", kind: "light", workId: "model-close" });
  assert.match(modelStatus.content[0].text, /active/);
  const wrongKind = await model.call("agent_authorization", { action: "complete", kind: "plan", workId: "model-close" });
  assert.match(wrongKind.content[0].text, /No selected plan authorization/);
  const wrongWork = await model.call("agent_authorization", { action: "revoke", kind: "light", workId: "not-this-work" });
  assert.match(wrongWork.content[0].text, /No selected light authorization named not-this-work/);
  // A command from another project root cannot address this project's grant.
  model.ctx.cwd = path.join(root, "outside");
  const wrongRoot = await model.call("agent_authorization", { action: "complete", kind: "light", workId: "model-close" });
  assert.match(wrongRoot.content[0].text, /No selected light authorization named model-close/);
  model.ctx.cwd = repo;
  await allowed(model, "write", { path: "src/still-active.mjs" });
  await assert.rejects(model.call("agent_authorization", { action: "status", kind: "light", approved: true }), /Invalid authorization management request/);
  await assert.rejects(model.call("agent_authorization", { action: "create", kind: "light" }), /Invalid authorization management request/);
  // PA-REQ-004: an unconfirmed associated execution blocks completion.
  const modelJobDir = path.join(agentDir, "subagent-sessions", "model-unconfirmed");
  fs.mkdirSync(path.join(modelJobDir, "sessions"), { recursive: true });
  fs.writeFileSync(path.join(modelJobDir, "job.json"), JSON.stringify({ version: 1, id: "model-unconfirmed", agent: "implementer", task: "Owned work", summary: "Owned work", mode: "project", model: "test/model", state: "running", cwd: repo, sourceRoot: repo, jobDir: modelJobDir, sessionDir: path.join(modelJobDir, "sessions"), createdAt: now, updatedAt: now, interruptCapability: 1, planGrant: modelJobGrant }));
  await assert.rejects(model.call("agent_authorization", { action: "complete", kind: "light", workId: "model-close" }), /active or unconfirmed/);
  fs.rmSync(modelJobDir, { recursive: true, force: true });
  const modelClosed = await model.call("agent_authorization", { action: "complete", kind: "light", workId: "model-close" });
  assert.match(modelClosed.content[0].text, /completed/);
  assert.equal(model.state.selects, 0, "the model tool never opens an approval window");
  await blocked(model, "write", { path: "src/after-model-complete.mjs" });
  assert.equal(modelGrant.details.reference.key, modelJobGrant.key);

  // PA-REQ-004: an unrelated pending scout launch does not block whole-work
  // completion, while an unrelated family's retained implementation neither
  // blocks nor gets closed by it.
  const closer = harness(newSession());
  const closerBrief = { ...brief(), workId: "closer-task", objective: "Closer task" };
  await closer.call("agent_task_authorize", closerBrief);
  await startProject(closer, "Implement the closer task");
  const closerGrant = closer.state.starts.at(-1).planGrant;
  const otherRecord = await createPlanAuthorization({ storeDir, confirm: async () => true }).authorize({ kind: "light", brief: { ...closerBrief, workId: "other-close", objective: "Other close", projectRoot: repo, writeScopes: [{ path: path.join(repo, "src"), type: "directory" }, { path: path.join(repo, "plans"), type: "directory" }] } });
  const otherJobDir = path.join(agentDir, "subagent-sessions", "other-family-job");
  fs.mkdirSync(path.join(otherJobDir, "sessions"), { recursive: true });
  fs.writeFileSync(path.join(otherJobDir, "job.json"), JSON.stringify({ version: 1, id: "other-family-job", agent: "implementer", task: "Other work", summary: "Other work", mode: "project", model: "test/model", state: "completed", cwd: repo, sourceRoot: repo, jobDir: otherJobDir, sessionDir: path.join(otherJobDir, "sessions"), createdAt: now, updatedAt: now, interruptCapability: 1, planGrant: { version: 2, storeDir, key: otherRecord.reference.key, familyKey: otherRecord.familyReference.key, decisionId: otherRecord.decisionId, digest: otherRecord.digest, kind: "light", workId: "other-close", scopeRevision: "1", projectRoot: repo, workspace: "project", sourceRoot: repo, writableRoot: repo, gitCommonDir: path.join(repo, ".git"), writeScopes: [{ path: path.join(repo, "src"), type: "directory" }, { path: path.join(repo, "plans"), type: "directory" }], workspacePolicy: ["project", "worktree"] } }));
  const branchSnapshot = (id, agent, state) => ({
    job: { version: 1, id, agent, task: "Early work", summary: "Early work", mode: "project", model: "test/model", state, cwd: repo, sourceRoot: repo, jobDir: path.join(agentDir, "subagent-sessions", id), sessionDir: path.join(agentDir, "subagent-sessions", id, "sessions"), createdAt: now, updatedAt: now },
    live: { jobId: id, state, updatedAt: now, lastEventAt: now, activitySeq: 0, activity: state, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 } },
    elapsedMs: 0, supervisorIdentity: "dead", childIdentity: "dead", pendingApprovals: [],
  });
  closer.retained(branchSnapshot("other-family-job", "implementer", "running"));
  closer.retained(branchSnapshot("unrelated-scout", "scout", "running"));
  let releaseScout; const scoutGate = new Promise((resolve) => { releaseScout = resolve; });
  let scoutEntered; const scoutReached = new Promise((resolve) => { scoutEntered = resolve; });
  closer.state.beforeStart = async (startOptions) => { if (startOptions.task.agent === "scout") { scoutEntered(); await scoutGate; } };
  const pendingScout = closer.call("subagent_start", { agent: "scout", task: "Inspect only", summary: "Inspect", model: "test/model" });
  await scoutReached;
  closer.notices.length = 0;
  await closer.command("agent-task", "complete");
  assert.match(closer.notices.at(-1).message, /completed/);
  assert.equal(closer.state.starts[0].planGrant.key, closerGrant.key);
  releaseScout();
  await pendingScout;

  // PA-REQ-004: an associated implementation launch that is still pending does
  // block completion, and clears once it settles.
  const pendingFamily = harness(newSession());
  await pendingFamily.call("agent_task_authorize", { ...brief(), workId: "pending-family", objective: "Pending family" });
  let releaseImplementation; const implementationGate = new Promise((resolve) => { releaseImplementation = resolve; });
  let implementationEntered; const implementationReached = new Promise((resolve) => { implementationEntered = resolve; });
  pendingFamily.state.beforeStart = async () => { implementationEntered(); await implementationGate; };
  const pendingImplementation = startProject(pendingFamily, "Implement the pending family task");
  await implementationReached;
  await assert.rejects(pendingFamily.command("agent-task", "complete"), /associated implementation launch is pending/);
  releaseImplementation();
  await pendingImplementation;
  pendingFamily.state.beforeStart = undefined;
  await allowed(pendingFamily, "write", { path: "src/still-open.mjs" }, "the family stays active after the pending launch settles");

  save({ ok: true });
} catch (error) {
  save({ error: String(error.stack || error) });
}
`);
});
