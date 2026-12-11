// The simulator and the statistics the Analyst relies on.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mulberry32, generateCustomers, segmentOf, SEGMENTS } from "../sim/world.mjs";
import { leverStats } from "../sim/stats.mjs";

test("same seed gives the same customers", () => {
  const a = generateCustomers(500, mulberry32(1));
  const b = generateCustomers(500, mulberry32(1));
  assert.deepEqual(a, b);
});

test("customers without consent or in arrears are never campaignable", () => {
  const base = { consent_marketing: true, current_dpd: 0, paid_off: false, months_paid: 10, late_count_12m: 0 };
  assert.equal(segmentOf({ ...base, consent_marketing: false }), "NO_CONSENT");
  assert.equal(segmentOf({ ...base, current_dpd: 45 }), "ARREARS");
  assert.ok(!SEGMENTS.includes("NO_CONSENT") && !SEGMENTS.includes("ARREARS"));
});

test("segment rules", () => {
  const base = { consent_marketing: true, current_dpd: 0, paid_off: false, months_paid: 10, late_count_12m: 0 };
  assert.equal(segmentOf({ ...base, paid_off: true }), "SETTLED");
  assert.equal(segmentOf({ ...base, months_paid: 2 }), "NEW");
  assert.equal(segmentOf({ ...base, late_count_12m: 3 }), "DRIFTING");
  assert.equal(segmentOf(base), "DISCIPLINED");
});

test("lever z-test matches a hand calculation", () => {
  // 100 sends on email (20 converted) vs 100 on sms (10 converted), all DRIFTING.
  const sends = [];
  for (let i = 0; i < 100; i++) sends.push({ segment: "DRIFTING", angle: "empathy", slot: "payday", channel: "email", converted: i < 20 });
  for (let i = 0; i < 100; i++) sends.push({ segment: "DRIFTING", angle: "empathy", slot: "payday", channel: "sms", converted: i < 10 });
  const row = leverStats(sends).find((r) => r.lever === "channel" && r.value === "email");
  const p = 30 / 200;
  const z = (0.2 - 0.1) / Math.sqrt(p * (1 - p) * (1 / 100 + 1 / 100));
  assert.equal(row.n, 100);
  assert.ok(Math.abs(row.lift - 1.0) < 1e-9, "20% vs 10% is +100%");
  assert.ok(Math.abs(row.z - z) < 1e-9);
});
