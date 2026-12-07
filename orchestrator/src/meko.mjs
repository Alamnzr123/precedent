// orchestrator/src/meko.mjs — thin MCP client for Meko, bound to one datapack.
//
// Verified against docs.mekodata.ai (Dec 2026): endpoint, Bearer auth, User-Agent, tool names and arguments.
// Still to confirm on a live account with `npm run spike`: the exact response shapes (e.g. memory_add ids).
//
// Design rules (from Meko's own guidance):
//   1. Persistence is CONTROL FLOW: our code writes to Meko, the model never "decides" to.
//   2. A failed search is not an empty search: errors throw, only an explicit empty result means "nothing found".
//   3. A success-shaped write is not proof: read back before reporting it saved.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { DEFAULT_MCP_URL } from "./config.mjs";

// Meko's install guide asks clients to keep this User-Agent next to the Bearer header.
const USER_AGENT = "meko-mcp-installer/1.0";
// Tools that work across datapacks; every other call gets this client's datapack_id.
const ACCOUNT_TOOLS = new Set(["datapack_list", "datapack_search", "datapack_create"]);

export class MekoError extends Error {
  constructor(message, { tool, detail } = {}) {
    super(message);
    this.name = "MekoError";
    this.tool = tool;
    this.detail = detail;
  }
}

