-- Each settled payment issues one card, including each renewal of an existing order.
-- Keep this order history independent of the expiring checkout credentials.
CREATE TABLE IF NOT EXISTS douyinloop_card_orders (
  payment_id TEXT PRIMARY KEY NOT NULL,
  intent_id TEXT NOT NULL,
  merchant_order_id TEXT NOT NULL,
  provider_session_id TEXT NOT NULL,
  provider_order_id TEXT NOT NULL,
  product_name TEXT NOT NULL,
  currency TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK(amount_minor >= 0),
  license_id TEXT NOT NULL UNIQUE,
  issued_at INTEGER NOT NULL,
  card_secret TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_douyinloop_cards_intent_time
  ON douyinloop_card_orders(intent_id, issued_at DESC, payment_id);
