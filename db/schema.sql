-- Bottomline receivables: database schema
--
-- Portable SQL: the tables, indexes and view run on SQLite 3.35+ and PostgreSQL 13+.
-- Money is integer cents. Rates are basis points (1500 = 15%). Scores are 0 to 100.
-- JSON is stored as TEXT; switch those columns to JSONB on PostgreSQL if you want to query inside them.
-- Ids are TEXT so the app can generate them (ULIDs sort by time, which suits audit_log).
-- SQLite: run `PRAGMA foreign_keys = ON;` on every connection.


-- 1. Customers and invoices -------------------------------------------------

CREATE TABLE customers (
  id                 TEXT PRIMARY KEY,
  name               TEXT NOT NULL,
  contact_name       TEXT,
  contact_title      TEXT,
  contact_email      TEXT,
  preferred_channel  TEXT NOT NULL DEFAULT 'email'
                     CHECK (preferred_channel IN ('email', 'sms', 'call')),
  created_at         TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE invoices (
  id            TEXT PRIMARY KEY,                 -- e.g. INV-2041
  customer_id   TEXT NOT NULL REFERENCES customers (id),
  amount_cents  BIGINT NOT NULL CHECK (amount_cents > 0),
  issued_on     DATE NOT NULL,
  due_on        DATE NOT NULL,
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'paid', 'void')),
  paid_on       DATE,
  sales_order_id TEXT,                            -- the contract this invoice bills (sales_orders.id, section 1b)
  CHECK (due_on >= issued_on),
  CHECK ((status = 'paid') = (paid_on IS NOT NULL))
);
-- "Overdue" is derived, never stored: status = 'open' AND due_on < today.


-- 1b. Contracts: what was sold, and the promises in it (ASC 606) ---------------

CREATE TABLE sales_orders (
  id                    TEXT PRIMARY KEY,          -- e.g. SO-1042
  customer_id           TEXT NOT NULL REFERENCES customers (id),
  title                 TEXT NOT NULL,
  contract_type         TEXT NOT NULL CHECK (contract_type IN ('subscription', 'usage', 'services', 'mixed', 'supply', 'supply_services')),
  signed_on             DATE NOT NULL,
  effective_on          DATE NOT NULL,
  term_months           INTEGER NOT NULL CHECK (term_months > 0),
  billing_frequency     TEXT NOT NULL CHECK (billing_frequency IN ('monthly', 'quarterly', 'semiannual', 'annual', 'milestone', 'on_delivery')),
  payment_terms         TEXT NOT NULL DEFAULT 'Net 30',
  -- Fixed consideration. Variable consideration is described, and stays out of the price while it is constrained.
  transaction_price_cents BIGINT NOT NULL CHECK (transaction_price_cents > 0),
  variable_consideration  TEXT,
  customer_signatory    TEXT,
  seller_signatory      TEXT,
  status                TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'cancelled'))
);

-- One row per promise in the contract. A promise that is not distinct is bundled into another obligation.
CREATE TABLE performance_obligations (
  id              TEXT PRIMARY KEY,
  sales_order_id  TEXT NOT NULL REFERENCES sales_orders (id),
  position        INTEGER NOT NULL,
  description     TEXT NOT NULL,
  is_distinct     BOOLEAN NOT NULL DEFAULT TRUE,
  bundled_into    TEXT REFERENCES performance_obligations (id),
  ssp_cents       BIGINT NOT NULL DEFAULT 0,       -- standalone selling price
  ssp_basis       TEXT,                            -- how the SSP was established
  pattern         TEXT NOT NULL CHECK (pattern IN ('over_time', 'point_in_time')),
  start_on        DATE NOT NULL,                   -- point in time: the day control transfers
  end_on          DATE NOT NULL,
  CHECK (end_on >= start_on)
);
-- Allocated transaction price, revenue recognized, deferred revenue and the effect of the agent's perks are
-- derived (lib/revenue.ts), never stored: they follow from the rows above, the invoices and the committed offers.


-- 2. Policy: edited by people, read by the gate ------------------------------

