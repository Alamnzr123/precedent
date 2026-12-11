// Deterministic compliance checks (orchestrator/src/compliance_rules.mjs). Rule numbers: brand-kit/03.
import { test } from "node:test";
import assert from "node:assert/strict";
import { hardChecks } from "../orchestrator/src/compliance_rules.mjs";

const rules = (v) => hardChecks(v).map((i) => `${i.rule}:${i.verdict}`);
const OK_OFFER = "Halo, sebagai pelanggan yang selalu tepat waktu, Anda dapat mengajukan Loyalty Top-Up sesuai persetujuan kredit. Cek total biaya di aplikasi. Balas STOP untuk berhenti.";

test("a compliant credit offer passes", () => {
  assert.deepEqual(hardChecks({ segment: "DISCIPLINED", subject: "", body: OK_OFFER }), []);
});

test("every message needs an opt-out (rule 7)", () => {
  assert.ok(rules({ segment: "NEW", body: "Aktifkan AutoDebit Easy di aplikasi." }).includes("7:REVISE"));
});

test("threats and amounts are vetoed (rules 3 and 4)", () => {
  assert.ok(rules({ segment: "DRIFTING", body: "Bayar sekarang atau kendaraan ditarik penagih. Balas STOP." }).includes("3:VETO"));
  assert.ok(rules({ segment: "DRIFTING", body: "Cicilan Rp 1.250.000 menunggu. Balas STOP." }).includes("4:VETO"));
});

test("no credit offer to a customer in payment difficulty (rule 1)", () => {
  assert.ok(rules({ segment: "DRIFTING", body: OK_OFFER }).includes("1:VETO"));
});

test("a credit offer must state approval and total cost, and must not promise approval (rule 8)", () => {
  const r = rules({ segment: "SETTLED", body: "Welcome-Back Offer untuk Anda, pasti disetujui. Balas STOP." });
  assert.ok(r.includes("8:VETO"));
  assert.equal(r.filter((x) => x === "8:REVISE").length >= 2, true);
});

test("an ALL CAPS word is named in the reason", () => {
  const issue = hardChecks({ segment: "NEW", subject: "PROMO spesial", body: "Info dari kami. Balas STOP." }).find((i) => i.rule === "voice");
  assert.match(issue.reason, /"PROMO"/);
  assert.match(issue.reason, /subject/);
});
