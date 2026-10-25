import assert from "node:assert/strict";
import test from "node:test";
import { guardExecutionSession } from "../execution-guardian.mjs";

test("guardian bounds membership scans, retains uncertain anchors, and exits only after the last member", t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let scans = 0, exits = 0, alive = true, uncertain = false, ready = false;
  const signals = [];
  const guardian = guardExecutionSession({ pid: 100, session: 100 }, {
    canExit: () => ready,
    onQuiescent: () => exits++,
    members() { scans++; if (uncertain) throw new Error("unreadable proc"); return alive ? [{ pid: 101, group: 101, session: 100 }] : []; },
    signalMembers(_record, signal) { signals.push(signal); },
  });
  guardian.watch(); guardian.watch();
  t.mock.timers.tick(1000);
  assert.equal(scans, 0, "active shell needs no scans");
  ready = true;
  t.mock.timers.tick(1000);
  assert.equal(scans, 4);
  assert.equal(exits, 0);
  guardian.stop("SIGTERM");
  guardian.stop("SIGKILL");
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(exits, 0);
  uncertain = true;
  alive = false;
  t.mock.timers.tick(250);
  assert.equal(exits, 0, "unreadable evidence retains the anchor");
  uncertain = false;
  t.mock.timers.tick(250);
  assert.equal(exits, 1);
  const endedScans = scans;
  t.mock.timers.tick(10000);
  assert.equal(scans, endedScans);
  assert.equal(exits, 1);
});
