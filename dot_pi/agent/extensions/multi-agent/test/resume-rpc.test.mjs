import test from "node:test";
import { resumeDriver, extension, transformPath } from "./resume-fixture.mjs";
import * as path from "node:path";

for (const [role, mode, ending] of [["scout", "research", "user-only"], ["reviewer", "research", "aborted"],
  ["implementer", "project", "error"], ["feasibility", "research", "aborted"],
  ["feasibility", "scratch", "error"], ["feasibility", "worktree", "compacted"],
  ["reviewer", "research", "completed"], ["implementer", "project", "completed"]]) {
  const kind = ending === "completed" ? "followup" : "resume";
  test(`installed Pi ${kind} fork/RPC preserves ${role}/${mode} ${ending} history without tool replay or inherited accounting`, async t => {
    const inheritedEnv = { ...process.env };
    const childVariables = ["PI_MULTI_AGENT_ROLE", "PI_MULTI_AGENT_GOAL_CONTEXT_PATH", "PI_MULTI_AGENT_CONTROL_DIR", "PI_MULTI_AGENT_JOB_ID", "PI_MULTI_AGENT_MODE", "PI_MULTI_AGENT_SOURCE_ROOT",
      "PI_MULTI_AGENT_WRITABLE_ROOT", "PI_MULTI_AGENT_RUNTIME_ROOT", "PI_MULTI_AGENT_FOLLOWUP", "PI_SECURITY_APPROVAL_DIR", "PI_SECURITY_LOG_DIR", "PI_SECURITY_POLICY_HOME"];
    for (const name of childVariables) inheritedEnv[name] = "/inherited-foreign-runtime/" + name;
    await resumeDriver(t, `
      for (const name of ${JSON.stringify(childVariables)}) assert.equal(process.env[name], undefined, name);
      let source = await fixture("source", ${JSON.stringify(role)}, ${JSON.stringify(mode)});
      if (${kind === "followup"}) complete(source);
      retain("subagent_start", source);
      source.entries = source.entries.slice(0, 4);
      const ending = ${JSON.stringify(ending)};
      if (ending !== "user-only") {
        entry(source, "message", { id: "call", message: assistant("toolUse", [{ type: "toolCall", id: "historical-call", name: "read", arguments: { path: "subdir/tracked.txt" } }]) });
        entry(source, "message", { id: "result", message: { role: "toolResult", toolCallId: "historical-call", toolName: "read", content: [{ type: "text", text: "Cancelled retained result" }], isError: true, timestamp: 2 } });
        entry(source, "message", { message: assistant(ending === "completed" ? "stop" : ending === "error" ? "error" : "aborted") });
        if (ending === "compacted") entry(source, "compaction", { summary: "Historical OLD TASK", firstKeptEntryId: "call", tokensBefore: 100 });
      }
      entry(source, "custom_message", { customType: "multi-agent-goal-reminder", content: "STALE GOAL REMINDER", display: false });
      fs.mkdirSync(path.join(source.job.jobDir, "approvals")); save(path.join(source.job.jobDir, "approvals", "old.json"), { verdict: "allow", historical: true });
      let original = bytes(source), executions = 0;
      const initialSource = source, initialBytes = original;
      const needsApproval = source.job.agent === "implementer";
      const expectedTurns = needsApproval ? 2 : 1;
      if (needsApproval) fs.writeFileSync(path.join(agent, "security-rules.toml"), '[[bash]]\\nname = "fresh-approval"\\ncmd = "echo"\\ndecision = "ask"\\nreason = "Fresh authority required"\\n');
      const captured = path.join(root, "context.json"), counter = path.join(root, "tool-counter");
      fs.writeFileSync(counter, "0");
      const provider = path.join(root, "fake-provider.ts");
      fs.writeFileSync(provider, \`
        import * as fs from "node:fs";
        import { Type } from "typebox";
        import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
        import { transformMessages } from ${JSON.stringify(transformPath)};
        import { registerGate } from ${JSON.stringify(path.join(extension, "../security/gate.ts"))};
        export default function(pi) {
          const needsApproval = \${JSON.stringify(needsApproval)};
          if (needsApproval) registerGate(pi);
          let calls = 0;
          pi.registerTool({ name: "read", label: "Read fixture", description: "Count new tool executions", parameters: Type.Object({ path: Type.String() }),
            async execute() { fs.writeFileSync(\${JSON.stringify(counter)}, String(Number(fs.readFileSync(\${JSON.stringify(counter)}, "utf8")) + 1)); return { content: [{ type: "text", text: "unexpected replay" }] }; } });
          pi.registerProvider("fixture", { api: "openai-completions", baseUrl: "https://offline.invalid", apiKey: "offline-fixture",
            models: [{ id: "exact", name: "Exact", reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
            streamSimple(model, context) {
              const converted = transformMessages(context.messages, model);
              const previous = fs.existsSync(\${JSON.stringify(captured)}) ? JSON.parse(fs.readFileSync(\${JSON.stringify(captured)}, "utf8")) : undefined;
              fs.writeFileSync(\${JSON.stringify(captured)}, JSON.stringify({ raw: context.messages, converted, firstConverted: previous?.firstConverted ?? converted }));
              const stream = createAssistantMessageEventStream();
              const message = { role: "assistant", content: [], provider: model.provider, model: model.id, api: model.api, timestamp: 3, stopReason: "pending",
                usage: { input: 7, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 9, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
              stream.push({ type: "start", partial: message });
              if (needsApproval && ++calls === 1) {
                message.content = [{ type: "toolCall", id: "fresh-approval-" + process.env.PI_MULTI_AGENT_JOB_ID, name: "bash", arguments: { command: "echo fresh-approval" } }];
                message.stopReason = "toolUse"; stream.push({ type: "done", reason: "toolUse", message }); stream.end(); return stream;
              }
              message.content = [{ type: "text", text: "NEW ANSWER" }];
              stream.push({ type: "text_start", contentIndex: 0, partial: message });
              stream.push({ type: "text_delta", contentIndex: 0, delta: "NEW ANSWER", partial: message });
              stream.push({ type: "text_end", contentIndex: 0, content: "NEW ANSWER", partial: message });
              message.stopReason = "stop"; stream.push({ type: "done", reason: "stop", message }); stream.end(); return stream;
            }
          });
        }
      \`);
      launchHook = async options => {
        executions++;
        const jobDir = path.join(agent, "subagent-sessions", options.id), sessionDir = path.join(jobDir, "sessions");
        const launch = await prepareAgentLaunch({ ...options, jobId: options.id, jobDir, sessionDir });
        assert(launch.args.includes("--fork")); assert.equal(launch.args[launch.args.indexOf("--session-id") + 1], options.id);
        const frozen = launch.args[launch.args.indexOf("--fork") + 1];
        assert.equal(fs.statSync(frozen).mode & 0o777, 0o400);
        assert.equal(fs.readFileSync(frozen, "utf8"), fs.readFileSync(source.job.sessionPath, "utf8"));
        assert.equal(launch.env.PI_MULTI_AGENT_CONTROL_DIR, jobDir);
        assert.notEqual(launch.env.PI_MULTI_AGENT_RUNTIME_ROOT, path.join(source.job.jobDir, "runtime"));
        if (options.task.agent === "implementer") assert.equal(launch.env.PI_SECURITY_APPROVAL_DIR, path.join(jobDir, "approvals"));
        const prompt = fs.readFileSync(launch.args[launch.args.indexOf("--append-system-prompt") + 1], "utf8");
        assert.match(prompt, /Inspect the current files and rerun relevant verification/);
        assert.match(prompt, /Old per-execution tickets/);
        assert.doesNotMatch(prompt, /Prior authorization does not carry forward|Old approvals.*do not authorize this run/);
        if (options.task.agent === "implementer") {
          assert(options.planGrant, "the public continuation launch carries an active scope grant");
          assert.match(prompt, /current runtime-provided active scope grant authorizes this continuation/);
          assert.match(prompt, /Plan grant fixture-work revision 1 is enforced/);
        } else {
          assert.match(prompt, /No scope grant is provided by this runtime/);
        }
        if (options.task.workspace === "scratch") {
          assert.match(prompt, /Preserve all current partial artifacts/);
          assert.match(prompt, /Continue the existing experiment/);
          assert.match(prompt, /do not clear or recreate/);
          assert.doesNotMatch(prompt, /Build the minimal independent experiment/);
        }
        assert.equal(fs.existsSync(path.join(jobDir, "approvals", "old.json")), false);
        launch.args.push("--no-extensions", "--extension", provider, "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-mcp");
        const job = { ...source.job, id: options.id, task: options.task.task, summary: options.task.summary, jobDir, sessionDir, sessionPath: undefined, rpcIdentity: undefined,
          goalBinding: options.task.goalBinding, state: "queued", endedAt: undefined, continuation: (options.resume ?? options.followup).provenance,
          leases: [options.feasibilityLease, ...(options.implementerLeases ?? []), options.workspace.lease].filter(Boolean).map(leaseReference) };
        save(path.join(jobDir, "job.json"), job);
        save(path.join(jobDir, "live.json"), { jobId: job.id, state: "queued", updatedAt: now, lastEventAt: now, activitySeq: 0, activity: "queued", usage: zero });
        save(path.join(jobDir, "launch.json"), launch); initializeControl(jobDir, job.id); initializeMailbox(jobDir, job.id);
        await options.beforeDispatch();
        const supervisor = spawn(process.execPath, [${JSON.stringify(path.join(extension, "supervisor.mjs"))}, jobDir], { stdio: ["ignore", "pipe", "pipe"] });
        let logs = ""; supervisor.stdout.on("data", chunk => { logs += chunk; }); supervisor.stderr.on("data", chunk => { logs += chunk; });
        const closed = new Promise(resolve => supervisor.once("close", resolve));
        save(path.join(jobDir, "process.json"), { jobId: job.id, supervisorPid: supervisor.pid, supervisorStartToken: procStartToken(supervisor.pid), phase: "supervisor", updatedAt: now });
        fs.writeFileSync(path.join(jobDir, "launch.ready"), "ready");
        if (needsApproval) {
          const approvalRoot = path.join(jobDir, "approvals");
          await watchUntil(jobDir, () => fs.existsSync(approvalRoot));
          const request = await watchUntil(approvalRoot, () => {
            const file = fs.readdirSync(approvalRoot).find(name => name.endsWith(".request.json"));
            return file && JSON.parse(fs.readFileSync(path.join(approvalRoot, file), "utf8"));
          });
          assert.equal(request.jobId, job.id); assert.notEqual(request.jobId, source.job.id);
          assert.equal(request.toolName, "bash");
          assert.equal(fs.existsSync(path.join(approvalRoot, request.id + ".response.json")), false);
          await resolveApprovalRequest(approvalRoot, request.id, job.id, "deny");
        }
        assert.equal(await closed, 0, logs);
        const result = await getJobResult(job.id);
        assert.equal(result.job.state, "completed", result.job.errorMessage);
        assert.equal(result.finalOutput, "NEW ANSWER");
        assert.equal(result.live.usage.input, 7 * expectedTurns); assert.equal(result.live.usage.turns, expectedTurns);
        assert.equal(fs.readFileSync(counter, "utf8"), "0");
        const context = JSON.parse(fs.readFileSync(captured, "utf8"));
        const visible = JSON.stringify(context.converted);
        assert(visible.includes("OLD TASK"), visible);
        assert(visible.includes(options.task.task), visible);
        assert(visible.includes("historical context only"), visible);
        assert.equal(visible.includes("STALE GOAL REMINDER"), false);
        assert.equal(visible.includes("No result provided"), false);
        assert.equal(visible.includes("OLD PARTIAL ANSWER"), ending === "completed");
        if (ending !== "user-only") assert.equal(context.converted.filter(m => m.role === "toolResult").length, expectedTurns + (executions - 1) * (needsApproval ? 1 : 0));
        if (needsApproval) { assert(JSON.stringify(context.firstConverted).includes("Assignment: Fresh assignment")); assert(visible.includes("Blocked by user")); }
        const session = fs.readFileSync(result.job.sessionPath, "utf8");
        if (ending !== "user-only") assert(session.includes("OLD PARTIAL ANSWER"));
        assert(session.includes("STALE GOAL REMINDER"));
        if (${kind === "followup"}) {
          const nextSource = await readFollowupSource(job.id);
          assert.equal(nextSource.snapshot.job.agent, source.job.agent);
          assert.equal(nextSource.provenance.sourceJobId, job.id);
        }
        if (${kind !== "followup"}) fs.unlinkSync(path.join(jobDir, "live.json"));
        const metrics = await collectSubagentMetrics({ jobId: job.id }, { storeRoot: path.join(agent, "subagent-sessions"), now: Date.parse(now) });
        assert.equal(metrics.jobs[0].usage.values.input, 7 * expectedTurns); assert.equal(metrics.jobs[0].usage.coverage.assistantMessagesObserved, expectedTurns);
        assert.equal((await getJobResult(job.id)).finalOutput, "NEW ANSWER");
        assert.deepEqual(bytes(source), original);
        return result;
      };
      let receipt;
      if (needsApproval) {
        await call("agent_goal_set", { goalId: "fresh-resume", objective: "Finish", constraints: [], requirements: [{ id: "AC-1", description: "Finish" }] });
        receipt = await call(${JSON.stringify(`subagent_${kind}_bound`)}, { ...input, goalBinding: binding });
      } else receipt = await call(${JSON.stringify(`subagent_${kind}`)});
      assert.equal(launches, 1); assert.deepEqual(bytes(source), original);
      if (${kind === "followup"}) {
        const name = needsApproval ? "subagent_followup_bound" : "subagent_followup";
        source = receipt.details.jobs[0]; original = bytes(source); retain(name, source);
        const next = await call(name, { ...input, jobId: source.job.id, task: "Inspect current files for the second fresh assignment", ...(needsApproval ? { goalBinding: binding } : {}) });
        assert.equal(next.details.jobs[0].job.continuation.sourceJobId, source.job.id);
        assert.equal(launches, 2); assert.deepEqual(bytes(source), original);
        assert.deepEqual(bytes(initialSource), initialBytes);
      }
    `, 60000, inheritedEnv);
  });
}
