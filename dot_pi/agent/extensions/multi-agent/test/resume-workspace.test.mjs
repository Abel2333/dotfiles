import test from "node:test";
import { resumeDriver } from "./resume-fixture.mjs";

for (const mode of ["scratch", "worktree"]) test(`resume ${mode} rollback never deletes borrowed partial work and missing storage is never recreated`, async t => {
  await resumeDriver(t, `
    const source = await fixture("source", "feasibility", ${JSON.stringify(mode)}); retain("subagent_start", source);
    const artifact = path.join(source.job.workspace.path, "partial.txt"); fs.writeFileSync(artifact, "partial work");
    const registryPath = path.join(agent, "multi-agent", "workspaces.json");
    const registry = fs.readFileSync(registryPath), original = bytes(source);
    realStart = true;
    launchHook = async options => {
      const prepared = path.join(agent, "subagent-sessions", options.id, "runtime", "source-session.jsonl");
      assert.equal(fs.readFileSync(prepared, "utf8"), fs.readFileSync(source.job.sessionPath, "utf8"));
      fs.writeFileSync(artifact, "changed at dispatch");
    };
    await assert.rejects(() => call("subagent_resume"), /changed/);
    const failed = await getJobResult(savedOptions.id);
    assert.equal(failed.job.state, "failed"); assert.equal(failed.finalOutput || "", ""); assert.deepEqual(failed.live.usage, zero);
    assert.equal(fs.existsSync(path.join(failed.job.jobDir, "supervisor.log")), false);
    assert.equal(fs.existsSync(path.join(failed.job.jobDir, "process.json")), false);
    assert.equal(fs.readFileSync(artifact, "utf8"), "changed at dispatch");
    assert.deepEqual(fs.readFileSync(registryPath), registry); assert.deepEqual(bytes(source), original);
    for (const lease of failed.job.leases) assert.equal(fs.existsSync(lease.path), false);
    const storage = source.job.workspace.path, moved = storage + "-moved";
    fs.renameSync(storage, moved);
    try {
      await assert.rejects(() => call("subagent_resume"));
      assert.equal(fs.existsSync(storage), false);
      assert.equal(fs.readFileSync(path.join(moved, "partial.txt"), "utf8"), "changed at dispatch");
    } finally { fs.renameSync(moved, storage); }
    const records = JSON.parse(registry);
    save(registryPath, [{ ...records[0], jobId: "other-creator" }]);
    await assert.rejects(() => call("subagent_resume"), /registry mismatch/);
    fs.writeFileSync(registryPath, registry);
    launchHook = undefined;
  `);
});

test("borrowed workspace lifecycle blocks cleanup and missing-workspace pruning while in use", async t => {
  await resumeDriver(t, `
    const source = await fixture("source", "feasibility", "scratch");
    const borrowed = await borrowResumeWorkspace(source.job, "current-user");
    const artifact = path.join(borrowed.writableRoot, "partial.txt"); fs.writeFileSync(artifact, "keep");
    const registryPath = path.join(agent, "multi-agent", "workspaces.json"), original = fs.readFileSync(registryPath);
    await assert.rejects(() => cleanupWorkspace(source.job.workspace.id), /held/);
    const moved = borrowed.writableRoot + "-moved";
    fs.renameSync(borrowed.writableRoot, moved);
    try {
      assert.equal(await pruneMissingWorkspaces(), 0);
      assert.deepEqual(fs.readFileSync(registryPath), original);
    } finally { fs.renameSync(moved, borrowed.writableRoot); await releasePreparedWorkspaceLease(borrowed); }
    assert.equal(fs.readFileSync(artifact, "utf8"), "keep");
    await cleanupWorkspace(source.job.workspace.id);
    assert.equal(fs.existsSync(source.job.workspace.path), false);
  `);
});

