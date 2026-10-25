import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const EXTENSION_ROOT = path.dirname(
  path.dirname(fileURLToPath(import.meta.url)),
);
const AGENT_ROOT = path.dirname(path.dirname(EXTENSION_ROOT));
const AGENTS_PATH = path.join(AGENT_ROOT, "agents");
const SKILLS_PATH = path.join(AGENT_ROOT, "skills");
const AGENTS_MODULE_PATH = path.join(EXTENSION_ROOT, "agents.ts");

const CHEZMOI_IGNORE_FILENAME = ".chezmoiignore";
const SOURCE_ROOT_ENV_KEYS = ["PI_MULTI_AGENT_SOURCE_ROOT", "CHEZMOI_SOURCE_DIR"];
const MAX_SOURCE_ROOT_ANCESTORS = 8;
const ROUTING_MODULE_PATH = path.join(EXTENSION_ROOT, "routing.mjs");

// Prohibited regression examples, not routing policy: generic workflow
// resources must never hardcode the identifiers of one machine's providers.
const ENVIRONMENT_SPECIFIC_MODEL_IDENTIFIERS = [
  "deepseek/",
  "nowcoding/",
  "gpt-5.6-terra",
];

function isSourceRoot(dir) {
  return Boolean(dir) && fs.existsSync(path.join(dir, CHEZMOI_IGNORE_FILENAME));
}

function homeCandidates() {
  const homes = [];
  try {
    homes.push(os.userInfo().homedir);
  } catch {
    // Passwd entry may be unavailable (for example in minimal containers).
  }
  homes.push(os.homedir());
  return homes;
}

