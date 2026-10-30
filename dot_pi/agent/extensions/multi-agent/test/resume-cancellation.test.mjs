import test from "node:test";
import { resumeDriver } from "./resume-fixture.mjs";

for (const [kind, role, mode] of [["resume", "implementer", "project"], ["followup", "scout", "research"], ["followup", "reviewer", "research"], ["followup", "implementer", "project"]]) {
for (const bound of [false, true]) for (const race of kind === "followup" ? ["cancellation", "branch change"] : ["cancellation"]) test(`installed Pi retains ${bound ? "bound" : "ordinary"} ${kind} ${role} ownership after post-dispatch ${race}`, async t => {
  await resumeDriver(t, `
    const source = await fixture("source", ${JSON.stringify(role)}, ${JSON.stringify(mode)});
    if (${kind === "followup"}) complete(source);
    retain("subagent_start", source);
    const original = bytes(source);
    const name = ${JSON.stringify(`subagent_${kind}${bound ? "_bound" : ""}`)};
    const request = { ...input, ...(${bound} ? { goalBinding: binding } : {}) };
    if (${bound}) await call("agent_goal_set", { goalId: "cancel-resume", objective: "Finish", constraints: [], requirements: [{ id: "AC-1", description: "Finish" }] });
    const models = [{ id: "exact", name: "Exact", reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }];
    fs.mkdirSync(path.join(agent, "extensions"), { recursive: true });
    const entered = path.join(root, "child-entered");
    fs.writeFileSync(path.join(agent, "extensions", "offline.ts"), \`
      import * as fs from "node:fs";
      import { Type } from "typebox";
      import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
      export default function(pi) {
        pi.registerTool({ name: "read", label: "Read", description: "Controlled read", parameters: Type.Object({ path: Type.String() }),
          async execute(_id, _args, signal) {
            fs.writeFileSync(\${JSON.stringify(entered)}, "entered");
            await new Promise(resolve => { if (signal.aborted) resolve(); else signal.addEventListener("abort", resolve, { once: true }); });
            return { content: [{ type: "text", text: "cancelled" }], details: {} };
          } });
        pi.registerProvider("fixture", { api: "openai-completions", baseUrl: "https://offline.invalid", apiKey: "fixture", models: \${JSON.stringify(models)},
          streamSimple(model) {
            const stream = createAssistantMessageEventStream();
            const message = \${JSON.stringify(assistant("toolUse", [{ type: "toolCall", id: "hold", name: "read", arguments: { path: "subdir/tracked.txt" } }]))};
            stream.push({ type: "start", partial: message }); stream.push({ type: "done", reason: "toolUse", message }); stream.end(); return stream;
          } });
      }
    \`);
    const modelRuntime = await ModelRuntime.create({ authPath: path.join(root, "sdk-auth.json"), modelsPath: path.join(root, "sdk-models.json") });
    let parentTurns = 0;
    modelRuntime.registerProvider("fixture", { api: "openai-completions", baseUrl: "https://offline.invalid", apiKey: "fixture", models,
      streamSimple() {
        const stream = createAssistantMessageEventStream();
        const message = ++parentTurns === 1
          ? assistant("toolUse", [{ type: "toolCall", id: "resume-call", name, arguments: request }])
          : assistant("stop", [{ type: "text", text: "Launch retained" }]);
        stream.push({ type: "start", partial: message }); stream.push({ type: "done", reason: message.stopReason, message }); stream.end(); return stream;
      } });
    const runtime = createExtensionRuntime();
    const resourceLoader = {
      getExtensions: () => ({ extensions: [], errors: [], runtime }),
      getSkills: () => ({ skills: [], diagnostics: [] }), getPrompts: () => ({ prompts: [], diagnostics: [] }),
      getThemes: () => ({ themes: [], diagnostics: [] }), getAgentsFiles: () => ({ agentsFiles: [] }),
      getSystemPrompt: () => "Run the requested resume tool.", getSystemPromptSource: () => undefined,
      getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [], extendResources() {}, async reload() {},
    };
    const definition = tools.get(name);
    let executionSignal;
    const { session } = await createAgentSession({ cwd: repo, agentDir: agent, sessionManager: manager, modelRuntime,
      model: modelRuntime.getModel("fixture", "exact"), thinkingLevel: "off", resourceLoader,
      settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
      tools: [name], customTools: [{ ...definition, execute(id, args, signal, update) {
        executionSignal = signal; return definition.execute(id, args, signal, update, ctx);
      } }],
    });
    let dispatchedResolve, releaseResolve;
    const dispatched = new Promise(resolve => { dispatchedResolve = resolve; });
    const release = new Promise(resolve => { releaseResolve = resolve; });
    let active, aborting;
    realStart = true;
    afterStartHook = async snapshot => {
      active = snapshot;
      await watchUntil(root, () => fs.existsSync(entered));
      active = await getJobResult(snapshot.job.id);
      dispatchedResolve(); await release;
    };
    const assertBlocked = async () => {
      for (const event of [{ toolName: "write", input: { path: path.join(repo, "new.txt"), content: "x" } },
        { toolName: "bash", input: { command: "node build.mjs" } }]) {
        const blocked = await evaluateParentToolCall(event, { branch: manager.getBranch(), cwd: repo, env: {}, resolveJob: getJobResult });
        if (${role === "scout"} && event.toolName === "bash") assert.equal(blocked, undefined);
        else assert.equal(blocked?.block, true);
      }
    };
    const running = session.prompt("Resume the approved task");
    try {
      await Promise.race([dispatched, running.then(() => { throw new Error("Pi ended before dispatch"); })]);
      assert.equal(active.job.state, "running");
      if (${role !== "scout"}) await assertBlocked();
      if (${role === "implementer"}) await assert.rejects(() => acquireImplementerLeases(repo, "contender", undefined, 0, true), /held/);
      if (${race === "cancellation"}) {
        aborting = session.abort();
        assert.equal(executionSignal.aborted, true);
        if (${bound}) await call("agent_goal_revise", { expectedRevision: 1, objective: "Changed after dispatch", constraints: [], requirements: [{ id: "AC-1", description: "Finish" }] });
      } else manager.resetLeaf();
      releaseResolve();
      await running; await aborting;
      const receipt = manager.getBranch().find(e => e.type === "message" && e.message.role === "toolResult" && e.message.toolCallId === "resume-call")?.message;
      assert(receipt, "Pi must persist the tool result under the aborted signal");
      assert.equal(receipt.isError, false, JSON.stringify(receipt.content));
      assert.equal(receipt.details.jobs[0].job.id, active.job.id);
      const state = collectBranchDelegation(manager.getBranch());
      assert(state.startedJobIds.has(active.job.id)); assert.equal(state.pendingStarts.length, 0);
      await assertBlocked();
      if (${role === "implementer"}) await assert.rejects(() => acquireImplementerLeases(repo, "contender", undefined, 0, true), /held/);
      if (${bound && race === "branch change"}) assert.match(receipt.details.notes.join(" "), /Goal association was not persisted/);
      if (${bound && race === "cancellation"}) {
        const goal = (await call("agent_goal", {})).details.state;
        assert.equal(goal.revision, 2);
        assert.equal(receipt.details.jobs[0].job.goalBinding.goalRevision, 1);
        assert.equal(goal.relatedJobs.find(job => job.jobId === active.job.id).dispatchedRevision, 1);
      }
      assert.deepEqual(bytes(source), original);
    } finally {
      releaseResolve();
      if (active) await abortJob(active.job.id);
      await session.abort(); await running; session.dispose();
    }
  `);
});

for (const bound of [false, true]) test(`${bound ? "bound" : "ordinary"} ${kind} ${role} rejects cancellation before dispatch and releases its resources`, async t => {
  await resumeDriver(t, `
    const source = await fixture("source", ${JSON.stringify(role)}, ${JSON.stringify(mode)});
    if (${kind === "followup"}) complete(source);
    retain("subagent_start", source);
    const original = bytes(source);
    if (${bound}) await call("agent_goal_set", { goalId: "cancel-before-resume", objective: "Finish", constraints: [], requirements: [{ id: "AC-1", description: "Finish" }] });
    const controller = new AbortController();
    realStart = true;
    launchHook = async () => controller.abort();
    await assert.rejects(() => call(${JSON.stringify(`subagent_${kind}${bound ? "_bound" : ""}`)},
      { ...input, ...(${bound} ? { goalBinding: binding } : {}) }, controller.signal), /request aborted/);
    const failed = await getJobResult(savedOptions.id);
    assert.equal(failed.job.state, "failed");
    assert.equal(failed.finalOutput || "", "");
    assert.deepEqual(failed.live.usage, zero);
    const leases = await acquireImplementerLeases(repo, "contender", undefined, 0, true);
    await releaseUnstartedLeases(leases);
    assert.deepEqual(bytes(source), original);
  `);
});

for (const bound of [false, true]) test(`${bound ? "bound" : "ordinary"} ${kind} ${role} keeps a committed receipt after a branch change`, async t => {
  await resumeDriver(t, `
    const source = await fixture("source", ${JSON.stringify(role)}, ${JSON.stringify(mode)});
    if (${kind === "followup"}) complete(source);
    retain("subagent_start", source);
    if (${bound}) await call("agent_goal_set", { goalId: "branch-resume", objective: "Inspect", constraints: [], requirements: [{ id: "AC-1", description: "Inspect" }] });
    launchHook = async options => {
      await options.beforeDispatch();
      const next = await fixture(options.id);
      manager.resetLeaf();
      return next;
    };
    const name = ${JSON.stringify(`subagent_${kind}${bound ? "_bound" : ""}`)};
    const result = await call(name, { ...input, ...(${bound} ? { goalBinding: binding } : {}) });
    assert.equal(result.details.jobs[0].job.id, savedOptions.id);
    retain(name, result.details.jobs[0]);
    assert(collectBranchDelegation(manager.getBranch()).startedJobIds.has(savedOptions.id));
    if (${bound}) assert.match(result.details.notes.join(" "), /Goal association was not persisted/);
  `);
});
}
