// orchestrator/src/cycle2.mjs — Cycle 2: decide by precedent.
//
//   npm run cycle2             run once (refuses if cycle 2 already exists)
//   npm run cycle2 -- --report show the stored cycle-2 plan, results and re-tests again (read-only, for demos)
//   npm run cycle2 -- --reset  delete cycle-2 rows in campaign-ops first
//                              (refused once a cycle-2 precedent has been reviewed, unless --force)
//
// 1. Strategist recalls PROMOTED precedents from Meko shared memory (memory_get_all promoted=true), cross-checks them
//    with the precedents table, and must CITE or OVERRULE every one (LLM, validated in code). Candidates may not be used.
// 2. 85% of sends follow the plan (exploit); 15% stay randomized (explore) so learning never stops.
// 3. Audience: fresh cohort B (never contacted: clean comparison with cycle 1) + cohort A customers who did not
//    convert in cycle 1 (re-contact: this is where channel fatigue shows up).
// 4. Analyst re-tests every promoted precedent on cycle-2 data. A precedent whose evidence no longer holds is marked
//    CHALLENGED, and the refined learning is proposed as a NEW candidate for human review (never auto-promoted).
import { mulberry32, runCycle, ANGLES, CHANNELS, SLOTS, SEGMENTS } from "../../sim/world.mjs";
import { ContextGate } from "./contracts.mjs";
import { pgConnect } from "./pg.mjs";
import { generate } from "./llm.mjs";

const CYCLE = 2;
const SEED = Number(process.env.SIM_SEED || 1) + 1000;
const EPSILON = 0.15;
const Z_CHALLENGE = 2.0; // a precedent is challenged only by a significant opposite result
// two-proportion z-test: a vs b
const z2 = (a, b) => {
  const pp = (a.rate * a.n + b.rate * b.n) / (a.n + b.n);
  return (a.rate - b.rate) / Math.sqrt(pp * (1 - pp) * (1 / a.n + 1 / b.n));
};
const RESET = process.argv.includes("--reset");
const REPORT = process.argv.includes("--report");
const FORCE = process.argv.includes("--force");
const LEVERS = { angle: ANGLES, channel: CHANNELS, slot: SLOTS };
const pct = (x) => `${(Number(x) * 100).toFixed(2)}%`;
const log = (agent, msg) => console.log(`${agent.padEnd(11)} ${msg}`);

const ops = await pgConnect("campaign-ops");
const gate = new ContextGate({
  onDeny: async (d) => {
    await ops.query("INSERT INTO context_denials (agent, datapack, action, reason) VALUES ($1,$2,$3,$4)", [d.agent, d.datapack, d.action, d.reason]);
    log(d.agent, `DENIED ${d.datapack} (${d.action}): ${d.reason}`);
  },
});

