import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

test("installed Pi loads the real extension, schemas and confirmed maintenance using an isolated store", (t) => {
  const root = mkdtempSync(join(tmpdir(), "memory-pi-load-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const output = join(root, "result.json");
  const source = fileURLToPath(new URL("../index.ts", import.meta.url));
  const driver = join(root, "driver.ts");
  writeFileSync(
    driver,
    `import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createMemoryExtension } from ${JSON.stringify(source)};
export default async function(pi) {
  const tools = new Map(), commands = new Map(), shutdown = [];
  createMemoryExtension({ ...pi,
    registerTool(tool) { tools.set(tool.name,tool); pi.registerTool(tool); },
    registerCommand(name, command) { commands.set(name, command); pi.registerCommand(name, command); },
    on(name, callback) { if(name==='session_shutdown') shutdown.push(callback); pi.on(name,callback); },
    sendUserMessage() {}
  }, { memoryDir: ${JSON.stringify(join(root, "memory"))}, home: '/fixture', env: {}, now: () => 1767312000000 });
  let confirmations=0;
  const ctx = { cwd:'/fixture/project', hasUI:true, mode:'rpc', isIdle:()=>true,
    sessionManager:{ getSessionId:()=> 'fixture', getSessionFile:()=>undefined },
    ui:{ notify(){}, async confirm(_title, text){ confirmations++; assert.ok(text.includes('preceding memory_reconcile preview')); return true; } } };
  const call=(name,input)=>tools.get(name).execute('fixture',input,undefined,undefined,ctx);
  try {
    const saved=await call('memory_save',{scope:'user',kind:'preference',subject:'colour',content:'User chooses blue.'});
    await commands.get('memory-maintain').handler('all',ctx);
    const inventory=(await call('memory_inventory',{})).details;
    const item=inventory.items[0];
    const prepared=await call('memory_reconcile',{maintenanceId:inventory.maintenanceId,operations:[{action:'update',target:{id:item.id,version:item.version},reason:'User changed the colour.',patch:{content:'User chooses green.'}}]});
    assert.equal(prepared.details.status,'preview'); assert.ok(prepared.content[0].text.includes('green'));
    const result=await call('memory_reconcile',{maintenanceId:inventory.maintenanceId,action:'apply',previewId:prepared.details.previewId});
    assert.equal(result.details.status,'applied');assert.equal(confirmations,1);
    assert.equal(saved.details.id,item.id);
    writeFileSync(${JSON.stringify(output)},JSON.stringify({ok:true,tools:[...tools.keys()],confirmed:confirmations}));
  } finally {for(const callback of shutdown) await callback();}
}
`,
  );
  const env = {
    ...process.env,
    PI_CODING_AGENT_DIR: agentDir,
    PI_OFFLINE: "1",
  };
  for (const key of Object.keys(env))
    if (key.startsWith("PI_MULTI_AGENT_") || key.startsWith("PI_SECURITY_"))
      delete env[key];
  const run = spawnSync(
    "pi",
    ["--no-extensions", "--extension", driver, "--list-models"],
    {
      cwd: root,
      env,
      encoding: "utf8",
      timeout: 45000,
      maxBuffer: 1024 * 1024,
    },
  );
  assert.equal(run.status, 0, run.stderr);
  const receipt = JSON.parse(readFileSync(output, "utf8"));
  assert.equal(receipt.ok, true);
  assert.equal(receipt.confirmed, 1);
  assert.deepEqual(receipt.tools.sort(), [
    "memory_inventory",
    "memory_reconcile",
    "memory_save",
    "memory_search",
  ]);
});
