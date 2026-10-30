import test from "node:test";
import { resumeDriver } from "./resume-fixture.mjs";

const modes = [["scout", "research"], ["reviewer", "research"], ["implementer", "project"],
  ["feasibility", "research"], ["feasibility", "scratch"], ["feasibility", "worktree"]];

for (const [role, mode] of modes) test(`registered resume reacquires ${role}/${mode} resources and supports chained interrupted sources`, async t => {
  await resumeDriver(t, `
    const source = await fixture("source", ${JSON.stringify(role)}, ${JSON.stringify(mode)});
    retain("subagent_start", source);
    if (source.job.workspace) fs.writeFileSync(path.join(source.job.workspace.path, "partial.txt"), "partial experiment");
    else fs.writeFileSync(path.join(repo, "subdir", "tracked.txt"), "partial project");
    const original = bytes(source);
    const registry = source.job.workspace ? fs.readFileSync(path.join(agent, "multi-agent", "workspaces.json"), "utf8") : undefined;
    let checked = 0;
    launchHook = async options => {
      checked++;
      assert.equal(options.task.agent, ${JSON.stringify(role)});
      assert.equal(options.task.workspace, ${JSON.stringify(mode)});
      assert.equal(options.task.model, "fixture/exact"); assert.equal(options.task.thinking, "off");
      assert.equal(options.workspace.cwd, source.job.cwd);
      if (options.task.agent === "implementer") {
        assert.equal(options.implementerLeases.length, 2);
        await assert.rejects(() => acquireImplementerLeases(repo, "contender", undefined, 0, true), /held/);
        assert(options.planGrant, "resume carries the selected grant");
        assert.equal(options.planGrant.kind, "light");
        assert.equal(options.planGrant.projectRoot, repo);
        assert.deepEqual(options.planGrant.writeScopes.map(item => item.path), [repo]);
        assert.equal(options.planGrant.workspace, "project");
      }
      if (options.task.agent === "feasibility") {
        assert.equal(options.feasibilityLease.jobId, options.id);
        await assert.rejects(() => acquireFeasibilityLease("contender", undefined, true), /held/);
      }
      if (source.job.workspace) {
        assert.deepEqual(options.workspace.record, JSON.parse(JSON.stringify(source.job.workspace)));
        assert.equal(options.workspace.record.jobId, "source");
        assert.equal(options.workspace.lease.jobId, options.id);
        assert.equal(fs.readFileSync(path.join(source.job.workspace.path, "partial.txt"), "utf8"), "partial experiment");
        const lock = JSON.parse(fs.readFileSync(options.workspace.lease.path, "utf8"));
        assert.equal(lock.jobId, options.id);
        await assert.rejects(() => borrowResumeWorkspace(source.job, "contender"), /held/);
      }
      if (options.task.workspace === "worktree") assert.equal(options.implementerLeases.length, 1);
    };
    const first = (await call("subagent_resume")).details.jobs[0];
    retain("subagent_resume", first);
    assert(collectBranchDelegation(manager.getBranch()).startedJobIds.has(first.job.id));
    const second = (await call("subagent_resume", { ...input, jobId: first.job.id })).details.jobs[0];
    assert.equal(second.job.continuation.sourceJobId, first.job.id);
    assert.equal(checked, 2);
    assert.equal(confirmations, ${role === "implementer" ? 1 : 0});
    assert.deepEqual(bytes(source), original);
    if (source.job.workspace) {
      assert.equal(fs.readFileSync(path.join(agent, "multi-agent", "workspaces.json"), "utf8"), registry);
      assert.equal(fs.readFileSync(path.join(source.job.workspace.path, "partial.txt"), "utf8"), "partial experiment");
    }
  `);
});