const c1 = Number((await ops.query("SELECT count(*) FROM sends WHERE cycle = 1")).rows[0].count);
if (!c1) { console.log("Run cycle 1 first."); process.exit(1); }
const already = Number((await ops.query("SELECT count(*) FROM sends WHERE cycle = $1", [CYCLE])).rows[0].count);
if (REPORT) {
  if (!already) { console.log(`Cycle ${CYCLE} has not run yet: npm run cycle2`); process.exit(1); }
  // Read-only replay from campaign-ops: the stored plan, the measured rates and the re-tests recomputed with the
  // same SQL the Analyst used. Nothing is written and Meko is not called.
  const q = async (sql, p = []) => (await ops.query(sql, p)).rows;
  const rateOf = async (where) => { const [r] = await q(`SELECT count(*) AS n, avg(CASE WHEN o.converted THEN 1.0 ELSE 0 END) AS rate FROM sends s JOIN outcomes o ON o.send_id = s.id WHERE ${where}`); return { n: Number(r.n), rate: Number(r.rate) }; };
  const plan = await q("SELECT segment, kind AS lever, choice, rationale, cited_precedents FROM decisions WHERE cycle = $1 AND agent = 'strategist' AND kind IN ('angle', 'channel', 'slot') ORDER BY cited_precedents", [CYCLE]);
  log("strategist", `recalled ${plan.length} promoted precedents from Meko shared memory (${plan.map((d) => d.cited_precedents).join(", ")})`);
  for (const d of plan) {
    const c = typeof d.choice === "string" ? JSON.parse(d.choice) : d.choice;
    log("strategist", `${String(c.stance).toUpperCase().padEnd(8)} ${d.cited_precedents} ${d.segment.padEnd(11)} ${d.lever.padEnd(7)} ${String(c.value).padEnd(12)} ${d.rationale}`);
  }
  const [mix] = await q("SELECT count(*) AS n, sum(CASE WHEN arm = 'explore' THEN 1 ELSE 0 END) AS explore, sum(CASE WHEN s.pseudo_id IN (SELECT pseudo_id FROM audience WHERE cohort = 'B') THEN 1 ELSE 0 END) AS fresh FROM sends s WHERE cycle = $1", [CYCLE]);
  log("channel", `${mix.n} simulated sends: ${mix.fresh} fresh (cohort B) + ${mix.n - mix.fresh} re-contacts (cohort A); ${Math.round((mix.explore / mix.n) * 100)}% randomized`);
  const c1r = await rateOf("s.cycle = 1");
  const freshR = await rateOf("s.cycle = 2 AND s.prior_contacts_on_channel = 0 AND s.pseudo_id IN (SELECT pseudo_id FROM audience WHERE cohort = 'B')");
  const recR = await rateOf("s.cycle = 2 AND s.pseudo_id IN (SELECT pseudo_id FROM audience WHERE cohort = 'A')");
  const follows = plan.filter((d) => (typeof d.choice === "string" ? JSON.parse(d.choice) : d.choice).stance === "follow").length;
  console.log(`\nCycle ${CYCLE} vs cycle 1 (simulated outcomes, fictional customers)`);
  console.log(`  cycle 1 (randomized, first contact)      ${pct(c1r.rate)}  n=${c1r.n}`);
  console.log(`  cycle 2 fresh cohort (precedent-led)     ${pct(freshR.rate)}  n=${freshR.n}  (${freshR.rate >= c1r.rate ? "+" : ""}${((freshR.rate / c1r.rate - 1) * 100).toFixed(0)}%)`);
  console.log(`  cycle 2 re-contacts (cohort A)           ${pct(recR.rate)}  n=${recR.n}`);
  console.log(`  changes citing a promoted precedent      ${follows} of ${plan.length} (overruled: ${plan.length - follows})`);
  console.log(`  exploration kept                         ${Math.round(EPSILON * 100)}% randomized arm`);
  console.log("\nPrecedent re-tests:");
  const lift2 = (await q("SELECT segment, lever, value, n, lift, z FROM v_lever_lift WHERE cycle = $1 AND arm = 'explore'", [CYCLE])).map((r) => ({ ...r, n: Number(r.n), z: Number(r.z), lift: Number(r.lift) }));
  const refined = await q("SELECT id, value, n, z, status FROM precedents WHERE created_cycle = $1 ORDER BY id", [CYCLE]);
  for (const p of await q("SELECT * FROM precedents WHERE id = ANY($1) ORDER BY id", [plan.map((d) => d.cited_precedents)])) {
    let line = "";
    if (p.lever === "channel") {
      const r = Object.fromEntries((await q(`SELECT CASE WHEN s.prior_contacts_on_channel > 0 THEN 'repeat' ELSE 'first' END AS contact, count(*) AS n, avg(CASE WHEN o.converted THEN 1.0 ELSE 0 END) AS rate
        FROM sends s JOIN outcomes o ON o.send_id = s.id WHERE s.cycle = $1 AND s.arm = 'exploit' AND s.segment = $2 AND s.channel = $3
          AND s.pseudo_id IN (SELECT pseudo_id FROM audience WHERE cohort = 'A') GROUP BY 1`, [CYCLE, p.segment, p.value])).map((x) => [x.contact, { n: Number(x.n), rate: Number(x.rate) }]));
      if (r.first && r.repeat) line = `repeat contact x${(r.repeat.rate / r.first.rate).toFixed(2)} vs first contact (first ${pct(r.first.rate)}, n=${r.first.n}; repeat ${pct(r.repeat.rate)}, n=${r.repeat.n}; z ${z2(r.repeat, r.first).toFixed(1)})`;
    }
    if (!line) {
      const e = lift2.find((x) => x.segment === p.segment && x.lever === p.lever && x.value === p.value);
      line = e ? `cycle-2 randomized arm: n=${e.n}, lift ${(e.lift * 100).toFixed(0)}%, z ${e.z.toFixed(1)}${e.z < 0 ? " (leans the other way, not significant: unconfirmed)" : ""}` : "too few randomized cycle-2 sends to re-test";
    }
    const by = refined.find((x) => String(x.value).startsWith(`${p.value} (`) && p.status === "challenged");
    console.log(`  ${p.id} ${p.segment.padEnd(11)} ${p.lever.padEnd(7)} ${String(p.value).padEnd(12)} ${p.status.toUpperCase().padEnd(10)} ${line}${by ? `  -> refined as ${by.id} (${by.value}, n=${by.n}, z ${Number(by.z).toFixed(1)}, now ${by.status})` : ""}`);
  }
  await ops.end();
  process.exit(0);
}
if (already && !RESET) {
  console.log(`Cycle ${CYCLE} already has ${already} sends.`);
  console.log("  Show the stored results again (read-only): npm run cycle2 -- --report");
  console.log("  Run it again (deletes cycle-2 rows): npm run cycle2 -- --reset");
  process.exit(0);
}
if (RESET && !FORCE) {
  const reviewed = (await ops.query("SELECT id, status FROM precedents WHERE created_cycle = $1 AND status <> 'candidate'", [CYCLE])).rows;
  if (reviewed.length) {
    console.log(`Refusing to reset: ${reviewed.map((r) => `${r.id} is ${r.status}`).join(", ")}. Promotion in Meko is one-way, so the`);
    console.log("memory would stay while its evidence disappears. For the demo use: npm run cycle2 -- --report  (--force to start over anyway)");
    process.exit(1);
  }
}
if (RESET) {
  // Remove the Meko memories of cycle-2 candidates first (they were written by the analyst), then the SQL rows.
  const old = (await ops.query("SELECT id, meko_memory_id FROM precedents WHERE created_cycle = $1", [CYCLE])).rows;
  if (old.length) {
    const anOld = await gate.open("analyst", "campaign-ops", "write");
    await anOld.useConversation(`cycle ${CYCLE} analyst`, `precedent-c${CYCLE}-analyst`);
    for (const p of old) for (const mid of (p.meko_memory_id ?? "").split(",").filter(Boolean)) {
      try { await anOld.call("memory_delete_by_id", { memory_id: mid }); console.log(`reset: deleted Meko memory of ${p.id}`); }
      catch (err) { console.log(`reset: could not delete Meko memory of ${p.id} (${err.message}); delete it in the portal if needed`); }
    }
    await anOld.close();
  }
  await ops.query("BEGIN");
  await ops.query("DELETE FROM outcomes WHERE send_id IN (SELECT id FROM sends WHERE cycle = $1)", [CYCLE]);
  await ops.query("DELETE FROM sends WHERE cycle = $1", [CYCLE]);
  await ops.query("DELETE FROM precedents WHERE created_cycle = $1", [CYCLE]);
  await ops.query("DELETE FROM decisions WHERE cycle = $1 AND agent <> 'human'", [CYCLE]);
  await ops.query("UPDATE precedents SET status = 'promoted', updated_at = now() WHERE status = 'challenged'");
  await ops.query("COMMIT");
  console.log("reset: cycle-2 rows removed; challenged precedents set back to promoted\n");
}

