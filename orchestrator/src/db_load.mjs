// orchestrator/src/db_load.mjs — create the tables in the two Meko AMP Postgres clusters and load the synthetic customers.
//
//   npm run db:load            schema in both clusters + 30,000 synthetic customers in customer-vault (skips if already loaded)
//   npm run db:load -- --reset empty the tables first, then load again
//
// .env needs (the *_PASSWORD and *_CLUSTER_ID lines were written by `npm run amp -- create`):
//   MEKO_PG_CUSTOMER_VAULT_ADDR=ep-xxxx.db.mekodata.ai:20014     address from `npm run amp`
//   MEKO_PG_CAMPAIGN_OPS_ADDR=ep-yyyy.db.mekodata.ai:20015
// Optional: MEKO_PG_USER (default cloud_admin), MEKO_PG_DATABASE (default postgres), MEKO_PG_SSL=no-verify.
//
// Only customer-vault holds names and phone numbers (all fictional). campaign-ops gets the schema only;
// the Segmenter fills its audience with pseudonymous ids when cycle 1 runs.
import { pgConnect } from "./pg.mjs";
import { readFileSync } from "node:fs";
import { mulberry32, generateCustomers, segmentOf, SEGMENTS } from "../../sim/world.mjs";

const RESET = process.argv.includes("--reset");
const N = 30000;

const connect = pgConnect;

const schema = (f) => readFileSync(new URL(`../../db/${f}`, import.meta.url), "utf8");

let vault, ops;
try {
  vault = await connect("customer-vault");
  console.log(`OK    customer-vault connected (${(await vault.query("select version()")).rows[0].version.split(" ").slice(0, 2).join(" ")})`);
  ops = await connect("campaign-ops");
  console.log("OK    campaign-ops connected");
} catch (err) {
  console.log(`FAIL  ${err.message}`);
  process.exit(1);
}

await vault.query(schema("customer_vault.sql"));
await ops.query(schema("campaign_ops.sql"));
console.log("OK    tables and views created in both clusters");

if (RESET) {
  await vault.query("TRUNCATE customer_channel_consent, customers");
  await ops.query("TRUNCATE context_denials, outcomes, sends, decisions, precedents, audience_channel, audience CASCADE");
  console.log("OK    tables emptied (--reset)");
}

const existing = Number((await vault.query("SELECT count(*) FROM customers")).rows[0].count);
if (existing > 0) {
  console.log(`SKIP  customer-vault already has ${existing} customers (use --reset to reload)`);
} else {
  const customers = generateCustomers(N, mulberry32(1)); // same seed as the simulator and npm run check:sql
  const t0 = Date.now();
  await vault.query("BEGIN");
  for (let i = 0; i < customers.length; i += 2000) {
    const batch = customers.slice(i, i + 2000);
    const col = (f) => batch.map(f);
    await vault.query(
      `INSERT INTO customers (id, pseudo_id, full_name, phone, city, vehicle_type, tenor_months, months_paid,
         monthly_installment_idr, late_count_12m, max_dpd_12m, current_dpd, paid_off, income_pattern, consent_marketing, sim_cohort)
       SELECT * FROM unnest($1::bigint[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::int[], $8::int[],
         $9::int[], $10::int[], $11::int[], $12::int[], $13::boolean[], $14::text[], $15::boolean[], $16::text[])`,
      [col((c) => c.id), col((c) => c.pseudo_id), col((c) => c.full_name), col((c) => c.phone), col((c) => c.city),
        col((c) => c.vehicle_type), col((c) => c.tenor_months), col((c) => c.months_paid), col((c) => c.monthly_installment_idr),
        col((c) => c.late_count_12m), col((c) => c.max_dpd_12m), col((c) => c.current_dpd), col((c) => Boolean(c.paid_off)),
        col((c) => c.income_pattern), col((c) => Boolean(c.consent_marketing)), col((c) => c.cohort)],
    );
    const pairs = batch.flatMap((c) => c.consent_channels.map((ch) => [c.id, ch]));
    if (pairs.length) {
      await vault.query("INSERT INTO customer_channel_consent (customer_id, channel) SELECT * FROM unnest($1::bigint[], $2::text[])",
        [pairs.map((p) => p[0]), pairs.map((p) => p[1])]);
    }
    process.stdout.write(`\r      loading customers ${Math.min(i + 2000, customers.length)}/${customers.length}`);
  }
  await vault.query("COMMIT");
  console.log(`\nOK    ${customers.length} synthetic customers loaded in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  // Same check as npm run check:sql, now on the real Meko Postgres: SQL segment rules == JS segmentOf.
  const sqlSeg = new Map((await vault.query("SELECT id, segment FROM v_customer_segments")).rows.map((r) => [Number(r.id), r.segment]));
  const mismatches = customers.filter((c) => sqlSeg.get(c.id) !== segmentOf(c)).length;
  console.log(`${mismatches === 0 ? "PASS" : "FAIL"}  segment rules on Meko Postgres == JS segmentOf (${mismatches} mismatches)`);
}

const summary = (await vault.query("SELECT segment, n FROM v_segment_summary ORDER BY segment")).rows;
console.log("\nWhat the Segmenter may publish (v_segment_summary, cells < 20 suppressed):");
for (const r of summary) console.log(`      ${r.segment.padEnd(12)} ${r.n}`);
const ok = summary.length === SEGMENTS.length;
console.log(`${ok ? "PASS" : "FAIL"}  ${summary.length} campaignable segments exposed`);

await vault.end();
await ops.end();
process.exit(ok ? 0 : 1);
