-- Independent software catalog: existing products, orders and customers stay intact.
CREATE TABLE IF NOT EXISTS software_offers (
  sku TEXT PRIMARY KEY, product_id TEXT UNIQUE, state TEXT NOT NULL DEFAULT 'new',
  lease_token TEXT, updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS software_bridge_nonces (nonce TEXT PRIMARY KEY, expires INTEGER NOT NULL);
INSERT OR IGNORE INTO software_offers(sku) VALUES
 ('douyin_trial'),('douyin_month'),('douyin_quarter'),('douyin_year'),('douyin_permanent'),('douyin_webhook');
