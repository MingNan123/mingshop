-- Only records associated with merchant orders belong here. Credentials remain
-- in Worker Secrets; unrelated account deposits are never persisted.
CREATE TABLE IF NOT EXISTS binance_payment_checks (
  pending_public_id TEXT PRIMARY KEY,
  state TEXT NOT NULL DEFAULT 'waiting_binance',
  deposit_id TEXT,
  tx_id TEXT,
  binance_status INTEGER,
  travel_rule_status INTEGER,
  chain_confirmed_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- The claim survives a Worker interruption between verification and order
-- creation. The same deposit/transaction can never pay two orders.
CREATE TABLE IF NOT EXISTS binance_deposit_claims (
  deposit_id TEXT PRIMARY KEY,
  pending_public_id TEXT NOT NULL UNIQUE,
  network TEXT NOT NULL,
  tx_id TEXT NOT NULL,
  claimed_at TEXT NOT NULL DEFAULT (datetime('now')),
  settled_at TEXT,
  UNIQUE (network, tx_id)
);

CREATE INDEX IF NOT EXISTS idx_binance_checks_state
  ON binance_payment_checks(state, updated_at);

-- A historical chain snapshot and a Binance snapshot must not reuse one
-- transfer even if their provider network labels are different.
CREATE UNIQUE INDEX IF NOT EXISTS idx_binance_claim_tx
  ON binance_deposit_claims(tx_id);
