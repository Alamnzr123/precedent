// orchestrator/src/ui_server.mjs — the three review screens (Cycle Diff, Learning Review, Context Gate), read live
// from the campaign-ops Postgres in Meko. Listens on 127.0.0.1 only.
//
//   npm run ui     then open http://localhost:3000
//
// Writes: only the Learning Review buttons. Promote needs the precedent id typed back (one-way in Meko) and uses the
// owner key from .env, never an agent key. Nothing else on these screens changes data.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { pgConnect } from "./pg.mjs";
import { CONTRACTS, DATAPACKS } from "./contracts.mjs";
import { openReviewer, applyDecision, verifyPromoted, traceReview } from "./review_core.mjs";

const PORT = Number(process.env.UI_PORT || 3000);
const HTML = new URL("../../ui/index.html", import.meta.url);
const ops = await pgConnect("campaign-ops");

const num = (r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === "string" && /^-?\d+(\.\d+)?(e-?\d+)?$/.test(v) && !["id", "value", "pseudo_id"].includes(k) ? Number(v) : v]));

const safeJson = (t) => { try { return JSON.parse(t); } catch { return { value: t }; } };

async function state() {
  const q = async (sql, p = []) => (await ops.query(sql, p)).rows.map(num);
  const rate = async (where) => (await q(`SELECT count(*) AS n, avg(CASE WHEN o.converted THEN 1.0 ELSE 0 END) AS rate FROM sends s JOIN outcomes o ON o.send_id = s.id WHERE ${where}`))[0];
  const cycles = (await q("SELECT DISTINCT cycle FROM sends ORDER BY cycle")).map((r) => r.cycle);
  const last = cycles.at(-1) ?? 0;
  return {
    generated_at: new Date().toISOString(),
    cycles,
    rates: {
      c1: await rate("s.cycle = 1"),
      fresh: last >= 2 ? await rate(`s.cycle = ${last} AND s.prior_contacts_on_channel = 0 AND s.pseudo_id IN (SELECT pseudo_id FROM audience WHERE cohort = 'B')`) : null,
      recontact: last >= 2 ? await rate(`s.cycle = ${last} AND s.pseudo_id IN (SELECT pseudo_id FROM audience WHERE cohort = 'A')`) : null,
    },
    explore_share: last ? (await q(`SELECT avg(CASE WHEN arm = 'explore' THEN 1.0 ELSE 0 END) AS share FROM sends WHERE cycle = ${last}`))[0].share : null,
    decisions: (await q(`SELECT id, cycle, agent, kind, segment, choice, rationale, cited_precedents, meko_trace_ref, created_at
      FROM decisions WHERE kind IN ('angle', 'channel', 'slot', 'plan', 'review', 'veto') ORDER BY cycle, id`))
      .map((d) => ({ ...d, choice: typeof d.choice === "string" ? safeJson(d.choice) : d.choice })),
    precedents: await q("SELECT * FROM precedents ORDER BY id"),
    messages: await q(`SELECT kind, count(*) AS n FROM decisions WHERE kind IN ('message', 'veto') GROUP BY kind`),
    contracts: CONTRACTS,
    datapacks: DATAPACKS,
    denials: await q("SELECT at, agent, datapack, action, reason FROM context_denials ORDER BY at DESC LIMIT 20"),
    denial_count: (await q("SELECT count(*) AS n FROM context_denials"))[0].n,
    meko_denial_count: (await q("SELECT count(*) AS n FROM context_denials WHERE reason LIKE 'refused by Meko itself%'"))[0].n,
  };
}

async function review(body) {
  const { id, action, confirm, note } = body;
  if (!["promote", "reject"].includes(action)) return { status: 400, error: "action must be promote or reject" };
  const p = (await ops.query("SELECT * FROM precedents WHERE id = $1", [id])).rows[0];
  if (!p) return { status: 404, error: `no precedent ${id}` };
  if (p.status !== "candidate") return { status: 409, error: `${id} is ${p.status}; only candidates can be reviewed` };
  if (action === "promote" && confirm !== id) return { status: 400, error: `type ${id} to confirm the promotion` };
  const reviewer = await openReviewer();
  try {
    await applyDecision({ ops, reviewer, p, action, note: note ?? "", humanConfirmed: action === "promote" && confirm === id });
    let verified = null;
    if (action === "promote") verified = (await verifyPromoted(reviewer, [id])).get(id);
    await traceReview(reviewer, [{ p, action }], "ui");
    return { status: 200, ok: true, verified };
  } finally {
    await reviewer.close();
  }
}

const server = createServer(async (req, res) => {
  const send = (status, type, body) => { res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" }); res.end(body); };
  try {
    if (req.method === "GET" && (req.url === "/" || req.url.startsWith("/#"))) return send(200, "text/html; charset=utf-8", readFileSync(HTML));
    if (req.method === "GET" && req.url === "/api/state") return send(200, "application/json", JSON.stringify(await state()));
    if (req.method === "POST" && req.url === "/api/review") {
      if (!["localhost", "127.0.0.1"].includes(new URL(`http://${req.headers.host}`).hostname)) return send(403, "application/json", '{"error":"local only"}');
      let raw = "";
      for await (const chunk of req) { raw += chunk; if (raw.length > 10000) return send(413, "application/json", '{"error":"too large"}'); }
      const out = await review(JSON.parse(raw || "{}"));
      return send(out.status, "application/json", JSON.stringify(out));
    }
    send(404, "text/plain", "not found");
  } catch (err) {
    console.error(err);
    send(500, "application/json", JSON.stringify({ error: err.message, detail: err.detail ?? null }));
  }
});
server.listen(PORT, "127.0.0.1", () => console.log(`Precedent UI: http://localhost:${PORT}  (Ctrl+C to stop)`));
