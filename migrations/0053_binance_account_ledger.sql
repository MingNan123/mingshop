-- Reporting only. These account receipts never authorize an order settlement.
CREATE TABLE IF NOT EXISTS binance_deposit_ledger (
  deposit_id TEXT PRIMARY KEY,
  coin TEXT NOT NULL CHECK (coin IN ('USDC', 'USDT')),
  network TEXT NOT NULL,
  amount TEXT NOT NULL,
  address TEXT NOT NULL,
  tx_id TEXT NOT NULL,
  status INTEGER NOT NULL,
  travel_rule_status INTEGER,
  insert_time INTEGER NOT NULL,
  complete_time INTEGER,
  generation TEXT NOT NULL,
  synced_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_binance_ledger_generation_time
  ON binance_deposit_ledger(generation, insert_time DESC, deposit_id);

CREATE INDEX IF NOT EXISTS idx_binance_ledger_generation_coin
  ON binance_deposit_ledger(generation, coin, status, travel_rule_status);

CREATE TABLE IF NOT EXISTS binance_ledger_sync_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_attempt_at INTEGER,
  last_success_at TEXT,
  last_error_code TEXT,
  last_generation TEXT,
  window_start INTEGER,
  window_end INTEGER,
  lease_token TEXT,
  lease_until INTEGER
);

INSERT OR IGNORE INTO binance_ledger_sync_state(id) VALUES (1);
