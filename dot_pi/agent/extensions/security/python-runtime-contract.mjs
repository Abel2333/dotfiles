import { isAbsolute } from "node:path";

/**
 * Check the project metadata exported by the catalog or re-exported by the runtime.
 * @param {object} catalog Project-related exports used by older and newer gate versions.
 * @returns {object} The same exports after validation.
 * @throws {Error} If trusted project metadata is unavailable.
 */
export function requirePythonRuntimeContract(catalog) {
  if (typeof catalog?.DEFAULT_PROJECT_ID !== "string" || !catalog.DEFAULT_PROJECT_ID ||
      typeof catalog.PROJECT_ROOT !== "string" || !isAbsolute(catalog.PROJECT_ROOT) ||
      typeof catalog.describeProject !== "function" ||
      typeof catalog.pythonProjectHome !== "function") {
    throw new Error("Incompatible Python project catalog");
  }
  return catalog;
}
