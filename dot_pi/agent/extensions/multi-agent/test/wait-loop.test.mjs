import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { testChildEnv } from "./child-env.mjs";

const indexPath = fileURLToPath(new URL("../index.ts", import.meta.url));

async function fixture(t, scenario) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-loop-"));
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(agentDir);
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ retry: { enabled: false }, compaction: { enabled: false } }));
  const extension = path.join(root, "provider.ts");
  const countPath = path.join(root, "calls.json");
  fs.writeFileSync(extension, `
import * as fs from "node:fs";
import * as path from "node:path";
import { Type, createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { createMultiAgent } from ${JSON.stringify(indexPath)};
const root = ${JSON.stringify(root)};
const countPath = ${JSON.stringify(countPath)};
const scenario = ${JSON.stringify(scenario)};
export default function(pi) {
  let now = 0;
  let calls = fs.existsSync(countPath) ? JSON.parse(fs.readFileSync(countPath, "utf8")).calls : 0;
  const tasks = [];
  const jobDir = path.join(root, "agent/subagent-sessions/loop-job");
  const sessionDir = path.join(jobDir, "sessions");
  const sessionPath = path.join(sessionDir, "child.jsonl");
  const jobPath = path.join(jobDir, "job.json");
  const livePath = path.join(jobDir, "live.json");
  fs.mkdirSync(sessionDir, {recursive:true});
  if (!fs.existsSync(jobPath)) {
    const at = new Date(0).toISOString();
    fs.writeFileSync(jobPath, JSON.stringify({version:1,id:"loop-job",agent:"scout",mode:"research",model:"offline/exact",task:"Wait fixture",state:"running",cwd:root,sourceRoot:root,jobDir,sessionDir,sessionPath,createdAt:at,updatedAt:at}));
    fs.writeFileSync(livePath, JSON.stringify({jobId:"loop-job",state:"running",activity:"working",lastEventAt:at,usage:{}}));
    fs.writeFileSync(sessionPath, JSON.stringify({type:"message",message:{role:"assistant",content:[{type:"text",text:"CHILD-RESULT"}]}})+"\\n");
  }
  // A live but unverifiable fixture identity prevents orphan recovery; no child is launched.
  fs.writeFileSync(path.join(jobDir,"process.json"), JSON.stringify({supervisorPid:process.pid}));
  createMultiAgent(pi, {}, {
    now:()=>now,
    schedule(callback,delay) { const task={callback,delay,cancelled:false}; tasks.push(task); return task; },
    cancelSchedule(task) { task.cancelled=true; }
  });
  pi.registerTool({name:"loop_noop",label:"Noop",description:"Non-terminating sibling",parameters:Type.Object({}),async execute(){return {content:[{type:"text",text:"done"}],details:{}};}});
  pi.registerCommand("loop-step", {description:"Advance deterministic observer",async handler(args) {
    now += 400000;
    const job=JSON.parse(fs.readFileSync(jobPath,"utf8"));
    const live=JSON.parse(fs.readFileSync(livePath,"utf8"));
    if (args.trim()==="complete") {job.state="completed";job.endedAt=new Date(now).toISOString();live.state="completed";}
    live.lastEventAt=new Date(now).toISOString();
    fs.writeFileSync(jobPath,JSON.stringify(job));fs.writeFileSync(livePath,JSON.stringify(live));
    let task; while(tasks.length && !task) {const next=tasks.shift();if(!next.cancelled)task=next;}
    if(task) await task.callback();
  }});
  pi.registerCommand("loop-reload", {description:"Reload observation runtime",async handler(_args,ctx){await ctx.reload();}});
  pi.registerProvider("offline", {api:"openai-completions",baseUrl:"https://offline.invalid",apiKey:"offline-fixture",
    models:[{id:"exact",name:"Offline",reasoning:false,input:["text"],contextWindow:128000,maxTokens:1024,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}],
    streamSimple(model,context) {
      calls++;
      fs.writeFileSync(countPath,JSON.stringify({calls,completion:JSON.stringify(context.messages).includes("CHILD-RESULT")}));
      const content=calls===1?[{type:"toolCall",id:"wait-call",name:"subagent",arguments:{action:"wait",jobId:"loop-job",stallSeconds:0,...(scenario==="explicit"?{waitSeconds:0,stallSeconds:1}:{stallSeconds:0})}}]:[{type:"text",text:"Parent resumed"}];
      if(calls===1 && scenario==="mixed")content.push({type:"toolCall",id:"sibling-call",name:"loop_noop",arguments:{}});
      const message={role:"assistant",content,api:model.api,provider:model.provider,model:model.id,timestamp:calls,stopReason:calls===1?"toolUse":"stop",usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}};
      const stream=createAssistantMessageEventStream();stream.push({type:"start",partial:message});stream.push({type:"done",reason:message.stopReason,message});stream.end();return stream;
    }
  });
}
`);
  const child = spawn("pi", ["--mode", "rpc", "--no-session", "--no-extensions", "--extension", extension, "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-mcp", "--provider", "offline", "--model", "exact", "--thinking", "off", "--tools", "subagent,loop_noop"], {
    cwd: root, env: testChildEnv({ PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1" }), stdio: ["pipe", "pipe", "pipe"],
  });
  let buffer = "", stderr = "", id = 0;
  const events = [], waiters = new Set();
  child.stderr.on("data", chunk => { stderr += chunk; });
  const dispatch = event => {
    events.push(event);
    for (const waiter of [...waiters]) if (waiter.match(event)) {
      waiters.delete(waiter); clearTimeout(waiter.timer); waiter.resolve(event);
    }
  };
  child.stdout.on("data", chunk => {
    buffer += chunk;
    let position;
    while ((position = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, position); buffer = buffer.slice(position + 1);
      if (line.trim()) dispatch(JSON.parse(line));
    }
  });
  const exited = new Promise(resolve => child.on("close", (code, signal) => {
    dispatch({ type: "fixture-exit", code, signal }); resolve();
  }));
  t.after(async () => {
    child.stdin.end();
    const deadline = setTimeout(() => child.kill("SIGTERM"), 2000);
    await exited; clearTimeout(deadline);
    fs.rmSync(root, { recursive: true, force: true });
  });
  function next(match) {
    return new Promise((resolve, reject) => {
      const waiter = { match: event => event.type === "fixture-exit" || match(event), resolve: event => event.type === "fixture-exit" ? reject(new Error(stderr || "Pi exited")) : resolve(event) };
      waiter.timer = setTimeout(() => { waiters.delete(waiter); reject(new Error("Event handshake timed out: " + stderr + "\n" + JSON.stringify(events.slice(-5)))); }, 10000);
      waiters.add(waiter);
    });
  }
  async function command(type, args = {}) {
    const requestId = `command-${++id}`;
    const response = next(event => event.type === "response" && event.id === requestId);
    child.stdin.write(JSON.stringify({ id: requestId, type, ...args }) + "\n");
    const result = await response;
    assert.equal(result.success, true, JSON.stringify(result));
    return result.data;
  }
  async function start(message) {
    const entered = next(event => event.type === "tool_execution_start" && event.toolName === "subagent");
    await command("prompt", { message });
    await entered;
  }
  function updateJob(state) {
    const job = JSON.parse(fs.readFileSync(path.join(root, "agent/subagent-sessions/loop-job/job.json"), "utf8"));
    const live = JSON.parse(fs.readFileSync(path.join(root, "agent/subagent-sessions/loop-job/live.json"), "utf8"));
    const at = new Date(Date.now()).toISOString();
    job.state = state; job.updatedAt = at;
    if (state === "completed") job.endedAt = at;
    live.state = state; live.lastEventAt = at; live.activity = state === "completed" ? "completed" : "progress";
    fs.writeFileSync(path.join(root, "agent/subagent-sessions/loop-job/job.json"), JSON.stringify(job));
    fs.writeFileSync(path.join(root, "agent/subagent-sessions/loop-job/live.json"), JSON.stringify(live));
  }
  return { command, start, next, updateJob, count: () => JSON.parse(fs.readFileSync(countPath, "utf8")), events };
}

test("installed Pi normal wait stays busy without provider polling and resumes through the original tool", { timeout: 20000 }, async t => {
  const run = await fixture(t, "normal");
  await run.start("Observe the child.");
  assert.equal(run.count().calls, 1);
  assert.equal((await run.command("get_state")).isStreaming, true);
  for (let index = 0; index < 3; index++) run.updateJob("running");
  assert.equal(run.count().calls, 1);
  const settled = run.next(event => event.type === "agent_settled");
  run.updateJob("completed");
  await settled;
  assert.deepEqual(run.count(), { calls: 2, completion: true });
});

test("installed Pi abort reaches a pending normal wait and settles without another provider turn", { timeout: 20000 }, async t => {
  const run = await fixture(t, "normal");
  await run.start("Observe the child.");
  assert.equal((await run.command("get_state")).isStreaming, true);
  const settled = run.next(event => event.type === "agent_settled" && event.aborted === true);
  await run.command("abort");
  await settled;
  assert.equal(run.count().calls, 1);
  assert.equal((await run.command("get_state")).isStreaming, false);
});

test("installed Pi keeps the explicit diagnostic wait floor", { timeout: 20000 }, async t => {
  const run = await fixture(t, "explicit");
  await run.start("Observe the child.");
  assert.equal((await run.command("get_state")).isStreaming, true);
  assert.equal(run.count().calls, 1);
  const settled = run.next(event => event.type === "agent_settled" && event.aborted === true);
  await run.command("abort");
  await settled;
});