// ---------------------------------------------------------------- Strategist: recall
const strat = await gate.open("strategist", "campaign-ops", "write");
await strat.useConversation(`cycle ${CYCLE} strategist`, `precedent-c${CYCLE}-strategist`);
const shared = await strat.call("memory_get_all", { promoted: true, page_size: 100 });
const sharedText = JSON.stringify(shared);
const rows = (await ops.query("SELECT * FROM precedents WHERE status = 'promoted' ORDER BY id")).rows;
const promoted = rows.filter((p) => sharedText.includes(p.id));
const missing = rows.filter((p) => !sharedText.includes(p.id));
for (const p of missing) log("strategist", `WARN ${p.id} is 'promoted' in SQL but not in Meko shared memory: not used`);
const candidates = (await ops.query("SELECT id FROM precedents WHERE status = 'candidate'")).rows.map((r) => r.id);
log("strategist", `recalled ${promoted.length} promoted precedents from Meko shared memory (${promoted.map((p) => p.id).join(", ")})`);

const kit = await gate.open("strategist", "brand-kit", "read");
await kit.useConversation(`cycle ${CYCLE} strategist brand-kit`, `precedent-c${CYCLE}-strategist-kit`);
const rules = ((await kit.knowledgebaseSearch("tone by segment, what to avoid, compliance hard rules for offers", { limit: 4 }))?.results ?? []).map((r) => r.chunk_text).join("\n---\n");
await kit.close();

