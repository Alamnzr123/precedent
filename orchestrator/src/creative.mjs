// orchestrator/src/creative.mjs — Copywriter + Compliance Guard for one cycle (Gemini).
//
//   npm run creative             messages for cycle 1 (one per segment x angle used in the cycle)
//   npm run creative -- --cycle 2
//
// Context rules (ContextGate):
//   Copywriter  brand-kit (read: voice, products) + campaign-ops (write: copy library). Gets segment GOALS only,
//               never customer rows (data minimisation, compliance rule 9).
//   Compliance  brand-kit (read: hard rules) + campaign-ops (write: verdicts). Every VETO cites a rule number.
// Two layers of compliance: deterministic checks in code (cannot be talked out of) + Gemini review of the wording.
// Up to two revision rounds for REVISE items. Gemini calls per run: 2 to 4. Token usage is logged to Meko (track_token_usage).
import { ContextGate } from "./contracts.mjs";
import { pgConnect } from "./pg.mjs";
import { generate } from "./llm.mjs";
import { GOALS } from "../../sim/world.mjs";

const cycleArg = process.argv.indexOf("--cycle");
const CYCLE = cycleArg > 0 ? Number(process.argv[cycleArg + 1]) : 1;
const log = (agent, msg) => console.log(`${agent.padEnd(11)} ${msg}`);

const GOAL_TEXT = {
  NEW: "enrol in AutoDebit Easy (customers in their first months)",
  DISCIPLINED: "ask about Loyalty Top-Up (customers who always pay on time)",
  DRIFTING: "pay this month's instalment within 3 days, using the easiest way to pay (customers who sometimes pay late)",
  SETTLED: "start a new financing application with the Welcome-Back Offer (customers who fully paid off)",
};
const CREDIT_PRODUCTS = /top.?up|welcome.?back|pinjaman|pembiayaan baru|tambahan dana/i;

