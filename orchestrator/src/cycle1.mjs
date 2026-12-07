// orchestrator/src/cycle1.mjs — Cycle 1: explore. No precedents exist yet, so every lever is randomized,
// and the Analyst proposes precedent CANDIDATES from what the randomized arms show.
//
//   npm run cycle1             run once (refuses if cycle 1 already exists)
//   npm run cycle1 -- --report show the stored cycle-1 results again (read-only, for demos)
//   npm run cycle1 -- --reset  delete cycle-1 rows in campaign-ops first, then run again
//                              (refused once cycle 2 exists or a cycle-1 precedent is promoted, unless --force)
//
// Who touches what (enforced by ContextGate, see contracts.mjs):
//   Segmenter  customer-vault SQL (read)  -> campaign-ops: pseudonymous audience + de-identified summary
//   Strategist campaign-ops (recall precedents) + brand-kit (read goals) -> plan decision
//   Channel    picks a consented channel per customer (randomized in cycle 1)
//   Analyst    campaign-ops SQL only -> precedent candidates (Meko memory + evidence artifact + SQL row)
// Copywriter and Compliance guard need an LLM; they are wired in the next step.
//
// Meko usage per run: about 25 tool calls (3 conversations, ~5 messages, 1 memory_search, 1 knowledge search,
// 2 artifacts, one memory_add + read-back per candidate).
import { mulberry32, runCycle, randomPlan, SEGMENTS } from "../../sim/world.mjs";
import { ContextGate } from "./contracts.mjs";
import { pgConnect } from "./pg.mjs";

const CYCLE = 1;
const SEED = Number(process.env.SIM_SEED || 1);
const RESET = process.argv.includes("--reset");
const REPORT = process.argv.includes("--report");
const FORCE = process.argv.includes("--force");
const MIN_N = 100;      // ignore tiny arms
const MIN_Z = 2.0;      // candidate threshold (two-sided ~95%); z < 2.5 is flagged low confidence
const fmtPct = (x) => `${(Number(x) * 100).toFixed(1)}%`;
const log = (agent, msg) => console.log(`${agent.padEnd(11)} ${msg}`);

const ops = await pgConnect("campaign-ops");
const gate = new ContextGate({
  onDeny: async (d) => {
    await ops.query("INSERT INTO context_denials (agent, datapack, action, reason) VALUES ($1,$2,$3,$4)", [d.agent, d.datapack, d.action, d.reason]);
    log(d.agent, `DENIED ${d.datapack} (${d.action}): ${d.reason}`);
  },
});