// ---------------------------------------------------------------- Strategist: cite or overrule (LLM + code validation)
const precedentBrief = promoted.map((p) => ({
  id: p.id, segment: p.segment, lever: p.lever, value: p.value, n: p.n,
  rate: Number(Number(p.rate).toFixed(4)), lift: Number(Number(p.lift).toFixed(2)), z: Number(Number(p.z).toFixed(1)),
}));
const SYSTEM = `You are the Strategist agent of a campaign team for Laju Pembiayaan (fictional vehicle financing).
You plan cycle ${CYCLE}. The rule of this team: every PROMOTED precedent must be either followed ("follow") or explicitly
overruled ("overrule") with a reason grounded in evidence or the brand/compliance rules. You may NOT use candidate
precedents (${candidates.join(", ") || "none"}): they have not been approved by a human. Levers without a promoted
precedent stay randomized. Segments: ${SEGMENTS.join(", ")}. Levers and allowed values: ${JSON.stringify(LEVERS)}.
Facts you must respect: consent is always enforced by the Channel planner in code (a customer is only messaged on a
channel they consented to), so consent is never a reason to overrule. Overrule only when following would break a
brand or compliance rule (name it) or when the evidence is too weak (say why, with the numbers). Otherwise follow.

Brand and compliance rules (brand-kit datapack):
${rules}`;
let plan;
let tokens;
for (let attempt = 1; attempt <= 2; attempt++) {
  const r = await generate({
    system: SYSTEM,
    prompt: `Promoted precedents:\n${JSON.stringify(precedentBrief, null, 2)}\n
Return JSON {"decisions": [{"precedent_id", "segment", "lever", "value", "stance": "follow" | "overrule", "reason"}]}
with exactly one entry per promoted precedent. "reason" is one sentence that cites the numbers.`,
    temperature: 0.2,
  });
  tokens = r.usage;
  await strat.trackTokenUsage({ conversationId: strat.conversationId, name: "strategist: cite or overrule", inputTokens: r.usage.input, outputTokens: r.usage.output, model: r.model });
  const ds = r.data?.decisions ?? r.data?.items ?? (Array.isArray(r.data) ? r.data : []);
  const problems = [];
  for (const p of promoted) {
    const d = ds.find((x) => x.precedent_id === p.id);
    if (!d) problems.push(`${p.id} has no decision`);
    else if (!["follow", "overrule"].includes(d.stance)) problems.push(`${p.id}: stance must be follow or overrule`);
    else if (d.stance === "follow" && (d.segment !== p.segment || d.lever !== p.lever || d.value !== p.value)) problems.push(`${p.id}: "follow" must keep ${p.segment}/${p.lever}/${p.value}`);
  }
  for (const d of ds) if (candidates.includes(d.precedent_id)) problems.push(`${d.precedent_id} is only a candidate and may not be cited`);
  for (const d of ds) if (d.stance === "overrule" && /consent|izin|persetujuan pelanggan/i.test(d.reason ?? "")) problems.push(`${d.precedent_id}: consent is enforced by the Channel planner, it is not a reason to overrule`);
  for (const d of ds) if (d.stance === "overrule" && !(d.reason ?? "").trim()) problems.push(`${d.precedent_id}: an overrule needs a reason`);
  if (!problems.length) { plan = ds.filter((d) => promoted.some((p) => p.id === d.precedent_id)); break; }
  log("strategist", `plan rejected by code check (attempt ${attempt}): ${problems.join("; ")}`);
  if (attempt === 2) { console.log("Strategist could not produce a valid plan. Nothing was sent."); process.exit(1); }
}

