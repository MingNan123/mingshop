-- This is a reporting cache only. Remove account receipts that have no
-- authoritative paid-shop-order association. Original Binance data is untouched.
DELETE FROM binance_deposit_ledger
WHERE NOT EXISTS (
  SELECT 1 FROM binance_deposit_claims c
  INNER JOIN orders o ON o.public_id = c.pending_public_id
    AND o.provider_payment_id = 'binance:' || c.deposit_id
    AND o.payment_method = lower(binance_deposit_ledger.coin)
  WHERE c.deposit_id = binance_deposit_ledger.deposit_id
    AND c.network = binance_deposit_ledger.network
    AND length(trim(binance_deposit_ledger.tx_id)) > 0
    AND c.tx_id = lower(binance_deposit_ledger.tx_id)
);

-- An older Worker version must not refill the cache with account-wide history.
CREATE TRIGGER IF NOT EXISTS binance_ledger_merchant_insert
BEFORE INSERT ON binance_deposit_ledger
WHEN NOT EXISTS (
  SELECT 1 FROM binance_deposit_claims c
  INNER JOIN orders o ON o.public_id = c.pending_public_id
    AND o.provider_payment_id = 'binance:' || c.deposit_id
    AND o.payment_method = lower(NEW.coin)
  WHERE c.deposit_id = NEW.deposit_id AND c.network = NEW.network
    AND length(trim(NEW.tx_id)) > 0 AND c.tx_id = lower(NEW.tx_id)
)
BEGIN
  SELECT RAISE(ABORT, 'Merchant receipt association required');
END;

CREATE TRIGGER IF NOT EXISTS binance_ledger_merchant_update
BEFORE UPDATE ON binance_deposit_ledger
WHEN NOT EXISTS (
  SELECT 1 FROM binance_deposit_claims c
  INNER JOIN orders o ON o.public_id = c.pending_public_id
    AND o.provider_payment_id = 'binance:' || c.deposit_id
    AND o.payment_method = lower(NEW.coin)
  WHERE c.deposit_id = NEW.deposit_id AND c.network = NEW.network
    AND length(trim(NEW.tx_id)) > 0 AND c.tx_id = lower(NEW.tx_id)
)
BEGIN
  SELECT RAISE(ABORT, 'Merchant receipt association required');
END;
