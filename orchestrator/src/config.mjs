// orchestrator/src/config.mjs — reads Meko settings from the environment (loaded from .env by `node --env-file`).
// Meko facts this relies on (docs.mekodata.ai/reference/mcp-server):
//   - one endpoint for everyone: https://mcp.mekodata.ai/mcp
//   - auth: user API key as "Authorization: Bearer mko_tkn_..."
//   - the datapack is selected by the `datapack_id` argument of each tool call
export const DEFAULT_MCP_URL = "https://mcp.mekodata.ai/mcp";

const envName = (s) => s.toUpperCase().replaceAll("-", "_");

export function mekoUrl(env = process.env) {
  return env.MEKO_MCP_URL || DEFAULT_MCP_URL;
}

/** Key for an agent role: MEKO_API_KEY_<AGENT> if set, otherwise the shared MEKO_API_KEY. */
export function mekoKey(agent, env = process.env) {
  return (agent && env[`MEKO_API_KEY_${envName(agent)}`]) || env.MEKO_API_KEY || "";
}

export function datapackId(datapack, env = process.env) {
  return env[`MEKO_${envName(datapack)}_ID`] || "";
}

/** Settings from the first version of this repo (one URL + token per datapack). Meko does not work that way. */
export function legacyVars(env = process.env) {
  return Object.keys(env).filter((k) => /^MEKO_[A-Z_]+_(URL|TOKEN)$/.test(k) && k !== "MEKO_MCP_URL");
}
