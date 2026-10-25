import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { testChildEnv } from "./child-env.mjs";

const indexPath = fileURLToPath(new URL("../index.ts", import.meta.url));

test("production wait lifecycle fences pending IO and restores only eligible receipts", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-lifecycle-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const driver = path.join(root, "driver.ts");
  const output = path.join(root, "passed");
  fs.writeFileSync(driver, `
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createMultiAgent } from ${JSON.stringify(indexPath)};
const running={job:{id:"job",state:"running",agent:"scout"},live:{activity:"working",lastEventAt:new Date(0).toISOString()},pendingApprovals:[]};
const completed={...running,job:{...running.job,state:"completed"}};
const assistant=()=>({type:"message",message:{role:"assistant",stopReason:"toolUse",content:[{type:"toolCall",id:"wait-call",name:"subagent",arguments:{action:"wait",jobId:"job"}}]}});
function deferred(){let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};}
function harness(options={}, initial=[assistant()]) {
  let branch=initial; const tools=new Map(),commands=new Map(),hooks=new Map(),tasks=[],sent=[];
  const ctx={mode:"rpc",hasUI:false,cwd:${JSON.stringify(root)},isIdle:()=>true,hasPendingMessages:()=>false,
    sessionManager:{getBranch:()=>branch,getSessionId:()=>"session"},ui:{setStatus(){},notify(){}}};
  createMultiAgent({
    on(name,fn){const handlers=hooks.get(name)||[];handlers.push(fn);hooks.set(name,handlers);},
    registerTool(tool){tools.set(tool.name,tool);},registerCommand(name,command){commands.set(name,command);},
    appendEntry(customType,data){branch.push({type:"custom",customType,data});},
    sendMessage(message){sent.push(message);branch.push({type:"custom_message",...message});}
  },{}, {now:()=>0,snapshots:async()=>[running],deliveries:async()=>[{jobId:"job",text:"result"}],
    schedule(callback){const task={callback,cancelled:false};tasks.push(task);return task;},cancelSchedule(task){task.cancelled=true;},...options});
  return {ctx,tools,commands,tasks,sent,get branch(){return branch;},set branch(value){branch=value;},
    async emit(name,event={}){for(const fn of hooks.get(name)||[])await fn(event,ctx);},
    async register(){const result=await tools.get("subagent").execute("wait-call",{action:"wait",jobId:"job",stallSeconds:0},undefined,undefined,ctx);
      branch.push({type:"message",message:{role:"toolResult",toolName:"subagent",toolCallId:"wait-call",isError:false,...result}});return result;}
  };
}
async function main(){
  for(const action of ["cancel","tree","input","shutdown"]){
    const gate=deferred();const h=harness({snapshots:()=>gate.promise});await h.emit("session_start");
    const pending=h.tools.get("subagent").execute("wait-call",{action:"wait",jobId:"job"},undefined,undefined,h.ctx);
    const rejected=assert.rejects(pending,/superseded/);
    if(action==="cancel")await h.commands.get("agent-wait").handler("cancel",h.ctx);
    if(action==="input")await h.emit("input",{text:"New instruction"});
    if(action==="tree") {await h.emit("session_before_tree");h.branch=[];await h.emit("session_tree");}
    if(action==="shutdown")await h.emit("session_shutdown");
    gate.resolve([running]);await rejected;await h.emit("agent_settled");
    assert.equal(h.tasks.filter(task=>!task.cancelled).length,0,action);assert.equal(h.sent.length,0,action);
  }
  const source=harness();await source.emit("session_start");const result=await source.register();
  const aborted=harness();await aborted.emit("session_start");await aborted.register();
  await aborted.emit("agent_settled",{aborted:true});
  const abortedReload=harness({},structuredClone(aborted.branch));await abortedReload.emit("session_start");
  assert.equal(abortedReload.tasks.filter(task=>!task.cancelled).length,0);
  const token=result.details.waitRegistration.token;
  for(const invalid of ["mixed","failed","aborted","consumed","user"]){
    const branch=structuredClone(source.branch);
    if(invalid==="mixed") {branch[0].message.content.push({type:"toolCall",id:"other",name:"read",arguments:{}});branch.push({type:"message",message:{role:"toolResult",toolName:"read",toolCallId:"other"}});}
    if(invalid==="failed")branch[1].message.isError=true;
    if(invalid==="aborted")branch[0].message.stopReason="aborted";
    if(invalid==="consumed")branch.push({type:"custom_message",customType:"multi-agent-wait-wake",details:{token,fingerprint:"terminal:job:completed"}});
    if(invalid==="user")branch.push({type:"message",message:{role:"user",content:"Next task"}});
    const restored=harness({},branch);await restored.emit("session_start");
    assert.equal(restored.tasks.filter(task=>!task.cancelled).length,0,invalid);
  }
  const restored=harness({snapshots:async()=>[completed]},structuredClone(source.branch));
  await restored.emit("session_start");await restored.tasks.shift().callback();
  assert.equal(restored.sent.length,1);

  const outputGate=deferred(),entered=deferred();
  const stale=harness({snapshots:async()=>[completed],deliveries:()=>{entered.resolve();return outputGate.promise;}},structuredClone(source.branch));
  await stale.emit("session_start");const tick=stale.tasks.shift().callback();await entered.promise;
  await stale.emit("session_before_tree");stale.branch=[];await stale.emit("session_tree");
  outputGate.resolve([{jobId:"job",text:"old result"}]);await tick;
  assert.equal(stale.sent.length,0);
  assert.equal(stale.tasks.filter(task=>!task.cancelled).length,0);
  fs.writeFileSync(${JSON.stringify(output)},"passed");
}
await main();
`);
  const child = spawnSync("pi", ["--no-extensions", "--extension", driver, "--list-models"], {
    env: testChildEnv({ PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_OFFLINE: "1" }),
    encoding: "utf8", timeout: 15000,
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  assert.ok(fs.existsSync(output), child.stderr || child.stdout);
});
