// sim/sql_parity.mjs — checks that the SQL views in db/*.sql agree with the JS reference implementation.
// Runs on an in-memory SQLite (the views are written to be portable); it does NOT prove YugabyteDB behaviour,
// only that the logic (segment rules, lift, z-score) is identical. Run: npm run check:sql
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { mulberry32, generateCustomers, segmentOf, runCycle, randomPlan, SEGMENTS } from "./world.mjs";
import { leverStats } from "./stats.mjs";

const portable = (sql) => sql
  .replace(/CREATE OR REPLACE VIEW/g, "CREATE VIEW")
  .replace(/BIGSERIAL PRIMARY KEY/g, "INTEGER PRIMARY KEY AUTOINCREMENT")
  .replace(/\bJSONB\b/g, "TEXT")
  .replace(/TIMESTAMPTZ NOT NULL DEFAULT now\(\)/g, "TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP");

const vault = new DatabaseSync(":memory:");
const ops = new DatabaseSync(":memory:");
vault.exec(portable(readFileSync(new URL("../db/customer_vault.sql", import.meta.url), "utf8")));
ops.exec(portable(readFileSync(new URL("../db/campaign_ops.sql", import.meta.url), "utf8")));

const rng = mulberry32(1);
const customers = generateCustomers(30000, rng);
const b = (x) => (x ? 1 : 0);

vault.exec("BEGIN");
const insC = vault.prepare(`INSERT INTO customers (id, pseudo_id, full_name, phone, city, vehicle_type, tenor_months, months_paid,
  monthly_installment_idr, late_count_12m, max_dpd_12m, current_dpd, paid_off, income_pattern, consent_marketing, sim_cohort)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
const insCC = vault.prepare("INSERT INTO customer_channel_consent (customer_id, channel) VALUES (?,?)");
for (const c of customers) {
  insC.run(c.id, c.pseudo_id, c.full_name, c.phone, c.city, c.vehicle_type, c.tenor_months, c.months_paid,
    c.monthly_installment_idr, c.late_count_12m, c.max_dpd_12m, c.current_dpd, b(c.paid_off), c.income_pattern, b(c.consent_marketing), c.cohort);
  for (const ch of c.consent_channels) insCC.run(c.id, ch);
}
vault.exec("COMMIT");

let failures = 0;
const check = (name, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`); if (!ok) failures++; };

// 1) segment rules: SQL view vs JS segmentOf
const sqlSeg = new Map(vault.prepare("SELECT id, segment FROM v_customer_segments").all().map((r) => [Number(r.id), r.segment]));
const mismatches = customers.filter((c) => sqlSeg.get(c.id) !== segmentOf(c)).length;
check("segment rules: SQL view == JS segmentOf", mismatches === 0, `${mismatches} mismatches of ${customers.length}`);

// 2) de-identified summary respects small-cell suppression and excludes non-campaignable segments
const summary = vault.prepare("SELECT segment, n FROM v_segment_summary").all();
check("v_segment_summary only exposes campaignable segments with n>=20",
  summary.length === 4 && summary.every((r) => SEGMENTS.includes(r.segment) && Number(r.n) >= 20),
  summary.map((r) => `${r.segment}:${r.n}`).join(" "));

// 3) lever lift: SQL vs JS on randomized cycle-1 sends
const eligible = customers.map((c) => ({ c, seg: segmentOf(c) })).filter((x) => SEGMENTS.includes(x.seg));
const A = eligible.filter((x) => x.c.cohort === "A");
const sends = runCycle({ audience: A, plan: randomPlan(rng), cycle: 1, rng, history: new Map() });

ops.exec("BEGIN");
const insA = ops.prepare("INSERT OR IGNORE INTO audience (pseudo_id, segment, cohort) VALUES (?,?,?)");
for (const { c, seg } of eligible) insA.run(c.pseudo_id, seg, c.cohort);
const insS = ops.prepare(`INSERT INTO sends (cycle, pseudo_id, segment, angle, channel, slot, arm, prior_contacts_on_channel) VALUES (?,?,?,?,?,?,?,?)`);
const insO = ops.prepare("INSERT INTO outcomes (send_id, converted) VALUES (?,?)");
sends.forEach((s, i) => {
  insS.run(s.cycle, s.pseudo_id, s.segment, s.angle, s.channel, s.slot, s.arm, s.prior_contacts_on_channel);
  insO.run(i + 1, b(s.converted));
});
ops.exec("COMMIT");

const js = new Map(leverStats(sends).map((r) => [`${r.segment}|${r.lever}|${r.value}`, r]));
const rows = ops.prepare("SELECT * FROM v_lever_lift WHERE cycle = 1 AND arm = 'explore'").all();
let maxDiff = 0, compared = 0;
for (const r of rows) {
  const j = js.get(`${r.segment}|${r.lever}|${r.value}`);
  if (!j) continue;
  compared++;
  maxDiff = Math.max(maxDiff, Math.abs(r.rate - j.rate), Math.abs(r.lift - j.lift), Math.abs(r.z - j.z));
}
check("v_lever_lift: SQL == JS leverStats (rate, lift, z)", compared === js.size && maxDiff < 1e-9, `compared ${compared}/${js.size} arms, max abs diff ${maxDiff.toExponential(2)}`);

const rep = ops.prepare("SELECT COUNT(*) AS k FROM v_repeat_channel").get();
check("v_repeat_channel returns rows", Number(rep.k) > 0, `${rep.k} rows`);

console.log(failures ? `\n${failures} check(s) failed` : "\nAll SQL parity checks passed");
process.exit(failures ? 1 : 0);
