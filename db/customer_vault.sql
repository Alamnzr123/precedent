-- db/customer_vault.sql — datapack `customer-vault` (PII + financial facts).
-- ONLY the Segmenter agent may connect to this datapack. Everything that leaves it is
-- either a pseudonymous id or a small-cell-suppressed aggregate.
-- Written to be portable across YugabyteDB (YSQL) and PostgreSQL; synthetic data only.

CREATE TABLE IF NOT EXISTS customers (
  id                       BIGINT PRIMARY KEY,
  pseudo_id                TEXT   NOT NULL UNIQUE,
  full_name                TEXT   NOT NULL,          -- fictional
  phone                    TEXT   NOT NULL,          -- obviously fake
  city                     TEXT   NOT NULL,
  vehicle_type             TEXT   NOT NULL CHECK (vehicle_type IN ('motorcycle', 'car')),
  tenor_months             INT    NOT NULL,
  months_paid              INT    NOT NULL,
  monthly_installment_idr  INT    NOT NULL,
  late_count_12m           INT    NOT NULL DEFAULT 0,
  max_dpd_12m              INT    NOT NULL DEFAULT 0,
  current_dpd              INT    NOT NULL DEFAULT 0,
  paid_off                 BOOLEAN NOT NULL DEFAULT FALSE,
  income_pattern           TEXT   NOT NULL CHECK (income_pattern IN ('fixed', 'seasonal')),
  consent_marketing        BOOLEAN NOT NULL DEFAULT FALSE,
  sim_cohort               TEXT   -- synthetic harness only: 'A' (cycle 1) / 'B' (held out)
);

CREATE TABLE IF NOT EXISTS customer_channel_consent (
  customer_id BIGINT NOT NULL REFERENCES customers(id),
  channel     TEXT   NOT NULL CHECK (channel IN ('whatsapp', 'sms', 'email', 'push')),
  PRIMARY KEY (customer_id, channel)
);

-- Segment rules. Keep in sync with sim/world.mjs :: segmentOf (checked by `npm run check:sql`).
-- ARREARS is deliberately NOT campaignable: service messages only, never credit offers.
CREATE OR REPLACE VIEW v_customer_segments AS
SELECT id, pseudo_id,
  CASE
    WHEN NOT consent_marketing  THEN 'NO_CONSENT'
    WHEN current_dpd > 30       THEN 'ARREARS'
    WHEN paid_off               THEN 'SETTLED'
    WHEN months_paid <= 3       THEN 'NEW'
    WHEN late_count_12m >= 2    THEN 'DRIFTING'
    ELSE 'DISCIPLINED'
  END AS segment
FROM customers;

-- What the Segmenter may publish to other agents: de-identified aggregates, cells < 20 suppressed.
CREATE OR REPLACE VIEW v_segment_summary AS
SELECT s.segment,
       COUNT(*)                                                       AS n,
       AVG(c.months_paid * 1.0 / c.tenor_months)                      AS avg_contract_progress,
       AVG(CASE WHEN c.income_pattern = 'seasonal' THEN 1.0 ELSE 0 END) AS seasonal_income_share,
       AVG(CASE WHEN c.vehicle_type = 'motorcycle' THEN 1.0 ELSE 0 END) AS motorcycle_share
FROM customers c JOIN v_customer_segments s ON s.id = c.id
WHERE s.segment IN ('NEW', 'DISCIPLINED', 'DRIFTING', 'SETTLED')
GROUP BY s.segment
HAVING COUNT(*) >= 20;

CREATE OR REPLACE VIEW v_segment_channel_share AS
SELECT s.segment, cc.channel, COUNT(*) * 1.0 / t.n AS share_of_segment
FROM customers c
JOIN v_customer_segments s ON s.id = c.id
JOIN customer_channel_consent cc ON cc.customer_id = c.id
JOIN (SELECT segment, COUNT(*) AS n FROM v_customer_segments GROUP BY segment) t ON t.segment = s.segment
WHERE s.segment IN ('NEW', 'DISCIPLINED', 'DRIFTING', 'SETTLED')
GROUP BY s.segment, cc.channel, t.n
HAVING COUNT(*) >= 20;
