// sim/world.mjs — synthetic world for Precedent.
// Customers are fictional. The response model below is the HIDDEN ground truth:
// agents never read it; they must rediscover it from cycle-1 data via SQL.
import { createHash } from "node:crypto";

export const ANGLES = ["reward", "convenience", "urgency", "empathy", "social_proof"];
export const CHANNELS = ["whatsapp", "sms", "email", "push"];
export const SLOTS = ["morning", "midday", "evening", "payday"];
export const SEGMENTS = ["NEW", "DISCIPLINED", "DRIFTING", "SETTLED"]; // campaignable
export const GOALS = {
  NEW: "autodebit_enrolled",
  DISCIPLINED: "loyalty_topup_inquiry",
  DRIFTING: "paid_within_3_days",
  SETTLED: "new_financing_application",
};

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (rng, arr) => arr[Math.floor(rng() * arr.length)];
function weighted(rng, pairs) {
  let r = rng(), acc = 0;
  for (const [v, w] of pairs) { acc += w; if (r < acc) return v; }
  return pairs[pairs.length - 1][0];
}
const binomial = (rng, n, p) => { let k = 0; for (let i = 0; i < n; i++) if (rng() < p) k++; return k; };

const FIRST = ["Adit","Bayu","Citra","Dewi","Eko","Fitri","Gita","Hendra","Indah","Joko","Kiki","Lestari","Mega","Nanda","Putra","Rina","Sari","Tono","Wulan","Yudi"];
const LAST = ["Santoso","Wijaya","Pratama","Lubis","Siregar","Nasution","Ginting","Purba","Harahap","Tarigan","Hasibuan","Setiawan"];
const CITIES = [["Medan",.25],["Jakarta",.25],["Surabaya",.15],["Bandung",.15],["Makassar",.1],["Palembang",.1]];

export function pseudoId(id, salt = "precedent-demo") {
  return createHash("sha256").update(`${salt}:${id}`).digest("hex").slice(0, 12);
}

export function generateCustomers(n, rng) {
  const out = [];
  for (let id = 1; id <= n; id++) {
    const paid_off = rng() < 0.12;
    const tenor = weighted(rng, [[12,.15],[24,.3],[36,.35],[48,.2]]);
    const vehicle_type = rng() < 0.7 ? "motorcycle" : "car";
    const income_pattern = rng() < 0.4 ? "seasonal" : "fixed";
    const months_paid = paid_off ? tenor : 1 + Math.floor(rng() * (tenor - 1));
    const late_count_12m = paid_off ? 0 : binomial(rng, Math.min(12, months_paid), income_pattern === "seasonal" ? 0.18 : 0.06);
    const max_dpd_12m = late_count_12m === 0 ? 0 : 1 + Math.floor(rng() * 30);
    const current_dpd = paid_off ? 0 : rng() < 0.05 ? 31 + Math.floor(rng() * 60) : 0;
    const consent_marketing = rng() < 0.85;
    const chans = CHANNELS.filter((ch) => rng() < { whatsapp: .9, sms: .7, email: .4, push: .35 }[ch]);
    const consent_channels = consent_marketing ? (chans.length ? chans : ["whatsapp"]) : [];
    out.push({
      id, pseudo_id: pseudoId(id),
      full_name: `${pick(rng, FIRST)} ${pick(rng, LAST)}`,
      phone: `+62-000-0000-${String(id % 10000).padStart(4, "0")}`, // obviously fake
      city: weighted(rng, CITIES), vehicle_type, tenor_months: tenor, months_paid,
      monthly_installment_idr: vehicle_type === "car" ? 3_000_000 + Math.floor(rng() * 3_000_000) : 900_000 + Math.floor(rng() * 900_000),
      late_count_12m, max_dpd_12m, current_dpd, paid_off, income_pattern,
      consent_marketing, consent_channels,
      cohort: rng() < 0.6 ? "A" : "B", // A = contacted in cycle 1, B = held out (clean cycle-2 comparison)
    });
  }
  return out;
}

