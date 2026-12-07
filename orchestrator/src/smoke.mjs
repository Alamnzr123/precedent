// orchestrator/src/smoke.mjs — write test against campaign-ops (and one read on brand-kit).
// Answers the open spike questions with real responses:
//   - does conversation_add_message show up in context_search (decision traces searchable)?
//   - what does memory_add return, and does read-back work?
//   - does artifact_put / artifact_get round-trip with the same SHA-256?
//   - is the brand kit loaded (knowledgebase_search)?
// The first version sent metadata as an object; Meko wants a JSON string (fixed in meko.mjs).
// Uses about 10 tool calls of the free quota. Deletes the test memory it creates; the test
// conversation and artifact stay (titled "precedent smoke test").
// Run: npm run smoke
import { createHash, randomUUID } from "node:crypto";
import { writeFileSync, mkdirSync } from "node:fs";
import { Meko } from "./meko.mjs";
import { mekoUrl, datapackId } from "./config.mjs";

const results = {};
let failed = 0;
const short = (v) => JSON.stringify(v ?? null).slice(0, 400);
async function step(name, fn) {
  try {
    const out = await fn();
    results[name] = { ok: true, out };
    console.log(`OK    ${name}${out?.note ? `: ${out.note}` : ""}`);
    return out;
  } catch (err) {
    failed++;
    results[name] = { ok: false, error: err.message, detail: err.detail ?? null };
    console.log(`FAIL  ${name}: ${err.message} ${short(err.detail)}`);
    return null;
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const opsId = datapackId("campaign-ops");
const kitId = datapackId("brand-kit");
if (!process.env.MEKO_API_KEY || !opsId) {
  console.log("FAIL  set MEKO_API_KEY and MEKO_CAMPAIGN_OPS_ID in .env first (npm run spike)");
  process.exit(1);
}

const marker = `smoke-${randomUUID().slice(0, 8)}`;
const ops = await new Meko({ name: "campaign-ops", url: mekoUrl(), apiKey: process.env.MEKO_API_KEY, agentId: "smoke", datapackId: opsId }).connect();

const cid = await step("conversation_create", async () => {
  const id = await ops.useConversation(`precedent smoke test ${marker}`);
  return { note: id, id };
});
if (!cid) { await ops.close(); process.exit(1); }

await step("conversation_add_message (decision trace)", async () => {
  const raw = await ops.conversationAddMessage({
    conversationId: ops.conversationId,
    input: `Choose a channel for SETTLED customers (${marker})`,
    output: "WhatsApp on first touch, email on repeat contact",
    reasoning: `Precedent P-004: WhatsApp +82% lift, z 2.8; repeat contact x0.48 (${marker})`,
    plan: ["read precedent P-004", "apply fatigue rule", "write channel plan"],
    metadata: { cycle: 2, precedent: "P-004", smoke: marker },
  });
  return { note: short(raw).slice(0, 120), raw };
});

let memIds = [];
await step("memory_add + read-back", async () => {
  memIds = await ops.memoryAddVerified(`SMOKE TEST ${marker}: settled customers prefer WhatsApp on first contact.`, ops.conversationId, { smoke: marker });
  return { note: `ids ${memIds.join(", ")}`, ids: memIds };
});

await step("artifact_put + artifact_get (SHA-256)", async () => {
  const body = `# Channel plan v1 (${marker})\n\nSETTLED: WhatsApp first touch, email on repeat.\n`;
  const expected = createHash("sha256").update(body).digest("hex");
  const put = await ops.artifactPut({ filename: `channel-plan-${marker}.md`, content: body, conversationId: ops.conversationId });
  const hash = put?.content_hash ?? put?.artifact?.content_hash ?? put?.hash;
  if (!hash) throw Object.assign(new Error("artifact_put returned no content_hash"), { detail: put });
  const got = await ops.artifactGet({ contentHash: hash, conversationId: ops.conversationId });
  const b64 = got?.content_base64 ?? got?.artifact?.content_base64;
  const actual = b64 ? createHash("sha256").update(Buffer.from(b64, "base64")).digest("hex") : null;
  if (actual && actual !== expected) throw Object.assign(new Error("content changed on round-trip"), { detail: { expected, actual } });
  return { note: `hash ${hash}${actual ? ", content verified" : ", (artifact_get returned no content_base64: see docs/meko-smoke.json)"}`, put, getKeys: Object.keys(got ?? {}) };
});

await step("context_search finds the trace", async () => {
  for (let i = 0; i < 6; i++) {
    const res = await ops.contextSearch(`channel for SETTLED customers ${marker}`, ops.conversationId, 5, "conversation");
    if (JSON.stringify(res).includes(marker)) return { note: `found after ${i * 5}s`, res };
    await sleep(5000);
  }
  throw new Error(`marker ${marker} not found after 25s (traces may be indexed later, or not searchable)`);
});

for (const id of memIds) {
  await step(`memory_delete_by_id ${id} (cleanup)`, async () => ops.call("memory_delete_by_id", { memory_id: id, agent_id: "smoke" }));
}
await ops.close();

if (kitId) {
  const kit = await new Meko({ name: "brand-kit", url: mekoUrl(), apiKey: process.env.MEKO_API_KEY, agentId: "smoke", datapackId: kitId }).connect();
  await step("knowledgebase_search on brand-kit", async () => {
    await kit.useConversation(`precedent smoke test ${marker}`);
    const res = await kit.knowledgebaseSearch("WhatsApp customers in payment difficulty credit offer", { limit: 3 });
    const empty = !res || (Array.isArray(res) && res.length === 0) || (Array.isArray(res?.results) && res.results.length === 0);
    if (empty) throw Object.assign(new Error("no results: upload brand-kit/*.md to the brand-kit datapack first"), { detail: res });
    return { note: short(res).slice(0, 120), res };
  });
  await kit.close();
}

mkdirSync(new URL("../../docs/", import.meta.url), { recursive: true });
writeFileSync(new URL("../../docs/meko-smoke.json", import.meta.url), JSON.stringify({ marker, results }, null, 2));
console.log(`\nWrote docs/meko-smoke.json (real response shapes). ${failed ? `${failed} step(s) failed.` : "All steps passed."}`);
process.exit(failed ? 1 : 0);
