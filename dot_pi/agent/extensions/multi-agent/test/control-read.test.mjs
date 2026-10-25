import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { initializeControl, readControl, assertAdmission, withControl } from "../control.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-control-read-"));
  initializeControl(root, "job");
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, file: path.join(root, "control.json") };
}

test("control reads retry an atomic replacement and observe its closed admission", t => {
  const f = fixture(t);
  const replacement = { ...readControl(f.root), admission: "closed" };
  const read = fs.readSync;
  const stat = fs.fstatSync;
  let replacedFd;
  let forcedChange = false;
  t.mock.method(fs, "readSync", (...args) => {
    const count = read(...args);
    if (count && replacedFd === undefined) {
      replacedFd = args[0];
      fs.writeFileSync(f.file + ".next", JSON.stringify(replacement));
      fs.renameSync(f.file + ".next", f.file);
    }
    return count;
  });
  t.mock.method(fs, "fstatSync", (...args) => {
    const value = stat(...args);
    if (args[0] === replacedFd && !forcedChange) {
      // Force the unlink metadata transition independently of filesystem clock resolution.
      value.ctimeNs += 1n;
      forcedChange = true;
    }
    return value;
  });
  syncBuiltinESMExports();
  assert.equal(readControl(f.root).admission, "closed");
  assert.equal(forcedChange, true);
  assert.throws(() => assertAdmission(f.root), /stop gate is closed/);
});

test("control read retries are bounded when evidence keeps changing", t => {
  const f = fixture(t);
  let reads = 0;
  t.mock.method(fs, "readSync", () => {
    reads++;
    throw Object.assign(new Error("controlled replacement"), { code: "ERR_JSON_CHANGED" });
  });
  syncBuiltinESMExports();
  assert.throws(() => readControl(f.root), { code: "ERR_JSON_CHANGED" });
  assert.equal(reads, 3);
});

test("control evidence disappearing during retry never becomes legacy open admission", t => {
  const f = fixture(t);
  t.mock.method(fs, "readSync", () => {
    fs.unlinkSync(f.file);
    throw Object.assign(new Error("controlled replacement"), { code: "ERR_JSON_CHANGED" });
  });
  syncBuiltinESMExports();
  assert.throws(() => assertAdmission(f.root), { code: "ERR_CONTROL_UNAVAILABLE" });
});

test("damaged control JSON is not retried and missing legacy control remains compatible", t => {
  const f = fixture(t);
  fs.writeFileSync(f.file, "invalid-control-canary");
  const open = fs.openSync;
  let attempts = 0;
  t.mock.method(fs, "openSync", (...args) => {
    if (args[0] === f.file) attempts++;
    return open(...args);
  });
  syncBuiltinESMExports();
  assert.throws(() => readControl(f.root), error => error instanceof SyntaxError && !error.message.includes("canary"));
  assert.equal(attempts, 1, "damaged data is rejected without a retry");
  fs.unlinkSync(f.file);
  assert.equal(readControl(f.root), undefined);
});

test("a disappearing control lease probe is retried before fresh atomic acquisition", async t => {
  const f = fixture(t);
  const open = fs.openSync;
  let injected = false;
  t.mock.method(fs, "openSync", (...args) => {
    if (args[0] === path.join(f.root, "control.lock") && !injected) {
      injected = true;
      throw Object.assign(new Error("controlled lease replacement"), { code: "ERR_JSON_CHANGED" });
    }
    return open(...args);
  });
  syncBuiltinESMExports();
  await withControl(f.root, control => { control.admission = "closed"; });
  assert.equal(injected, true);
  assert.equal(readControl(f.root).admission, "closed");
});