// ---- deterministic checks (the rules code can enforce without judgement) ------------------------------
function hardChecks(v) {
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
// Match a model answer to its item: by segment + angle (case and spacing ignored), else by position when the
// answer has exactly one entry per item (the prompts ask for "the same order").
// JSON mode returns an object, so a list can arrive as {items: [...]}, {reviews: [...]}, any other array field,
// or, for a single item, as that one object. Always hand back an array.
const asList = (out) => {
  if (Array.isArray(out)) return out;
  if (!out || typeof out !== "object") return [];
  const arr = Object.values(out).find(Array.isArray);
  if (arr) return arr;
  return "segment" in out || "verdict" in out || "body" in out ? [out] : [];
};
const norm = (x) => String(x ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
const pick = (answers, v, i, n) => answers.find((x) => norm(x.segment) === norm(v.segment) && norm(x.angle) === norm(v.angle)) ?? (answers.length === n ? answers[i] : undefined);
const worst = (a, b) => (["VETO", "REVISE", "APPROVE"].indexOf(a) <= ["VETO", "REVISE", "APPROVE"].indexOf(b) ? a : b);
const chunks = (res) => (res?.results ?? []).map((r) => r.chunk_text).join("\n---\n");

// ---- setup ---------------------------------------------------------------------------------------
const ops = await pgConnect("campaign-ops");
const gate = new ContextGate({
  onDeny: async (d) => {
    await ops.query("INSERT INTO context_denials (agent, datapack, action, reason) VALUES ($1,$2,$3,$4)", [d.agent, d.datapack, d.action, d.reason]);
    log(d.agent, `DENIED ${d.datapack} (${d.action}): ${d.reason}`);
  },
});
const combos = (await ops.query("SELECT DISTINCT segment, angle FROM sends WHERE cycle = $1 ORDER BY segment, angle", [CYCLE])).rows;
if (!combos.length) { console.log(`No sends for cycle ${CYCLE}. Run the cycle first.`); process.exit(1); }

// ---- Copywriter ----------------------------------------------------------------------------------
const cwKit = await gate.open("copywriter", "brand-kit", "read");
await cwKit.useConversation(`cycle ${CYCLE} copywriter brand-kit`, `precedent-c${CYCLE}-copywriter-kit`);
const voice = chunks(await cwKit.knowledgebaseSearch("brand voice principles, tone by segment, do and don't", { limit: 4 }));
const products = chunks(await cwKit.knowledgebaseSearch("product sheet: AutoDebit Easy, Loyalty Top-Up, Welcome-Back Offer, Payday Reminder", { limit: 3 }));
await cwKit.close();

const cwOps = await gate.open("copywriter", "campaign-ops", "write");
await cwOps.useConversation(`cycle ${CYCLE} copywriter`, `precedent-c${CYCLE}-copywriter`);
const compOps = await gate.open("compliance", "campaign-ops", "write");
await compOps.useConversation(`cycle ${CYCLE} compliance`, `precedent-c${CYCLE}-compliance`);

const tokenLog = [];
async function llm(agentMeko, name, args) {
  const r = await generate(args);
  tokenLog.push({ name, ...r.usage, model: r.model });
  await agentMeko.trackTokenUsage({ conversationId: agentMeko.conversationId, name, inputTokens: r.usage.input, outputTokens: r.usage.output, model: r.model });
  return r.data;
}

const CW_SYSTEM = `You are the Copywriter agent for Laju Pembiayaan, a fictional vehicle-financing company in Indonesia.
Write in Bahasa Indonesia. Follow the brand voice exactly. You only know segment goals, never customer data.
Each message: one idea, one clear next step, at most 300 characters, starts with "Halo {first_name}," and ends with the opt-out "Balas STOP untuk berhenti."
Never mention amounts, overdue status, penalties, or consequences. No ALL CAPS, no "!!".
Any financing offer (Loyalty Top-Up, Welcome-Back Offer) must contain the phrase "sesuai persetujuan kredit" and point to the costs with "cek total biaya di aplikasi". Never write "Anda berhak", "pasti", or anything that sounds like approval is guaranteed.
Never mention lateness ("telat", "terlambat") or overdue status; say what to do instead. DRIFTING customers never get credit offers.

BRAND VOICE (from the brand-kit datapack):
${voice}

PRODUCTS (from the brand-kit datapack):
${products}`;

const ANGLE_TEXT = {
  reward: "a benefit or reward for the customer",
  convenience: "how easy and quick the action is",
  urgency: "a time-bound reason to act now (without pressure, threats or countdowns)",
  empathy: "understanding and support, money can be stressful",
  social_proof: "many customers like them already do this",
};
const briefs = combos.map((c) => ({ segment: c.segment, angle: c.angle, goal: GOAL_TEXT[c.segment] ?? GOALS[c.segment], angle_means: ANGLE_TEXT[c.angle] }));
let library = await llm(cwOps, "copywriter: draft", {
  system: CW_SYSTEM,
  prompt: `Write one message for each brief. Return a JSON array of objects {segment, angle, subject, body}, in the same order.
"subject" is a short email subject (no sensitive details). "body" is the WhatsApp/SMS/email text.
Briefs:\n${JSON.stringify(briefs, null, 2)}`,
  temperature: 0.7,
});
library = asList(library);
library = briefs.map((b, i) => ({ ...b, ...(pick(library, b, i, briefs.length) ?? { subject: "", body: "" }), segment: b.segment, angle: b.angle }));
log("copywriter", `drafted ${library.length} messages (${combos.length} segment x angle combinations)`);

// ---- Compliance Guard ------------------------------------------------------------------------------
const cgKit = await gate.open("compliance", "brand-kit", "read");
await cgKit.useConversation(`cycle ${CYCLE} compliance brand-kit`, `precedent-c${CYCLE}-compliance-kit`);
const rules = chunks(await cgKit.knowledgebaseSearch("compliance hard rules and review outcomes APPROVE REVISE VETO", { limit: 4 }));
await cgKit.close();

const CG_SYSTEM = `You are the Compliance Guard for Laju Pembiayaan (fictional). Review customer messages against these rules.
Return verdict APPROVE, REVISE (fixable wording, give the rule number and a fix) or VETO (breaks a hard rule, give the rule number).
"rule" must be the rule NUMBER from the list (for example 8), or "voice" for brand-voice issues. Keep "reason" under 20 words.
Messages are written in Bahasa Indonesia. The Indonesian phrase "sesuai persetujuan kredit" fulfils rule 8 ("subject to credit approval"),
and "cek total biaya di aplikasi" fulfils "points to the total-cost information". Judge the meaning, not the exact English wording.
Be strict on hard rules, not on style.

RULES (from the brand-kit datapack):
${rules}`;

async function askReview(items) {
  const out = await llm(compOps, "compliance: review", {
    system: CG_SYSTEM,
    prompt: `Review each message. Return a JSON array {segment, angle, verdict, rule, reason, fix} in the same order.\n${JSON.stringify(items.map(({ segment, angle, subject, body }) => ({ segment, angle, subject, body })), null, 2)}`,
    temperature: 0,
  });
  return asList(out);
}
async function review(items) {
  let out = await askReview(items);
  // The model sometimes skips an item in a long list: ask once more for the missing ones only.
  const answers = items.map((v, i) => pick(out, v, i, items.length));
  const missing = items.filter((v, i) => !answers[i]);
  if (missing.length) {
    log("compliance", `${missing.length} message(s) got no review, asking again for those`);
    const again = await askReview(missing);
    missing.forEach((v, j) => { answers[items.indexOf(v)] = pick(again, v, j, missing.length); });
  }
  return items.map((v, i) => {
    const ai = answers[i] ?? { verdict: "REVISE", reason: "no review returned" };
    const hard = hardChecks(v);
    let verdict = String(ai.verdict ?? "REVISE").toUpperCase();
    if (!["APPROVE", "REVISE", "VETO"].includes(verdict)) verdict = "REVISE";
    for (const h of hard) verdict = worst(verdict, h.verdict);
    const ruleNo = (r) => (r === null || r === undefined ? "?" : /^\d+$/.test(String(r)) || r === "voice" ? r : (String(r).match(/\d+/) ?? ["?"])[0]);
    const reasons = [...hard.map((h) => `rule ${h.rule}: ${h.reason} (code check)`), ...(ai.verdict && String(ai.verdict).toUpperCase() !== "APPROVE" ? [`rule ${ruleNo(ai.rule)}: ${String(ai.reason ?? "").slice(0, 160)}`] : [])];
    return { ...v, verdict, reasons, fix: ai.fix ?? null };
  });
}

let reviewed = await review(library);
// Up to two revision rounds; only messages still marked REVISE go back. VETO is final.
for (let round = 1; round <= 2; round++) {
  const toRevise = reviewed.filter((v) => v.verdict === "REVISE");
  if (!toRevise.length) break;
  log("compliance", `${toRevise.length} message(s) need revision, sending back to the Copywriter (round ${round} of 2)`);
  let fixed = await llm(cwOps, "copywriter: revise", {
    system: CW_SYSTEM,
    prompt: `Rewrite these messages so they pass compliance. Fix every listed problem; when a problem names an exact phrase, include that phrase word for word. Keep segment, angle and goal, and stay under 300 characters. Return a JSON array {segment, angle, subject, body}.\n${JSON.stringify(toRevise.map(({ segment, angle, goal, subject, body, reasons, fix }) => ({ segment, angle, goal, subject, body, problems: reasons, suggested_fix: fix })), null, 2)}`,
    temperature: 0.4,
  });
  fixed = asList(fixed);
  const revised = toRevise.map((v, k) => ({ ...v, ...(pick(fixed, v, k, toRevise.length) ?? {}), segment: v.segment, angle: v.angle, revised: true }));
  const again = await review(revised);
  reviewed = reviewed.map((v) => again.find((x) => x.segment === v.segment && x.angle === v.angle) ?? v);
}

// ---- store: artifact + decisions + traces --------------------------------------------------------
const art = await cwOps.artifactPut({
  filename: `copy-library-c${CYCLE}.json`, contentType: "application/json",
  content: JSON.stringify({ cycle: CYCLE, messages: reviewed.map(({ segment, angle, subject, body, verdict, reasons, revised }) => ({ segment, angle, subject, body, verdict, reasons, revised: Boolean(revised) })) }, null, 2),
});
for (const v of reviewed) {
  await ops.query(`INSERT INTO decisions (id, cycle, agent, kind, segment, choice, rationale, cited_precedents)
    VALUES ($1,$2,$3,$4,$5,$6,$7,'none')
    ON CONFLICT (id) DO UPDATE SET agent = EXCLUDED.agent, kind = EXCLUDED.kind, choice = EXCLUDED.choice, rationale = EXCLUDED.rationale`,
    [`D-c${CYCLE}-msg-${v.segment}-${v.angle}`, CYCLE, v.verdict === "VETO" ? "compliance" : "copywriter", v.verdict === "VETO" ? "veto" : "message", v.segment,
      JSON.stringify({ angle: v.angle, subject: v.subject, body: v.body, verdict: v.verdict, artifact: art.content_hash }), v.reasons.join("; ") || "approved"]);
}
const count = (x) => reviewed.filter((v) => v.verdict === x).length;
await cwOps.conversationAddMessage({
  conversationId: cwOps.conversationId,
  input: `Write cycle ${CYCLE} messages for ${combos.length} segment x angle briefs`,
  output: `${reviewed.length} messages in copy library ${art.content_hash.slice(0, 12)}; ${count("APPROVE")} approved after review.`,
  reasoning: "Written from brand-kit voice and product sheet only; no customer data was available to this agent.",
  plan: ["Read brand voice and products from brand-kit", "Draft one message per brief", "Revise what Compliance sent back"],
  metadata: { cycle: CYCLE, artifact: art.content_hash },
});
await compOps.conversationAddMessage({
  conversationId: compOps.conversationId,
  input: `Review the cycle ${CYCLE} copy library`,
  output: `APPROVE ${count("APPROVE")}, REVISE ${count("REVISE")}, VETO ${count("VETO")}.`,
  reasoning: "Code checks enforce opt-out, no amounts, no threats and no credit offers to DRIFTING; Gemini reviews the wording against the brand-kit rules. Every VETO cites a rule number.",
  plan: ["Read hard rules from brand-kit", "Run code checks and wording review", "Write verdicts to campaign-ops"],
  metadata: { cycle: CYCLE, artifact: art.content_hash, approve: count("APPROVE"), revise: count("REVISE"), veto: count("VETO") },
});
await cwOps.close();
await compOps.close();

for (const v of reviewed) {
  log(v.verdict === "VETO" ? "compliance" : "copywriter", `${v.verdict.padEnd(7)} ${v.segment.padEnd(11)} ${v.angle.padEnd(12)} ${(v.body ?? "").slice(0, 70).replace(/\s+/g, " ")}...${v.reasons.length ? `\n            -> ${v.reasons.join("; ")}` : ""}`);
}
const tok = tokenLog.reduce((s, t) => ({ input: s.input + t.input, output: s.output + t.output }), { input: 0, output: 0 });
console.log(`\nCopy library for cycle ${CYCLE}: APPROVE ${count("APPROVE")}, REVISE ${count("REVISE")}, VETO ${count("VETO")}. Artifact ${art.content_hash.slice(0, 12)}.`);
console.log(`LLM: ${tokenLog.length} calls, ${tok.input} input + ${tok.output} output tokens (${tokenLog[0]?.model}). Logged to Meko with track_token_usage.`);
await ops.end();
