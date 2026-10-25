import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const extension = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test("registered child guards survive shell resolution failure and managed Bash preserves configured path and prefix", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-child-shell-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const shell = path.join(root, "configured-shell");
  fs.writeFileSync(shell, '#!/bin/bash\nexport CUSTOM_SHELL_USED=yes\nexec /bin/bash "$@"\n', { mode: 0o700 });
  const output = path.join(root, "result.json");
  const driver = path.join(root, "driver.ts");
  fs.writeFileSync(driver, `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import childGuard from ${JSON.stringify(path.join(extension, "child-guard.ts"))};
import { initializeControl, readControl, requestInterrupt } from ${JSON.stringify(path.join(extension, "control.mjs"))};
export default async function() {
  try {
    const root = ${JSON.stringify(root)};
    initializeControl(root, 'job');
    process.env.PI_MULTI_AGENT_ROLE = 'implementer';
    process.env.PI_MULTI_AGENT_MODE = 'project';
    process.env.PI_MULTI_AGENT_WRITABLE_ROOT = root;
    process.env.PI_MULTI_AGENT_CONTROL_DIR = root;
    function register(settings) {
      const hooks = new Map(), tools = new Map();
      childGuard({ getSettings: () => settings, on(name, hook) { hooks.set(name, hook); }, registerTool(tool) { tools.set(tool.name, tool); } });
      return { hooks, tool: tools.get('bash') };
    }
    const bad = register({ shellPath: root + '/missing-shell' });
    assert(bad.hooks.has('tool_call'));
    assert(bad.hooks.has('input'));
    const ctx = { cwd: root };
    assert.equal((await bad.hooks.get('tool_call')({ toolName: 'write', input: { path: '/outside-project' } }, ctx)).block, true);
    await assert.rejects(bad.tool.execute('bad', { command: 'touch forbidden' }), /Custom shell path not found/);
    assert.equal(readControl(root).executions.length, 0);
    assert.equal(fs.existsSync(root + '/forbidden'), false);
    const good = register({ shellPath: ${JSON.stringify(shell)}, shellCommandPrefix: 'export PREFIX_USED=prefix' });
    const result = await good.tool.execute('ok', { command: 'printf "%s:%s" "$CUSTOM_SHELL_USED" "$PREFIX_USED"' });
    assert.equal(result.structuredContent.output, 'yes:prefix');
    assert.equal(result.structuredContent.exit_code, 0);
    assert.equal(readControl(root).executions.length, 1);
    await requestInterrupt(root);
    assert.equal((await bad.hooks.get('tool_call')({ toolName: 'bash', input: { command: 'pwd' } }, ctx)).block, true);
    assert.equal(bad.hooks.get('input')().action, 'handled');
    fs.writeFileSync(${JSON.stringify(output)}, JSON.stringify({ ok: true }));
  } catch(error) { fs.writeFileSync(${JSON.stringify(output)}, JSON.stringify({ error: String(error.stack || error) })); }
}
`);
  const result = spawnSync("pi", ["--no-extensions", "--extension", driver, "--list-models"], {
    env: { ...process.env, PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_OFFLINE: "1" }, encoding: "utf8", timeout: 20000,
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert(fs.existsSync(output), result.stderr + result.stdout);
  assert.deepEqual(JSON.parse(fs.readFileSync(output, "utf8")), { ok: true });
});