// ---------------------------------------------------------------- idempotency
const already = Number((await ops.query("SELECT count(*) FROM sends WHERE cycle = $1", [CYCLE])).rows[0].count);
if (REPORT) {
  if (!already) { console.log(`Cycle ${CYCLE} has not run yet: npm run cycle1`); process.exit(1); }
  // Read-only replay of the run's output from campaign-ops. Nothing is written, Meko is not called.
  const q = async (sql, p = []) => (await ops.query(sql, p)).rows;
  const segs = await q("SELECT segment, count(*) AS n FROM audience GROUP BY segment ORDER BY segment");
  log("segmenter", `${segs.reduce((a, r) => a + Number(r.n), 0)} pseudonymous ids in campaign-ops (${segs.map((r) => `${r.segment} ${r.n}`).join(", ")}); no names, no phones`);
  log("strategist", "plan: explore 100% (no promoted precedents existed before cycle 1)");
  const [c] = await q("SELECT count(*) AS n, avg(CASE WHEN o.converted THEN 1.0 ELSE 0 END) AS rate FROM sends s JOIN outcomes o ON o.send_id = s.id WHERE s.cycle = $1", [CYCLE]);
  log("channel", `${c.n} simulated sends, conversion ${fmtPct(c.rate)} (simulated outcomes, fictional customers)`);
  const ps = await q("SELECT * FROM precedents WHERE created_cycle = $1 ORDER BY id", [CYCLE]);
  for (const r of ps) {
    const z = Number(r.z);
    log("analyst", `${r.id} ${r.segment.padEnd(11)} ${r.lever.padEnd(7)} ${String(r.value).padEnd(12)} n=${String(r.n).padEnd(5)} ${fmtPct(r.rate).padStart(6)}  lift ${(Number(r.lift) * 100).toFixed(0).padStart(4)}%  z ${z.toFixed(1)}${z < 2.5 ? "  (low confidence)" : ""}   now: ${r.status}`);
  }
  const avoid = await q("SELECT segment, lever, value, n, lift, z FROM v_lever_lift WHERE cycle = $1 AND arm = 'explore' AND n >= $2 AND z <= $3 ORDER BY z", [CYCLE, MIN_N, -MIN_Z]);
  if (avoid.length) {
    console.log(`\nArms that clearly underperformed (kept as evidence, not proposed):`);
    for (const r of avoid) console.log(`            ${r.segment.padEnd(11)} ${r.lever.padEnd(7)} ${String(r.value).padEnd(12)} n=${String(r.n).padEnd(5)} lift ${(Number(r.lift) * 100).toFixed(0)}%  z ${Number(r.z).toFixed(1)}`);
  }
  console.log(`\nCycle ${CYCLE}: ${c.n} sends, conversion ${fmtPct(c.rate)}, ${ps.length} precedent candidates proposed (status shown is today's, after human review).`);
  await ops.end();
  process.exit(0);
}
if (already && !RESET) {
  console.log(`Cycle ${CYCLE} already has ${already} sends.`);
  console.log("  Show the stored results again (read-only): npm run cycle1 -- --report");
  console.log("  Run it again from scratch (deletes cycle-1 rows): npm run cycle1 -- --reset");
  process.exit(0);
}
if (RESET && !FORCE) {
  const c2 = Number((await ops.query("SELECT count(*) FROM sends WHERE cycle > $1", [CYCLE])).rows[0].count);
  const promotedC1 = Number((await ops.query("SELECT count(*) FROM precedents WHERE created_cycle = $1 AND status <> 'candidate'", [CYCLE])).rows[0].count);
  if (c2 || promotedC1) {
    console.log(`Refusing to reset: ${c2} later-cycle sends and ${promotedC1} reviewed cycle-1 precedents depend on cycle 1.`);
    console.log("Promotion in Meko is one-way, so those memories would stay while their evidence disappears.");
    console.log("For the demo, use: npm run cycle1 -- --report    (add --force only if you really want to start over)");
    process.exit(1);
  }
}
if (RESET) {
  await ops.query("BEGIN");
  await ops.query("DELETE FROM outcomes WHERE send_id IN (SELECT id FROM sends WHERE cycle = $1)", [CYCLE]);
  await ops.query("DELETE FROM sends WHERE cycle = $1", [CYCLE]);
  await ops.query("DELETE FROM precedents WHERE created_cycle = $1", [CYCLE]);
  await ops.query("DELETE FROM decisions WHERE cycle = $1", [CYCLE]);
  await ops.query("DELETE FROM audience_channel");
  await ops.query("DELETE FROM audience");
  await ops.query("COMMIT");
  console.log("reset: cycle-1 rows removed from campaign-ops (Meko memories from the old run stay; delete them in the portal if needed)\n");
}

// ---------------------------------------------------------------- Segmenter
await gate.check("segmenter", "customer-vault", "read");
const vault = await pgConnect("customer-vault"); // only the Segmenter ever receives these credentials
const aud = (await vault.query(`
  SELECT s.pseudo_id, s.segment, c.sim_cohort AS cohort, array_agg(cc.channel ORDER BY cc.channel) AS channels
  FROM v_customer_segments s
  JOIN customers c ON c.id = s.id
  JOIN customer_channel_consent cc ON cc.customer_id = c.id
  WHERE s.segment = ANY($1)
  GROUP BY s.pseudo_id, s.segment, c.sim_cohort
  ORDER BY s.pseudo_id`, [SEGMENTS])).rows;