// Plan table: segment -> lever -> value (only from followed precedents)
const table = Object.fromEntries(SEGMENTS.map((s) => [s, {}]));
for (const d of plan) if (d.stance === "follow") table[d.segment][d.lever] = { value: d.value, precedent: d.precedent_id };
for (const d of plan) {
  const id = `D-c${CYCLE}-${d.segment}-${d.lever}`;
  await ops.query(`INSERT INTO decisions (id, cycle, agent, kind, segment, choice, rationale, cited_precedents)
    VALUES ($1,$2,'strategist',$3,$4,$5,$6,$7) ON CONFLICT (id) DO UPDATE SET choice = EXCLUDED.choice, rationale = EXCLUDED.rationale, cited_precedents = EXCLUDED.cited_precedents`,
    [id, CYCLE, d.lever, d.segment, JSON.stringify({ value: d.value, stance: d.stance }), d.reason, d.precedent_id]);
  log("strategist", `${d.stance.toUpperCase().padEnd(8)} ${d.precedent_id} ${d.segment.padEnd(11)} ${d.lever.padEnd(7)} ${String(d.value).padEnd(12)} ${d.reason}`);
}
const planMsg = await strat.conversationAddMessage({
  conversationId: strat.conversationId,
  input: `Plan cycle ${CYCLE} using promoted precedents`,
  output: plan.map((d) => `${d.precedent_id} ${d.stance}: ${d.segment} ${d.lever}=${d.value}`).join("; "),
  reasoning: `Every promoted precedent was cited or overruled; candidates were not used; ${Math.round(EPSILON * 100)}% of sends stay randomized.`,
  plan: ["Recall promoted precedents from Meko shared memory", "Cite or overrule each one", `Keep ${Math.round(EPSILON * 100)}% exploration`],
  metadata: { cycle: CYCLE, cited: plan.map((d) => d.precedent_id), epsilon: EPSILON },
});
await ops.query(`INSERT INTO decisions (id, cycle, agent, kind, segment, choice, rationale, cited_precedents, meko_trace_ref)
  VALUES ($1,$2,'strategist','plan',NULL,$3,$4,$5,$6) ON CONFLICT (id) DO UPDATE SET choice = EXCLUDED.choice, cited_precedents = EXCLUDED.cited_precedents, meko_trace_ref = EXCLUDED.meko_trace_ref`,
  [`D-c${CYCLE}-plan`, CYCLE, JSON.stringify({ explore: EPSILON, exploit: 1 - EPSILON }), "Follow promoted precedents; keep exploring.", plan.map((d) => d.precedent_id).join(","), planMsg?.message_id ?? null]);
await strat.close();

// ---------------------------------------------------------------- Channel planner + simulated sends
const audRows = (await ops.query(`
  SELECT a.pseudo_id, a.segment, a.cohort, array_agg(ac.channel ORDER BY ac.channel) AS channels
  FROM audience a JOIN audience_channel ac ON ac.pseudo_id = a.pseudo_id
  GROUP BY a.pseudo_id, a.segment, a.cohort ORDER BY a.pseudo_id`)).rows;
