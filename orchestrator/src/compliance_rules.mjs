// orchestrator/src/compliance_rules.mjs: the compliance checks that code enforces without judgement.
// The Compliance Guard (Gemini) reviews wording on top of these; a model cannot talk its way past them.
// Rule numbers refer to brand-kit/03-compliance-and-responsible-lending.md. Tested in test/compliance.test.mjs.
export const CREDIT_PRODUCTS = /top.?up|welcome.?back|pinjaman|pembiayaan baru|tambahan dana/i;

export function hardChecks(v) {
  const issues = [];
  const all = `${v.subject ?? ""} ${v.body ?? ""}`;
  if ((v.body ?? "").length > 300) issues.push({ rule: "voice", verdict: "REVISE", reason: `body is ${v.body.length} characters (max 300 for WhatsApp/SMS)` });
  if (!/stop|berhenti|opt.?out/i.test(v.body ?? "")) issues.push({ rule: 7, verdict: "REVISE", reason: "no opt-out in the message" });
  if (/denda|hukum|pengadilan|sita|tarik(an)? kendaraan|penagih|debt collector/i.test(all))
    issues.push({ rule: 3, verdict: "VETO", reason: "threat, penalty or consequence wording" });
  if (/telat|terlambat|tunggak|menunggak|jatuh tempo lewat/i.test(all))
    issues.push({ rule: 4, verdict: "REVISE", reason: "mentions lateness or overdue status; say what to do instead" });
  if (/rp\s?\d|\d+\.\d{3}/i.test(all)) issues.push({ rule: 4, verdict: "VETO", reason: "states an amount" });
  // Name the exact word, so the Copywriter's revision can fix it (it may sit in the subject line).
  const caps = [...new Set(all.match(/\b[A-Z]{5,}\b/g) ?? [])].filter((w) => !["AUTODEBIT", "STOP", "WHATSAPP", "QRIS"].includes(w));
  if (caps.length) issues.push({ rule: "voice", verdict: "REVISE", reason: `ALL CAPS word(s) ${caps.map((w) => `"${w}"`).join(", ")}${v.subject && caps.some((w) => v.subject.includes(w)) ? " in the subject" : ""}: write them in normal case` });
  if (/!!/.test(all)) issues.push({ rule: "voice", verdict: "REVISE", reason: "exclamation chain (\"!!\"): use one or none" });
  if (["DRIFTING", "ARREARS"].includes(v.segment) && CREDIT_PRODUCTS.test(all)) issues.push({ rule: 1, verdict: "VETO", reason: "credit offer to a customer in payment difficulty" });
  if (CREDIT_PRODUCTS.test(all) && !/persetujuan kredit|credit approval/i.test(all)) issues.push({ rule: 8, verdict: "REVISE", reason: "credit offer without the phrase: add \"sesuai persetujuan kredit\"" });
  if (CREDIT_PRODUCTS.test(all) && !/total biaya|biaya total|rincian biaya/i.test(all)) issues.push({ rule: 8, verdict: "REVISE", reason: "credit offer does not point to the total cost: add the exact phrase \"cek total biaya di aplikasi\"" });
  if (/pasti disetujui|dijamin disetujui|guaranteed/i.test(all)) issues.push({ rule: 8, verdict: "VETO", reason: "guaranteed-approval claim" });
  const sure = [...new Set((all.match(/\b(berhak|pasti|dijamin)\b/gi) ?? []).map((w) => w.toLowerCase()))];
  if (CREDIT_PRODUCTS.test(all) && sure.length) issues.push({ rule: 8, verdict: "REVISE", reason: `wording implies approval is guaranteed: remove ${sure.map((w) => `"${w}"`).join(", ")} (for example write "dapat mengajukan" instead of "berhak")` });
  return issues;
}