const summary = (await vault.query("SELECT * FROM v_segment_summary ORDER BY segment")).rows;
await vault.end();

await ops.query("BEGIN");
for (let i = 0; i < aud.length; i += 5000) {
  const b = aud.slice(i, i + 5000);
  await ops.query("INSERT INTO audience (pseudo_id, segment, cohort) SELECT * FROM unnest($1::text[], $2::text[], $3::text[]) ON CONFLICT DO NOTHING",
    [b.map((r) => r.pseudo_id), b.map((r) => r.segment), b.map((r) => r.cohort)]);
  const pairs = b.flatMap((r) => r.channels.map((ch) => [r.pseudo_id, ch]));
  await ops.query("INSERT INTO audience_channel (pseudo_id, channel) SELECT * FROM unnest($1::text[], $2::text[]) ON CONFLICT DO NOTHING",
    [pairs.map((p) => p[0]), pairs.map((p) => p[1])]);
}
await ops.query("COMMIT");
log("segmenter", `published ${aud.length} pseudonymous ids and ${summary.length} segment aggregates to campaign-ops (no names, no phones)`);

const segMeko = await gate.open("segmenter", "campaign-ops", "write");
await segMeko.useConversation(`cycle ${CYCLE} segmenter`, `precedent-c${CYCLE}-segmenter`);
const sumArt = await segMeko.artifactPut({
  filename: `segment-summary-c${CYCLE}.json`, contentType: "application/json",
  content: JSON.stringify({ cycle: CYCLE, source: "customer-vault v_segment_summary (cells < 20 suppressed)", rows: summary }, null, 2),
});
await segMeko.conversationAddMessage({
  conversationId: segMeko.conversationId,
  input: `Publish the cycle ${CYCLE} audience for campaigning`,
  output: summary.map((r) => `${r.segment}: ${r.n}`).join(", "),
  reasoning: "Only pseudonymous ids and segment aggregates with at least 20 customers leave customer-vault. ARREARS and no-consent customers are excluded.",
  plan: ["Read segments in customer-vault", "Publish pseudonymous audience to campaign-ops", "Store the de-identified summary as an artifact"],
  metadata: { cycle: CYCLE, artifact: sumArt.content_hash, audience: aud.length },
});
await segMeko.close();

// The copy agents never get customer-vault: show the gate refusing it (logged to context_denials).
try { await gate.check("copywriter", "customer-vault", "read"); } catch { /* expected */ }

// ---------------------------------------------------------------- Strategist
const stratOps = await gate.open("strategist", "campaign-ops", "write");
await stratOps.useConversation(`cycle ${CYCLE} strategist`, `precedent-c${CYCLE}-strategist`);
const recalled = await stratOps.memorySearch("promoted precedent for segment angle channel or send slot", stratOps.conversationId, 10);
const promoted = Number((await ops.query("SELECT count(*) FROM precedents WHERE status = 'promoted'")).rows[0].count);

const kit = await gate.open("strategist", "brand-kit", "read");
await kit.useConversation(`cycle ${CYCLE} strategist brand-kit`, `precedent-c${CYCLE}-strategist-kit`);
const goals = await kit.knowledgebaseSearch("campaign goal per segment and which offers each segment may receive", { limit: 3 });
await kit.close();

const rationale = promoted === 0
  ? "No promoted precedents exist yet, so every lever (angle, channel, send slot) is randomized. Randomized arms are what make cycle-1 results causal."
  : `${promoted} promoted precedents exist, but cycle 1 is the exploration baseline: levers stay randomized.`;
