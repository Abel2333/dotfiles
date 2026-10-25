import test from "node:test";
import { resumeDriver } from "./resume-fixture.mjs";

const paired = `
  source.entries = source.entries.slice(0, 4);
  entry(source, "message", { id: "tool-call", message: assistant("toolUse", [{ type: "toolCall", id: "old-call", name: "counter", arguments: {} }]) });
  entry(source, "message", { id: "tool-result", message: { role: "toolResult", toolCallId: "old-call", toolName: "counter", isError: true, content: [{ type: "text", text: "Tool cancelled before completion" }], timestamp: 2 } });
  entry(source, "message", { id: "partial", message: assistant("aborted") });
`;

test("resume accepts finalized aborted/error messages, canceled tool results and user-only sources with exact RPC identity", async t => {
  await resumeDriver(t, `
    const source = await fixture("source"); retain("subagent_start", source);
    ${paired}
    const original = bytes(source);
    await call("subagent_resume"); assert.deepEqual(bytes(source), original);
    source.entries.at(-1).message.stopReason = "error"; saveHistory(source);
    await call("subagent_resume");
    source.entries = source.entries.slice(0, 4); saveHistory(source);
    await call("subagent_resume");
    source.job.rpcIdentity.thinking = "high"; saveJob(source);
    await assert.rejects(() => call("subagent_resume"), /launch|identity|thinking/);
    assert.equal(launches, 3);
  `);
});

test("strict resume rejects damaged JSONL/tree and pending assistants before Pi can tolerate them", async t => {
  await resumeDriver(t, `
    const source = await fixture("source"); retain("subagent_start", source);
    const original = fs.readFileSync(source.job.sessionPath);
    const raw = original.toString("utf8");
    const invalid = [raw.replace('"version":3', '"version":2,"version":3'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), original]), raw.trimEnd(), raw + "{bad json}\\n", raw + "\\n", raw.replace('"version":3', '"version":2'),
      raw.replace('"stopReason":"aborted"', '"stopReason":"pending"'), raw.replace('"stopReason":"aborted"', '"stopReason":"deferred"'),
      raw.replace('"parentId":"question"', '"parentId":"missing"'), raw.replace('"id":"partial"', '"id":"question"'),
      raw.replace('"type":"model_change"', '"type":"unsupported"'), raw.replace('"content":[', '"content":null,"discard":['),
      Buffer.concat([original.subarray(0, 20), Buffer.from([255]), original.subarray(20)])];
    for (const value of invalid) {
      fs.writeFileSync(source.job.sessionPath, value); const before = bytes(source);
      await assert.rejects(() => call("subagent_resume")); assert.deepEqual(bytes(source), before);
    }
    fs.writeFileSync(source.job.sessionPath, original);
    const linked = path.join(root, "redirected.jsonl"); fs.renameSync(source.job.sessionPath, linked); fs.symlinkSync(linked, source.job.sessionPath);
    await assert.rejects(() => call("subagent_resume"), /Redirected/);
    fs.unlinkSync(source.job.sessionPath); fs.renameSync(linked, source.job.sessionPath);
    fs.unlinkSync(source.job.sessionPath);
    assert.equal(spawnSync("mkfifo", [source.job.sessionPath]).status, 0);
    await assert.rejects(() => call("subagent_resume"), /bounded resume file/);
    fs.unlinkSync(source.job.sessionPath); fs.writeFileSync(source.job.sessionPath, original);
    assert.equal(launches, 0);
  `);
});

test("resume validates effective tool pairing through active ancestry, compaction and context edits", async t => {
  await resumeDriver(t, `
    const source = await fixture("source"); retain("subagent_start", source);
    ${paired}
    const complete = JSON.parse(JSON.stringify(source.entries));
    const reject = async modify => {
      source.entries = JSON.parse(JSON.stringify(complete)); modify(); saveHistory(source);
      const before = bytes(source); await assert.rejects(() => call("subagent_resume")); assert.deepEqual(bytes(source), before);
    };
    await reject(() => { source.entries.at(-1).parentId = "tool-call"; });
    await reject(() => { source.entries.find(e => e.id === "tool-result").message.toolName = "wrong"; });
    await reject(() => { entry(source, "message", { message: source.entries.find(e => e.id === "tool-result").message }); });
    await reject(() => { entry(source, "context_edit", { targetId: "tool-result", replacement: null }); });
    await reject(() => { entry(source, "context_edit", { targetId: "tool-call", replacement: { content: "Call removed" } }); });
    await reject(() => { entry(source, "compaction", { summary: "Earlier context", firstKeptEntryId: "tool-result", tokensBefore: 10 }); });
    await reject(() => { entry(source, "message", { id: "other-branch", parentId: "question", message: { role: "user", content: "other", timestamp: 3 } }); entry(source, "compaction", { firstKeptEntryId: "tool-call", summary: "Invalid off-branch reference", tokensBefore: 10 }); });
    await reject(() => { entry(source, "message", { id: "other-branch", parentId: "question", message: { role: "user", content: "other", timestamp: 3 } }); entry(source, "context_edit", { targetId: "tool-result", replacement: null }); });
    await reject(() => { source.entries.find(e => e.id === "tool-call").message.stopReason = "aborted"; });
    source.entries = JSON.parse(JSON.stringify(complete));
    entry(source, "context_edit", { targetId: "tool-call", replacement: null });
    entry(source, "context_edit", { targetId: "tool-result", replacement: null });
    await call("subagent_resume");
    source.entries = JSON.parse(JSON.stringify(complete));
    entry(source, "compaction", { summary: "Earlier context", firstKeptEntryId: "tool-call", tokensBefore: 10 });
    await call("subagent_resume");
    source.entries = JSON.parse(JSON.stringify(complete));
    entry(source, "message", { parentId: "question", message: assistant() });
    // Abandoned tool history is structurally valid; only active ancestry supplies effective context.
    await call("subagent_resume");
    assert.equal(launches, 3);
  `);
});

test("provider conversion preserves real canceled results and demonstrates missing-result synthesis rejected by resume", async t => {
  await resumeDriver(t, `
    const source = await fixture("source"); retain("subagent_start", source);
    ${paired}
    const model = { provider: "fixture", id: "exact", api: "openai-completions", input: ["text"] };
    const context = () => convertToLlm(SessionManager.inMemory(source.job.cwd, undefined, source.entries).buildSessionContext().messages);
    validateResumeHistory(source.job);
    const converted = transformMessages(context(), model);
    assert.equal(converted.filter(m => m.role === "toolResult").length, 1);
    assert.equal(converted.find(m => m.role === "toolResult").content[0].text, "Tool cancelled before completion");
    assert.equal(JSON.stringify(converted).includes("OLD PARTIAL ANSWER"), false);
    source.entries = source.entries.filter(e => e.id !== "tool-result"); source.entries.at(-1).parentId = "tool-call"; saveHistory(source);
    assert(JSON.stringify(transformMessages(context(), model)).includes("No result provided"));
    await assert.rejects(() => call("subagent_resume"), /Unanswered/);
    assert.equal(launches, 0);
  `);
});
