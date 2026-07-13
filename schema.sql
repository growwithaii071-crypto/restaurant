-- ============================================================
--  Heart of Foodies Voice Agent — D1 Database Schema
--  Run: wrangler d1 execute heartoffoodies-db --file=schema.sql
-- ============================================================

DROP TABLE IF EXISTS callbacks;
DROP TABLE IF EXISTS customers;
DROP TABLE IF EXISTS agent_configs;
DROP TABLE IF EXISTS call_logs;
DROP TABLE IF EXISTS users;
DROP TABLE IF EXISTS tenants;

-- ── Orders & bookings saved by save_customer_operation ───────────────────────
CREATE TABLE IF NOT EXISTS orders (
  order_id        TEXT PRIMARY KEY,          -- HOF-YYYYMMDD-XXXX
  type            TEXT NOT NULL,             -- delivery / takeaway / table_booking
  name            TEXT,
  phone           TEXT,                      -- E.164, +44...
  total_gbp       REAL DEFAULT 0,
  payments_status TEXT,                      -- Paid / Unpaid / Pay on pickup / Pay at restaurant
  source          TEXT DEFAULT 'call',
  created_at      TEXT DEFAULT (datetime('now')),
  updated_at      TEXT DEFAULT (datetime('now'))
);

-- ── Every inbound call attempt ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS call_logs (
  id               TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
  call_sid         TEXT,
  duration_seconds INTEGER DEFAULT 0,
  outcome          TEXT DEFAULT 'initiated', -- initiated / in_progress / completed
  transcript       TEXT,                     -- JSON array of messages
  created_at       TEXT DEFAULT (datetime('now'))
);

-- ── Per-call conversation state (D1, not KV — needs strong read-after-write
--    consistency turn-to-turn within a single live call) ─────────────────────
CREATE TABLE IF NOT EXISTS call_state (
  call_sid   TEXT PRIMARY KEY,
  history    TEXT NOT NULL,          -- JSON array of messages
  updated_at TEXT DEFAULT (datetime('now'))
);

-- ── Stripe checkout sessions/links keyed by OrderId (same consistency need) ──
CREATE TABLE IF NOT EXISTS stripe_links (
  order_id    TEXT PRIMARY KEY,
  session_id  TEXT NOT NULL,
  payment_url TEXT NOT NULL,
  created_at  TEXT DEFAULT (datetime('now'))
);

-- ── Outbound calls triggered from a Google Sheet (Apps Script) — lets the
--    call-end webhook write the status back to the right sheet/row ──────────
CREATE TABLE IF NOT EXISTS outbound_calls (
  call_sid   TEXT PRIMARY KEY,
  sheet_id   TEXT NOT NULL,
  sheet_name TEXT NOT NULL,
  row_number INTEGER NOT NULL,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_orders_phone ON orders(phone);
CREATE INDEX IF NOT EXISTS idx_call_logs_call_sid ON call_logs(call_sid);
