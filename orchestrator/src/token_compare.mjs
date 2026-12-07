// orchestrator/src/token_compare.mjs: how many tokens does Meko context save, and what stays out of the prompt?
//
//   npm run tokens
//
// Rebuilds the context of two real calls, three ways:
//   Strategist (plans cycle 2)   Meko: promoted precedents from shared memory + brand-kit chunks from knowledgebase_search
//                                Stuffed (aggregated): the whole brand kit + every precedent row + all cycle-1 lever stats
//                                Stuffed (raw): the whole brand kit + every cycle-1 send with its outcome
//   Copywriter (drafts copy)     Meko: brand-kit chunks + segment briefs (no customer data)
//                                Stuffed: the whole brand kit + briefs + the customer records of the audience
// Prompts that are safe to send are COUNTED by the LLM API itself (input tokens of a 1-token reply, or countTokens).
// Raw sends and customer records are never sent to the LLM (privacy, and they do not fit): those are ESTIMATED
// from their character count with the tokens-per-character ratio measured on the counted prompts.
// Writes docs/token-comparison.md and stores the same table as a Meko artifact in campaign-ops.
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { Meko } from "./meko.mjs";
import { mekoUrl, datapackId } from "./config.mjs";
import { pgConnect } from "./pg.mjs";
import { countInputTokens } from "./llm.mjs";
import { ANGLES, CHANNELS, SLOTS, SEGMENTS } from "../../sim/world.mjs";

const LEVERS = { angle: ANGLES, channel: CHANNELS, slot: SLOTS };
const ROOT = new URL("../../", import.meta.url);
const csv = (rows) => (rows.length ? [Object.keys(rows[0]).join(","), ...rows.map((r) => Object.values(r).map((v) => (v instanceof Date ? v.toISOString() : String(v ?? ""))).join(","))].join("\n") : "");

async function open(dp, agentId) {
  const m = await new Meko({ name: dp, url: mekoUrl(), apiKey: process.env.MEKO_API_KEY, agentId, datapackId: datapackId(dp) }).connect();
  await m.useConversation(`token comparison ${agentId}`, `precedent-token-compare-${agentId}-${dp}`);
  return m;
}
const chunks = (res) => (res?.results ?? []).map((r) => r.chunk_text).join("\n---\n");

// ---------------------------------------------------------------- gather context
const ops = await pgConnect("campaign-ops");
const kit = await open("brand-kit", "token-audit");
const rules = chunks(await kit.knowledgebaseSearch("tone by segment, what to avoid, compliance hard rules for offers", { limit: 4 }));
const voice = chunks(await kit.knowledgebaseSearch("brand voice principles, tone by segment, do and don't", { limit: 4 }));
const products = chunks(await kit.knowledgebaseSearch("product sheet: AutoDebit Easy, Loyalty Top-Up, Welcome-Back Offer, Payday Reminder", { limit: 3 }));
await kit.close();
const wholeKit = readdirSync(new URL("brand-kit/", ROOT)).filter((f) => f.endsWith(".md")).sort()
  .map((f) => `# ${f}\n${readFileSync(new URL(`brand-kit/${f}`, ROOT), "utf8")}`).join("\n\n");

const m = await open("campaign-ops", "token-audit");
const shared = JSON.stringify(await m.call("memory_get_all", { promoted: true, page_size: 100 }));
const allPrecedents = (await ops.query("SELECT * FROM precedents ORDER BY id")).rows;
const promoted = allPrecedents.filter((p) => p.status === "promoted" && shared.includes(p.id));
const candidates = allPrecedents.filter((p) => p.status === "candidate").map((p) => p.id);
const leverStats = (await ops.query("SELECT segment, lever, value, n, conv, round(rate::numeric, 4) AS rate, round(lift::numeric, 3) AS lift, round(z::numeric, 2) AS z FROM v_lever_lift WHERE cycle = 1 ORDER BY segment, lever, value")).rows;
const repeatStats = (await ops.query("SELECT segment, contact_type, n, round(rate::numeric, 4) AS rate FROM v_repeat_channel WHERE cycle = 1 ORDER BY segment, contact_type")).rows;
const rawSends = (await ops.query("SELECT s.id, s.pseudo_id, s.segment, s.angle, s.channel, s.slot, s.arm, s.prior_contacts_on_channel, o.converted FROM sends s JOIN outcomes o ON o.send_id = s.id WHERE s.cycle = 1 ORDER BY s.id")).rows;
const audience = (await ops.query("SELECT DISTINCT pseudo_id FROM sends WHERE cycle = 2")).rows.map((r) => r.pseudo_id);
const combos = (await ops.query("SELECT DISTINCT segment, angle FROM sends WHERE cycle = 2 ORDER BY segment, angle")).rows;

