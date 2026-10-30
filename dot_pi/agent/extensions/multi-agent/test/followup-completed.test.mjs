import test from "node:test";
import { resumeDriver } from "./resume-fixture.mjs";

for (const [role, mode] of [["reviewer", "research"], ["implementer", "project"]]) {
  test(`completed ${role} follow-up freezes identity, preserves dirty work and accepted evidence across chains`, async t => {
    await resumeDriver(t, `
      const source = complete(await fixture("source", ${JSON.stringify(role)}, ${JSON.stringify(mode)}));
      retain("subagent_start", source);
      const launchGrants = [];
      fs.writeFileSync(path.join(repo, "subdir", "tracked.txt"), "current dirty work");
      const original = bytes(source);
      launchHook = async options => {
        assert.equal(options.task.agent, source.job.agent); assert.equal(options.task.workspace, source.job.mode);
        assert.equal(options.model, "fixture/exact"); assert.equal(options.task.thinking, "off");
        assert.equal(options.workspace.cwd, source.job.cwd);
        assert.equal(fs.readFileSync(path.join(repo, "subdir", "tracked.txt"), "utf8"), "current dirty work");
        if (source.job.agent === "implementer") {
          assert.equal(options.implementerLeases.length, 2);
          for (const lease of options.implementerLeases) assert.equal(lease.jobId, options.id);
          await assert.rejects(() => acquireImplementerLeases(repo, "contender", undefined, 0, true), /held/);
          assert(options.planGrant, "continuation carries the selected grant");
          assert.equal(options.planGrant.workId, "fixture-work");
          assert.equal(options.planGrant.kind, "light");
          assert.equal(options.planGrant.projectRoot, repo);
          assert.deepEqual(options.planGrant.writeScopes.map(item => item.path), [repo]);
          assert.equal(Object.hasOwn(options.planGrant, "deploymentTargets"), false);
          assert.deepEqual(options.planGrant.workspacePolicy, ["project"]);
          if (launchGrants.length) assert.equal(options.planGrant.key, launchGrants[0].key);
          launchGrants.push(options.planGrant);
        } else {
          assert.equal(options.implementerLeases, undefined); assert.equal(options.workspace.writableRoot, undefined);
        }
      };
      await call("agent_goal_set", { goalId: "completed", objective: "Inspect", constraints: [], requirements: [{ id: "AC-1", description: "Inspect" }] });
      const first = (await call("subagent_followup_bound", { ...input, goalBinding: binding })).details.jobs[0];
      retain("subagent_followup_bound", first);
      await call("agent_goal_record", { expectedRevision: 1, jobId: first.job.id, disposition: "accepted", evidence: { requirementIds: ["AC-1"], reference: "fixture:accepted" } });
      const goalBefore = (await call("agent_goal", {})).details.state, firstBytes = bytes(first);
      await assert.rejects(() => call("subagent_followup", { ...input, jobId: first.job.id }), /unbound source/);
      await assert.rejects(() => call("subagent_followup_bound", { ...input, goalBinding: { ...binding, expectedRevision: 2 } }), /revision/);
      const second = (await call("subagent_followup_bound", { ...input, jobId: first.job.id, goalBinding: { ...binding, assignment: "Fresh second assignment" } })).details.jobs[0];
      assert.equal(second.job.continuation.sourceJobId, first.job.id);
      assert.equal(second.job.goalBinding.assignment, "Fresh second assignment");
      const goalAfter = (await call("agent_goal", {})).details.state;
      assert.deepEqual(goalAfter.evidence, goalBefore.evidence); assert.deepEqual(goalAfter.dispositions, goalBefore.dispositions);
      assert.deepEqual(goalAfter.requirements[0].acceptedEvidenceIds, goalBefore.requirements[0].acceptedEvidenceIds);
      assert.deepEqual(bytes(source), original); assert.deepEqual(bytes(first), firstBytes);
      assert.equal(confirmations, ${role === "implementer" ? 1 : 0});
      const getBranch = manager.getBranch.bind(manager);
      manager.getBranch = () => [...getBranch(), { type: "custom", id: "poison", customType: "multi-agent-goal", get data() { throw new Error("ordinary follow-up read goal state"); } }];
      await call("subagent_followup");
    `);
  });

  test(`completed ${role} requires strict normal stop proof and released source ownership without mutation`, async t => {
    await resumeDriver(t, `
      const source = complete(await fixture("source", ${JSON.stringify(role)}, ${JSON.stringify(mode)})); retain("subagent_start", source);
      const original = bytes(source), dir = source.job.jobDir;
      await assert.rejects(() => call("subagent_resume"), /interrupted/);
      for (const patch of [{ state: "aborted" }, { state: "failed" }, { interruptCapability: undefined }, { rpcIdentity: undefined }, { leases: undefined }, { model: "alias" }, { thinking: "high" }, { workspace: {} }]) {
        save(path.join(dir, "job.json"), { ...source.job, ...patch }); const before = bytes(source);
        await assert.rejects(() => call("subagent_followup")); assert.deepEqual(bytes(source), before);
      }
      saveJob(source);
      const controlFile = path.join(dir, "control.json"), control = readControl(dir);
      for (const patch of [{ admission: "open" }, { stopSeal: undefined }, { stopSeal: { ...control.stopSeal, digest: "0".repeat(64) } },
        { completion: undefined }, { completion: { state: "unconfirmed" } },
        { interruption: { state: "stopped", method: "rpc-clear-queue-abort", requestedAt: now } }]) {
        save(controlFile, { ...control, ...patch }); const before = bytes(source);
        await assert.rejects(() => call("subagent_followup"), /normal completion|proof/); assert.deepEqual(bytes(source), before);
      }
      save(controlFile, control);
      const processFile = path.join(dir, "process.json"), processRecord = JSON.parse(fs.readFileSync(processFile));
      for (const patch of [{ childStartToken: "mismatch" }, { supervisorStartToken: undefined },
        { supervisorPid: process.pid, supervisorStartToken: procStartToken(process.pid) }]) {
        save(processFile, { ...processRecord, ...patch }); const before = bytes(source);
        await assert.rejects(() => call("subagent_followup")); assert.deepEqual(bytes(source), before);
      }
      save(processFile, processRecord);
      fs.mkdirSync(MULTI_AGENT_LEASE_DIR, { recursive: true });
      const lease = path.join(MULTI_AGENT_LEASE_DIR, "source.lock");
      save(lease, { jobId: source.job.id, token: "held", ownerPid: 2147483647, ownerStartToken: "1" });
      const leaseBytes = fs.readFileSync(lease);
      await assert.rejects(() => call("subagent_followup"), /Unresolved/); assert.deepEqual(fs.readFileSync(lease), leaseBytes); fs.unlinkSync(lease);
      for (const name of ["control.lock", "mailbox.lock.recovery"]) {
        save(path.join(dir, name), {}); await assert.rejects(() => call("subagent_followup"), /Unresolved/); fs.unlinkSync(path.join(dir, name));
      }
      assert.equal(launches, 0); assert.deepEqual(bytes(source), original);
    `);
  });

  test(`completed ${role} enforces strict history, active ancestry, pairing and a final normal assistant`, async t => {
    await resumeDriver(t, `
      const source = complete(await fixture("source", ${JSON.stringify(role)}, ${JSON.stringify(mode)})); retain("subagent_start", source);
      const original = source.entries, raw = fs.readFileSync(source.job.sessionPath, "utf8");
      const linked = path.join(root, "strict-linked-session.jsonl");
      fs.linkSync(source.job.sessionPath, linked);
      const linkedSourceBytes = bytes(source);
      await assert.rejects(() => call("subagent_followup"), /bounded resume file/);
      assert.equal(launches, 0);
      assert.deepEqual(bytes(source), linkedSourceBytes);
      fs.unlinkSync(linked);
      for (const bad of [raw.trimEnd(), raw.replace('"version":3', '"version":2,"version":3'), raw.replace('"parentId":"question"', '"parentId":"missing"')]) {
        fs.writeFileSync(source.job.sessionPath, bad); await assert.rejects(() => call("subagent_followup"));
      }
      for (const reason of ["aborted", "error", "toolUse", "length", "pending"]) {
        source.entries = structuredClone(original); source.entries.at(-1).message.stopReason = reason; saveHistory(source);
        await assert.rejects(() => call("subagent_followup"));
      }
      source.entries = structuredClone(original);
      entry(source, "message", { message: { role: "user", content: "unanswered current task", timestamp: 4 } });
      await assert.rejects(() => call("subagent_followup"), /final normally/);
      source.entries = structuredClone(original);
      entry(source, "message", { message: assistant("toolUse", [{ type: "toolCall", id: "unanswered", name: "read", arguments: {} }]) });
      entry(source, "message", { message: assistant("stop") });
      await assert.rejects(() => call("subagent_followup"), /Unanswered/);
      source.entries = structuredClone(original);
      entry(source, "message", { message: { role: "toolResult", toolCallId: "orphan", toolName: "read", content: [], isError: false, timestamp: 4 } });
      entry(source, "message", { message: assistant("stop") });
      await assert.rejects(() => call("subagent_followup"), /Orphaned/);
      source.entries = structuredClone(original);
      entry(source, "message", { id: "sibling", parentId: "thinking", message: { role: "user", content: "other branch", timestamp: 3 } });
      entry(source, "context_edit", { parentId: "partial", targetId: "sibling", replacement: { content: "invalid sibling reference" } });
      await assert.rejects(() => call("subagent_followup"), /context_edit/);
      source.entries = structuredClone(original); saveHistory(source);
      await call("subagent_followup"); assert.equal(launches, 1);
    `);
  });
}