test("resume schemas and ownership are closed; ordinary resume never reads goals; all children exclude resume", async t => {
  await resumeDriver(t, `
    const source = await fixture("source"); retain("subagent_start", source);
    const ordinary = tools.get("subagent_resume"), bound = tools.get("subagent_resume_bound");
    assert(Value.Check(ordinary.parameters, input));
    assert(Value.Check(bound.parameters, { ...input, goalBinding: binding }));
    assert.equal(Value.Check(bound.parameters, input), false);
    for (const extra of [{ model: "other" }, { thinking: "high" }, { cwd: repo }, { writableRoot: repo }, { workspace: "project" }, { agent: "implementer" }, { sessionPath: source.job.sessionPath }, { goalBinding: binding }, { tasks: [input] }]) {
      assert.equal(Value.Check(ordinary.parameters, { ...input, ...extra }), false);
      await assert.rejects(() => call("subagent_resume", { ...input, ...extra }), /Invalid fixed/);
    }
    await assert.rejects(() => call("subagent_resume", { ...input, jobId: "foreign" }), /owned/);
    const failed = await fixture("failed-launch"); retain("subagent_resume", failed, true);
    await assert.rejects(() => call("subagent_resume", { ...input, jobId: failed.job.id }), /owned/);
    const getBranch = manager.getBranch.bind(manager);
    manager.getBranch = () => [...getBranch(), { type: "custom", id: "poison", customType: "multi-agent-goal", get data() { throw new Error("ordinary resume read goal state"); } }];
    await call("subagent_resume"); manager.getBranch = getBranch;
    for (const role of ["scout", "reviewer", "feasibility", "implementer"]) {
      process.env.PI_MULTI_AGENT_ROLE = role; process.env.PI_MULTI_AGENT_MODE = "research";
      let handler;
      childGuard({ registerTool() {}, on(name, fn) { if (name === "tool_call") handler = fn; } });
      for (const toolName of ["subagent_resume", "subagent_resume_bound", "agent_task_authorize", "agent_plan_authorize", "agent_authorization"]) assert.equal((await handler({ toolName, input }, ctx)).block, true);
    }
    manager.appendMessage({ role: "assistant", content: [{ type: "toolCall", id: "pending", name: "subagent_resume", arguments: input }], timestamp: 1 });
    assert.deepEqual(collectBranchDelegation(manager.getBranch()).pendingStarts.at(-1).roles, ["unknown"]);
  `);
});

test("resume uses fresh binding without changing prior accepted evidence or source bytes", async t => {
  await resumeDriver(t, `
    const source = await fixture("source"); retain("subagent_start", source);
    await assert.rejects(() => call("subagent_resume_bound", { ...input, goalBinding: binding }), /active branch goal/);
    await call("agent_goal_set", { goalId: "resume-goal", objective: "Inspect", constraints: [], requirements: [{ id: "AC-1", description: "Inspect" }] });
    const first = (await call("subagent_resume_bound", { ...input, goalBinding: binding })).details.jobs[0];
    retain("subagent_resume_bound", first);
    await call("agent_goal_record", { expectedRevision: 1, jobId: first.job.id, disposition: "accepted", evidence: { requirementIds: ["AC-1"], reference: "fixture:accepted" } });
    const oldGoal = (await call("agent_goal", {})).details.state;
    const original = bytes(first);
    await assert.rejects(() => call("subagent_resume", { ...input, jobId: first.job.id }), /unbound source/);
    await assert.rejects(() => call("subagent_resume_bound", { ...input, jobId: first.job.id, goalBinding: { ...binding, expectedRevision: 2 } }), /revision/);
    const second = (await call("subagent_resume_bound", { ...input, jobId: first.job.id, goalBinding: { ...binding, assignment: "Second fresh assignment" } })).details.jobs[0];
    assert.equal(second.job.goalBinding.assignment, "Second fresh assignment");
    const goal = (await call("agent_goal", {})).details.state;
    assert.deepEqual(goal.evidence, oldGoal.evidence); assert.deepEqual(goal.dispositions, oldGoal.dispositions);
    assert.deepEqual(goal.requirements[0].acceptedEvidenceIds, oldGoal.requirements[0].acceptedEvidenceIds);
    assert.deepEqual(bytes(first), original);
  `);
});

