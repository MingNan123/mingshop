/** DouyinLoop commerce is a separate product; legacy Douyin/WeTask stay untouched. */
export const DOUYINLOOP_APP = 'douyinloop';
export const DOUYINLOOP_ORIGIN = 'https://douyin.mingshop123.com';
export const DOUYINLOOP_MERCHANT = `${DOUYINLOOP_ORIGIN}/api/apps/douyinloop/merchant`;
export const DOUYINLOOP_RETURN = 'https://mingshop123.com/software/douyinloop';
export const DOUYINLOOP_WEBHOOK = 'https://mingshop123.com/api/webhook/douyinloop';
export type ProductKind = 'customer_license' | 'agent_quota';
export interface DouyinLoopProduct {
  id: string; name: string; kind: ProductKind; amount: number; currency: string;
  billing_type: 'one_time' | 'subscription';
  source_app?: 'douyinloop' | 'legacy_dy';
  purpose?: 'suite_license' | 'legacy_renewal' | 'agent_quota';
  plan_id: string; provider_product_id: string; enabled: boolean; period: string | null;
}
export interface DouyinLoopCatalog { products: DouyinLoopProduct[]; invite_required: boolean; ready: boolean; }
export interface DouyinLoopIntent {
  intent_id: string; checkout_token: string; orderMerchantExternalId: string;
  product: DouyinLoopProduct; agent_id: string | null; expires_at: number;
}
export class DouyinLoopCommerceError extends Error {
  constructor(public readonly code: string, public readonly status = 503) {
    super(code); this.name = 'DouyinLoopCommerceError';
  }
}
export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new DouyinLoopCommerceError('invalid_response');
  return value as Record<string, unknown>;
}
export function identifier(value: unknown, maximum = 128): string {
  if (typeof value !== 'string' || !value || value.length > maximum || !/^[A-Za-z0-9_.:-]+$/.test(value))
    throw new DouyinLoopCommerceError('invalid_identifier', 400);
  return value;
}
export function merchantEnvelope(value: unknown): Record<string, unknown> {
  const row = record(value);
  if (row.app_id !== DOUYINLOOP_APP || row.version !== 1 || row.ok === false)
    throw new DouyinLoopCommerceError('invalid_response');
  return row;
}
export function parseProduct(value: unknown): DouyinLoopProduct {
  const row = record(value);
  if (typeof row.name !== 'string' || !row.name.trim() || row.name.length > 160
      || !['customer_license', 'agent_quota'].includes(String(row.kind))
      || !['one_time', 'subscription'].includes(String(row.billing_type))
      || !Number.isSafeInteger(row.amount) || Number(row.amount) <= 0
      || typeof row.currency !== 'string' || !/^[A-Z]{3}$/.test(row.currency)
      || typeof row.enabled !== 'boolean'
      || row.period !== undefined && row.period !== null && !['monthly', 'quarterly', 'yearly'].includes(String(row.period)))
    throw new DouyinLoopCommerceError('invalid_product');
  const provider = row.provider_product_id === '' ? '' : identifier(row.provider_product_id);
  const source = row.source_app ?? 'douyinloop';
  const purpose = row.kind === 'agent_quota' ? 'agent_quota' : source === 'legacy_dy' ? 'legacy_renewal' : 'suite_license';
  if (!['douyinloop', 'legacy_dy'].includes(String(source)) || row.purpose !== undefined && row.purpose !== purpose)
    throw new DouyinLoopCommerceError('invalid_product');
  return { id: identifier(row.id), name: row.name, kind: row.kind as ProductKind, billing_type: row.billing_type as DouyinLoopProduct['billing_type'],
    source_app: source as DouyinLoopProduct['source_app'], purpose,
    amount: Number(row.amount), currency: row.currency, plan_id: identifier(row.plan_id),
    provider_product_id: provider, enabled: row.enabled, period: typeof row.period === 'string' ? row.period : null };
}
export function parseCatalog(value: unknown): DouyinLoopCatalog {
  const row = merchantEnvelope(value);
  if (!Array.isArray(row.products) || row.products.length > 100 || typeof row.invite_required !== 'boolean'
      || row.ready !== undefined && typeof row.ready !== 'boolean')
    throw new DouyinLoopCommerceError('invalid_catalog');
  const products = row.products.map(parseProduct);
  if (new Set(products.map(item => item.id)).size !== products.length) throw new DouyinLoopCommerceError('invalid_catalog');
  return { products, invite_required: row.invite_required,
    ready: row.ready !== false && products.some(item => item.enabled && item.provider_product_id) };
}
export function parseIntent(value: unknown, expectedProduct: string, at = Date.now() / 1000): DouyinLoopIntent {
  const row = merchantEnvelope(value), product = parseProduct(row.product);
  const intent = identifier(row.intent_id);
  if (row.orderMerchantExternalId !== intent || product.id !== expectedProduct || !product.enabled || !product.provider_product_id
      || typeof row.checkout_token !== 'string' || row.checkout_token.length < 20 || row.checkout_token.length > 1024
      || !Number.isSafeInteger(row.expires_at) || Number(row.expires_at) <= at
      || row.agent_id !== null && (typeof row.agent_id !== 'string' || !row.agent_id))
    throw new DouyinLoopCommerceError('invalid_intent');
  return { intent_id: intent, checkout_token: row.checkout_token, orderMerchantExternalId: intent,
    product, agent_id: row.agent_id as string | null, expires_at: Number(row.expires_at) };
}
export function checkoutURL(value: unknown): string {
  if (typeof value !== 'string' || value.length > 8192) throw new DouyinLoopCommerceError('invalid_checkout_url');
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port
      || !(url.hostname === 'waffo.ai' || url.hostname.endsWith('.waffo.ai')))
    throw new DouyinLoopCommerceError('invalid_checkout_url');
  return url.href;
}
export function checkoutFields(form: URLSearchParams) {
  const product_id = identifier(form.get('product_id'));
  const merchant_order_id = form.get('merchant_order_id') ?? '';
  const buyer_email = String(form.get('email') ?? '').trim().toLowerCase();
  const invite_code = String(form.get('invite_code') ?? '').trim();
  if (!/^[a-f0-9]{32}$/.test(merchant_order_id) || buyer_email.length > 254
      || !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(buyer_email)
      || invite_code.length > 64 || /[\x00-\x20<>]/.test(invite_code))
    throw new DouyinLoopCommerceError('invalid_purchase', 400);
  // Caller-supplied agent_id, kind, amount, authorization and account IDs never
  // cross the bridge. The server-owned intent provides those snapshots.
  return { product_id, merchant_order_id, buyer_email, invite_code };
}
export function safeOrderStatus(value: unknown): Record<string, string | number | null> {
  const row = merchantEnvelope(value);
  const states = ['created', 'bound', 'pending', 'awaiting_payment', 'paid', 'delivering', 'delivered', 'credited', 'refunded', 'refund_review', 'payment_review', 'review', 'expired', 'cancelled'];
  if (typeof row.status !== 'string' || !states.includes(row.status)) throw new DouyinLoopCommerceError('invalid_order_status');
  return { status: row.status, kind: row.kind === 'agent_quota' ? 'agent_quota' : 'customer_license',
    delivery_status: ['pending', 'queued', 'sending', 'retry', 'sent', 'not_required', 'failed', 'uncertain', 'review', 'held'].includes(String(row.delivery_status)) ? String(row.delivery_status) : '',
    product_name: typeof row.product_name === 'string' ? row.product_name.slice(0, 160) : '',
    amount: Number.isSafeInteger(row.amount) ? Number(row.amount) : null,
    currency: typeof row.currency === 'string' && /^[A-Z]{3}$/.test(row.currency) ? row.currency : '' };
}
export const COMMERCE_MESSAGES: Record<string, string> = {
  invalid_acceptance: '验收链接已失效或购买信息不符，请重新打开原验收页。',
  invalid_purchase: '请核对套餐、邮箱和邀请码。', invalid_identifier: '请求中的商品编号无效。',
  invite_required: '此商品需要有效邀请码。', invalid_invite: '邀请码无效或已停用。',
  checkout_conflict: '本次购买信息已改变，请刷新购买页后重新填写。',
  checkout_pending: '支付页面正在准备或结果待核对，请稍后刷新查看，勿重复付款。',
  product_unavailable: '此商品暂未开放购买。', agent_required: '代理额度商品需要先使用代理账号和密码登录。',
  agent_login_failed: '代理账号或密码无效，或当前账号不具备代理权限。',
};
export function commerceMessage(error: unknown): string {
  return error instanceof DouyinLoopCommerceError ? COMMERCE_MESSAGES[error.code] ?? '授权商城暂时不可用，请稍后重试。'
    : '授权商城暂时不可用，请稍后重试。';
}