function sourceRootCandidates() {
  const candidates = [];
  for (const key of SOURCE_ROOT_ENV_KEYS) {
    const value = process.env[key];
    if (value) candidates.push(value);
  }
  let ancestor = EXTENSION_ROOT;
  for (let depth = 0; depth <= MAX_SOURCE_ROOT_ANCESTORS; depth += 1) {
    candidates.push(ancestor);
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  const resolved = spawnSync("chezmoi", ["source-path"], {
    encoding: "utf8",
    timeout: 10000,
  });
  if (resolved.status === 0) candidates.push(resolved.stdout.trim());
  const dataHome = process.env.XDG_DATA_HOME;
  for (const home of homeCandidates()) {
    if (dataHome) candidates.push(path.join(dataHome, "chezmoi"));
    candidates.push(path.join(home, ".local", "share", "chezmoi"));
  }
  return [...new Set(candidates)];
}

// The same test runs from the chezmoi source tree and from its applied target
// under ~/.pi/agent, so the source root is discovered instead of derived from
// the test location.
function resolveSourceRoot(candidates = sourceRootCandidates()) {
  const root = candidates.find(isSourceRoot);
  assert.ok(
    root,
    `no chezmoi source root containing ${CHEZMOI_IGNORE_FILENAME} among: ${candidates.join(", ")}`,
  );
  return root;
}

function frontmatterLine(filePath, key) {
  const content = fs.readFileSync(filePath, "utf8");
  const match = /^---\n([\s\S]*?)\n---/u.exec(content);
  assert.ok(match, `${filePath} has frontmatter`);
  return match[1].split("\n").find((line) => line.startsWith(`${key}:`));
}

test("RQ-002 source plans at the root and extension are excluded by chezmoi", async (t) => {
  const ignorePath = path.join(resolveSourceRoot(), CHEZMOI_IGNORE_FILENAME);
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-ma-plan-ignore-"));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  const destination = path.join(root, "destination");
  const excluded = [
    "plans/plan.md",
    "plans/nested/evidence.md",
    "dot_pi/agent/extensions/multi-agent/plans/plan.md",
    "dot_pi/agent/extensions/multi-agent/plans/nested/evidence.md",
  ];
  const managed = [
    "runtime.mjs",
    "dot_pi/agent/extensions/multi-agent/parent-guard.mjs",
    "dot_pi/agent/extensions/multi-agent/test/resources.test.mjs",
    "dot_pi/agent/extensions/other/plans/managed.md",
  ];
  for (const relative of [...excluded, ...managed]) {
    const filePath = path.join(source, relative);
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    await fs.promises.writeFile(filePath, "fixture\n");
  }
  await fs.promises.copyFile(ignorePath, path.join(source, CHEZMOI_IGNORE_FILENAME));
  await fs.promises.mkdir(destination);
  const config = path.join(root, "chezmoi.json");
  await fs.promises.writeFile(config, "{}\n");
  const result = spawnSync("chezmoi", [
    "--config", config, "--source", source, "--destination", destination,
    "--cache", path.join(root, "cache"), "--persistent-state", path.join(root, "state.boltdb"),
    "--refresh-externals=never", "managed", "--include=files", "--path-style=relative",
  ], { encoding: "utf8", timeout: 10000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const paths = result.stdout.trim().split(/\r?\n/u);
  const targetPath = (relative) => relative.replace(/^dot_pi\//u, ".pi/");
  assert.deepEqual(paths, managed.map(targetPath).sort(), "root and extension plans are excluded while adjacent runtime fixtures remain managed");
});

test("source skills and all four source-managed agents are discoverable", async (t) => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-ma-resources-"));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const temporaryAgentDir = path.join(root, "agent");
  await fs.promises.mkdir(temporaryAgentDir);
  await fs.promises.symlink(
    AGENTS_PATH,
    path.join(temporaryAgentDir, "agents"),
    "dir",
  );
  const driver = path.join(root, "resource-driver.ts");
  const output = path.join(root, "resources.json");
  await fs.promises.writeFile(
    driver,
    `
import * as fs from "node:fs";
import { loadSkillsFromDir } from "@earendil-works/pi-coding-agent";
import { discoverAgents } from ${JSON.stringify(AGENTS_MODULE_PATH)};
const loaded = loadSkillsFromDir({
  dir: ${JSON.stringify(SKILLS_PATH)},
  source: "chezmoi-source",
});
fs.writeFileSync(${JSON.stringify(output)}, JSON.stringify({
  skills: loaded.skills.map((skill) => skill.name).sort(),
  diagnostics: loaded.diagnostics,
  agents: discoverAgents().map((agent) => ({
    name: agent.name,
    description: agent.description,
    hasModel: Boolean(agent.model),
  })).sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0),
}));
`,
  );
  const result = spawnSync(
    "pi",
    ["--no-extensions", "--extension", driver, "--list-models"],
    {
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: temporaryAgentDir,
        PI_OFFLINE: "1",
      },
      encoding: "utf8",
      timeout: 30000,
    },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const discovered = JSON.parse(await fs.promises.readFile(output, "utf8"));

  assert.ok(discovered.skills.includes("bounded-code-review"));
  assert.ok(discovered.skills.includes("delegated-delivery"));
  assert.deepEqual(
    discovered.agents.map((agent) => agent.name),
    ["feasibility", "implementer", "reviewer", "scout"],
  );
  assert.ok(discovered.agents.every((agent) => agent.description));
  assert.ok(discovered.agents.every((agent) => agent.hasModel === false));

  for (const skill of ["bounded-code-review", "delegated-delivery"]) {
    const line = frontmatterLine(path.join(SKILLS_PATH, skill, "SKILL.md"), "description");
    assert.match(line, /^description: ".*"$/);
  }
  for (const agent of ["scout", "feasibility", "reviewer", "implementer"]) {
    const content = fs.readFileSync(path.join(AGENTS_PATH, `${agent}.md`), "utf8");
    assert.doesNotMatch(content, /^model:/mu);
    assert.match(content, /`subagent_followup`/);
    assert.match(content, /`subagent_followup_bound`/);
    assert.match(content, /`subagent_resume`/);
    assert.match(content, /`subagent_resume_bound`/);
    if (agent === "feasibility") {
      assert.match(content, /Fresh startup requires an explicit model; interrupted resume freezes the verified source model/);
      assert.match(content, /Completed feasibility follow-up is unsupported/);
    } else {
      assert.match(content, /Fresh startup requires an explicit model; follow-up and resume freeze the verified source model/);
      assert.match(content, /completed follow-up/i);
    }
  }
  const testingDescription = frontmatterLine(
    path.join(SKILLS_PATH, "testing-and-comments", "SKILL.md"),
    "description",
  );
  assert.doesNotMatch(testingDescription, /code review/i);
  assert.match(
    fs.readFileSync(path.join(SKILLS_PATH, "testing-and-comments", "SKILL.md"), "utf8"),
    /bounded-code-review/,
  );
});

test("workflow guidance assigns value-based delegation and parent acceptance", () => {
  const agents = flatten(
    fs.readFileSync(path.join(AGENT_ROOT, "AGENTS.md"), "utf8"),
  );
  assert.match(agents, /## Delegation/u);
  assert.ok(agents.includes("parallelism, context isolation, or independent review"));
  assert.ok(agents.includes("Do not duplicate broad exploration already delegated"));
  assert.ok(agents.includes("complexity or file count alone"));
  assert.ok(agents.includes("approved scope and implementation brief"));
  assert.ok(agents.includes("parent independently executes key final acceptance checks"));
  assert.ok(agents.includes("including uncommitted changes"));
  assert.ok(agents.includes("audit-only request is not implementation authorization"));

  const skillPath = path.join(SKILLS_PATH, "delegated-delivery", "SKILL.md");
  const description = frontmatterLine(skillPath, "description");
  assert.match(description, /pre-plan investigation/);
  assert.doesNotMatch(description, /after an approved plan/);
  const body = flatten(fs.readFileSync(skillPath, "utf8"));
  assert.doesNotMatch(body, /Use this skill only when/u);
  assert.ok(
    body.includes("Scout and reviewer roles may start before plan approval"),
  );
  assert.ok(body.includes("approved scope and implementation brief"));
  assert.ok(body.includes("parent independently executes key final acceptance checks"));
  assert.ok(body.includes("Child logs are evidence, not parent execution"));
  assert.ok(body.includes("Unrun required checks remain explicit gaps"));
});

function flatten(text) {
  return text.replace(/\s+/gu, " ");
}

const MANAGED_AGENT_NAMES = ["scout", "feasibility", "reviewer", "implementer"];
const INACTIVE_EXTENSION_DIRECTORIES = new Set(["delivery", "test"]);

function collectNonTestSources(dir, files = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!INACTIVE_EXTENSION_DIRECTORIES.has(entry.name)) {
        collectNonTestSources(path.join(dir, entry.name), files);
      }
    } else if (/\.(?:mjs|ts)$/u.test(entry.name)) {
      files.push(path.join(dir, entry.name));
    }
  }
  return files;
}

function genericWorkflowResourcePaths({
  agentRoot = AGENT_ROOT,
  skillsPath = SKILLS_PATH,
  agentsPath = AGENTS_PATH,
  extensionRoot = EXTENSION_ROOT,
} = {}) {
  return [
    path.join(agentRoot, "AGENTS.md"),
    path.join(skillsPath, "delegated-delivery", "SKILL.md"),
    ...MANAGED_AGENT_NAMES.map((agent) =>
      path.join(agentsPath, `${agent}.md`),
    ),
    ...collectNonTestSources(extensionRoot),
  ];
}

function assertProviderAgnosticResources(files) {
  for (const filePath of files) {
    const content = fs.readFileSync(filePath, "utf8");
    assert.doesNotMatch(
      content,
      /^\s*(?:model|provider)\s*:\s*["'][^"']+["']/mu,
      `${filePath} must not contain a static model route`,
    );
    for (const identifier of ENVIRONMENT_SPECIFIC_MODEL_IDENTIFIERS) {
      assert.ok(
        !content.includes(identifier),
        `${filePath} must not contain environment-specific identifier ${identifier}`,
      );
    }
  }
}

async function createResourceFixture(t) {
  const root = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "pi-ma-resource-contract-"),
  );
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));

  const agentRoot = path.join(root, "agent");
  const skillsPath = path.join(agentRoot, "skills");
  const agentsPath = path.join(agentRoot, "agents");
  const extensionRoot = path.join(agentRoot, "extensions", "multi-agent");
  const activeSource = path.join(extensionRoot, "routing.mjs");
  const archivedSource = path.join(
    extensionRoot,
    "delivery",
    "historical",
    "routing.mjs",
  );
  const resources = new Map([
    [path.join(root, CHEZMOI_IGNORE_FILENAME), "/plans/\n"],
    [path.join(agentRoot, "AGENTS.md"), "# Generic agent resources\n"],
    [
      path.join(skillsPath, "delegated-delivery", "SKILL.md"),
      '---\ndescription: "Generic workflow delivery"\n---\n',
    ],
    ...MANAGED_AGENT_NAMES.map((agent) => [
      path.join(agentsPath, `${agent}.md`),
      `---\nname: ${agent}\n---\n`,
    ]),
    [activeSource, 'export const route = "generic";\n'],
    [archivedSource, 'export const historical = "nowcoding/gpt-5.6-terra";\n'],
  ]);
  for (const [filePath, content] of resources) {
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    await fs.promises.writeFile(filePath, content);
  }

  return { root, agentRoot, skillsPath, agentsPath, extensionRoot, activeSource, archivedSource };
}

test("generic workflow resources keep model routing provider-agnostic", () => {
  const files = genericWorkflowResourcePaths();
  assert.ok(files.includes(ROUTING_MODULE_PATH));
  assertProviderAgnosticResources(files);
});

test("resource contract needs no historical plans and rejects active code violations", async (t) => {
  const fixture = await createResourceFixture(t);
  assert.equal(resolveSourceRoot([fixture.root]), fixture.root);
  assert.equal(fs.existsSync(path.join(fixture.root, "plans")), false);

  const files = genericWorkflowResourcePaths(fixture);
  assert.ok(files.includes(fixture.activeSource));
  assert.ok(!files.includes(fixture.archivedSource));
  assertProviderAgnosticResources(files);

  await fs.promises.writeFile(
    fixture.activeSource,
    'export const route = "nowcoding/gpt-5.6-terra";\n',
  );
  assert.throws(
    () => assertProviderAgnosticResources(genericWorkflowResourcePaths(fixture)),
    /routing\.mjs must not contain environment-specific identifier/,
  );
});