test("resume rejects invalid stop proofs, active or ambiguous identities, and unresolved source leases without mutation", async t => {
  await resumeDriver(t, `
    const source = await fixture("source"); retain("subagent_start", source);
    const original = bytes(source);
    const jobFile = path.join(source.job.jobDir, "job.json");
    for (const patch of [{ state: "completed" }, { state: "failed" }, { state: "running" }, { interruptCapability: undefined }, { rpcIdentity: undefined }, { leases: undefined }, { model: "alias" }, { thinking: "high" }, { workspace: {} }]) {
      save(jobFile, { ...source.job, ...patch }); const before = bytes(source);
      await assert.rejects(() => call("subagent_resume")); assert.deepEqual(bytes(source), before);
    }
    saveJob(source);
    const controlFile = path.join(source.job.jobDir, "control.json");
    const control = JSON.parse(fs.readFileSync(controlFile, "utf8"));
    for (const patch of [{ admission: "open" }, { stopSeal: undefined }, { stopSeal: { ...control.stopSeal, digest: "0".repeat(64) } }, { interruption: undefined }, { interruption: { ...control.interruption, state: "acknowledged" } }, { interruption: { ...control.interruption, state: "unconfirmed" } }]) {
      save(controlFile, { ...control, ...patch }); const before = bytes(source);
      await assert.rejects(() => call("subagent_resume"), /stopped|proof/); assert.deepEqual(bytes(source), before);
    }
    save(controlFile, control);
    const processFile = path.join(source.job.jobDir, "process.json");
    const originalProcess = fs.readFileSync(processFile);
    save(processFile, { jobId: "source", phase: "supervisor", supervisorPid: process.pid, supervisorStartToken: procStartToken(process.pid), childPid: process.pid, childStartToken: procStartToken(process.pid) });
    const liveControl = structuredClone(control);
    Object.assign(liveControl.executions[0], { pid: process.pid, start: procStartToken(process.pid), group: process.pid, session: process.pid });
    liveControl.stopSeal.digest = createHash("sha256").update(JSON.stringify({ jobId: source.job.id, generation: liveControl.generation, executions: liveControl.executions })).digest("hex");
    save(controlFile, liveControl);
    await assert.rejects(() => call("subagent_resume"), /inactive/);
    fs.writeFileSync(processFile, originalProcess); save(controlFile, control);
    fs.mkdirSync(MULTI_AGENT_LEASE_DIR, { recursive: true });
    const lease = path.join(MULTI_AGENT_LEASE_DIR, "stale-source.lock");
    save(lease, { version: 1, jobId: "source", token: "stale", ownerPid: 2147483647, ownerStartToken: "1" });
    const before = bytes(source), leaseBytes = fs.readFileSync(lease);
    await assert.rejects(() => call("subagent_resume"), /Unresolved/);
    assert.deepEqual(bytes(source), before); assert.deepEqual(fs.readFileSync(lease), leaseBytes);
    fs.unlinkSync(lease);
    assert.equal(launches, 0);
    assert.deepEqual(bytes(source), original);
  `);
});

test("resume lease scan tolerates a real disappearance between enumeration and read, but rejects present unsafe records", async t => {
  await resumeDriver(t, `
    const source = await fixture("source"); retain("subagent_start", source);
    const original = bytes(source);
    fs.mkdirSync(MULTI_AGENT_LEASE_DIR, { recursive: true });
    const lease = path.join(MULTI_AGENT_LEASE_DIR, "unrelated.lock");
    save(lease, { version: 1, jobId: "unrelated", token: "other" });
    const { syncBuiltinESMExports } = await import("node:module");
    const nativeFs = createRequire(path.join(root, "driver.ts"))("node:fs");
    const readdir = nativeFs.readdirSync, realpath = nativeFs.realpathSync;
    let enumerated = false, vanishedAtRead = false;
    nativeFs.readdirSync = function(dir, ...args) {
      const names = readdir.call(this, dir, ...args);
      if (dir === MULTI_AGENT_LEASE_DIR) enumerated ||= names.includes("unrelated.lock");
      return names;
    };
    nativeFs.realpathSync = function(file, ...args) {
      if (file === lease && !vanishedAtRead) {
        assert(enumerated); assert(nativeFs.lstatSync(file).isFile());
        nativeFs.unlinkSync(file); vanishedAtRead = true;
      }
      return realpath.call(this, file, ...args);
    };
    syncBuiltinESMExports();
    try { await call("subagent_resume"); }
    finally { nativeFs.readdirSync = readdir; nativeFs.realpathSync = realpath; syncBuiltinESMExports(); }
    assert(enumerated && vanishedAtRead);
    assert.equal(launches, 1);
    for (const kind of ["dangling", "redirected", "malformed", "directory"]) {
      if (kind === "dangling") fs.symlinkSync(path.join(root, "absent"), lease);
      else if (kind === "redirected") { save(path.join(root, "foreign-record"), { jobId: "unrelated" }); fs.symlinkSync(path.join(root, "foreign-record"), lease); }
      else if (kind === "malformed") fs.writeFileSync(lease, "{");
      else fs.mkdirSync(lease);
      await assert.rejects(() => call("subagent_resume"), undefined, kind);
      assert(fs.lstatSync(lease));
      if (kind === "directory") fs.rmdirSync(lease); else fs.unlinkSync(lease);
    }
    assert.equal(launches, 1); assert.deepEqual(bytes(source), original);
  `);
});