// Keep in sync with db/customer_vault.sql :: v_customer_segments
export function segmentOf(c) {
  if (!c.consent_marketing) return "NO_CONSENT";
  if (c.current_dpd > 30) return "ARREARS"; // service messages only — never offers
  if (c.paid_off) return "SETTLED";
  if (c.months_paid <= 3) return "NEW";
  if (c.late_count_12m >= 2) return "DRIFTING";
  return "DISCIPLINED";
}

// ---- hidden ground truth -------------------------------------------------
const BASE = { NEW: 0.07, DISCIPLINED: 0.05, DRIFTING: 0.09, SETTLED: 0.04 };
const FX = {
  angle: {
    NEW:         { convenience: 1.5, social_proof: 1.1, reward: 1.0, empathy: 0.9, urgency: 1.05 },
    DISCIPLINED: { reward: 1.45, social_proof: 1.15, convenience: 1.0, empathy: 0.85, urgency: 0.8 },
    DRIFTING:    { empathy: 1.5, convenience: 1.1, reward: 0.85, social_proof: 0.9, urgency: 0.6 },
    SETTLED:     { social_proof: 1.4, reward: 1.15, convenience: 1.0, empathy: 0.9, urgency: 0.75 },
  },
  channel: {
    NEW:         { whatsapp: 1.25, push: 1.1, sms: 0.9, email: 0.75 },
    DISCIPLINED: { email: 1.15, whatsapp: 1.05, push: 1.0, sms: 0.9 },
    DRIFTING:    { whatsapp: 1.2, sms: 1.1, push: 0.85, email: 0.65 },
    SETTLED:     { whatsapp: 1.3, email: 1.0, push: 0.9, sms: 0.85 },
  },
  slot: {
    NEW:         { morning: 1.1, midday: 1.0, evening: 1.1, payday: 1.0 },
    DISCIPLINED: { morning: 1.0, midday: 1.0, evening: 1.1, payday: 1.0 },
    DRIFTING:    { payday: 1.5, morning: 0.9, midday: 0.9, evening: 0.95 },
    SETTLED:     { evening: 1.25, midday: 0.9, morning: 0.9, payday: 1.0 },
  },
};
const REPEAT_CHANNEL_PENALTY = 0.5; // channel fatigue: halves the rate per prior contact on the SAME channel

// Exported ONLY for the evaluation script (npm run truth) and the tests. No agent imports this:
// the agents must rediscover these effects from cycle data via SQL.
export const GROUND_TRUTH = { BASE, FX, REPEAT_CHANNEL_PENALTY };

export function conversionProb(seg, arm, priorOnChannel) {
  let p = BASE[seg] * FX.angle[seg][arm.angle] * FX.channel[seg][arm.channel] * FX.slot[seg][arm.slot];
  if (priorOnChannel > 0) p *= REPEAT_CHANNEL_PENALTY ** priorOnChannel;
  return Math.min(p, 0.6);
}

// plan(c, seg, prior) -> {angle, channel, slot, arm}; history: Map<pseudo_id, {channel: n}>
export function runCycle({ audience, plan, cycle, rng, history }) {
  const sends = [];
  for (const { c, seg } of audience) {
    const prior = history.get(c.pseudo_id) ?? {};
    const arm = plan(c, seg, prior);
    const priorOnChannel = prior[arm.channel] ?? 0;
    const converted = rng() < conversionProb(seg, arm, priorOnChannel);
    sends.push({ cycle, pseudo_id: c.pseudo_id, cohort: c.cohort, segment: seg, ...arm, prior_contacts_on_channel: priorOnChannel, converted });
  }
  for (const s of sends) {
    const h = history.get(s.pseudo_id) ?? {};
    h[s.channel] = (h[s.channel] ?? 0) + 1;
    history.set(s.pseudo_id, h);
  }
  return sends;
}

export const randomPlan = (rng) => (c) => ({
  angle: pick(rng, ANGLES), channel: pick(rng, c.consent_channels), slot: pick(rng, SLOTS), arm: "explore",
});
