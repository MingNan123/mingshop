import type { D1Database } from '@cloudflare/workers-types';
import { decryptSecret } from '../secrets/crypto';
import { WAFFO_STORE_ID } from './catalog';
import { archiveCardOrder } from './douyinloop-card-orders';
import { parseCardReceipt } from './douyinloop-card-receipt';

/** Recover an issued card when the original signed payment notification predates the archive. */
export async function importArchivedCard(
  db: D1Database, kek: string, bridgeSecret: string | undefined, envelope: string,
): Promise<void> {
  const parts = envelope.match(/^v1\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{24,6000})$/);
  if (!parts || !bridgeSecret || bridgeSecret.length < 32) throw new Error('Invalid recovery envelope');
  const base64 = (part: string) => part.replace(/-/g, '+').replace(/_/g, '/');
  const payload = await decryptSecret('mingshop/douyinloop/card-import/v1\n' + bridgeSecret,
    ['gcm', base64(parts[1]), base64(parts[2])].join('$'));
  if (!payload) throw new Error('Invalid recovery envelope');
  const proof = JSON.parse(payload);
  const now = Math.floor(Date.now() / 1000);
  if (proof?.purpose !== 'douyinloop-card-import-v1' || !Number.isSafeInteger(proof.exp) ||
      proof.exp <= now || proof.exp > now + 960) throw new Error('Invalid recovery window');
  const card = parseCardReceipt(proof.card_order);
  // Compare the verified order currency and total. The buyer may have paid in a different currency.
  const payment = await db.prepare(`SELECT 1 FROM waffo_payment_ledger
    WHERE store_id = ? AND status = 'succeeded' AND payment_id = ? AND provider_order_id = ? AND external_id = ?
      AND order_currency = ? AND order_amount_minor = ? AND local_order_id IS NULL
      AND match_status = 'unmatched' AND (refunded_minor IS NULL OR refunded_minor = 0)`)
    .bind(WAFFO_STORE_ID, card.payment_id, card.provider_order_id, card.intent_id, card.currency, card.amount_minor)
    .first();
  if (!payment) throw new Error('Verified payment not found');
  await archiveCardOrder(db, kek, card);
}
