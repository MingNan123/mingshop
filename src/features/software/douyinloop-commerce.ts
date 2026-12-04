import { decryptSecret, encryptSecret } from '../secrets/crypto';
import { checkoutFields, checkoutURL, DOUYINLOOP_MERCHANT, DouyinLoopCommerceError, merchantEnvelope, parseIntent } from './douyinloop';
import { limitedText, signature } from './signing';
import { minorAmount } from '../payments/waffoLedger';
import type { DouyinLoopIntent, DouyinLoopProduct } from './douyinloop';

export interface AgentGrant { agent_authorization: string; agent_id: string; expires_at: number; }
export interface CheckoutReceipt { intent_id: string; checkout_token: string; expires_at: number; }
export interface PendingCheckout {
  merchant_order_id: string; request_hash: string; state: string; expires_at: number;
  receipt_secret: string | null; checkout_url_secret: string | null;
}
export interface CheckoutStore {
  claim(id: string, hash: string, expires: number): Promise<boolean>;
  get(id: string): Promise<PendingCheckout | null>;
  intent(id: string, intent: DouyinLoopIntent, secret: string): Promise<void>;
  ready(id: string, providerSession: string, urlSecret: string): Promise<void>;
  uncertain(id: string): Promise<void>;
}
export type MerchantRequest = (operation: string, input?: Record<string, unknown>) => Promise<Record<string, unknown>>;
const DIAGNOSTIC_OPERATIONS = new Set(['catalog', 'validate-invite', 'agent-login', 'order-intent', 'bind-payment', 'payment-event', 'order-status']);
const DIAGNOSTIC_CODES = new Set(['merchant_authentication_failed', 'merchant_request_replayed', 'checkout_not_ready',
  'payments_not_enabled', 'invite_required', 'invalid_invite', 'product_not_available', 'agent_credentials_invalid',
  'agent_login_required', 'agent_session_revoked', 'agent_topup_target_forbidden', 'login_rate_limited',
  'merchant_order_conflict', 'checkout_not_found', 'provider_session_conflict', 'checkout_expired']);