test("current-state checks detect Git index, HEAD, changed-file and scratch artifacts without reading content or following links", async t => {
  await resumeDriver(t, `
    const source = await fixture("source", "implementer", "project");
    const tracked = path.join(repo, "subdir", "tracked.txt");
    fs.writeFileSync(tracked, "partial");
    const initial = observeResumeWorkspace(source.job).fingerprint;
    fs.writeFileSync(tracked, "another");
    assert.notEqual(observeResumeWorkspace(source.job).fingerprint, initial);
    const unstaged = observeResumeWorkspace(source.job).fingerprint;
    git(["add", "subdir/tracked.txt"]);
    assert.notEqual(observeResumeWorkspace(source.job).fingerprint, unstaged);
    const staged = observeResumeWorkspace(source.job).fingerprint;
    git(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "changed"]);
    assert.notEqual(observeResumeWorkspace(source.job).fingerprint, staged);
    const sameHead = observeResumeWorkspace(source.job).fingerprint;
    git(["checkout", "--quiet", "-b", "same-head"]);
    assert.notEqual(observeResumeWorkspace(source.job).fingerprint, sameHead);
    const outside = path.join(root, "outside"); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, "secret"), "unobserved");
    fs.symlinkSync(outside, path.join(repo, "untracked-link"));
    const linkState = observeResumeWorkspace(source.job).fingerprint;
    fs.writeFileSync(path.join(outside, "secret"), "changed without touching link");
    assert.equal(observeResumeWorkspace(source.job).fingerprint, linkState);
    const scratch = await fixture("scratch", "feasibility", "scratch");
    fs.symlinkSync(outside, path.join(scratch.job.workspace.path, "link"));
    const before = observeResumeWorkspace(scratch.job).fingerprint;
    fs.writeFileSync(path.join(outside, "secret"), "changed again");
    assert.equal(observeResumeWorkspace(scratch.job).fingerprint, before);
    fs.writeFileSync(path.join(scratch.job.workspace.path, "partial"), "work");
    assert.notEqual(observeResumeWorkspace(scratch.job).fingerprint, before);
  `);
});

test("resume rejects redirected, non-UTF8, oversized and mismatched workspaces honestly", async t => {
  await resumeDriver(t, `
    const source = await fixture("source", "feasibility", "scratch"); retain("subagent_start", source);
    const storage = source.job.workspace.path;
    const badPath = Buffer.concat([Buffer.from(storage + "/"), Buffer.from([255])]);
    fs.writeFileSync(badPath, "unsupported name");
    await assert.rejects(() => call("subagent_resume")); fs.unlinkSync(badPath);
    for (let i = 0; i < 4097; i++) fs.writeFileSync(path.join(storage, "file-" + i), "");
    await assert.rejects(() => call("subagent_resume"), /bounds/);
    for (let i = 0; i < 4097; i++) fs.unlinkSync(path.join(storage, "file-" + i));
    const moved = storage + "-moved"; fs.renameSync(storage, moved); fs.symlinkSync(moved, storage);
    try { await assert.rejects(() => call("subagent_resume"), /Redirected/); }
    finally { fs.unlinkSync(storage); fs.renameSync(moved, storage); }
    const worktree = await fixture("worktree", "feasibility", "worktree"); retain("subagent_start", worktree);
    const backlink = path.join(git(["rev-parse", "--absolute-git-dir"], worktree.job.cwd), "gitdir");
    const backlinkBytes = fs.readFileSync(backlink);
    fs.writeFileSync(backlink, path.join(root, "wrong", ".git") + "\\n");
    await assert.rejects(() => call("subagent_resume", { ...input, jobId: worktree.job.id }), /backlink/);
    fs.writeFileSync(backlink, backlinkBytes);
    worktree.job.workspace.gitCommonDir = path.join(root, "wrong"); saveJob(worktree);
    const registryPath = path.join(agent, "multi-agent", "workspaces.json");
    save(registryPath, JSON.parse(fs.readFileSync(registryPath, "utf8")).map(r => r.id === worktree.job.workspace.id ? worktree.job.workspace : r));
    await assert.rejects(() => call("subagent_resume", { ...input, jobId: worktree.job.id }), /common-directory/);
    assert.equal(launches, 0);
  `);
});
