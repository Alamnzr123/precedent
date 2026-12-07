// orchestrator/src/contracts.mjs — Context Contracts: which agent may touch which datapack, and how.
//
// IMPORTANT: this is defense in depth + the data for the "Context Gate" UI.
// The REAL boundary is Meko itself. All datapacks share one MCP URL; a tool call names its datapack with
// `datapack_id`, and Meko checks the calling USER's grant on that datapack. `agent_id` is only a label.
// So real isolation = one Meko user (API key) per agent role, granted only the datapacks in CONTRACTS
// (MEKO_API_KEY_<AGENT>). `npm run spike` verifies that Meko refuses what a contract denies.
import { Meko } from "./meko.mjs";
import { mekoUrl, mekoKey, datapackId } from "./config.mjs";

export const DATAPACKS = ["customer-vault", "brand-kit", "campaign-ops"];

/** agent -> { datapack: "read" | "write" } ; absence = no access */
export const CONTRACTS = {
  strategist: { "campaign-ops": "write", "brand-kit": "read" },
  segmenter:  { "customer-vault": "read", "campaign-ops": "write" },
  copywriter: { "brand-kit": "read", "campaign-ops": "write" },
  channel:    { "brand-kit": "read", "campaign-ops": "write" },
  compliance: { "brand-kit": "read", "campaign-ops": "write" },
  analyst:    { "campaign-ops": "write" },
};

// Tools that mutate a datapack. In a "read" grant these are refused for THAT datapack.
// (conversation_create stays allowed: Meko calls need a conversation id even to search.)
const WRITE_TOOLS = new Set(["memory_add", "memory_update", "memory_delete_by_id", "memory_promote", "artifact_put", "conversation_add_message"]);

export class ContextDenied extends Error {
  constructor({ agent, datapack, action, reason }) {
    super(`${agent} → ${datapack} (${action}) denied: ${reason}`);
    this.name = "ContextDenied";
    Object.assign(this, { agent, datapack, action, reason });
  }
}


export class ContextGate {
  /** @param {{ env?: NodeJS.ProcessEnv, onDeny?: (d: object) => Promise<void> | void }} opts */
  constructor({ env = process.env, onDeny = () => {} } = {}) {
    this.env = env;
    this.onDeny = onDeny; // wire this to INSERT INTO context_denials (campaign-ops)
  }

  async #deny(agent, datapack, action, reason) {
    const d = { agent, datapack, action, reason };
    await this.onDeny(d);
    throw new ContextDenied(d);
  }

  /** Check a grant without opening Meko (used before handing an agent a datapack's SQL credentials). */
  async check(agent, datapack, wanted = "read") {
    const grant = CONTRACTS[agent]?.[datapack];
    if (!grant) return this.#deny(agent, datapack, wanted, "no grant in contract");
    if (wanted === "write" && grant !== "write") return this.#deny(agent, datapack, wanted, "read-only grant");
    return grant;
  }

  /** Open a guarded connection for `agent` to `datapack`. Throws ContextDenied (and logs it) if not permitted. */
  async open(agent, datapack, wanted = "read") {
    const grant = CONTRACTS[agent]?.[datapack];
    if (!grant) return this.#deny(agent, datapack, wanted, "no grant in contract");
    if (wanted === "write" && grant !== "write") return this.#deny(agent, datapack, wanted, "read-only grant");

    const id = datapackId(datapack, this.env);
    if (!id) throw new Error(`MEKO_${datapack.toUpperCase().replaceAll("-", "_")}_ID is not set (run npm run spike)`);
    // With MEKO_API_KEY_<AGENT> set, this key only has Meko grants for the contract's datapacks,
    // so Meko refuses anything else even if this gate had a bug.
    const meko = new Meko({
      name: datapack, agentId: agent, datapackId: id,
      url: mekoUrl(this.env), apiKey: mekoKey(agent, this.env),
    });
    await meko.connect();

    const rawCall = meko.call.bind(meko);
    meko.call = async (tool, args) => {
      if (grant === "read" && WRITE_TOOLS.has(tool)) return this.#deny(agent, datapack, tool, "write tool on read-only grant");
      return rawCall(tool, args);
    };
    return meko;
  }
}