// Customer records of the cycle-2 audience: read only to count characters, never printed or sent anywhere.
let customerChars = 0, customerRows = 0;
try {
  const vault = await pgConnect("customer-vault");
  const r = await vault.query("SELECT * FROM customers WHERE pseudo_id = ANY($1)", [audience]);
  customerRows = r.rows.length;
  customerChars = csv(r.rows).length;
  await vault.end();
} catch (err) {
  console.log(`(customer-vault not reachable, copywriter stuffing estimate skipped: ${err.message.split("\n")[0]})`);
}

// ---------------------------------------------------------------- the prompts
const precedentBrief = promoted.map((p) => ({
  id: p.id, segment: p.segment, lever: p.lever, value: p.value, n: p.n,
  rate: Number(Number(p.rate).toFixed(4)), lift: Number(Number(p.lift).toFixed(2)), z: Number(Number(p.z).toFixed(1)),
}));
const strategistHead = `You are the Strategist agent of a campaign team for Laju Pembiayaan (fictional vehicle financing).
You plan cycle 2. The rule of this team: every PROMOTED precedent must be either followed ("follow") or explicitly
overruled ("overrule") with a reason grounded in evidence or the brand/compliance rules. You may NOT use candidate
precedents (${candidates.join(", ") || "none"}): they have not been approved by a human. Levers without a promoted
precedent stay randomized. Segments: ${SEGMENTS.join(", ")}. Levers and allowed values: ${JSON.stringify(LEVERS)}.
Facts you must respect: consent is always enforced by the Channel planner in code (a customer is only messaged on a
channel they consented to), so consent is never a reason to overrule. Overrule only when following would break a
brand or compliance rule (name it) or when the evidence is too weak (say why, with the numbers). Otherwise follow.`;
const ask = `Return JSON {"decisions": [{"precedent_id", "segment", "lever", "value", "stance": "follow" | "overrule", "reason"}]}
with exactly one entry per promoted precedent. "reason" is one sentence that cites the numbers.`;

const S = {
  strategistMeko: {
    system: `${strategistHead}\n\nBrand and compliance rules (brand-kit datapack):\n${rules}`,
    prompt: `Promoted precedents:\n${JSON.stringify(precedentBrief, null, 2)}\n\n${ask}`,
  },
  strategistAgg: {
    system: `${strategistHead}\n\nBrand kit (all documents):\n${wholeKit}`,
    prompt: `All precedents (every status, with evidence):\n${JSON.stringify(allPrecedents, null, 2)}\n\nCycle-1 lever statistics:\n${csv(leverStats)}\n\nCycle-1 repeat-contact statistics:\n${csv(repeatStats)}\n\n${ask}`,
  },
};
const briefs = JSON.stringify(combos.map((c) => ({ segment: c.segment, angle: c.angle })), null, 2);
const cwHead = "You are the Copywriter agent for Laju Pembiayaan, a fictional vehicle-financing company in Indonesia. Write in Bahasa Indonesia.";
S.copyMeko = { system: `${cwHead}\n\nBRAND VOICE (brand-kit datapack):\n${voice}\n\nPRODUCTS (brand-kit datapack):\n${products}`, prompt: `Write one message for each brief. Return JSON.\nBriefs:\n${briefs}` };
S.copyStuffedNoCustomers = { system: `${cwHead}\n\nBrand kit (all documents):\n${wholeKit}`, prompt: `Write one message for each brief. Return JSON.\nBriefs:\n${briefs}` };

// ---------------------------------------------------------------- count
async function count(name) {
  const { system, prompt } = S[name];
  try {
    const r = await countInputTokens({ system, prompt });
    return { tokens: r.tokens, chars: system.length + prompt.length, how: "counted by the LLM API", model: r.model };
  } catch (err) {
    return { tokens: null, chars: system.length + prompt.length, how: `not counted (${err.message.slice(0, 60)})` };
  }
}
const res = {};
for (const k of Object.keys(S)) res[k] = await count(k);
const counted = Object.values(res).filter((r) => r.tokens);
const ratio = counted.length ? counted.reduce((a, r) => a + r.tokens, 0) / counted.reduce((a, r) => a + r.chars, 0) : 0.25;
for (const r of Object.values(res)) if (!r.tokens) { r.tokens = Math.round(r.chars * ratio); r.how = `estimated (${r.how})`; }