export class Meko {
  /** @param {{name: string, url?: string, apiKey: string, agentId: string, datapackId?: string}} opts */
  constructor({ name, url = DEFAULT_MCP_URL, apiKey, agentId, datapackId }) {
    if (!apiKey) throw new MekoError(`No Meko API key for "${agentId}". Set MEKO_API_KEY in .env (Settings > API Keys).`);
    if (!apiKey.startsWith("mko_tkn_")) throw new MekoError(`The Meko API key for "${agentId}" should start with mko_tkn_.`);
    this.name = name;
    this.agentId = agentId;
    this.datapackId = datapackId || undefined;
    this.conversationId = undefined; // set by useConversation(); added to calls that do not pass one
    this.readOnly = false; // true when Meko said this user is a Viewer here (conversation lives in the own default datapack)
    this.client = new Client({ name: `precedent-${agentId}`, version: "0.2.0" });
    this.transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${apiKey}`, "User-Agent": USER_AGENT } },
    });
  }

  async connect() {
    try {
      await this.client.connect(this.transport);
    } catch (err) {
      throw new MekoError(explainConnectError(err), { detail: String(err?.message ?? err) });
    }
    return this;
  }
  async close() {
    await this.client.close();
  }
  async listTools() {
    const { tools } = await this.client.listTools();
    return tools;
  }

  /**
   * Meko refuses most tools without a conversation_id (error "conversation_id_required"), even datapack_list.
   * This creates one conversation for this client and adds its id to every later call that has none.
   */
  async useConversation(title = `precedent ${this.agentId}`, sessionId) {
    if (this.conversationId) return this.conversationId;
    // session_id is Meko's dedup key: the same session reuses the same conversation (safe re-runs).
    let res;
    try {
      res = await this.call("conversation_create", { agent_id: this.agentId, title, session_id: sessionId });
    } catch (err) {
      // session_id is a dedup key; if the conversation it points to was deleted, Meko answers not_found.
      // Start a fresh conversation under a new session id instead of failing the whole run.
      if (err?.detail?.error === "not_found" && sessionId) {
        res = await this.call("conversation_create", { agent_id: this.agentId, title, session_id: `${sessionId}-${Date.now().toString(36)}` });
        const id = res?.conversation_id ?? res?.id ?? res?.conversation?.id ?? res?.conversation?.conversation_id;
        if (!id) throw new MekoError("conversation_create returned no id", { tool: "conversation_create", detail: res });
        this.conversationId = id;
        return id;
      }
      // A Viewer (read-only) on this datapack may not create conversations in it (error "read_only_access").
      // Reads still work: open the conversation in the user's own default datapack (datapack_id omitted) and
      // keep sending this datapack's id on every read. Meko keeps refusing writes here, which is the point.
      if (err?.detail?.error !== "read_only_access") throw err;
      res = await this.call("conversation_create", { agent_id: this.agentId, title, session_id: sessionId, datapack_id: null });
      this.readOnly = true;
    }
    const id = res?.conversation_id ?? res?.id ?? res?.conversation?.id ?? res?.conversation?.conversation_id;
    if (!id) throw new MekoError("conversation_create returned no id", { tool: "conversation_create", detail: res });
    this.conversationId = id;
    return id;
  }

  /** Call a tool; add datapack_id and conversation_id; parse JSON if possible; throw on any error-shaped response. */
  async call(tool, args = {}) {
    const a = { ...args };
    if (this.datapackId && !ACCOUNT_TOOLS.has(tool) && a.datapack_id === undefined) a.datapack_id = this.datapackId;
    if (this.conversationId && tool !== "conversation_create" && a.conversation_id === undefined) a.conversation_id = this.conversationId;
    // null = "leave it out on purpose" (e.g. datapack_id: null skips the automatic datapack id)
    for (const k of Object.keys(a)) if (a[k] === undefined || a[k] === null) delete a[k];
    // Meko's schemas type `metadata` and `messages` as JSON *strings* (pydantic rejects objects).
    for (const k of ["metadata", "messages"]) if (a[k] !== undefined && typeof a[k] !== "string") a[k] = JSON.stringify(a[k]);
    const res = await this.client.callTool({ name: tool, arguments: a });
    const text = (res.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    if (res.isError || (data && typeof data === "object" && (data.error || data.detail))) {
      throw new MekoError(`${tool} failed on ${this.name}`, { tool, detail: data });
    }
    return data;
  }

  // ---- recall --------------------------------------------------------------------------------------
  /** source: "auto" (conversations + memory + knowledge base), "conversation", "memory" or "knowledge_base". */
  contextSearch(query, conversationId, limit, source) {
    return this.call("context_search", { query, conversation_id: conversationId, agent_id: this.agentId, limit, force_source: source });
  }
  /** NOTE (Meko schema): memory_search is cross-agent: it searches every agent's memories in the datapack. */
  memorySearch(query, conversationId, limit) {
    return this.call("memory_search", { query, conversation_id: conversationId, agent_id: this.agentId, limit });
  }
  knowledgebaseSearch(query, { conversationId, limit = 10 } = {}) {
    return this.call("knowledgebase_search", { query, conversation_id: conversationId, agent_id: this.agentId, limit });
  }

  // ---- save, always verified ----------------------------------------------------------------------
  /** memory_add + read-back of every returned id. Throws if the read-back fails. */
  async memoryAddVerified(text, conversationId, metadata) {
    const added = await this.call("memory_add", { text, conversation_id: conversationId, agent_id: this.agentId, metadata });
    const ids = (added?.results ?? []).map((r) => r.id).filter(Boolean);
    if (ids.length === 0) throw new MekoError("memory_add returned no ids: treat as NOT saved", { tool: "memory_add", detail: added });
    for (const id of ids) await this.call("memory_get_by_id", { memory_id: id, conversation_id: conversationId, agent_id: this.agentId });
    return ids;
  }

  // ---- conversations, artifacts, promotion (argument names from the Meko MCP reference) ----------
  conversationCreate({ title, sessionId, runId, metadata } = {}) {
    return this.call("conversation_create", { agent_id: this.agentId, title, session_id: sessionId, run_id: runId, metadata });
  }
  conversationAddMessage({ conversationId, input, output, reasoning, plan, metadata }) {
    return this.call("conversation_add_message", {
      conversation_id: conversationId, agent_id: this.agentId, input, output, reasoning, plan, metadata,
    });
  }
  /** content: string or Buffer. Read back with artifact_get(content_hash) and compare the SHA-256. */
  artifactPut({ filename, content, contentType = "text/markdown", conversationId }) {
    const content_base64 = Buffer.from(content).toString("base64");
    return this.call("artifact_put", { filename, content_base64, content_type: contentType, conversation_id: conversationId, agent_id: this.agentId });
  }
  artifactGet({ contentHash, conversationId }) {
    return this.call("artifact_get", { content_hash: contentHash, conversation_id: conversationId, agent_id: this.agentId });
  }
  trackTokenUsage({ conversationId, name, inputTokens, outputTokens, model, messageId }) {
    return this.call("track_token_usage", {
      conversation_id: conversationId, name, input_tokens: inputTokens, output_tokens: outputTokens,
      total_tokens: (inputTokens ?? 0) + (outputTokens ?? 0), model, message_id: messageId,
    });
  }
  /** One-way, no rollback, owner/maintainer only. Callers MUST have explicit human confirmation. */
  /** writerAgentId: the agent that wrote the memories (Meko requires it to match). */
  memoryPromote({ conversationId, memoryIds, humanConfirmed, writerAgentId }) {
    if (humanConfirmed !== true) throw new MekoError("memory_promote needs explicit human confirmation", { tool: "memory_promote" });
    return this.call("memory_promote", { conversation_id: conversationId, memory_ids: memoryIds, agent_id: writerAgentId ?? this.agentId });
  }
}

function explainConnectError(err) {
  const m = String(err?.message ?? err);
  if (/401|unauthori[sz]ed|invalid.*(key|token)/i.test(m)) return `Meko refused the API key (401). Create a new key in Settings > API Keys and put it in MEKO_API_KEY, with no quotes or spaces around it. (${m})`;
  if (/403|forbidden/i.test(m)) return `Meko returned 403. Check the key belongs to the account that owns the datapacks, and that the User-Agent header is sent. (${m})`;
  if (/ENOTFOUND|ECONNREFUSED|fetch failed|ETIMEDOUT/i.test(m)) return `Cannot reach the Meko endpoint. Check MEKO_MCP_URL and your internet/proxy. (${m})`;
  return m;
}