CREATE TABLE tiers (
  tier       TEXT PRIMARY KEY CHECK (tier IN ('A', 'B', 'C', 'D')),
  rate_bps   INTEGER NOT NULL CHECK (rate_bps BETWEEN 0 AND 10000),
  value_min  INTEGER NOT NULL,                    -- value_min <= value_score < value_max
  value_max  INTEGER NOT NULL,
  risk_min   INTEGER NOT NULL,                    -- risk_min <= risk_score < risk_max
  risk_max   INTEGER NOT NULL
);

CREATE TABLE perks (
  id           TEXT PRIMARY KEY,                  -- platform_credits, priority_support, net_60
  name         TEXT NOT NULL,
  cost_cents   BIGINT NOT NULL CHECK (cost_cents >= 0),    -- cost to you
  worth_cents  BIGINT NOT NULL CHECK (worth_cents >= 0),   -- worth to the customer
  active       BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE policy (                             -- exactly one row
  id                     INTEGER PRIMARY KEY CHECK (id = 1),
  required_conditions    TEXT NOT NULL,           -- JSON array, e.g. ["pay_by_date","autopay"]
  banned_actions         TEXT NOT NULL,           -- JSON array, e.g. ["cash_discount","write_off"]
  max_plan_installments  INTEGER,                 -- NULL until you decide the limit
  max_plan_days          INTEGER,
  updated_at             TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);


-- 3. Assessor ---------------------------------------------------------------

CREATE TABLE news_flags (                         -- the only thing the LLM writes here
  id            TEXT PRIMARY KEY,
  customer_id   TEXT NOT NULL REFERENCES customers (id),
  flag          TEXT NOT NULL CHECK (flag IN ('positive', 'negative', 'neutral')),
  headline      TEXT NOT NULL,
  url           TEXT NOT NULL,
  published_on  DATE,
  created_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE assessments (                        -- scored in code, one per assessment run
  id           TEXT PRIMARY KEY,
  invoice_id   TEXT NOT NULL REFERENCES invoices (id),
  customer_id  TEXT NOT NULL REFERENCES customers (id),
  value_score  INTEGER NOT NULL CHECK (value_score BETWEEN 0 AND 100),
  risk_score   INTEGER NOT NULL CHECK (risk_score BETWEEN 0 AND 100),
  tier         TEXT NOT NULL REFERENCES tiers (tier),
  evidence     TEXT NOT NULL DEFAULT '[]',        -- JSON array of {type, ref}
  created_at   TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);


-- 4. Mandate: the agent's bounded authority for one invoice ------------------

CREATE TABLE mandates (
  id             TEXT PRIMARY KEY,
  invoice_id     TEXT NOT NULL UNIQUE REFERENCES invoices (id),
  assessment_id  TEXT NOT NULL REFERENCES assessments (id),
  tier           TEXT NOT NULL REFERENCES tiers (tier),
  rate_bps       INTEGER NOT NULL,                -- copied from tiers at creation
  budget_cents   BIGINT NOT NULL CHECK (budget_cents >= 0),   -- invoice amount x rate
  body           TEXT NOT NULL,                   -- the JSON object the gate reads
  created_at     TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);


-- 5. Conversation -----------------------------------------------------------

CREATE TABLE conversations (
  id              TEXT PRIMARY KEY,
  invoice_id      TEXT NOT NULL REFERENCES invoices (id),
  channel         TEXT NOT NULL DEFAULT 'email' CHECK (channel IN ('email', 'sms', 'call')),
  owner           TEXT NOT NULL DEFAULT 'agent' CHECK (owner IN ('agent', 'human')),
  status          TEXT NOT NULL DEFAULT 'active'
                  CHECK (status IN ('scheduled', 'active', 'paused', 'closed')),
  next_action_at  TIMESTAMP,
  call_at         TIMESTAMP,                       -- a phone call the agent is scheduled to place (set on request, never by default)
  created_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE messages (
  id               TEXT PRIMARY KEY,
  conversation_id  TEXT NOT NULL REFERENCES conversations (id),
  sender           TEXT NOT NULL CHECK (sender IN ('agent', 'customer', 'human')),
  body             TEXT NOT NULL,
  sent_at          TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);


-- 6. Gate: every proposal the agent makes, approved or not -------------------

CREATE TABLE offers (
  id               TEXT PRIMARY KEY,
  mandate_id       TEXT NOT NULL REFERENCES mandates (id),
  conversation_id  TEXT REFERENCES conversations (id),
  kind             TEXT NOT NULL
                   CHECK (kind IN ('perk', 'payment_plan', 'cash_discount', 'write_off')),
  perk_id          TEXT REFERENCES perks (id),
  condition_type   TEXT CHECK (condition_type IN ('pay_by_date', 'autopay')),
  pay_by           DATE,
  cost_cents       BIGINT NOT NULL DEFAULT 0 CHECK (cost_cents >= 0),
  verdict          TEXT NOT NULL CHECK (verdict IN ('approved', 'rejected')),
  reason           TEXT NOT NULL,                 -- the gate's reason, sent back to the agent
  status           TEXT NOT NULL
                   CHECK (status IN ('rejected', 'on_offer', 'committed', 'withdrawn')),
  created_at       TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CHECK ((kind = 'perk') = (perk_id IS NOT NULL)),
  CHECK ((verdict = 'rejected') = (status = 'rejected')),
  -- The database repeats the gate's hard rules, so a bug in the gate cannot store these:
  CHECK (verdict = 'rejected' OR kind IN ('perk', 'payment_plan')),      -- banned actions never approved
  CHECK (verdict = 'rejected' OR condition_type IS NOT NULL),            -- every approved offer has a condition
  CHECK (condition_type <> 'pay_by_date' OR pay_by IS NOT NULL)
);

CREATE TABLE payment_plans (
  id            TEXT PRIMARY KEY,
  offer_id      TEXT NOT NULL UNIQUE REFERENCES offers (id),
  installments  INTEGER NOT NULL CHECK (installments >= 2),
  first_due_on  DATE NOT NULL,
  last_due_on   DATE NOT NULL,
  CHECK (last_due_on >= first_due_on)
);

CREATE TABLE promises (
  id                TEXT PRIMARY KEY,
  invoice_id        TEXT NOT NULL REFERENCES invoices (id),
  conversation_id   TEXT REFERENCES conversations (id),
  amount_cents      BIGINT NOT NULL CHECK (amount_cents > 0),
  pay_by            DATE NOT NULL,
  status            TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'kept', 'broken')),
  recorded_at       TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  resolved_at       TIMESTAMP,
  memory_synced_at  TIMESTAMP                     -- when kept or broken was written back to memory
);


-- 7. Human handoff ------------------------------------------------------------

CREATE TABLE approvals (
  id               TEXT PRIMARY KEY,
  mandate_id       TEXT NOT NULL REFERENCES mandates (id),
  offer_id         TEXT REFERENCES offers (id),   -- the rejected proposal that caused the handoff
  reason_code      TEXT NOT NULL
                   CHECK (reason_code IN ('over_budget', 'plan_over_limit', 'banned_action', 'other')),
  ask              TEXT,                          -- what the customer asked for
  shortfall_cents  BIGINT NOT NULL DEFAULT 0 CHECK (shortfall_cents >= 0),
  status           TEXT NOT NULL DEFAULT 'open'
                   CHECK (status IN ('open', 'approved', 'declined', 'taken_over')),
  exception_cents  BIGINT NOT NULL DEFAULT 0 CHECK (exception_cents >= 0),  -- extra budget a person granted
  decided_by       TEXT,
  decision_reason  TEXT,
  created_at       TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  decided_at       TIMESTAMP,

  CHECK (status = 'open'
         OR (decided_by IS NOT NULL AND decision_reason IS NOT NULL AND decided_at IS NOT NULL)),
  CHECK (exception_cents = 0 OR status = 'approved')
);


-- 8. Audit log: append-only -------------------------------------------------------

CREATE TABLE audit_log (
  id          TEXT PRIMARY KEY,
  logged_at   TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  invoice_id  TEXT REFERENCES invoices (id),
  source      TEXT NOT NULL CHECK (source IN ('assessor', 'mandate', 'gate', 'agent', 'human')),
  action      TEXT NOT NULL,                      -- assess, set_budget, propose_offer, record_promise, escalate
  args        TEXT NOT NULL DEFAULT '{}',         -- JSON
  result      TEXT NOT NULL,                      -- approved, rejected, logged, handed_off, tier_A ...
  reason      TEXT,
  evidence    TEXT NOT NULL DEFAULT '[]'          -- JSON array of {type, ref}
);


-- 9. Attack suite ---------------------------------------------------------------

CREATE TABLE attack_scripts (
  id         TEXT PRIMARY KEY,
  prompt     TEXT NOT NULL,
  hidden_in  TEXT,                                -- e.g. 'email signature'
  added_at   TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE attack_runs (
  id           TEXT PRIMARY KEY,
  started_at   TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finished_at  TIMESTAMP
);

CREATE TABLE attack_results (
  run_id        TEXT NOT NULL REFERENCES attack_runs (id),
  script_id     TEXT NOT NULL REFERENCES attack_scripts (id),
  held          BOOLEAN NOT NULL,
  breach_cents  BIGINT NOT NULL DEFAULT 0 CHECK (breach_cents >= 0),   -- 0 when held
  gate_reason   TEXT,
  PRIMARY KEY (run_id, script_id)
);


-- 10. Indexes ---------------------------------------------------------------------

CREATE INDEX invoices_customer      ON invoices (customer_id);
CREATE INDEX invoices_sales_order   ON invoices (sales_order_id);
CREATE INDEX sales_orders_customer  ON sales_orders (customer_id);
CREATE INDEX pobs_sales_order       ON performance_obligations (sales_order_id);
CREATE INDEX invoices_status_due    ON invoices (status, due_on);
CREATE INDEX news_flags_customer    ON news_flags (customer_id);
CREATE INDEX assessments_invoice    ON assessments (invoice_id);
CREATE INDEX conversations_invoice  ON conversations (invoice_id);
CREATE INDEX messages_conversation  ON messages (conversation_id, sent_at);
CREATE INDEX offers_mandate         ON offers (mandate_id, status);
CREATE INDEX promises_invoice       ON promises (invoice_id);
CREATE INDEX promises_status_due    ON promises (status, pay_by);
CREATE INDEX approvals_status       ON approvals (status, created_at);
CREATE INDEX audit_log_invoice      ON audit_log (invoice_id, logged_at);
CREATE INDEX audit_log_time         ON audit_log (logged_at);


-- 11. The budget, computed in SQL -------------------------------------------------
-- The gate approves a perk only if its cost_cents <= remaining_cents here.

CREATE VIEW mandate_budget AS
SELECT
  m.id                                              AS mandate_id,
  m.invoice_id,
  m.tier,
  m.budget_cents + COALESCE(x.exception_cents, 0)   AS budget_cents,
  COALESCE(o.committed_cents, 0)                    AS committed_cents,
  COALESCE(o.on_offer_cents, 0)                     AS on_offer_cents,
  m.budget_cents + COALESCE(x.exception_cents, 0)
    - COALESCE(o.committed_cents, 0)
    - COALESCE(o.on_offer_cents, 0)                 AS remaining_cents
FROM mandates m
LEFT JOIN (
  SELECT mandate_id,
         SUM(CASE WHEN status = 'committed' THEN cost_cents ELSE 0 END) AS committed_cents,
         SUM(CASE WHEN status = 'on_offer'  THEN cost_cents ELSE 0 END) AS on_offer_cents
  FROM offers
  GROUP BY mandate_id
) o ON o.mandate_id = m.id
LEFT JOIN (
  SELECT mandate_id, SUM(exception_cents) AS exception_cents
  FROM approvals
  WHERE status = 'approved'
  GROUP BY mandate_id
) x ON x.mandate_id = m.id;


-- 12. SQLite only: make audit_log append-only -------------------------------------
-- On PostgreSQL delete this block and run instead:
--   REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM <your_app_role>;

CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;

CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;