const rawChars = res.strategistAgg.chars + csv(rawSends).length;
res.strategistRaw = { tokens: Math.round(rawChars * ratio), chars: rawChars, how: "estimated, never sent" };
const cwStuffedChars = res.copyStuffedNoCustomers.chars + customerChars;
res.copyStuffed = customerChars ? { tokens: Math.round(cwStuffedChars * ratio), chars: cwStuffedChars, how: "estimated, never sent (customer data)" } : null;

await ops.end();

// ---------------------------------------------------------------- report
const fmt = (n) => (n == null ? "n/a" : Math.round(n).toLocaleString("en-US"));
const x = (a, b) => (a && b ? `${(b / a).toFixed(1)}x` : "");
const model = counted[0]?.model ?? "estimate";
const rows = [
  ["Strategist, cycle 2 plan", "Meko: promoted precedents + brand-kit chunks", res.strategistMeko, `${promoted.length} promoted precedents only; ${candidates.length} candidates never enter the prompt`],
  ["", "Stuffed: whole kit + all precedents + lever stats", res.strategistAgg, `${x(res.strategistMeko.tokens, res.strategistAgg.tokens)} the Meko prompt; candidates and challenged rows included`],
  ["", "Stuffed: whole kit + raw cycle-1 sends", res.strategistRaw, `${rawSends.length.toLocaleString("en-US")} sends; ${x(res.strategistMeko.tokens, res.strategistRaw.tokens)} the Meko prompt`],
  ["Copywriter, cycle 2 drafts", "Meko: brand-kit chunks + briefs, no customer data", res.copyMeko, "customer-vault is not in its contract"],
  ["", "Stuffed: whole kit + briefs (no customers)", res.copyStuffedNoCustomers, "the brand kit is small, so retrieval saves little here"],
  ...(res.copyStuffed ? [["", "Stuffed: + the audience's customer records", res.copyStuffed, `${customerRows.toLocaleString("en-US")} customer records with names and phone numbers in the prompt; ${x(res.copyMeko.tokens, res.copyStuffed.tokens)} the Meko prompt`]] : []),
];
console.log(`\nInput tokens per call (${model}; ratio ${ratio.toFixed(3)} tokens per character for estimates)\n`);
for (const [step, how, r, note] of rows) console.log(`${(step || "").padEnd(28)} ${how.padEnd(52)} ${fmt(r.tokens).padStart(10)}  ${r.how}${note ? `  | ${note}` : ""}`);

const md = `# Token comparison: Meko context vs stuffing the prompt

Generated ${new Date().toISOString()} by \`npm run tokens\` from the live campaign-ops data. Model: ${model}.
Counted rows are the input tokens reported by the LLM API for that exact prompt. Estimated rows were never sent
(raw data does not fit, and customer data must not leave the vault); they use the measured ratio of
${ratio.toFixed(3)} tokens per character.

| Call | Context | Input tokens | How | Note |
|---|---|---:|---|---|
${rows.map(([step, how, r, note]) => `| ${step} | ${how} | ${fmt(r.tokens)} | ${r.how} | ${note} |`).join("\n")}

What this shows:
- The Strategist reads ${promoted.length} human-promoted precedents from Meko shared memory instead of the whole history. Candidates (${candidates.length}) and the raw ${rawSends.length.toLocaleString("en-US")} sends stay out of the prompt.
- The Copywriter never receives customer records: Meko refuses customer-vault for its user (see \`npm run gate:probe\`). Stuffing the audience's records would add ${fmt(res.copyStuffed ? res.copyStuffed.tokens - res.copyStuffedNoCustomers.tokens : null)} tokens of personal data to every call.
- Where the source is small (the brand kit), retrieval saves little. The saving comes from memory (precedents instead of history) and from the gate (no customer data), not from chunking alone.
`;
mkdirSync(new URL("docs/", ROOT), { recursive: true });
writeFileSync(new URL("docs/token-comparison.md", ROOT), md);
try {
  const a = await m.artifactPut({ filename: "token-comparison.md", content: md, conversationId: m.conversationId });
  console.log(`\nSaved docs/token-comparison.md and Meko artifact ${String(a?.content_hash ?? a?.hash ?? "").slice(0, 12)}`);
} catch (err) {
  console.log(`\nSaved docs/token-comparison.md (Meko artifact failed: ${err.message})`);
}
await m.close();
