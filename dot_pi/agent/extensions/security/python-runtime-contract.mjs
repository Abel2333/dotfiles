const REQUIRED_PYTHON_RUNTIME_EXPORTS = Object.freeze([
  ["DEFAULT_PROJECT_ID", "string"],
  ["describeProject", "function"],
  ["PROJECT_ROOT", "string"],
  ["pythonProjectHome", "function"],
]);

/**
 * Verify that the Python runtime exposes every value used by the security gate.
 *
 * @param {unknown} runtime Imported Python runtime module namespace.
 * @returns {object} The same runtime namespace after validating its public contract.
 * @throws {Error} When a gate/runtime pair is mixed across incompatible revisions.
 */
export function requirePythonRuntimeContract(runtime) {
  const missing = REQUIRED_PYTHON_RUNTIME_EXPORTS.filter(([name, type]) => {
    const value = runtime && typeof runtime === "object" ? runtime[name] : undefined;
    return typeof value !== type || (type === "string" && value.length === 0);
  }).map(([name, type]) => `${name}:${type}`);
  if (missing.length > 0) {
    const expected = REQUIRED_PYTHON_RUNTIME_EXPORTS.map(
      ([name, type]) => `${name}:${type}`,
    ).join(", ");
    throw new Error(
      `Python gate/runtime compatibility check failed: expected ${expected}; missing ${missing.join(", ")}. Deliver security/gate.ts and python-repl/runtime.mjs as a matched source pair.`,
    );
  }
  return runtime;
}
