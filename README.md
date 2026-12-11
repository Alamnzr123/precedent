# Precedent: campaign agents that decide by precedent

Built on **Meko** (the context engine by YugabyteDB) for **ContextCon, Challenge 04: Campaigns That Know the Customer**.

Six agents plan, write, check and measure lifecycle campaigns for a fictional vehicle-financing company. Every decision is
recorded with its reasoning. After results arrive, an Analyst proposes **candidate precedents**, each with the exact SQL
that proves it. A **human** reviews them, and only promoted precedents enter Meko shared memory. In the next cycle the
Strategist must **cite or overrule** every promoted precedent, and the system is allowed to **challenge** its own
earlier learnings when new evidence disagrees.

Customers, brand and data are **fictional and simulated**. Customers in payment difficulty never receive credit offers.

## Why I built this

I worked as a business analyst at a vehicle-leasing company in Laos, where I rebuilt the daily sales report so the COO
could trust the same-day numbers. The lesson I took from it: a number only gets used when people can see where it came
from. Precedent applies that to campaign decisions. Every decision cites the evidence behind it, a person approves what
the team learns, and the team is allowed to find out that it was wrong. The fictional company here is a vehicle-financing
business because that is the industry I know.

## Results on Meko (live run, 7 December 2026)

| What                      | Result                                                                                                                                                                                                      |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cycle 1, fully randomized | 14,767 sends; the Analyst proposed 11 candidate precedents (P-001 to P-011), each with its SQL evidence                                                                                                     |
| Human review              | 7 promoted to Meko shared memory, 4 kept as candidates (low confidence, z below 2.5)                                                                                                                        |
| Cycle 2, fresh cohort     | conversion **6.63% to 10.19%** (+54%, n = 9,685), with 15% of sends still exploring                                                                                                                         |
| Citations                 | **7 of 7** cycle-2 changes cite a promoted precedent; code rejects a plan that skips one or uses a candidate                                                                                                |
| Self-correction           | P-007 (WhatsApp for drifting customers) was **challenged**: re-contact on the same channel converted at x0.48 (z -7.7). The narrower P-012 "first contact only" (n = 2,424, z 7.7) was promoted for cycle 3 |
| Compliance                | 20 of 20 messages approved after review; drifting customers never get a credit offer; up to two revision rounds                                                                                             |
| Context gate              | the copy agents run as a second Meko user; Meko itself refuses customer-vault and refuses writes to brand-kit (`npm run gate:probe`: 12 of 12 OK)                                                           |
| Tokens                    | Strategist prompt 1,297 tokens with Meko vs 5,927 when stuffing the whole kit and all precedents (4.6x), about 330,000 with raw data                                                                        |

The lift is a property of the simulator (`sim/world.mjs`), which has a hidden response model. It shows the loop finds and
uses real signal; it is **not** a claim about real-world campaigns.

## Proof: did the agents find the truth?

Because the customers are simulated, the hidden response model is known (`sim/world.mjs`). The agents never read it;
they had to rediscover it through SQL in Meko. `npm run truth` scores every precedent against it and writes
`docs/ground-truth.md` (`npm run truth -- --offline` rebuilds cycle 1 from the seeds, no account needed).

| Check                                                                        | Result                                                                                                                                                                                                        |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cycle-1 candidates that are real planted effects (planted lift +10% or more) | **10 of 11**                                                                                                                                                                                                  |
| Candidates pointing the wrong way                                            | **0**                                                                                                                                                                                                         |
| Strong planted effects (+20% or more) found in one randomized cycle          | **8 of 10** (missed: SETTLED on WhatsApp, DRIFTING on SMS)                                                                                                                                                    |
| P-007 challenge                                                              | planted repeat-contact penalty x0.50; the agents measured **x0.48**                                                                                                                                           |
| Human review                                                                 | 7 of the 8 precedents a human promoted (P-001 to P-007, then P-012) are real; P-004 (NEW, evening) is real but small (+6% planted, +64% observed), which is why promoted precedents are re-tested every cycle |
| What the review left on the table                                            | the 4 low-confidence candidates kept back (z below 2.5) are all real, including the strongest planted effect, DISCIPLINED + reward (+53%)                                                                     |

The last two rows are the honest trade-off: a strict human review avoided one weak effect and delayed four real ones.

## How it works

```
                    contracts.mjs + one Meko user per role
Strategist ─┐                                  ┌─ customer-vault  customer records, Postgres in Meko AMP   ← Segmenter only
Segmenter ──┤                                  │
Copywriter ─┼── ContextGate ── Meko MCP ───────┼─ brand-kit       voice, products, compliance rules       ← read only
Channel ────┤   (code)         (enforced)      │
Compliance ─┤                                  └─ campaign-ops    decisions, sends, outcomes, precedents,
Analyst ────┘                                                     memory, traces, artifacts (Postgres in Meko AMP)
```

1. **Segmenter** reads customer-vault (the only agent with its database credentials) and writes pseudonymous audiences to campaign-ops.
2. **Strategist** recalls promoted precedents with `memory_get_all(promoted=true)`, cross-checks them against SQL, and must follow or overrule each one with a reason. Consent is never accepted as a reason, because the Channel planner enforces it in code.
3. **Copywriter** writes one message per segment and angle from brand-kit chunks (`knowledgebase_search`). It never sees customer data.
4. **Compliance Guard** reviews every message: an LLM review against the brand-kit rules plus hard checks in code (opt-out, no amounts, no threats, no lateness wording, no credit offers to drifting customers, "sesuai persetujuan kredit" and "cek total biaya di aplikasi" on every credit offer). REVISE goes back to the Copywriter, VETO is final.
5. **Channel planner** sends only on channels the customer consented to.
6. **Analyst** tests every lever with a two-proportion z-test in SQL (`db/campaign_ops.sql`), stores the query with each candidate, and challenges a promoted precedent only when the opposite result is significant (z of -2 or lower).
7. **A human** promotes or rejects candidates in the Learning Review screen or `npm run review`. Promotion is one-way in Meko, so the screen asks you to type the precedent id.