test("completed writer reuses one persistent grant while rejecting current workspace/model/lease/branch changes before dispatch", async t => {
  await resumeDriver(t, `
    const source = complete(await fixture("source", "implementer", "project")); retain("subagent_start", source);
    const original = bytes(source);
    const decisions = confirmations;
    // The selected plan/task grant is reused without a second decision and
    // without an interactive UI, while per-execution checks still validate the
    // actual workspace, model, leases, and branch before dispatch.
    ctx.hasUI = false;
    await call("subagent_followup");
    assert.equal(launches, 1);
    assert.equal(confirmations, decisions);
    ctx.hasUI = true;
    await assert.rejects(() => call("subagent_followup", { ...input, task: "Run git reset --hard to discard changes" }));
    const tracked = path.join(repo, "subdir", "tracked.txt");
    launchHook = async () => fs.writeFileSync(tracked, "changed at dispatch");
    await assert.rejects(() => call("subagent_followup"), /changed/); fs.writeFileSync(tracked, "baseline\\n");
    const registry = ctx.modelRegistry;
    launchHook = async () => { ctx.modelRegistry = { find() {} }; };
    await assert.rejects(() => call("subagent_followup"), /model/); ctx.modelRegistry = registry;
    launchHook = async options => {
      const lease = options.implementerLeases[0], originalLease = fs.readFileSync(lease.path);
      save(lease.path, { ...JSON.parse(originalLease), jobId: "foreign" });
      await assert.rejects(options.beforeDispatch, /lease ownership changed/);
      fs.writeFileSync(lease.path, originalLease); throw new Error("controlled lease race rejected");
    };
    await assert.rejects(() => call("subagent_followup"), /controlled lease race/);
    await call("agent_goal_set", { goalId: "race", objective: "Inspect", constraints: [], requirements: [{ id: "AC-1", description: "Inspect" }] });
    launchHook = async () => call("agent_goal_revise", { expectedRevision: 1, objective: "Changed", constraints: [], requirements: [{ id: "AC-1", description: "Inspect" }] });
    await assert.rejects(() => call("subagent_followup_bound", { ...input, goalBinding: binding }), /revision/);
    launchHook = async () => manager.resetLeaf();
    await assert.rejects(() => call("subagent_followup"), /branch/);
    const leases = await acquireImplementerLeases(repo, "contender", undefined, 0, true); await releaseUnstartedLeases(leases);
    assert.equal(launches, 1); assert.equal(confirmations, decisions); assert.deepEqual(bytes(source), original);
  `);
});

