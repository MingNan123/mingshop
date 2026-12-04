-- Isolated pending checkouts; legacy paid orders, products and cards remain intact.
-- Capability URLs and intent credentials are encrypted with the existing vault.
CREATE TABLE IF NOT EXISTS douyinloop_checkout_sessions (
  merchant_order_id TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  intent_id TEXT UNIQUE,
  receipt_secret TEXT,
  provider_session_id TEXT UNIQUE,
  checkout_url_secret TEXT,
  state TEXT NOT NULL CHECK(state IN('creating','ready','uncertain')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS douyinloop_checkout_expiry ON douyinloop_checkout_sessions(expires_at);
CREATE TABLE IF NOT EXISTS douyinloop_integrations (
  name TEXT PRIMARY KEY, state TEXT NOT NULL DEFAULT 'new', provider_id TEXT, updated_at INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO douyinloop_integrations(name) VALUES('webhook');
