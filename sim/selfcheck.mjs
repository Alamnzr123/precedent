// sim/selfcheck.mjs — proves the demo story is statistically discoverable BEFORE any agent is built.
// Run: node sim/selfcheck.mjs [seeds=10] [customers=30000]
import { mulberry32, generateCustomers, segmentOf, runCycle, randomPlan, SEGMENTS } from "./world.mjs";
import { leverStats, rankings } from "./stats.mjs";

const SEEDS = Number(process.argv[2] ?? 10);
const N = Number(process.argv[3] ?? 30000);

function informedPlan(rank, rng, { epsilon, fatigueAware }) {
  const explore = randomPlan(rng);
  return (c, seg, prior) => {
    if (rng() < epsilon) return explore(c);
    let chans = rank[seg].channel.filter((v) => c.consent_channels.includes(v));
    if (!chans.length) chans = c.consent_channels;
    const channel = (fatigueAware ? chans.find((v) => !(prior[v] > 0)) : null) ?? chans[0];
    return { angle: rank[seg].angle[0], channel, slot: rank[seg].slot[0], arm: "exploit" };
  };
}
const rate = (s) => s.filter((x) => x.converted).length / s.length;
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const TRUE_TOP_ANGLE = { NEW: "convenience", DISCIPLINED: "reward", DRIFTING: "empathy", SETTLED: "social_proof" };

const out = { c1: [], naive: [], recNaive: [], recAware: [], fatigueRatio: [], winnersMatch: [] };
for (let seed = 1; seed <= SEEDS; seed++) {
  const rng = mulberry32(seed);
  const customers = generateCustomers(N, rng);
  const elig = customers.map((c) => ({ c, seg: segmentOf(c) })).filter((x) => SEGMENTS.includes(x.seg));
  const A = elig.filter((x) => x.c.cohort === "A");
  const B = elig.filter((x) => x.c.cohort === "B");

  const history = new Map();
  const c1 = runCycle({ audience: A, plan: randomPlan(rng), cycle: 1, rng, history });
  const converted1 = new Set(c1.filter((s) => s.converted).map((s) => s.pseudo_id));
  const stats = leverStats(c1), rank = rankings(stats);
  const wm = SEGMENTS.filter((s) => rank[s].angle[0] === TRUE_TOP_ANGLE[s]).length;

  // Cycle 2: fresh cohort B (clean comparison) + non-converted A (re-contact, fatigue visible)
  const recontact = A.filter((x) => !converted1.has(x.c.pseudo_id));
  const run2 = (fatigueAware) => {
    const h = new Map([...history.entries()].map(([k, v]) => [k, { ...v }]));
    const r = mulberry32(seed * 7919);
    return runCycle({ audience: [...B, ...recontact], plan: informedPlan(rank, r, { epsilon: 0.15, fatigueAware }), cycle: 2, rng: r, history: h });
  };
  const naive = run2(false), aware = run2(true);
  out.c1.push(rate(c1));
  out.naive.push(rate(naive.filter((s) => s.cohort === "B")));
  out.recNaive.push(rate(naive.filter((s) => s.cohort === "A")));
  out.recAware.push(rate(aware.filter((s) => s.cohort === "A")));
  const rep = naive.filter((s) => s.cohort === "A" && s.arm === "exploit");
  const same = rep.filter((s) => s.prior_contacts_on_channel > 0);
  const diff = rep.filter((s) => s.prior_contacts_on_channel === 0);
  if (same.length > 30 && diff.length > 30) out.fatigueRatio.push(rate(same) / rate(diff));
  out.winnersMatch.push(wm);

  if (seed === 1) {
    console.log(`customers=${N} eligible=${elig.length} cohortA=${A.length} cohortB=${B.length} recontact=${recontact.length}`);
    console.log("Seed 1 — significant arms in cycle 1 (|z|>=2):");
    for (const r of stats.filter((x) => Math.abs(x.z) >= 2).sort((a, b) => b.z - a.z)) {
      console.log(`  ${r.segment.padEnd(11)} ${r.lever.padEnd(7)} ${r.value.padEnd(12)} n=${String(r.n).padEnd(5)} rate=${(r.rate * 100).toFixed(1)}% lift=${(r.lift * 100).toFixed(0)}% z=${r.z.toFixed(1)}`);
    }
  }
}
const pct = (x) => (x * 100).toFixed(2) + "%";
console.log(`\nOver ${SEEDS} seeds:`);
console.log(`  cycle 1 (randomized arms)            : ${pct(mean(out.c1))}`);
console.log(`  cycle 2 fresh cohort (precedent-led) : ${pct(mean(out.naive))}  (uplift ${((mean(out.naive) / mean(out.c1) - 1) * 100).toFixed(0)}%)`);
console.log(`  cycle 2 re-contact group, same-channel plan   : ${pct(mean(out.recNaive))}`);
console.log(`  cycle 2 re-contact group, fatigue-aware plan  : ${pct(mean(out.recAware))}  (applying the challenged learning)`);
console.log(`  cycle 2 wins in ${out.naive.filter((v, i) => v > out.c1[i]).length}/${SEEDS} seeds`);
console.log(`  top angle per segment recovered      : ${mean(out.winnersMatch).toFixed(2)}/4 segments on average`);
console.log(`  repeat-channel vs new-channel rate   : x${mean(out.fatigueRatio).toFixed(2)} (the "challenged learning" signal)`);
