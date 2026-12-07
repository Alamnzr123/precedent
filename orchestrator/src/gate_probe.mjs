// orchestrator/src/gate_probe.mjs — proves the Context Gate at the MEKO level, not only in our code.
//
//   npm run gate:probe
//
// For every agent that has its own Meko key (MEKO_API_KEY_<AGENT> in .env), it BYPASSES our ContextGate and asks
// Meko directly, per datapack, for two things:
//   write: conversation_create in that datapack      (harmless: session_id dedups re-runs)
//   read:  datapack_describe on that datapack
// That gives the access level Meko really grants this user (none / read / write), compared with CONTRACTS.
//   contract none  -> Meko must refuse both           (Customer Vault not shared)
//   contract read  -> Meko must allow read, refuse write (Viewer share)
//   contract write -> Meko must allow both            (Contributor share)
// Every refusal that matches the contract is logged to context_denials as "refused by Meko itself".
import { Meko } from "./meko.mjs";
import { mekoUrl, datapackId } from "./config.mjs";
import { CONTRACTS, DATAPACKS } from "./contracts.mjs";
import { pgConnect } from "./pg.mjs";

const PROBE_ACTION = "(bypassing our gate)";
const agents = Object.keys(CONTRACTS).filter((a) => process.env[`MEKO_API_KEY_${a.toUpperCase()}`]);
if (!agents.length) {
  console.log("No per-agent keys yet. Add e.g. MEKO_API_KEY_COPYWRITER=mko_tkn_... to .env (key of a second Meko user).");
  process.exit(1);
}
const short = (err) => {
  const d = err?.detail;
  const t = typeof d === "string" ? d : d?.error ? `${d.error}: ${d.detail ?? ""}` : JSON.stringify(d ?? err?.message);
  return t.slice(0, 110);
};

const ops = await pgConnect("campaign-ops");
// Fresh evidence each run: replace the rows of earlier probes instead of piling them up.
await ops.query("DELETE FROM context_denials WHERE action LIKE $1", [`%${PROBE_ACTION}`]);
const deny = (agent, dp, action, reason) => ops.query(
  "INSERT INTO context_denials (agent, datapack, action, reason) VALUES ($1,$2,$3,$4)",
  [agent, dp, `${action} ${PROBE_ACTION}`, `refused by Meko itself: ${reason}`]);

let failed = 0;
for (const agent of agents) {
  const key = process.env[`MEKO_API_KEY_${agent.toUpperCase()}`];
  if (key === process.env.MEKO_API_KEY) { console.log(`SKIP  ${agent}: its key is the same as MEKO_API_KEY (the owner key opens everything)`); continue; }
  for (const dp of DATAPACKS) {
    const id = datapackId(dp);
    if (!id) continue;
    const expected = CONTRACTS[agent][dp] ?? "none";
    let canWrite = false, canRead = false, writeWhy = "", readWhy = "";
    const m = await new Meko({ name: dp, url: mekoUrl(), apiKey: key, agentId: agent, datapackId: id }).connect();
    try {
      let cid;
      try {
        const r = await m.call("conversation_create", { agent_id: agent, title: `gate probe ${agent}`, session_id: `precedent-gate-probe-${agent}-${dp}` });
        cid = r?.conversation_id ?? r?.id;
        canWrite = true;
      } catch (err) { writeWhy = short(err); }
      try {
        // No write access: open the conversation in the user's own default datapack, then read this one.
        if (!cid) {
          const r = await m.call("conversation_create", { agent_id: agent, title: `gate probe ${agent}`, session_id: `precedent-gate-probe-${agent}-home`, datapack_id: null });
          cid = r?.conversation_id ?? r?.id;
        }
        await m.call("datapack_describe", { datapack_id: id, conversation_id: cid });
        canRead = true;
      } catch (err) { readWhy = short(err); }
    } finally {
      await m.close();
    }
    const actual = canWrite && canRead ? "write" : canRead ? "read" : canWrite ? "write-only?" : "none";
    const ok = actual === expected;
    if (!ok) failed++;
    const why = !canRead ? readWhy : !canWrite ? writeWhy : "";
    console.log(`${ok ? "OK  " : "FAIL"}  ${agent} -> ${dp}: Meko grants ${actual}, contract ${expected}${why ? `  (${why})` : ""}`);
    if (ok && expected === "none") await deny(agent, dp, "datapack_describe", readWhy || "no grant for this user");
    if (ok && expected === "read") await deny(agent, dp, "conversation_create (write)", writeWhy || "viewer, read-only");
  }
}
await ops.end();
if (failed) {
  console.log(`\n${failed} mismatch(es). In the Meko portal (owner account), datapack > Members:`);
  console.log("  Customer Vault: second user NOT a member | Brand Kit: Viewer | Campaign Ops: Contributor. Then run again.");
} else {
  console.log("\nMeko itself enforces every contract: no access, read-only and read-write. Refusals are on the Context Gate screen.");
}
process.exit(failed ? 1 : 0);
