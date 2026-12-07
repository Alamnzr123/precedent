// orchestrator/src/review_core.mjs — the one place that applies a human review decision (used by the CLI and the UI).
// Promote = Meko memory_promote with the OWNER key (one-way). Reject = memory text overwritten with a REJECTED note.
import { Meko } from "./meko.mjs";
import { mekoUrl, datapackId } from "./config.mjs";

export async function openReviewer() {
  const reviewer = await new Meko({ name: "campaign-ops", url: mekoUrl(), apiKey: process.env.MEKO_API_KEY, agentId: "human-reviewer", datapackId: datapackId("campaign-ops") }).connect();
  await reviewer.useConversation("learning review", `precedent-review-${new Date().toISOString().slice(0, 10)}`);
  return reviewer;
}

/** action: "promote" | "reject". `humanConfirmed` must be true for promote (the caller asked the human). */
export async function applyDecision({ ops, reviewer, p, action, note = "", humanConfirmed = false }) {
  const memIds = (p.meko_memory_id ?? "").split(",").filter(Boolean);
  if (action === "promote") {
    if (!memIds.length) throw new Error("no Meko memory id stored for this precedent");
    await reviewer.memoryPromote({ conversationId: reviewer.conversationId, memoryIds: memIds, humanConfirmed, writerAgentId: "analyst" });
    await ops.query("UPDATE precedents SET status = 'promoted', updated_at = now() WHERE id = $1", [p.id]);
  } else if (action === "reject") {
    const today = new Date().toISOString().slice(0, 10);
    for (const id of memIds) {
      await reviewer.call("memory_update", { memory_id: id, agent_id: "analyst",
        text: `REJECTED by human review on ${today}: ${p.id} (${p.segment}, ${p.lever} = ${p.value}) must not be used as a precedent.${note ? ` Reason: ${note}` : ""}` });
    }
    await ops.query("UPDATE precedents SET status = 'rejected', updated_at = now() WHERE id = $1", [p.id]);
  } else {
    throw new Error(`unknown action ${action}`);
  }
  await ops.query(`INSERT INTO decisions (id, cycle, agent, kind, segment, choice, rationale, cited_precedents)
    VALUES ($1,$2,'human','review',$3,$4,$5,$6)
    ON CONFLICT (id) DO UPDATE SET choice = EXCLUDED.choice, rationale = EXCLUDED.rationale, created_at = now()`,
    [`D-review-${p.id}`, p.created_cycle, p.segment, JSON.stringify({ decision: action }), note || `${action} by human reviewer`, p.id]);
}

/** Read-back: are these precedents in the datapack's promoted memories? Returns Map id -> boolean. */
export async function verifyPromoted(reviewer, ids) {
  const got = await reviewer.call("memory_get_all", { agent_id: "analyst", promoted: true, page_size: 100 });
  const text = JSON.stringify(got);
  return new Map(ids.map((id) => [id, text.includes(id)]));
}

export async function traceReview(reviewer, done, source) {
  await reviewer.conversationAddMessage({
    conversationId: reviewer.conversationId,
    input: `Learning review of precedent candidates (${source})`,
    output: done.map((d) => `${d.p.id}: ${d.action}`).join(", ") || "no changes",
    reasoning: "A human decided each candidate. Promotion is one-way and was explicitly confirmed.",
    plan: ["Show each candidate with its evidence query", "Record the human decision", "Promote or mark rejected in Meko"],
    metadata: { promoted: done.filter((d) => d.action === "promote").map((d) => d.p.id), rejected: done.filter((d) => d.action === "reject").map((d) => d.p.id), source },
  });
}