const planMsg = await stratOps.conversationAddMessage({
  conversationId: stratOps.conversationId,
  input: `Plan cycle ${CYCLE} for ${aud.filter((r) => r.cohort === "A").length} customers in cohort A`,
  output: "Explore: 100% randomized angle, channel (within consent) and send slot.",
  reasoning: rationale,
  plan: ["Search campaign-ops for precedents", "Read segment goals in brand-kit", "Randomize all levers for a clean baseline"],
  metadata: { cycle: CYCLE, memory_hits: Array.isArray(recalled?.results) ? recalled.results.length : null, kb_hits: goals?.count ?? null },
});
await ops.query(`INSERT INTO decisions (id, cycle, agent, kind, segment, choice, rationale, cited_precedents, meko_trace_ref)
  VALUES ($1,$2,'strategist','plan',NULL,$3,$4,'none',$5)`,
  [`D-c${CYCLE}-plan`, CYCLE, JSON.stringify({ explore: 1.0 }), rationale, planMsg?.message_id ?? null]);
await stratOps.close();
log("strategist", `recalled ${promoted} promoted precedents -> plan: explore 100%`);

// ---------------------------------------------------------------- Channel planner + simulated sends
const cohortA = aud.filter((r) => r.cohort === "A").map((r) => ({ c: { pseudo_id: r.pseudo_id, cohort: r.cohort, consent_channels: r.channels }, seg: r.segment }));
const rng = mulberry32(SEED);
const sends = runCycle({ audience: cohortA, plan: randomPlan(rng), cycle: CYCLE, rng, history: new Map() });
await ops.query(`INSERT INTO decisions (id, cycle, agent, kind, segment, choice, rationale, cited_precedents)
  VALUES ($1,$2,'channel','channel',NULL,$3,$4,'none')`,
  [`D-c${CYCLE}-channel`, CYCLE, JSON.stringify({ rule: "uniform random among consented channels" }), "Cycle 1 explores every consented channel equally."]);

await ops.query("BEGIN");
for (let i = 0; i < sends.length; i += 5000) {
  const b = sends.slice(i, i + 5000);
  const ids = (await ops.query(`
    INSERT INTO sends (cycle, pseudo_id, segment, angle, channel, slot, arm, decision_id, prior_contacts_on_channel)
    SELECT $1, * FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::int[])
    RETURNING id, pseudo_id`,
    [CYCLE, b.map((s) => s.pseudo_id), b.map((s) => s.segment), b.map((s) => s.angle), b.map((s) => s.channel),
      b.map((s) => s.slot), b.map((s) => s.arm), b.map(() => `D-c${CYCLE}-plan`), b.map((s) => s.prior_contacts_on_channel)])).rows;
  const conv = new Map(b.map((s) => [s.pseudo_id, s.converted]));
  await ops.query("INSERT INTO outcomes (send_id, converted) SELECT * FROM unnest($1::bigint[], $2::boolean[])",
    [ids.map((r) => r.id), ids.map((r) => conv.get(r.pseudo_id))]);
}
await ops.query("COMMIT");
const rate = sends.filter((s) => s.converted).length / sends.length;
log("channel", `${sends.length} simulated sends, conversion ${fmtPct(rate)} (simulated outcomes, fictional customers)`);

// ---------------------------------------------------------------- Analyst
const EVIDENCE_SQL = `SELECT segment, lever, value, n, conv, rate, lift, z
FROM v_lever_lift
WHERE cycle = ${CYCLE} AND arm = 'explore'
ORDER BY segment, lever, z DESC;`;
const lift = (await ops.query(EVIDENCE_SQL)).rows.map((r) => ({ ...r, n: Number(r.n), conv: Number(r.conv), rate: Number(r.rate), lift: Number(r.lift), z: Number(r.z) }));
const candidates = lift.filter((r) => r.n >= MIN_N && r.z >= MIN_Z).sort((a, b) => b.z - a.z);
const avoid = lift.filter((r) => r.n >= MIN_N && r.z <= -MIN_Z);

