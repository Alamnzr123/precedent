// orchestrator/src/spike.mjs — week-1 spike. READ-ONLY:
//   1. connects to Meko with MEKO_API_KEY,
//   2. lists your datapacks and their ids (so you can fill MEKO_*_ID in .env),
//   3. checks that each configured datapack id exists and is reachable,
//   4. checks each per-agent key (if set) against its contract, so the Context Gate is proven by Meko itself,
//   5. writes the real tool schemas to docs/meko-tools.json.
// Run: npm run spike   (loads .env automatically)
import { writeFileSync, mkdirSync } from "node:fs";
import { DATAPACKS, CONTRACTS } from "./contracts.mjs";
import { Meko } from "./meko.mjs";
import { mekoUrl, mekoKey, datapackId, legacyVars } from "./config.mjs";

const url = mekoUrl();
let failed = 0;
const fail = (msg) => { failed++; console.log(`FAIL  ${msg}`); };

const old = legacyVars();
if (old.length) {
  console.log(`NOTE  Old settings found (${old.join(", ")}). Meko uses one URL and selects the datapack with datapack_id.`);
  console.log("      Move to MEKO_MCP_URL, MEKO_API_KEY and MEKO_<DATAPACK>_ID (see .env.example).\n");
}
if (!process.env.MEKO_API_KEY) {
  console.log("FAIL  MEKO_API_KEY is empty. Is there a .env next to package.json? (npm run spike loads it.)");
  process.exit(1);
}

let meko;
try {
  meko = await new Meko({ name: "account", url, apiKey: process.env.MEKO_API_KEY, agentId: "spike" }).connect();
} catch (err) {
  console.log(`FAIL  connect ${url}: ${err.message}`);
  process.exit(1);
}

const tools = await meko.listTools();
const toolNames = new Set(tools.map((t) => t.name));
console.log(`OK    connected: ${tools.length} tools`);
mkdirSync(new URL("../../docs/", import.meta.url), { recursive: true });
writeFileSync(new URL("../../docs/meko-tools.json", import.meta.url),
  JSON.stringify(tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })), null, 2));
console.log("OK    wrote docs/meko-tools.json");
const sqlish = [...toolNames].filter((n) => /sql|query|postgres|database|table/i.test(n));
if (sqlish.length) console.log(`NOTE  tools that look like SQL/database access: ${sqlish.join(", ")}`);

try {
  const cid = await meko.useConversation("precedent spike (read-only check)");
  console.log(`OK    conversation for the spike: ${cid}`);
} catch (err) {
  fail(`conversation_create: ${err.message} ${JSON.stringify(err.detail ?? "").slice(0, 300)}`);
  await meko.close();
  process.exit(1);
}

let packs = [];
try {
  const list = await meko.call("datapack_list", { limit: 100 });
  packs = Array.isArray(list) ? list : (list?.datapacks ?? list?.results ?? list?.items ?? []);
  console.log("\nYour datapacks:");
  for (const p of packs) console.log(`      ${p.id ?? p.datapack_id}  ${p.name ?? ""}${p.role || p.grant ? `  (${p.role ?? p.grant})` : ""}`);
  if (!packs.length) console.log("      (none returned) raw:", JSON.stringify(list).slice(0, 300));
} catch (err) {
  fail(`datapack_list: ${err.message} ${JSON.stringify(err.detail ?? "").slice(0, 200)}`);
}

console.log("\nConfigured datapacks:");
for (const dp of DATAPACKS) {
  const id = datapackId(dp);
  const env = `MEKO_${dp.toUpperCase().replaceAll("-", "_")}_ID`;
  if (!id) { fail(`${dp}: ${env} is empty. Copy the id from the list above.`); continue; }
  try {
    await meko.call("datapack_describe", { datapack_id: id });
    console.log(`OK    ${dp}: ${id}`);
  } catch (err) {
    fail(`${dp}: datapack_describe(${id}) ${JSON.stringify(err.detail ?? err.message).slice(0, 200)}`);
  }
}
await meko.close();

// Per-agent keys: Meko itself should allow what the contract grants and refuse the rest.
const roleKeys = Object.keys(CONTRACTS).filter((a) => process.env[`MEKO_API_KEY_${a.toUpperCase()}`]);
if (roleKeys.length) console.log("\nPer-agent keys (read-only probe with datapack_describe):");
for (const agent of roleKeys) {
  for (const dp of DATAPACKS) {
    const id = datapackId(dp);
    if (!id) continue;
    const allowed = Boolean(CONTRACTS[agent][dp]);
    let ok;
    try {
      const m = await new Meko({ name: dp, url, apiKey: mekoKey(agent), agentId: agent, datapackId: id }).connect();
      try { await m.useConversation(`precedent probe ${agent}`); await m.call("datapack_describe", { datapack_id: id }); ok = true; } catch { ok = false; }
      await m.close();
    } catch { ok = false; }
    const verdict = ok === allowed ? "OK  " : "FAIL";
    if (ok !== allowed) failed++;
    console.log(`${verdict}  ${agent} -> ${dp}: Meko ${ok ? "allowed" : "refused"}, contract ${allowed ? "allows" : "denies"}`);
  }
}

console.log(`
Still to check by hand:
  [ ] Free-plan quotas (1,000 memory/knowledge searches, 1,000 conversation turns): enough for demo runs?
  [ ] Load brand-kit/*.md into the brand-kit datapack (portal: Add Knowledge, or knowledgebase_upload_document)
  [ ] Do conversation_add_message entries show up in context_search?
  [ ] SQL: the published reference lists no SQL tool (your account shows ${tools.length} tools; see docs/meko-tools.json). Confirm whether the portal gives database credentials per datapack;
      if not, run db/*.sql on your own Postgres/YugabyteDB and store each evidence query + result as an artifact.
`);
process.exit(failed ? 1 : 0);