function bridgeDiagnostic(operation: string, phase: string, response?: Response, code = ''): void {
  const mime = response?.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  console.warn('[douyinloop-bridge]', {
    operation: DIAGNOSTIC_OPERATIONS.has(operation) ? operation : 'invalid', phase,
    ...(response ? { http_status: response.status,
      content_type: ['application/json', 'application/problem+json', 'text/html', 'text/plain'].includes(mime ?? '') ? mime : 'other' } : {}),
    ...(code ? { code } : {}),
  });
}
export async function callDouyinLoopMerchant(operation: string, input: Record<string, unknown>, deps: {
  secret: string | undefined; fetcher: typeof fetch; timestamp?: number; nonce?: string;
}): Promise<Record<string, unknown>> {
  if (!deps.secret || deps.secret.length < 32) {
    bridgeDiagnostic(operation, 'configuration', undefined, 'missing_credentials');
    throw new DouyinLoopCommerceError('shop_credentials_unavailable');
  }
  const stamp = deps.timestamp ?? Math.floor(Date.now() / 1000);
  const raw = JSON.stringify({ ...input, version: 1, operation, nonce: deps.nonce ?? crypto.randomUUID().replaceAll('-', '') });
  let response: Response;
  try {
    response = await deps.fetcher.call(globalThis, DOUYINLOOP_MERCHANT, { method: 'POST', body: raw, redirect: 'manual', signal: AbortSignal.timeout(15000),
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'User-Agent': 'MingShop-DouyinLoop-Bridge/1', 'X-MingShop-Time': String(stamp),
        'X-MingShop-Signature': await signature(deps.secret, stamp, raw) } });
  } catch { bridgeDiagnostic(operation, 'network', undefined, 'network_error'); throw new DouyinLoopCommerceError('backend_unavailable'); }
  let value: unknown;
  try { value = JSON.parse(await limitedText(response, 128000)); }
  catch { bridgeDiagnostic(operation, 'decode', response, 'invalid_json_or_size'); throw new DouyinLoopCommerceError('invalid_response'); }
  if (!response.ok) {
    const row = value && typeof value === 'object' ? value as Record<string, unknown> : {};
    bridgeDiagnostic(operation, 'http', response, DIAGNOSTIC_CODES.has(String(row.error)) ? String(row.error) : 'backend_rejected');
    const aliases: Record<string, string> = { product_not_available: 'product_unavailable', agent_credentials_invalid: 'agent_login_failed',
      agent_purchase_session_required: 'agent_required', agent_purchase_session_invalid: 'agent_required' };
    const error = aliases[String(row.error)] ?? String(row.error);
    const allowed = ['invite_required', 'invalid_invite', 'product_unavailable', 'agent_required', 'agent_login_failed'];
    throw new DouyinLoopCommerceError(allowed.includes(error) ? error : 'backend_rejected',
      [400, 401, 403, 409, 429].includes(response.status) ? response.status : 503);
  }
  try { return merchantEnvelope(value); }
  catch (error) { bridgeDiagnostic(operation, 'envelope', response, 'invalid_envelope'); throw error; }
}
export interface CheckoutDependencies {
  store: CheckoutStore; merchant: MerchantRequest; encryptionKey: string;
  verifyProduct: (product: DouyinLoopProduct) => Promise<void>;
  createSession: (input: { productId: string; currency: string; buyerEmail: string; orderMerchantExternalId: string;
    metadata: Record<string, string>; successUrl: string; expiresInSeconds: number }) => Promise<{ sessionId: string; checkoutUrl: string }>;
  now?: () => number;
}
export function verifyProviderProduct(product: DouyinLoopProduct, value: unknown): void {
  if (!value || typeof value !== 'object') throw new DouyinLoopCommerceError('provider_product_unconfirmed');
  const data = value as Record<string, unknown>;
  if (!Array.isArray(data.onetimeProducts) || !Array.isArray(data.subscriptionProducts)
      || data.onetimeProducts.length > 1000 || data.subscriptionProducts.length > 1000
      || !Number.isSafeInteger(data.onetimeProductsCount) || Number(data.onetimeProductsCount) < 0
      || Number(data.onetimeProductsCount) > 1000 || data.onetimeProductsCount !== data.onetimeProducts.length
      || !Number.isSafeInteger(data.subscriptionProductsCount) || Number(data.subscriptionProductsCount) < 0
      || Number(data.subscriptionProductsCount) > 1000 || data.subscriptionProductsCount !== data.subscriptionProducts.length)
    throw new DouyinLoopCommerceError('provider_product_unconfirmed');
  const matches = [...data.onetimeProducts.map(row => ({ row, type: 'one_time' })),
    ...data.subscriptionProducts.map(row => ({ row, type: 'subscription' }))]
    .filter(item => item.row && typeof item.row === 'object' && item.row.id === product.provider_product_id);
  if (matches.length !== 1 || matches[0].type !== product.billing_type || matches[0].row.status !== 'active')
    throw new DouyinLoopCommerceError('provider_product_mismatch');
  const row = matches[0].row as Record<string, unknown>;
  if (product.billing_type === 'subscription' && product.period && row.billingPeriod !== product.period)
    throw new DouyinLoopCommerceError('provider_product_mismatch');
  if (!Array.isArray(row.prices)) throw new DouyinLoopCommerceError('provider_product_unconfirmed');
  const prices = row.prices.filter(price => price && typeof price === 'object' && price.currency === product.currency);
  if (prices.length !== 1 || !prices[0].priceInfo || minorAmount(prices[0].priceInfo.amount, product.currency) !== product.amount)
    throw new DouyinLoopCommerceError('provider_price_mismatch');
}
export async function requestHash(value: unknown): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
  return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