const converted1 = new Set((await ops.query("SELECT s.pseudo_id FROM sends s JOIN outcomes o ON o.send_id = s.id WHERE s.cycle = 1 AND o.converted")).rows.map((r) => r.pseudo_id));
const history = new Map();
for (const r of (await ops.query("SELECT pseudo_id, channel, count(*) AS n FROM sends WHERE cycle < $1 GROUP BY pseudo_id, channel", [CYCLE])).rows) {
  const h = history.get(r.pseudo_id) ?? {};
  h[r.channel] = Number(r.n);
  history.set(r.pseudo_id, h);
}
const toAud = (r) => ({ c: { pseudo_id: r.pseudo_id, cohort: r.cohort, consent_channels: r.channels }, seg: r.segment });
const fresh = audRows.filter((r) => r.cohort === "B").map(toAud);
const recontact = audRows.filter((r) => r.cohort === "A" && !converted1.has(r.pseudo_id)).map(toAud);

const rng = mulberry32(SEED);
const pick = (arr) => arr[Math.floor(rng() * arr.length)];
const planFn = (c, seg) => {
  if (rng() < EPSILON) return { angle: pick(ANGLES), channel: pick(c.consent_channels), slot: pick(SLOTS), arm: "explore" };
  const t = table[seg] ?? {};
  const ch = t.channel && c.consent_channels.includes(t.channel.value) ? t.channel.value : pick(c.consent_channels); // consent first (rule 5)
  return { angle: t.angle?.value ?? pick(ANGLES), channel: ch, slot: t.slot?.value ?? pick(SLOTS), arm: "exploit" };
};
const sends = runCycle({ audience: [...fresh, ...recontact], plan: planFn, cycle: CYCLE, rng, history });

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
log("channel", `${sends.length} simulated sends: ${fresh.length} fresh (cohort B) + ${recontact.length} re-contacts (cohort A, not converted in cycle 1)`);

// ---------------------------------------------------------------- Analyst: compare and re-test precedents
const rate = (where, params = []) => ops.query(`SELECT count(*) AS n, avg(CASE WHEN o.converted THEN 1.0 ELSE 0 END) AS rate
  FROM sends s JOIN outcomes o ON o.send_id = s.id WHERE ${where}`, params).then((r) => ({ n: Number(r.rows[0].n), rate: Number(r.rows[0].rate) }));
const c1r = await rate("s.cycle = 1");
const freshR = await rate("s.cycle = 2 AND s.prior_contacts_on_channel = 0 AND s.pseudo_id IN (SELECT pseudo_id FROM audience WHERE cohort = 'B')");
const recR = await rate("s.cycle = 2 AND s.pseudo_id IN (SELECT pseudo_id FROM audience WHERE cohort = 'A')");

const REPEAT_SQL = `SELECT segment, contact_type, n, rate FROM v_repeat_channel WHERE cycle = ${CYCLE} AND arm = 'exploit' ORDER BY segment, contact_type;`;
const repeat = (await ops.query(REPEAT_SQL)).rows.map((r) => ({ ...r, n: Number(r.n), rate: Number(r.rate) }));
const LIFT_SQL = `SELECT segment, lever, value, n, rate, lift, z FROM v_lever_lift WHERE cycle = ${CYCLE} AND arm = 'explore' ORDER BY segment, lever, z DESC;`;
const lift2 = (await ops.query(LIFT_SQL)).rows.map((r) => ({ ...r, n: Number(r.n), rate: Number(r.rate), lift: Number(r.lift), z: Number(r.z) }));
// Per channel precedent: same channel again vs first contact on that channel, among exploit sends to RE-CONTACTED
// customers only (cohort A), so both groups are the same kind of people and only the channel history differs.
const chanSQL = (seg, ch) => `SELECT CASE WHEN s.prior_contacts_on_channel > 0 THEN 'repeat' ELSE 'first' END AS contact,
       count(*) AS n, avg(CASE WHEN o.converted THEN 1.0 ELSE 0 END) AS rate
FROM sends s JOIN outcomes o ON o.send_id = s.id
WHERE s.cycle = ${CYCLE} AND s.arm = 'exploit' AND s.segment = '${seg}' AND s.channel = '${ch}'
  AND s.pseudo_id IN (SELECT pseudo_id FROM audience WHERE cohort = 'A')
GROUP BY 1;`;

