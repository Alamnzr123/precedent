// sim/truth.mjs: scores what Precedent learned against the simulator's hidden ground truth.
// Only the evaluation (npm run truth) and the tests use this. The agents never see GROUND_TRUTH.
//
// "Planted lift" of a lever value = its multiplier in the hidden model divided by the average multiplier of
// the other values of the same lever, for that segment, minus 1. Example: DRIFTING angle empathy has 1.5
// against an average of 0.8625 for the others, so the planted lift is +74%.
import { GROUND_TRUTH, ANGLES, CHANNELS, SLOTS, SEGMENTS, mulberry32, generateCustomers, segmentOf, runCycle, randomPlan } from "./world.mjs";
import { leverStats } from "./stats.mjs";

export const LEVERS = { angle: ANGLES, channel: CHANNELS, slot: SLOTS };
export const REAL = 0.10;   // planted lift of at least +10%: a real effect
export const STRONG = 0.20; // planted lift of at least +20%: an effect a good analyst should not miss

export function plantedLift(segment, lever, value) {
  const fx = GROUND_TRUTH.FX[lever]?.[segment];
  if (!fx || !(value in fx)) return null;
  const others = LEVERS[lever].filter((v) => v !== value).map((v) => fx[v]);
  return fx[value] / (others.reduce((a, b) => a + b, 0) / others.length) - 1;
}

export function verdictFor(lift) {
  if (lift === null || Number.isNaN(lift)) return "unknown";
  if (lift >= REAL) return "real";
  if (lift >= 0) return "weak";
  return "wrong";
}

/** Every planted effect at or above `min`, strongest first. */
export function plantedEffects(min = STRONG) {
  const out = [];
  for (const segment of SEGMENTS) for (const [lever, values] of Object.entries(LEVERS)) for (const value of values) {
    const lift = plantedLift(segment, lever, value);
    if (lift >= min) out.push({ segment, lever, value, lift });
  }
  return out.sort((a, b) => b.lift - a.lift);
}

/**
 * rows: precedents as stored in campaign-ops ({id, segment, lever, value, status, lift, z, created_cycle}).
 * A refined row (cycle 2) has a value like "whatsapp (first contact only)": it is scored against the planted
 * repeat-contact penalty instead of the lever table.
 */
export function scorePrecedents(rows) {
  const scored = rows.map((r) => {
    const refined = String(r.value).includes("(");
    if (refined) {
      const penalty = GROUND_TRUTH.REPEAT_CHANNEL_PENALTY;
      return { ...r, kind: "refinement", planted: penalty, verdict: penalty < 1 ? "real" : "wrong",
        note: `planted: each repeat contact on the same channel multiplies conversion by x${penalty}` };
    }
    const planted = plantedLift(r.segment, r.lever, r.value);
    return { ...r, kind: "lever", planted, verdict: verdictFor(planted) };
  });
  const levers = scored.filter((s) => s.kind === "lever");
  const strong = plantedEffects(STRONG);
  const found = strong.filter((e) => levers.some((s) => s.segment === e.segment && s.lever === e.lever && s.value === e.value));
  const promoted = scored.filter((s) => ["promoted", "challenged"].includes(s.status));
  return {
    scored,
    summary: {
      candidates: levers.length,
      real: levers.filter((s) => s.verdict === "real").length,
      weak: levers.filter((s) => s.verdict === "weak").length,
      wrong: levers.filter((s) => s.verdict === "wrong").length,
      strongPlanted: strong.length,
      strongFound: found.length,
      missed: strong.filter((e) => !found.includes(e)),
      promoted: promoted.length,
      promotedReal: promoted.filter((s) => s.verdict === "real").length,
      refinements: scored.filter((s) => s.kind === "refinement").length,
    },
  };
}

/**
 * Rebuilds cycle 1 exactly as npm run db:load + npm run cycle1 do (same seeds, same audience order),
 * without a database, and returns the precedent candidates it would propose. Used by npm run truth -- --offline
 * and by the tests, so anyone can check the result without Meko credentials.
 */
export function cycle1Offline({ seed = 1, customers = 30000, minN = 100, minZ = 2.0 } = {}) {
  const people = generateCustomers(customers, mulberry32(1));
  const aud = people
    .map((c) => ({ c, seg: segmentOf(c) }))
    .filter((x) => SEGMENTS.includes(x.seg))
    .sort((a, b) => (a.c.pseudo_id < b.c.pseudo_id ? -1 : a.c.pseudo_id > b.c.pseudo_id ? 1 : 0));
  const cohortA = aud
    .filter((x) => x.c.cohort === "A")
    .map((x) => ({ c: { pseudo_id: x.c.pseudo_id, cohort: "A", consent_channels: [...x.c.consent_channels].sort() }, seg: x.seg }));
  const rng = mulberry32(seed);
  const sends = runCycle({ audience: cohortA, plan: randomPlan(rng), cycle: 1, rng, history: new Map() });
  const candidates = leverStats(sends).filter((r) => r.n >= minN && r.z >= minZ).sort((a, b) => b.z - a.z)
    .map((r, i) => ({ id: `P-${String(i + 1).padStart(3, "0")}`, created_cycle: 1, status: "candidate", ...r }));
  const rate = sends.filter((s) => s.converted).length / sends.length;
  return { sends: sends.length, rate, candidates };
}
