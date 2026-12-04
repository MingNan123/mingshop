// Admin order list filters.
//
// Same contract as sort.ts: the query param selects a FIXED SQL fragment from a
// whitelist and every value is bound, so nothing a caller types reaches SQL.
//
// The clause built here is shared by the list query and the count query on
// purpose. Filtering one but not the other is the classic pagination bug — the
// table shows 3 rows while the pager offers 12 pages of them.

export interface OrderFilters {
  query?: string;
  status: OrderStatusFilter | null;
  fulfillment: 'fulfilled' | 'unfulfilled' | null;
  method: string | null;
  /** Only orders still needing refund reconciliation. */
  review: boolean;
}

export type OrderStatusFilter = 'paid' | 'partially_refunded' | 'refunded' | 'pending';

export function orderPaymentLabel(order: { status: string; amount_total_cents: number; refunded_cents: number }) {
  if (order.refunded_cents > 0) {
    return order.refunded_cents >= order.amount_total_cents ? '已退款' : '部分退款';
  }
  return ORDER_STATUS_OPTIONS.find(option => option.value === order.status)?.label ?? order.status;
}

/**
 * Payment states, as a merchant thinks of them.
 *
 * Refund state is DERIVED from the amounts rather than read from
 * `orders.status`, which only records 'pending' | 'paid' | 'refunded' and so
 * cannot express a partial refund at all. `refunded_cents > 0` guards the full
 * case because a zero-total order would otherwise satisfy `>= amount_total`.
 * The four are mutually exclusive and cover every row.
 */
const STATUS: Record<OrderStatusFilter, string> = {
  paid: "status = 'paid' AND refunded_cents = 0",
  partially_refunded: 'refunded_cents > 0 AND refunded_cents < amount_total_cents',
  refunded: 'refunded_cents > 0 AND refunded_cents >= amount_total_cents',
  pending: "status = 'pending'",
};

export const ORDER_STATUS_OPTIONS: { value: OrderStatusFilter; label: string }[] = [
  { value: 'paid', label: '已支付' },
  { value: 'partially_refunded', label: '部分退款' },
  { value: 'refunded', label: '已退款' },
  { value: 'pending', label: '待支付' },
];

export const ORDER_METHOD_OPTIONS: { value: string; label: string }[] = [
  { value: 'waffo', label: 'Waffo' },
  { value: 'stripe', label: 'Card (Stripe)' },
  { value: 'lightning', label: 'Lightning' },
  { value: 'opennode', label: 'Bitcoin (OpenNode)' },
  { value: 'alipay', label: 'Alipay direct' },
  { value: 'wechatpay', label: 'WeChat Pay direct' },
  { value: 'usdt', label: 'USDT direct' },
  { value: 'usdc', label: 'USDC direct' },
  { value: 'demo', label: 'Demo' },
];

const isStatus = (v: string | null): v is OrderStatusFilter =>
  v !== null && Object.prototype.hasOwnProperty.call(STATUS, v);

export function parseOrderFilters(params: URLSearchParams): OrderFilters {
  const status = params.get('status');
  const fulfillment = params.get('fulfillment');
  const method = params.get('method');
  const query = params.get('q')?.trim().replace(/^#/, '').slice(0, 320);
  return {
    ...(query ? { query } : {}),
    status: isStatus(status) ? status : null,
    fulfillment:
      fulfillment === 'fulfilled' || fulfillment === 'unfulfilled' ? fulfillment : null,
    method: ORDER_METHOD_OPTIONS.some((o) => o.value === method) ? method : null,
    review: params.get('review') === '1',
  };
}

/** True when any filter is narrowing the list (drives the "clear" affordance). */
export function hasOrderFilters(f: OrderFilters): boolean {
  return !!f.query || f.status !== null || f.fulfillment !== null || f.method !== null || f.review;
}

/** The filters as query params, for building sort/pagination links that keep them. */
export function orderFilterParams(f: OrderFilters): Record<string, string | undefined> {
  return {
    ...(f.query ? { q: f.query } : {}),
    status: f.status ?? undefined,
    fulfillment: f.fulfillment ?? undefined,
    method: f.method ?? undefined,
    review: f.review ? '1' : undefined,
  };
}

/**
 * `WHERE …` (or an empty string) plus its bound values. Pass the same result to
 * both the list and the count.
 */
export function orderFilterClause(f: OrderFilters): { where: string; params: string[] } {
  const parts: string[] = [];
  const params: string[] = [];

  if (f.status) parts.push(`(${STATUS[f.status]})`);
  if (f.fulfillment) {
    parts.push('fulfillment_status = ?');
    params.push(f.fulfillment);
  }
  if (f.method) {
    // NULL payment_method predates the column and was Stripe-only, so a Stripe
    // filter that ignored those would hide real card orders.
    parts.push(f.method === 'stripe' ? '(payment_method = ? OR payment_method IS NULL)' : 'payment_method = ?');
    params.push(f.method);
  }
  if (f.review) parts.push('refund_review_reason IS NOT NULL AND refund_reviewed_at IS NULL');
  if (f.query) {
    // Use literal email text and exact identifiers. A number may refer to an old
    // customer reference or an internal row; return both if they differ.
    if (f.query.includes('@')) {
      parts.push("instr(lower(COALESCE(email, '')), lower(?)) > 0");
      params.push(f.query);
    } else {
      parts.push(`(public_id = ? COLLATE NOCASE OR public_id = ? COLLATE NOCASE
        OR CAST(id AS TEXT) = ? OR provider_payment_id = ? OR provider_session_id = ?
        OR public_id IN (SELECT order_public_id FROM order_reference_aliases WHERE reference = ?)
        OR id IN (SELECT local_order_id FROM waffo_payment_ledger WHERE payment_id = ?
          AND store_id = (SELECT store_id FROM waffo_sync_state WHERE id = 1)))`);
      params.push(f.query, 'ord_' + f.query, f.query, f.query, f.query, f.query, f.query);
    }
  }

  return {
    where: parts.length ? `WHERE ${parts.join(' AND ')}` : '',
    params,
  };
}