test("completed feasibility remains ineligible and interruption never authorizes completed-role follow-up", async t => {
  await resumeDriver(t, `
    for (const [role, mode] of [["feasibility", "research"], ["feasibility", "scratch"], ["feasibility", "worktree"], ["reviewer", "research"], ["implementer", "project"]]) {
      const source = await fixture(role + "-" + mode, role, mode); retain("subagent_start", source);
      await assert.rejects(() => call("subagent_followup", { ...input, jobId: source.job.id }));
      if (role === "feasibility") {
        complete(source); await assert.rejects(() => call("subagent_followup", { ...input, jobId: source.job.id }));
        await assert.rejects(() => call("subagent_resume", { ...input, jobId: source.job.id }));
      }
    }
    assert.equal(launches, 0);
  `);
});

test("legacy completed scout retains missing-newline, hardlink and tolerated content/record compatibility", async t => {
  await resumeDriver(t, `
    const source = complete(await fixture("source")); retain("subagent_start", source);
    source.entries[0].timestamp = undefined;
    source.entries[3].message.timestamp = undefined;
    source.entries[3].message.content = [{ type: "image", data: "", mimeType: "" }, { type: "toolCall", id: "", name: "", arguments: [] }];
    source.entries.at(-1).message.usage = undefined;
    saveHistory(source);
    const raw = fs.readFileSync(source.job.sessionPath, "utf8").trimEnd();
    fs.writeFileSync(source.job.sessionPath, raw);
    fs.linkSync(source.job.sessionPath, path.join(root, "retained-hardlink"));
    const original = bytes(source);
    await call("subagent_followup"); assert.equal(launches, 1); assert.deepEqual(bytes(source), original);
    for (const bad of [raw.replace('"parentId":"question"', '"parentId":"missing"'), raw.replace('"stopReason":"stop"', '"stopReason":"pending"')]) {
      fs.writeFileSync(source.job.sessionPath, bad); await assert.rejects(() => call("subagent_followup"));
    }
  `);
});
