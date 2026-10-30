import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { testChildEnv } from "./child-env.mjs";

const index = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), "index.ts");

test("index wires persistent scope selection, short UI and parent admission", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-plan-index-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const agent = path.join(root, "agent"), repo = path.join(root, "repo");
  fs.mkdirSync(agent); fs.mkdirSync(repo); fs.mkdirSync(path.join(repo, "plans"));
  const git = spawnSync("git", ["-C", repo, "init", "--quiet"], { encoding: "utf8" });
  assert.equal(git.status, 0, git.stderr);
  const driver = path.join(root, "driver.ts"), result = path.join(root, "result.json");
  fs.writeFileSync(driver, `
import * as fs from "node:fs";
import * as path from "node:path";
import assert from "node:assert/strict";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createMultiAgent } from ${JSON.stringify(index)};
const repo = ${JSON.stringify(repo)}, result = ${JSON.stringify(result)};
try {
  const session = SessionManager.inMemory(repo);
  let selects = 0, editors = 0, starts = 0, choice = "Approve";
  const ui = { select: async () => { selects++; return typeof choice === "function" ? await choice() : choice; }, editor: async () => { editors++; throw Error("unexpected editor"); }, notify() {}, setStatus() {}, setWidget() {} };
  const ctx = { cwd: repo, hasUI: true, ui, mode: "tui", sessionManager: session, isIdle: () => true, hasPendingMessages: () => false, model: {provider:"test", id:"model"} };
  function harness() {
    const tools = new Map(), commands = new Map(), handlers = new Map();
    createMultiAgent({ on(n,h) { handlers.set(n, [...(handlers.get(n) ?? []), h]); }, registerTool(t) { tools.set(t.name,t); }, registerCommand(n,c) { commands.set(n,c); }, appendEntry(t,d) { session.appendCustomEntry(t,d); } }, {
      findAgent(agent) { return { name:agent, description:"fixture", systemPrompt:"fixture", filePath:"fixture" }; },
      async hasActiveFeasibilityJob() { return false; }, async acquireImplementerLeases() { return []; },
      async prepareWorkspace(mode,cwd) { return { mode, cwd, sourceRoot:repo, writableRoot:mode === "project" ? repo : undefined }; },
      async releasePreparedWorkspaceLease() {}, async releaseUnstartedLeases() {}, async releaseUnstartedLease() {},
      async startJob(options) {
        await options.beforeDispatch(); starts++;
        const now = "2026-01-01T00:00:00.000Z";
        return { job: { id:options.id, agent:options.task.agent, mode:options.task.workspace, state:"completed", cwd:options.workspace.cwd, sourceRoot:repo, summary:options.task.summary, task:options.task.task, createdAt:now, updatedAt:now }, live:{state:"completed",activity:"done"}, elapsedMs:0, supervisorIdentity:"dead", childIdentity:"dead", pendingApprovals:[] };
      },
    });
    return { tools, commands, async event(n,e) { let value; for (const h of handlers.get(n) ?? []) value = await h(e,ctx); return value; }, call(n,input,signal) { return tools.get(n).execute("call",input,signal,undefined,ctx); } };
  }
  const brief = { workId:"light-one", scopeRevision:"1", title:"Change source", objective:"Implement scoped change", constraints:[], verification:["tests"], writeScopes:[{path:"src", type:"directory"}], deploymentTargets:[], workspacePolicy:["project"] };
  const h = harness();
  assert.equal((await h.event("tool_call", {toolName:"write", input:{path:"src/a"}})).block, true);
  assert.equal(await h.event("tool_call", {toolName:"bash", input:{command:"node --test"}}), undefined);
  assert.equal(await h.event("tool_call", {toolName:"memory_save", input:{}}), undefined);
  assert.equal((await h.event("tool_call", {toolName:"unknown", input:{}})).block, true);
  const implementer = { agent:"implementer", workspace:"project", task:"Implement the scoped task and verify it", summary:"Scoped implementation", model:"test/model" };
  await assert.rejects(h.call("subagent_start", implementer), /No active/);
  await h.call("agent_task_authorize", brief);
  await h.call("subagent_start", implementer);
  await h.call("subagent_start", implementer);
  assert.equal(starts, 2);
  assert.equal(selects, 1); assert.equal(editors, 0);
  assert.equal(await h.event("tool_call", {toolName:"write", input:{path:"src/a"}}), undefined);
  assert.equal((await h.event("tool_call", {toolName:"edit", input:{path:"other"}})).block, true);
  await h.event("agent_settled", {aborted:false});
  assert.equal(await h.event("tool_call", {toolName:"write", input:{path:"src/a"}}), undefined);
  const reload = harness(); ctx.hasUI = false;
  await reload.call("agent_task_authorize", brief); assert.equal(selects, 1);
  assert.equal(await reload.event("tool_call", {toolName:"write", input:{path:"src/a"}}), undefined);
  const other = path.join(path.dirname(repo), "other"); fs.mkdirSync(other); ctx.cwd = other;
  assert.equal((await reload.event("tool_call", {toolName:"write", input:{path:"src/a"}})).block, true);
  ctx.cwd = repo;
  ctx.hasUI = true;
  const planPath = path.join(repo,"plans","plan.md");
  const scope = { ...brief, workId:"plan-one", projectRoot:repo, writeScopes:[{path:path.join(repo,"src"),type:"directory"}] };
  const writePlan = ready => fs.writeFileSync(planPath, (ready ? "<!-- plan-authorization:ready -->\\n" : "") + "<!-- plan-authorization-scope:begin -->\\n" + JSON.stringify(scope) + "\\n<!-- plan-authorization-scope:end -->\\n");
  writePlan(false);
  const draft = await reload.call("agent_plan_authorize", {planPath});
  assert.equal(draft.details.discussion, true); assert.equal(selects, 1);
  writePlan(true); choice = "Cancel";
  await assert.rejects(reload.call("agent_plan_authorize", {planPath}));
  assert.equal((await reload.event("tool_call", {toolName:"write", input:{path:"src/a"}})), undefined);
  choice = "Approve"; await reload.call("agent_plan_authorize", {planPath});
  assert.equal(selects, 3); writePlan(false);
  await reload.call("agent_plan_authorize", {planPath}); assert.equal(selects, 3);
  await reload.commands.get("agent-plan").handler("revoke",ctx);
  assert.equal((await reload.event("tool_call", {toolName:"write", input:{path:"src/a"}})).block, true);
  let release, entered; const shown = new Promise(r => { entered = r; });
  choice = () => { entered(); return new Promise(r => { release = r; }); };
  const pending = reload.call("agent_task_authorize", { ...brief, workId:"pending" });
  await shown; await reload.commands.get("agent-task").handler("revoke pending",ctx); release("Approve");
  await assert.rejects(pending, /cancelled|denied/);
  assert.equal((await reload.event("tool_call", {toolName:"write", input:{path:"src/a"}})).block, true);
  fs.writeFileSync(result, JSON.stringify({ok:true}));
} catch (error) { fs.writeFileSync(result, JSON.stringify({error:String(error.stack || error)})); }
export default function() {}
`);
  const child = spawnSync("pi", ["--no-extensions", "--extension", driver, "--list-models"], {
    env: testChildEnv({ PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1" }), encoding: "utf8", timeout: 30000,
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  assert.ok(fs.existsSync(result), child.stderr || child.stdout);
  const evidence = JSON.parse(fs.readFileSync(result, "utf8"));
  assert.equal(evidence.error, undefined, evidence.error);
});