## Meko features used

| Meko                                               | In Precedent                                                                                                                        |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Datapacks and sharing (Owner, Contributor, Viewer) | Three datapacks; the copy agents' Meko user is Viewer on brand-kit, Contributor on campaign-ops and has no access to customer-vault |
| AMP Postgres clusters                              | customer-vault and campaign-ops each run their own cluster inside their datapack (`npm run amp`)                                    |
| Conversations and messages                         | One conversation per agent per cycle; every decision written as a trace with reasoning and plan                                     |
| Memory (`memory_add`, read back)                   | Candidate precedents, written by the Analyst and verified by reading them back                                                      |
| `memory_promote` and `memory_get_all(promoted)`    | Human-approved precedents become shared memory that the Strategist recalls                                                          |
| Knowledge base search                              | Brand voice, product sheet and compliance rules for the Strategist, Copywriter and Compliance Guard                                 |
| Artifacts                                          | Evidence per cycle, the copy library and the token report, stored with their content hash                                           |
| `track_token_usage`                                | Every LLM call is logged per agent                                                                                                  |

## Screens

`npm run ui` opens http://localhost:3000 (bound to 127.0.0.1):

- **Cycle Diff**: cycle 1 vs cycle 2, every change with its precedent, evidence and status (followed, challenged).
- **Learning Review**: candidates with n, rate, lift, z and the evidence query; promote, keep or reject.
- **Context Gate**: the contract matrix and every denied attempt, split into refusals by Meko itself and by our code.

## Run it yourself

Requirements: Node 22.9 or newer, a free Meko account (plus a second one for the isolation test), and an LLM key
(Gemini, or any OpenAI-compatible provider such as Groq).

```bash
npm install
npm run sim                 # no account needed: does the loop beat random on the synthetic world?
npm run check:sql           # no account needed: do the SQL views match the JS reference?
npm test                    # no account needed: 19 tests
npm run truth -- --offline  # no account needed: score cycle 1 against the hidden model
cp .env.example .env        # fill in MEKO_API_KEY and an LLM key
npm run spike               # prints your datapacks and their ids; copy them into .env
```

In the Meko portal: create the datapacks `customer-vault`, `brand-kit` and `campaign-ops`, and upload the three files in
`brand-kit/` to the brand-kit knowledge base. Then:

```bash
npm run amp -- create customer-vault 0.25 2Gi    # Postgres cluster reachable only from your IP
npm run amp -- create campaign-ops 0.25 2Gi
npm run amp                                       # copy each endpoint address into MEKO_PG_*_ADDR
npm run db:load                                   # schemas + 30,000 fictional customers
npm run llm:check
npm run cycle1                                    # explore, measure, propose candidates
npm run review                                    # or use the Learning Review screen
npm run cycle2                                    # cite or overrule, then measure again
npm run creative -- --cycle 2                     # copy library + compliance review
npm run ui
```

Optional, to prove isolation at the Meko level: share brand-kit (Viewer) and campaign-ops (Contributor) with a second
Meko user, put its key in `MEKO_API_KEY_COPYWRITER`, `_CHANNEL`, `_COMPLIANCE` and `_STRATEGIST`, then run
`npm run gate:probe`. `npm run tokens` writes `docs/token-comparison.md`.

If the database connection drops after your home IP changes: `npm run amp -- check`, then `npm run amp -- reopen <datapack>`
(new endpoint for your current IP; data and password stay).

## Tests

`npm test` runs 19 tests with Node's built-in test runner, no account needed: segment rules and seeds, the z-test against a
hand calculation, the SQL views against the JavaScript reference, the deterministic compliance rules (opt-out, threats,
amounts, no credit offers to drifting customers, rule-8 wording), the context contracts (only the Segmenter can read
customer-vault, read-only grants cannot write), and the ground-truth checks above.

## Repository

| Path                | What                                                                                            |
| ------------------- | ----------------------------------------------------------------------------------------------- |
| `sim/`              | Synthetic world with a hidden response model, self-check, SQL parity test, ground-truth scoring |
| `db/`               | Schemas, segment view, lift and z-score views, repeat-contact view                              |
| `brand-kit/`        | Brand voice, product sheet, compliance and responsible-lending rules                            |
| `orchestrator/src/` | Agents, Meko client, contracts and gate, AMP tools, review, UI server, probes                   |
| `ui/index.html`     | The three screens                                                                               |
| `test/`             | 19 tests (`npm test`)                                                                           |
| `docs/`             | Token comparison, ground-truth check                                                            |

Not verified: the Dockerfile and docker-compose.yml were written but not run.

## Rules we hold ourselves to

- Persistence is control flow: code writes to Meko and SQL, never the model on its own; every memory write is read back.
- Causal claims come only from randomized (`arm = 'explore'`) sends; repeat-contact comparisons stay within one cohort.
- A candidate is never used; only human-promoted precedents steer the agents.
- Customer data stays in customer-vault: no other agent, and no LLM call, receives it.

## Status and limits

- Customers, outcomes and the company are simulated. The loop is proven against the simulator's hidden model, not against real customers.
- One randomized cycle with 14,767 sends finds most strong effects but misses some (2 of 10 above).
- The Copywriter and Compliance Guard use an LLM, so their wording can differ between runs; the hard rules in `orchestrator/src/compliance_rules.mjs` do not.
- Running it needs a Meko account and an LLM key. `npm run sim`, `npm run check:sql`, `npm test` and `npm run truth -- --offline` do not.
