-- db/campaign_ops.sql — datapack `campaign-ops` (shared working context for ALL agents).
-- Only pseudonymous ids live here. Narrative memory/learnings/artifacts/traces live in Meko itself;
-- these tables are the structured twin that SQL analysis and the Cycle Diff UI join against.

CREATE TABLE IF NOT EXISTS audience (
  pseudo_id TEXT PRIMARY KEY,
  segment   TEXT NOT NULL,
  cohort    TEXT                       -- synthetic harness only
);

CREATE TABLE IF NOT EXISTS audience_channel (
  pseudo_id TEXT NOT NULL REFERENCES audience(pseudo_id),
  channel   TEXT NOT NULL,
  PRIMARY KEY (pseudo_id, channel)
);

-- One row per planned decision (what the agents chose and why). Mirrors the Meko conversation trace.
CREATE TABLE IF NOT EXISTS decisions (
  id                TEXT PRIMARY KEY,                -- e.g. D-c2-NEW-angle
  cycle             INT  NOT NULL,
  agent             TEXT NOT NULL,                   -- strategist | segmenter | copywriter | channel | compliance | analyst
  kind              TEXT NOT NULL,                   -- segment | angle | channel | slot | veto | message
  segment           TEXT,
  choice            JSONB,
  rationale         TEXT,
  cited_precedents  TEXT,                            -- comma-separated precedent ids (or 'none')
  meko_trace_ref    TEXT,                            -- conversation/message id in Meko
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sends (
  id                          BIGSERIAL PRIMARY KEY,
  cycle                       INT  NOT NULL,
  pseudo_id                   TEXT NOT NULL REFERENCES audience(pseudo_id),
  segment                     TEXT NOT NULL,
  angle                       TEXT NOT NULL,
  channel                     TEXT NOT NULL,
  slot                        TEXT NOT NULL,
  arm                         TEXT NOT NULL CHECK (arm IN ('explore', 'exploit')),  -- only 'explore' is randomized => causal reads
  decision_id                 TEXT REFERENCES decisions(id),
  prior_contacts_on_channel   INT  NOT NULL DEFAULT 0,
  sent_at                     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS outcomes (
  send_id     BIGINT PRIMARY KEY REFERENCES sends(id),
  converted   BOOLEAN NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- A precedent = a decision + the evidence that it worked (or didn't). Lifecycle is human-gated.
CREATE TABLE IF NOT EXISTS precedents (
  id               TEXT PRIMARY KEY,                 -- e.g. P-007
  segment          TEXT NOT NULL,
  lever            TEXT NOT NULL CHECK (lever IN ('angle', 'channel', 'slot')),
  value            TEXT NOT NULL,
  n                INT  NOT NULL,
  rate             NUMERIC,
  lift             NUMERIC,
  z                NUMERIC,
  status           TEXT NOT NULL DEFAULT 'candidate'
                   CHECK (status IN ('candidate', 'promoted', 'challenged', 'retired', 'rejected')),
  evidence_sql     TEXT,                             -- the exact query that produced the numbers
  evidence_artifact TEXT,                            -- Meko artifact id (versioned result snapshot)
  meko_memory_id   TEXT,                             -- memory id before promotion
  created_cycle    INT  NOT NULL,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Context Contract audit: every attempt an agent made to touch a datapack it is not allowed to.
CREATE TABLE IF NOT EXISTS context_denials (
  id        BIGSERIAL PRIMARY KEY,
  at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  agent     TEXT NOT NULL,
  datapack  TEXT NOT NULL,
  action    TEXT NOT NULL,
  reason    TEXT NOT NULL
);

-- ---- analysis views --------------------------------------------------------------------------
-- Mirrored 1:1 by sim/stats.mjs :: leverStats (checked by `npm run check:sql`).
-- Causal reads: use rows with arm = 'explore' only (levers are randomized there).

CREATE OR REPLACE VIEW v_lever_obs AS
SELECT s.cycle, s.arm, s.segment, 'angle'   AS lever, s.angle   AS value, CAST(o.converted AS INTEGER) AS c
FROM sends s JOIN outcomes o ON o.send_id = s.id
UNION ALL
SELECT s.cycle, s.arm, s.segment, 'channel' AS lever, s.channel AS value, CAST(o.converted AS INTEGER) AS c
FROM sends s JOIN outcomes o ON o.send_id = s.id
UNION ALL
SELECT s.cycle, s.arm, s.segment, 'slot'    AS lever, s.slot    AS value, CAST(o.converted AS INTEGER) AS c
FROM sends s JOIN outcomes o ON o.send_id = s.id;

-- Each arm vs the rest of its lever (same cycle, arm type, segment). Two-proportion z-test, pooled variance.
CREATE OR REPLACE VIEW v_lever_lift AS
WITH arm_stats AS (
  SELECT cycle, arm, segment, lever, value, COUNT(*) AS n, SUM(c) AS conv
  FROM v_lever_obs GROUP BY cycle, arm, segment, lever, value
), totals AS (
  SELECT cycle, arm, segment, lever, SUM(n) AS n_all, SUM(conv) AS conv_all
  FROM arm_stats GROUP BY cycle, arm, segment, lever
)
SELECT a.cycle, a.arm, a.segment, a.lever, a.value, a.n, a.conv,
       a.conv * 1.0 / a.n AS rate,
       (a.conv * 1.0 / a.n) / NULLIF((t.conv_all - a.conv) * 1.0 / NULLIF(t.n_all - a.n, 0), 0) - 1 AS lift,
       ((a.conv * 1.0 / a.n) - (t.conv_all - a.conv) * 1.0 / NULLIF(t.n_all - a.n, 0))
         / NULLIF(SQRT((t.conv_all * 1.0 / t.n_all) * (1 - t.conv_all * 1.0 / t.n_all)
                       * (1.0 / a.n + 1.0 / NULLIF(t.n_all - a.n, 0))), 0) AS z
FROM arm_stats a JOIN totals t
  ON t.cycle = a.cycle AND t.arm = a.arm AND t.segment = a.segment AND t.lever = a.lever;

-- Channel fatigue: repeat contact on the same channel vs a new channel.
CREATE OR REPLACE VIEW v_repeat_channel AS
SELECT s.cycle, s.arm, s.segment,
       CASE WHEN s.prior_contacts_on_channel > 0 THEN 'repeat' ELSE 'new' END AS contact_type,
       COUNT(*) AS n,
       SUM(CAST(o.converted AS INTEGER)) * 1.0 / COUNT(*) AS rate
FROM sends s JOIN outcomes o ON o.send_id = s.id
GROUP BY s.cycle, s.arm, s.segment, CASE WHEN s.prior_contacts_on_channel > 0 THEN 'repeat' ELSE 'new' END;
