import type { CardOrderReceipt } from './douyinloop-card-orders';

export function parseCardReceipt(value: unknown): CardOrderReceipt {
  if (!value || typeof value !== 'object') throw new Error('Card receipt unavailable');
  const row = value as Record<string, unknown>;
  function text(key: string, max: number): string {
    const field = row[key];
    if (typeof field !== 'string' || !field.trim() || field.length > max || /[\u0000-\u001f\u007f]/u.test(field))
      throw new Error('Invalid card receipt field');
    return field;
  }
  const currency = text('currency', 3);
  const amount = row.amount_minor;
  if (!/^[A-Z]{3}$/.test(currency) || typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0 ||
      typeof row.issued_at !== 'number' || !Number.isSafeInteger(row.issued_at) || row.issued_at <= 0 ||
      row.issued_at > 253402300799) throw new Error('Invalid card receipt');
  return {
    intent_id: text('intent_id', 64), provider_order_id: text('provider_order_id', 256),
    provider_session_id: text('provider_session_id', 256), payment_id: text('payment_id', 256),
    product_name: text('product_name', 160), license_id: text('license_id', 256),
    card_code: text('card_code', 512), currency, amount_minor: amount, issued_at: row.issued_at,
  };
}