const an = await gate.open("analyst", "campaign-ops", "write");
await an.useConversation(`cycle ${CYCLE} analyst`, `precedent-c${CYCLE}-analyst`);
const results = [];
for (const p of promoted) {
  const followed = plan.find((d) => d.precedent_id === p.id)?.stance === "follow";
  let verdict = "holds";
  let note = "";
  let sql = null;
  let ratio = null;
  let chanStats = null;
  if (p.lever === "channel") {
    sql = chanSQL(p.segment, p.value);
    const r = Object.fromEntries((await ops.query(sql)).rows.map((x) => [x.contact, { n: Number(x.n), rate: Number(x.rate) }]));
    chanStats = r;
    if (r.first?.n >= 50 && r.repeat?.n >= 50 && r.first.rate > 0) {
      ratio = r.repeat.rate / r.first.rate;
      const zr = z2(r.repeat, r.first);
      if (ratio < 0.7 && zr <= -Z_CHALLENGE) { verdict = "challenged"; note = `works on first contact only: among re-contacted customers, ${p.value} again converts x${ratio.toFixed(2)} vs ${p.value} for the first time (first ${pct(r.first.rate)}, n=${r.first.n}; repeat ${pct(r.repeat.rate)}, n=${r.repeat.n}; z ${zr.toFixed(1)})`; }
      else note = `repeat contact x${ratio.toFixed(2)} vs first contact (z ${zr.toFixed(1)}), not a significant drop`;
    }
  }
  if (verdict === "holds") {
    const e = lift2.find((x) => x.segment === p.segment && x.lever === p.lever && x.value === p.value);
    if (e && e.n >= 50 && e.z <= -Z_CHALLENGE) { verdict = "challenged"; note = `cycle-2 randomized arm shows ${e.value} significantly below the alternatives (n=${e.n}, lift ${(e.lift * 100).toFixed(0)}%, z ${e.z.toFixed(1)})`; sql = LIFT_SQL; }
    else if (!note && e && e.z < 0) { verdict = "unconfirmed"; note = `cycle-2 randomized arm leans the other way but is not significant (n=${e.n}, z ${e.z.toFixed(1)}): stays promoted, re-test next cycle`; }
    else if (!note) note = e ? `cycle-2 randomized arm agrees in direction (n=${e.n}, z ${e.z.toFixed(1)})` : "too few randomized cycle-2 sends to re-test";
  }
  results.push({ p, followed, verdict, note, sql, ratio, stats: p.lever === "channel" ? chanStats : null });
}

const evArt = await an.artifactPut({
  filename: `evidence-cycle${CYCLE}.json`, contentType: "application/json",
  content: JSON.stringify({ cycle: CYCLE, cycle1: c1r, fresh: freshR, recontact: recR, repeat_sql: REPEAT_SQL, repeat, lift_sql: LIFT_SQL, lift: lift2,
    retests: results.map(({ p, followed, verdict, note, sql }) => ({ id: p.id, followed, verdict, note, sql })) }, null, 2),
});

