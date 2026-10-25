import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { admitMessage, messageEnvelope, readRegularJson } from "../mailbox.mjs";
import { rpcFixture, watchUntil } from "./rpc-fixture.mjs";

const send = (fixture, messageId, message) => admitMessage(fixture.jobDir, { messageId, message }, () => ({ parentSessionId: "parent" }));

async function completed(fixture) {
  await watchUntil(fixture.jobDir, () => ["completed", "failed", "aborted"].includes(fixture.job().state));
  assert.equal(await fixture.closed, 0, fixture.logs());
}

test("installed Pi: active gated tool separates accepted/ACK from delivery/processing, ordered corrections enter next provider context", { timeout: 30000 }, async t => {
  const f = await rpcFixture(t, { holdResponse: true, ui: true });
  await f.wait("tool-entered");
  const ui = await f.wait("ui-result");
  assert.deepEqual(ui, { mode: "rpc", hasUI: true, values: [false, null, null, null] });
  const first = await send(f, "one", "/danger \u{1f600}\u2028 correction");
  assert.equal(first.progress, "accepted");
  const queued = await f.receipt("one", item => item.ack === "queued");
  assert.equal(queued.progress, "accepted");
  assert.equal(queued.deliveredAt, undefined);
  assert.equal(queued.processedAt, undefined);
  const duplicate = await send(f, "one", "/danger \u{1f600}\u2028 correction");
  assert.equal(duplicate.acceptedAt, first.acceptedAt);
  await assert.rejects(send(f, "one", "different"), /different body/);
  await send(f, "two", "/danger \u{1f600}\u2028 correction");
  await f.receipt("two", item => item.ack === "queued");
  const messages = f.ledger().messages;
  assert.deepEqual(messages.map(item => item.ordinal), [1, 2]);
  assert.notEqual(messages[0].marker, messages[1].marker);
  const envelopes = messages.map(messageEnvelope);
  assert.notEqual(envelopes[0], envelopes[1]);
  const supplements = context => context.messages.filter(item => item.role === "user")
    .map(item => typeof item.content === "string" ? item.content : item.content.filter(part => part.type === "text").map(part => part.text).join(""))
    .filter(text => text.startsWith("Delegated scout supplemental"));
  f.mark("tool-release");
  const context = await f.wait("context-2");
  assert.deepEqual(supplements(context), [envelopes[0]]);
  const delivered = await f.receipt("one", item => item.progress === "delivered");
  assert.equal(delivered.processedAt, undefined);
  assert.equal(f.ledger().messages[1].progress, "accepted");
  f.mark("response-release");
  await completed(f);
  assert.equal(f.job().state, "completed", JSON.stringify(f.job()));
  assert.deepEqual(f.ledger().messages.map(item => item.progress), ["processed", "processed"]);
  const nextContext = await f.wait("context-3");
  assert.deepEqual(supplements(nextContext), envelopes);
  const entries = fs.readFileSync(f.job().sessionPath, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(supplements({ messages: entries.filter(entry => entry.type === "message").map(entry => entry.message) }), envelopes);
  assert.equal(fs.existsSync(path.join(f.root, "slash-executed")), false);
  const live = readRegularJson(path.join(f.jobDir, "live.json"));
  assert.equal(live.usage.turns, 3);
  assert.equal(live.usage.input, 21);
  assert.match(live.latestCompletedOutput, /answer 3/);
  await assert.rejects(send(f, "late", "after close"), /closed/);
  assert.equal((await send(f, "one", "/danger \u{1f600}\u2028 correction")).progress, "processed");
});

test("installed Pi: delayed preflight outlives agent_settled and starts another run in the same job before EOF", { timeout: 30000 }, async t => {
  const f = await rpcFixture(t);
  await f.wait("tool-entered");
  await send(f, "delayed", "DELAY correction");
  await f.wait("input-entered");
  f.mark("tool-release");
  await f.wait("context-2");
  await watchUntil(f.jobDir, () => fs.readFileSync(path.join(f.jobDir, "activity.jsonl"), "utf8").includes('"agent_settled"'));
  assert.equal(f.ledger().messages[0].progress, "accepted");
  assert.equal(f.ledger().messages[0].ack, undefined);
  assert.equal(f.job().state, "running");
  f.mark("input-release");
  await completed(f);
  const context = await f.wait("context-3");
  assert(JSON.stringify(context).includes("DELAY correction"));
  assert.equal(f.ledger().messages[0].ack, "started");
  assert.equal(f.ledger().messages[0].progress, "processed");
});

for (const [body, options, expectedProgress, expectedOutcome] of [
  ["HANDLE correction", {}, "accepted", "failed"],
  ["TRANSFORM correction", {}, "accepted", "unknown"],
  ["TAMPER retaining envelope marker", {}, "accepted", "unknown"],
  ["provider failure", { failure: "error" }, "delivered", "failed"],
  ["provider abort", { failure: "aborted" }, "delivered", "failed"],
]) {
  test(`installed Pi: ${body} never claims processed`, { timeout: 30000 }, async t => {
    const f = await rpcFixture(t, options);
    await f.wait("tool-entered");
    await send(f, "correction", body);
    await f.receipt("correction", item => Boolean(item.ack));
    f.mark("tool-release");
    await completed(f);
    const item = f.ledger().messages[0];
    assert.equal(item.progress, expectedProgress);
    assert.equal(item.outcome, expectedOutcome);
    assert.equal(item.processedAt, undefined);
    if (body.includes("TRANSFORM")) {
      const context = await f.wait("context-2");
      assert(JSON.stringify(context).includes("changed by handler"));
      assert.equal(JSON.stringify(context).includes(body), false);
    }
  });
}

test("installed Pi: wire deltas preserve live output without counting cumulative usage twice", { timeout: 30000 }, async t => {
  const f = await rpcFixture(t, { noTool: true, holdAfterDelta: true });
  await f.wait("delta-sent");
  const live = await watchUntil(f.jobDir, () => {
    const snapshot = readRegularJson(path.join(f.jobDir, "live.json"));
    return snapshot.partialAssistantOutput?.includes("answer 1") && snapshot;
  });
  assert.equal(live.usage.turns, 0);
  assert.equal(live.partialAssistantOutput, "answer 1 \u{1f600}");
  f.mark("delta-release");
  await completed(f);
  const final = readRegularJson(path.join(f.jobDir, "live.json"));
  assert.equal(final.usage.turns, 1);
  assert.equal(final.usage.input, 7);
  assert.equal(final.partialAssistantOutput, undefined);
});

test("installed Pi: unmessaged RPC scout closes admission and exits normally at EOF", { timeout: 30000 }, async t => {
  const f = await rpcFixture(t, { noTool: true });
  await completed(f);
  assert.equal(f.job().state, "completed", JSON.stringify(f.job()));
  assert.equal(f.ledger().admission, "closed");
  assert.deepEqual(f.ledger().messages, []);
  assert.equal(f.job().rpcIdentity.sessionId, "rpc-scout");
});