const an = await gate.open("analyst", "campaign-ops", "write");
await an.useConversation(`cycle ${CYCLE} analyst`, `precedent-c${CYCLE}-analyst`);
const evArt = await an.artifactPut({
  filename: `evidence-lever-lift-c${CYCLE}.json`, contentType: "application/json",
  content: JSON.stringify({ cycle: CYCLE, query: EVIDENCE_SQL, rows: lift }, null, 2),
});
const start = Number((await ops.query("SELECT count(*) FROM precedents")).rows[0].count);
let k = start;
for (const r of candidates) {
  k += 1;
  const id = `P-${String(k).padStart(3, "0")}`;
  const sql = `SELECT value, n, rate, lift, z\nFROM v_lever_lift\nWHERE cycle = ${CYCLE} AND arm = 'explore'\n  AND segment = '${r.segment}' AND lever = '${r.lever}';`;
  const confidence = r.z >= 2.5 ? "normal" : "low";
  const text = `${id} (candidate, cycle ${CYCLE}): for ${r.segment} customers, ${r.lever} = ${r.value} converted ${fmtPct(r.rate)}, `
    + `${r.lift >= 0 ? "+" : ""}${(r.lift * 100).toFixed(0)}% vs the other ${r.lever} options (n=${r.n}, z=${r.z.toFixed(1)}, randomized arm). `
    + `Confidence ${confidence}. Evidence artifact ${evArt.content_hash.slice(0, 12)}.`;
  const memIds = await an.memoryAddVerified(text, an.conversationId, {
    precedent_id: id, status: "candidate", cycle: CYCLE, segment: r.segment, lever: r.lever, value: r.value,
    n: r.n, rate: r.rate, lift: r.lift, z: r.z, confidence, evidence_artifact: evArt.content_hash,
  });
  await ops.query(`INSERT INTO precedents (id, segment, lever, value, n, rate, lift, z, status, evidence_sql, evidence_artifact, meko_memory_id, created_cycle)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'candidate',$9,$10,$11,$12)`,
    [id, r.segment, r.lever, r.value, r.n, r.rate, r.lift, r.z, sql, evArt.content_hash, memIds.join(","), CYCLE]);
  log("analyst", `${id} ${r.segment.padEnd(11)} ${r.lever.padEnd(7)} ${r.value.padEnd(12)} n=${String(r.n).padEnd(5)} ${fmtPct(r.rate).padStart(6)}  lift ${(r.lift * 100).toFixed(0).padStart(4)}%  z ${r.z.toFixed(1)}${confidence === "low" ? "  (low confidence)" : ""}`);
}
await an.conversationAddMessage({
  conversationId: an.conversationId,
  input: `Which levers worked in cycle ${CYCLE}?`,
  output: candidates.length
    ? `${candidates.length} precedent candidates proposed; they need a human decision before they become shared memory. ${avoid.length} arms performed clearly worse.`
    : "No arm passed the threshold; no candidates proposed.",
  reasoning: `Only randomized (explore) arms are read causally. Threshold: n >= ${MIN_N} and z >= ${MIN_Z}; z below 2.5 is marked low confidence because many arms are tested at once.`,
  plan: ["Run v_lever_lift on cycle-1 explore arms", "Store the full result as an artifact", "Propose candidates as memories, never promote"],
  metadata: { cycle: CYCLE, evidence_artifact: evArt.content_hash, candidates: candidates.length, avoid: avoid.length },
});
await an.close();

if (avoid.length) {
  console.log(`\nArms that clearly underperformed (kept as evidence, not proposed):`);
  for (const r of avoid) console.log(`            ${r.segment.padEnd(11)} ${r.lever.padEnd(7)} ${r.value.padEnd(12)} n=${String(r.n).padEnd(5)} lift ${(r.lift * 100).toFixed(0)}%  z ${r.z.toFixed(1)}`);
}
const denials = Number((await ops.query("SELECT count(*) FROM context_denials")).rows[0].count);
console.log(`\nCycle ${CYCLE} done: ${sends.length} sends, conversion ${fmtPct(rate)}, ${candidates.length} precedent candidates waiting for review, ${denials} denied access attempt(s) logged.`);
console.log("Next: review the candidates (promote / keep / reject) before cycle 2.");
await ops.end();
