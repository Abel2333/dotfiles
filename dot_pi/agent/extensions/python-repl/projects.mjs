import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

/** Default registered project ID selected when callers omit `project`. */
export const DEFAULT_PROJECT_ID = "pi-python-repl";

/**
 * Return the policy home in normal and delegated environments.
 * @param {Record<string, string | undefined>} environment May carry the parent policy home.
 * @returns {string} The home for registered uv projects.
 */
export function pythonProjectHome(environment = process.env) {
  const configured = environment?.PI_SECURITY_POLICY_HOME;
  return typeof configured === "string" && configured ? configured : homedir();
}

/** Fixed root for the registered uv projects. Resolve symlinks during lookup. */
export const PROJECT_ROOT = projectRootForHome(pythonProjectHome());

/** Map trusted project IDs to fixed child directories under PROJECT_ROOT. */
export const PROJECT_REGISTRY = Object.freeze({
  [DEFAULT_PROJECT_ID]: DEFAULT_PROJECT_ID,
});

const SAFE_PROJECT_ID = /^[A-Za-z0-9_-]+$/;

function pathInside(root, candidate) {
  const child = relative(root, candidate);
  return child === "" || (!child.startsWith(`..${sep}`) && child !== ".." && !isAbsolute(child));
}

function canonicalPath(candidate) {
  try {
    return realpathSync(candidate);
  } catch {
    return resolve(candidate);
  }
}

/**
 * Inspect the configured interpreter without starting it.
 * @param {string} projectPath Canonical registered project path.
 * @returns {{ python: string, ready: boolean }} Interpreter path and readiness.
 */
export function interpreterState(projectPath) {
  const venv = join(projectPath, ".venv");
  const bin = join(venv, "bin");
  const python = join(bin, "python");
  try {
    const resolvedVenv = realpathSync(venv);
    const resolvedBin = realpathSync(bin);
    if (!pathInside(projectPath, resolvedVenv) || !pathInside(resolvedVenv, resolvedBin)) {
      return { python, ready: false };
    }
    const resolvedPython = realpathSync(python);
    const details = statSync(resolvedPython);
    accessSync(resolvedPython, constants.X_OK);
    return { python, ready: details.isFile() };
  } catch {
    return { python, ready: false };
  }
}

function registryHas(registry, id) {
  if (registry instanceof Map) return registry.has(id);
  return registry !== null && typeof registry === "object" && Object.prototype.hasOwnProperty.call(registry, id);
}

function registryValue(registry, id) {
  return registry instanceof Map ? registry.get(id) : registry[id];
}

function registryIds(registry) {
  return registry instanceof Map ? [...registry.keys()] : Object.keys(registry ?? {});
}

function validateProjectId(projectId) {
  if (typeof projectId !== "string" || !SAFE_PROJECT_ID.test(projectId) || projectId.includes("..")) {
    throw new Error(`Invalid Python project ID ${JSON.stringify(projectId)}; use a registered ID under ~/Tools/pyenvs.`);
  }
}

function validateRegistryEntry(projectId, entry) {
  if (
    typeof entry !== "string" ||
    !entry ||
    isAbsolute(entry) ||
    entry.includes("/") ||
    entry.includes("\\") ||
    entry.includes("..") ||
    !SAFE_PROJECT_ID.test(entry)
  ) {
    throw new Error(`Invalid registry path for Python project ID ${JSON.stringify(projectId)}.`);
  }
}

/**
 * Return the fixed Python project root for a user home directory.
 * @param {string} home User home directory.
 * @returns {string} The permitted uv project root.
 * @throws {Error} If home is empty or invalid.
 */
export function projectRootForHome(home = homedir()) {
  if (typeof home !== "string" || !home) throw new Error("Python project home must be a nonempty path.");
  return resolve(home, "Tools", "pyenvs");
}

/**
 * Resolve one registered Python project without scanning the filesystem.
 * @param {string} projectId Registered environment ID.
 * @param {{ registry?: object|Map, projectsRoot?: string, root?: string, home?: string }} options Registry and root overrides used by deterministic callers.
 * @returns {{ id: string, path: string, python: string, ready: boolean }} Normalized project metadata.
 * @throws {Error} If the ID, registry entry, or root boundary is invalid.
 */
export function describeProject(projectId = DEFAULT_PROJECT_ID, options = {}) {
  validateProjectId(projectId);
  const registry = options.registry ?? PROJECT_REGISTRY;
  if (!registryHas(registry, projectId)) {
    const registered = registryIds(registry).join(", ") || "none";
    throw new Error(`Unknown Python project ID ${JSON.stringify(projectId)}; registered IDs: ${registered}.`);
  }
  const entry = registryValue(registry, projectId);
  validateRegistryEntry(projectId, entry);

  const configuredRoot = options.projectsRoot ?? options.root ?? projectRootForHome(options.home ?? pythonProjectHome());
  if (typeof configuredRoot !== "string" || !configuredRoot) throw new Error("Python project root must be a nonempty path.");
  const root = canonicalPath(resolve(configuredRoot));
  const candidate = resolve(root, entry);
  if (!pathInside(root, candidate)) {
    throw new Error(`Python project ID ${JSON.stringify(projectId)} resolves outside ~/Tools/pyenvs.`);
  }
  const projectPath = canonicalPath(candidate);
  if (!pathInside(root, projectPath)) {
    throw new Error(`Python project ID ${JSON.stringify(projectId)} resolves outside ~/Tools/pyenvs.`);
  }
  return { id: projectId, path: projectPath, ...interpreterState(projectPath) };
}
