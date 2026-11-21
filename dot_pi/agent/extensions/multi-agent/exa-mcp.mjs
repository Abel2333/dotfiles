import * as fs from "node:fs";
import * as path from "node:path";

const NAMESPACE = "mcp__exa";
const TOOLS = ["web_search_exa", "web_search_advanced_exa", "web_fetch_exa"];
const URL = `https://mcp.exa.ai/mcp?tools=${TOOLS.join(",")}`;
const PROJECT_OVERRIDE_FIELDS = new Set(["enabled", "exposure", "toolExposure"]);

/** List the exact search and fetch identifiers accepted from Pi's Exa server. */
export const EXA_MCP_TOOL_NAMES = Object.freeze(TOOLS.map(name => `${NAMESPACE}__${name}`));

/**
 * Check whether a delegated role has Exa access.
 * @param {string} role The role recorded for the job.
 * @returns {boolean} Whether the launch and child guard may admit Exa tools.
 */
export function roleCanUseExaMcp(role) {
  return role === "feasibility" || role === "implementer";
}

function isJsonObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readExaEntry(file) {
  let source;
  try {
    source = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
  const config = JSON.parse(source.replace(/^\uFEFF/, ""));
  if (!isJsonObject(config) || (config.mcpServers !== undefined && !isJsonObject(config.mcpServers))) {
    throw new Error("Invalid MCP configuration");
  }
  return config.mcpServers?.exa;
}

/**
 * Bind Exa admission to the connection configuration observed at session start.
 * @param {import("@earendil-works/pi-coding-agent").ExtensionAPI} pi Source of live tool and server registrations.
 * @param {string} agentDir Pi's user configuration directory.
 * @param {import("@earendil-works/pi-coding-agent").ExtensionContext} ctx Session start context.
 * @returns {(name: string, current: import("@earendil-works/pi-coding-agent").ExtensionContext) => boolean} Check the named tool's provenance and current configuration. Unavailable or changed data denies admission.
 */
export function captureExaMcpAdmission(pi, agentDir, ctx) {
  const cwd = ctx.cwd;
  const projectTrusted = ctx.isProjectTrusted?.();
  const signature = () => {
    try {
      const user = readExaEntry(path.join(agentDir, "mcp.json"));
      if (!isJsonObject(user) || user.url !== URL || user.enabled === false ||
          Object.hasOwn(user, "command") || user.headers?.["x-api-key"] !== "${EXA_API_KEY}") {
        return undefined;
      }
      const project = projectTrusted ? readExaEntry(path.join(cwd, ".pi", "mcp.json")) : undefined;
      // These project overrides preserve the user-level connection.
      if (project !== undefined && (!isJsonObject(project) || project.enabled === false ||
          Object.keys(project).some(key => !PROJECT_OVERRIDE_FIELDS.has(key)))) return undefined;
      return JSON.stringify([user, project]);
    } catch {
      return undefined;
    }
  };
  const startup = typeof projectTrusted === "boolean" ? signature() : undefined;
  return (name, current) => {
    try {
      if (startup === undefined || current.cwd !== cwd || current.isProjectTrusted?.() !== projectTrusted ||
          !EXA_MCP_TOOL_NAMES.includes(name)) return false;
      const tool = pi.getAllTools().find(candidate => candidate.name === name);
      // The built-in MCP extension also registers tools for extension-provided servers.
      if (tool?.sourceInfo?.path !== "builtin:mcp" || tool.sourceInfo.source !== "builtin" ||
          tool.namespace?.name !== NAMESPACE || tool.exposure !== "direct" ||
          pi.getMcpServers().some(server => server.name === "exa")) return false;
      return signature() === startup;
    } catch {
      return false;
    }
  };
}
