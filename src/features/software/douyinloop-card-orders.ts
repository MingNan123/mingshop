import type { D1Database } from '@cloudflare/workers-types';
import { decryptSecret, encryptSecret } from '../secrets/crypto';

export interface CardOrderEntry {
  intent_id: string;
  provider_session_id: string;
  provider_order_id: string;
  payment_id: string;
  product_name: string;
  currency: string;
  amount_minor: number;
  license_id: string;
  issued_at: number;
}

export interface CardOrderReceipt extends CardOrderEntry {
  card_code: string;
}

interface StoredCard extends CardOrderEntry {
  card_secret: string;
}

export interface CardOrderSummary {
  intent_id: string;
  merchant_order_id: string;
  product_name: string;
  card_count: number;
  last_issued_at: number;
}

const fields = [
  'intent_id', 'provider_session_id', 'provider_order_id', 'payment_id', 'product_name',
  'currency', 'amount_minor', 'license_id', 'issued_at',
] as const satisfies readonly (keyof CardOrderEntry)[];
const columns = fields.join(', ');

function requireKey(kek: string) {
  if (!kek || kek.length < 32) throw new Error('Card archive key unavailable');
}

async function openCard(kek: string, row: StoredCard): Promise<string> {
  requireKey(kek);
  const plaintext = await decryptSecret(kek, row.card_secret);
  let sealed: Record<string, unknown> | null = null;
  if (plaintext) {
    try { sealed = JSON.parse(plaintext); } catch { /* Unreadable records stay sealed. */ }
  }
  if (sealed?.version !== 1 || typeof sealed.card_code !== 'string' || !sealed.card_code
      || !fields.every(field => sealed[field] === row[field])) {
    throw new Error('Card archive integrity check failed');
  }
  return sealed.card_code;
}

export async function archiveCardOrder(db: D1Database, kek: string, receipt: CardOrderReceipt): Promise<void> {
  requireKey(kek);
  const values = fields.map(field => receipt[field]);
  const sealed = await encryptSecret(kek, JSON.stringify({ ...receipt, version: 1 }));
  // The session is checked in the insert itself. Concurrent events share one payment claim.
  const inserted = await db.prepare(`INSERT INTO douyinloop_card_orders (merchant_order_id, ${columns}, card_secret)
      SELECT merchant_order_id, ${values.map(() => '?').join(', ')}, ?
      FROM douyinloop_checkout_sessions
      WHERE intent_id = ? AND provider_session_id = ? AND state = 'ready'
      ON CONFLICT DO NOTHING RETURNING payment_id`)
    .bind(...values, sealed, receipt.intent_id, receipt.provider_session_id).first();
  if (inserted) return;
  const prior = await db.prepare(`SELECT ${columns}, card_secret FROM douyinloop_card_orders WHERE payment_id = ?`)
    .bind(receipt.payment_id).first<StoredCard>();
  if (!prior || !fields.every(field => prior[field] === receipt[field])
      || await openCard(kek, prior) !== receipt.card_code) {
    throw new Error('Card receipt does not match a bound order or its archived payment');
  }
}

export async function countCardOrders(db: D1Database): Promise<number> {
  return (await db.prepare('SELECT COUNT(DISTINCT intent_id) AS n FROM douyinloop_card_orders').first<{ n: number }>())?.n ?? 0;
}

export async function listCardOrders(db: D1Database, limit: number, offset: number): Promise<CardOrderSummary[]> {
  const page = await db.prepare(`SELECT intent_id, merchant_order_id, product_name, COUNT(*) AS card_count,
      MAX(issued_at) AS last_issued_at FROM douyinloop_card_orders
      GROUP BY intent_id ORDER BY last_issued_at DESC, intent_id LIMIT ? OFFSET ?`)
    .bind(limit, offset).all<CardOrderSummary>();
  return page.results;
}

export async function getCardOrder(db: D1Database, intentId: string) {
  const { results } = await db.prepare(`SELECT merchant_order_id, ${columns} FROM douyinloop_card_orders
      WHERE intent_id = ? ORDER BY issued_at DESC, payment_id`)
    .bind(intentId).all<CardOrderEntry & { merchant_order_id: string }>();
  if (!results.length) return null;
  return { intent_id: intentId, merchant_order_id: results[0].merchant_order_id, entries: results };
}

export async function revealCardCode(db: D1Database, kek: string, intentId: string, paymentId: string): Promise<string | null> {
  const row = await db.prepare(`SELECT ${columns}, card_secret FROM douyinloop_card_orders
      WHERE intent_id = ? AND payment_id = ?`).bind(intentId, paymentId).first<StoredCard>();
  return row ? openCard(kek, row) : null;
}