export async function receiptFromSecret(key: string, secret: string | null, at = Date.now() / 1000): Promise<CheckoutReceipt | null> {
  if (!secret) return null;
  const raw = await decryptSecret(key, secret);
  try {
    const row = raw ? JSON.parse(raw) as CheckoutReceipt : null;
    if (!row || !/^dl_[a-f0-9]{32}$/.test(row.intent_id) || typeof row.checkout_token !== 'string'
        || row.checkout_token.length < 20 || row.checkout_token.length > 1024
        || !Number.isSafeInteger(row.expires_at) || row.expires_at <= at) return null;
    return { intent_id: row.intent_id, checkout_token: row.checkout_token, expires_at: row.expires_at };
  } catch { return null; }
}
export async function startDouyinLoopCheckout(form: URLSearchParams, agent: AgentGrant | null, deps: CheckoutDependencies) {
  const fields = checkoutFields(form), at = (deps.now ?? (() => Math.floor(Date.now() / 1000)))();
  if (!deps.encryptionKey || deps.encryptionKey.length < 32) throw new DouyinLoopCommerceError('shop_credentials_unavailable');
  const hash = await requestHash({ ...fields, agent: agent?.agent_id ?? null });
  const claimed = await deps.store.claim(fields.merchant_order_id, hash, at + 2700);
  if (!claimed) {
    const previous = await deps.store.get(fields.merchant_order_id);
    if (!previous || previous.request_hash !== hash) throw new DouyinLoopCommerceError('checkout_conflict', 409);
    const receipt = await receiptFromSecret(deps.encryptionKey, previous.receipt_secret, at);
    if (previous.state !== 'ready' || previous.expires_at <= at || !receipt || !previous.checkout_url_secret)
      throw new DouyinLoopCommerceError('checkout_pending', 409);
    const rawURL = await decryptSecret(deps.encryptionKey, previous.checkout_url_secret);
    return { url: checkoutURL(rawURL), receipt, receipt_secret: previous.receipt_secret };
  }
  try {
    const request: Record<string, unknown> = { ...fields };
    if (agent && agent.expires_at > at) request.agent_authorization = agent.agent_authorization;
    const intent = parseIntent(await deps.merchant('order-intent', request), fields.product_id, at);
    if (!/^dl_[a-f0-9]{32}$/.test(intent.intent_id)) throw new DouyinLoopCommerceError('invalid_intent');
    if (intent.product.kind === 'agent_quota' && (!agent || agent.expires_at <= at)) throw new DouyinLoopCommerceError('agent_required', 403);
    const receipt = { intent_id: intent.intent_id, checkout_token: intent.checkout_token, expires_at: Math.min(intent.expires_at, at + 2700) };
    const receipt_secret = await encryptSecret(deps.encryptionKey, JSON.stringify(receipt));
    await deps.store.intent(fields.merchant_order_id, intent, receipt_secret);
    await deps.verifyProduct(intent.product);
    const session = await deps.createSession({ productId: intent.product.provider_product_id, currency: intent.product.currency,
      buyerEmail: fields.buyer_email, orderMerchantExternalId: intent.intent_id,
      metadata: { app_id: 'douyinloop', intent_id: intent.intent_id },
      successUrl: `https://mingshop123.com/software/douyinloop?intent=${intent.intent_id}`, expiresInSeconds: 2700 });
    if (typeof session.sessionId !== 'string' || !session.sessionId || session.sessionId.length > 128)
      throw new DouyinLoopCommerceError('invalid_provider_session');
    const url = checkoutURL(session.checkoutUrl);
    const bound = await deps.merchant('bind-payment', { intent_id: intent.intent_id, checkout_token: intent.checkout_token,
      provider_session_id: session.sessionId });
    if (merchantEnvelope(bound).ok !== true) throw new DouyinLoopCommerceError('payment_binding_failed');
    await deps.store.ready(fields.merchant_order_id, session.sessionId, await encryptSecret(deps.encryptionKey, url));
    return { url, receipt, receipt_secret };
  } catch (error) {
    await deps.store.uncertain(fields.merchant_order_id);
    throw error;
  }
}