let k = Number((await ops.query("SELECT count(*) FROM precedents")).rows[0].count);
for (const r of results.filter((x) => x.verdict === "challenged")) {
  await ops.query("UPDATE precedents SET status = 'challenged', updated_at = now() WHERE id = $1", [r.p.id]);
  k += 1;
  const id = `P-${String(k).padStart(3, "0")}`;
  const text = `${id} (candidate, cycle ${CYCLE}, refines ${r.p.id}): for ${r.p.segment} customers, ${r.p.lever} = ${r.p.value} ${r.note}. `
    + `Proposed rule: use ${r.p.value} on first contact, switch channel on repeat contact. Evidence artifact ${evArt.content_hash.slice(0, 12)}.`;
  const memIds = await an.memoryAddVerified(text, an.conversationId, { precedent_id: id, refines: r.p.id, status: "candidate", cycle: CYCLE, evidence_artifact: evArt.content_hash });
    // Its own evidence: first contact vs repeat contact on this channel (n = both groups, lift/z = first vs repeat).
    const st = r.stats;
    const own = st?.first && st?.repeat
      ? { n: st.first.n + st.repeat.n, rate: st.first.rate, lift: st.first.rate / st.repeat.rate - 1, z: -z2(st.repeat, st.first) }
      : { n: r.p.n, rate: r.p.rate, lift: r.p.lift, z: r.p.z };
    await ops.query(`INSERT INTO precedents (id, segment, lever, value, n, rate, lift, z, status, evidence_sql, evidence_artifact, meko_memory_id, created_cycle)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'candidate',$9,$10,$11,$12)`,
      [id, r.p.segment, r.p.lever, `${r.p.value} (first contact only)`, own.n, own.rate, own.lift, own.z, r.sql, evArt.content_hash, memIds.join(","), CYCLE]);
  r.refinedBy = id;
}
await an.conversationAddMessage({
  conversationId: an.conversationId,
  input: `Did the precedents hold in cycle ${CYCLE}?`,
  output: `Fresh cohort ${pct(c1r.rate)} -> ${pct(freshR.rate)}. ${results.filter((r) => r.verdict === "challenged").map((r) => `${r.p.id} challenged (${r.note}), refined as ${r.refinedBy}`).join("; ") || "All promoted precedents held."}`,
  reasoning: "Fresh cohort B was never contacted, so it compares cleanly with cycle 1. Channel precedents are re-tested on repeat vs first contact; others on the randomized 15% arm.",
  plan: ["Compare fresh cohort with cycle 1", "Re-test every promoted precedent", "Mark challenged ones and propose refinements for human review"],
  metadata: { cycle: CYCLE, evidence_artifact: evArt.content_hash, challenged: results.filter((r) => r.verdict === "challenged").map((r) => r.p.id) },
});
await an.close();

// ---------------------------------------------------------------- Cycle diff
console.log(`\nCycle ${CYCLE} vs cycle 1 (simulated outcomes, fictional customers)`);
console.log(`  cycle 1 (randomized, first contact)      ${pct(c1r.rate)}  n=${c1r.n}`);
console.log(`  cycle 2 fresh cohort (precedent-led)     ${pct(freshR.rate)}  n=${freshR.n}  (${freshR.rate >= c1r.rate ? "+" : ""}${((freshR.rate / c1r.rate - 1) * 100).toFixed(0)}%)`);
console.log(`  cycle 2 re-contacts (cohort A)           ${pct(recR.rate)}  n=${recR.n}`);
console.log(`  changes citing a promoted precedent      ${plan.filter((d) => d.stance === "follow").length} of ${plan.length} (overruled: ${plan.filter((d) => d.stance === "overrule").length})`);
console.log(`  exploration kept                         ${Math.round(EPSILON * 100)}% randomized arm`);
console.log("\nPrecedent re-tests:");
for (const r of results) console.log(`  ${r.p.id} ${r.p.segment.padEnd(11)} ${r.p.lever.padEnd(7)} ${r.p.value.padEnd(12)} ${r.verdict.toUpperCase().padEnd(10)} ${r.note}${r.refinedBy ? `  -> refined candidate ${r.refinedBy}` : ""}`);
console.log(`\nLLM: strategist ${tokens.input} input + ${tokens.output} output tokens. Next: npm run review (new candidates), then the UI.`);
await ops.end();
