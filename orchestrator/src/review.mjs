// orchestrator/src/review.mjs — Learning Review: a HUMAN decides what becomes shared memory.
//
//   npm run review            go through every candidate: [p]romote / [k]eep as candidate / [r]eject
//   npm run review -- --list  only show candidates and their evidence
//
// Promote = Meko memory_promote: one-way, no rollback, only datapack owners/maintainers. It runs with YOUR key
// (MEKO_API_KEY), never an agent key, and only after you type PROMOTE. Reject = the memory text is overwritten
// with a REJECTED note so agents that recall it see it must not be used. Every decision is written to
// campaign-ops (decisions table + a Meko trace), so the Learning Review screen can show who decided what.
import { createInterface } from "node:readline";
import { stdin, stdout } from "node:process";
import { openReviewer, applyDecision, verifyPromoted, traceReview } from "./review_core.mjs";
import { pgConnect } from "./pg.mjs";

const LIST_ONLY = process.argv.includes("--list");
const pct = (x) => `${(Number(x) * 100).toFixed(1)}%`;
const ops = await pgConnect("campaign-ops");
const cands = (await ops.query("SELECT * FROM precedents WHERE status = 'candidate' ORDER BY id")).rows;
if (!cands.length) { console.log("No candidates waiting for review."); await ops.end(); process.exit(0); }

function show(p) {
  const z = Number(p.z);
  console.log(`\n${p.id}  ${p.segment} · ${p.lever} = ${p.value}${z < 2.5 ? "   [low confidence]" : ""}`);
  const refined = /first contact only/.test(p.value);
  const basis = refined ? "re-contacted customers: first vs repeat contact on this channel" : "randomized arm";
  console.log(`      n=${p.n}  rate ${pct(p.rate)}  lift ${Number(p.lift) >= 0 ? "+" : ""}${(Number(p.lift) * 100).toFixed(0)}%  z ${z.toFixed(1)}  (cycle ${p.created_cycle}, ${basis})`);
  console.log(`      evidence: ${p.evidence_sql.replace(/\s+/g, " ")}`);
}

if (LIST_ONLY) { cands.forEach(show); await ops.end(); process.exit(0); }

// Line queue: works the same when typing and when answers are piped in.
const rl = createInterface({ input: stdin });
const lines = [];
const waiters = [];
let closed = false;
rl.on("line", (l) => (waiters.length ? waiters.shift()(l) : lines.push(l)));
rl.on("close", () => { closed = true; while (waiters.length) waiters.shift()(null); });
rl.question = (q) => {
  stdout.write(q);
  if (lines.length) return Promise.resolve(lines.shift());
  if (closed) return Promise.resolve(null);
  return new Promise((r) => waiters.push(r));
};
const ask = async (q) => {
  const l = await rl.question(q);
  if (l === null) { console.log("\n(input ended)"); return "q"; }
  return l;
};
const decisions = [];
console.log(`${cands.length} candidates. Promotion is one-way: promote only what you would defend in front of the team.`);
for (const p of cands) {
  show(p);
  let a = "";
  while (!["p", "k", "r", "q"].includes(a)) a = (await ask("      [p]romote  [k]eep as candidate  [r]eject  [q]uit > ")).trim().toLowerCase();
  if (a === "q") break;
  const note = a === "r" ? ((await rl.question("      reason (optional) > ")) ?? "").trim() : "";
  decisions.push({ p, action: { p: "promote", k: "keep", r: "reject" }[a], note });
}

const promote = decisions.filter((d) => d.action === "promote");
const reject = decisions.filter((d) => d.action === "reject");
console.log(`\nSummary: promote ${promote.length}, keep ${decisions.filter((d) => d.action === "keep").length}, reject ${reject.length}.`);
if (promote.length) {
  console.log(`To promote: ${promote.map((d) => d.p.id).join(", ")}. This cannot be rolled back.`);
  const ok = ((await rl.question("Type PROMOTE to confirm (anything else cancels the promotions) > ")) ?? "").trim();
  if (ok !== "PROMOTE") {
    console.log("Promotions cancelled; those candidates stay candidates.");
    promote.forEach((d) => { d.action = "keep"; });
  }
}
rl.close();
const toApply = decisions.filter((d) => d.action !== "keep");
if (!toApply.length) { console.log("Nothing to write."); await ops.end(); process.exit(0); }

const reviewer = await openReviewer();
const done = [];
for (const d of toApply) {
  try {
    await applyDecision({ ops, reviewer, p: d.p, action: d.action, note: d.note, humanConfirmed: d.action === "promote" });
    done.push(d);
    console.log(`OK    ${d.p.id} ${d.action === "promote" ? "promoted to shared memory" : "rejected"}`);
  } catch (err) {
    console.log(`FAIL  ${d.p.id} ${d.action}: ${err.message} ${JSON.stringify(err.detail ?? "").slice(0, 200)}`);
  }
}
const promotedIds = done.filter((d) => d.action === "promote").map((d) => d.p.id);
if (promotedIds.length) {
  try {
    for (const [id, ok] of await verifyPromoted(reviewer, promotedIds)) {
      console.log(`${ok ? "OK  " : "WARN"}  read-back: ${id} ${ok ? "found in promoted memories" : "not found in promoted memories yet (check the Meko portal)"}`);
    }
  } catch (err) {
    console.log(`WARN  read-back of promoted memories failed: ${err.message}`);
  }
}
await traceReview(reviewer, done, "cli");
await reviewer.close();
await ops.end();
console.log("\nDone. Promoted precedents are what the Strategist must cite or overrule in the next cycle.");