test("resume requires a persistent task authorization and task safety before resource acquisition", async t => {
  await resumeDriver(t, `
    autoGrant = false;
    const source = await fixture("source", "implementer", "project"); retain("subagent_start", source);
    const original = bytes(source);
    ctx.hasUI = false;
    await assert.rejects(() => call("subagent_resume"), /No active/);
    ctx.hasUI = true; approve = false;
    await assert.rejects(() => call("agent_task_authorize", { workId:"denied", scopeRevision:"1", title:"Denied", objective:"Test", constraints:[], verification:["tests"], writeScopes:[{path:repo,type:"directory"}], deploymentTargets:[], workspacePolicy:["project"] }), /denied/);
    await assert.rejects(() => call("subagent_resume"), /No active/);
    await assert.rejects(() => call("subagent_resume", { ...input, task: "Run git reset --hard to discard changes" }));
    assert.equal(launches, 0); assert.deepEqual(bytes(source), original);
  `);
});

test("feasibility worktree resumes without implementation approval", async t => {
  await resumeDriver(t, `
    const source = await fixture("source", "feasibility", "worktree"); retain("subagent_start", source);
    const original = bytes(source);
    ctx.hasUI = false;
    await call("subagent_resume");
    assert.equal(confirmations, 0);
    assert.equal(launches, 1); assert.deepEqual(bytes(source), original);
  `);
});

test("resume rechecks source, branch, goal, model, workspace and lease changes at the prepared dispatch barrier", async t => {
  await resumeDriver(t, `
    const source = await fixture("source", "implementer", "project"); retain("subagent_start", source);
    const original = bytes(source);
    const tracked = path.join(repo, "subdir", "tracked.txt");
    launchHook = async () => { fs.writeFileSync(tracked, "changed at dispatch"); };
    await assert.rejects(() => call("subagent_resume"), /changed/); fs.writeFileSync(tracked, "baseline\\n");
    launchHook = async () => { save(path.join(source.job.jobDir, "job.json"), { ...source.job, summary: "changed" }); };
    await assert.rejects(() => call("subagent_resume"), /changed/); saveJob(source);
    launchHook = async () => { const c = readControl(source.job.jobDir); c.interruption.state = "unconfirmed"; saveControlFile(path.join(source.job.jobDir, "control.json"), c); };
    await assert.rejects(() => call("subagent_resume"), /stopped|proof/);
    fs.writeFileSync(path.join(source.job.jobDir, "control.json"), Buffer.from(original["control.json"], "base64"));
    const registry = ctx.modelRegistry;
    launchHook = async () => { ctx.modelRegistry = { find() {} }; };
    await assert.rejects(() => call("subagent_resume"), /model/); ctx.modelRegistry = registry;
    await call("agent_goal_set", { goalId: "race", objective: "Inspect", constraints: [], requirements: [{ id: "AC-1", description: "Inspect" }] });
    launchHook = async () => { await call("agent_goal_revise", { expectedRevision: 1, objective: "Changed", constraints: [], requirements: [{ id: "AC-1", description: "Inspect" }] }); };
    await assert.rejects(() => call("subagent_resume_bound", { ...input, goalBinding: binding }), /revision/);
    launchHook = async options => {
      const file = options.implementerLeases[0].path;
      const originalLease = fs.readFileSync(file);
      const changed = JSON.parse(originalLease); changed.jobId = "foreign"; save(file, changed);
      await assert.rejects(options.beforeDispatch, /lease ownership changed/);
      fs.writeFileSync(file, originalLease);
      throw new Error("controlled lease race rejected");
    };
    await assert.rejects(() => call("subagent_resume"), /controlled lease race/);
    launchHook = async () => { manager.resetLeaf(); };
    await assert.rejects(() => call("subagent_resume"), /branch/);
    assert.equal(launches, 0); assert.deepEqual(bytes(source), original);
  `);
});
