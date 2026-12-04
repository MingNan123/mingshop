import { env } from 'cloudflare:workers';
import { createWaffoClient } from '../payments/waffo';
import { decryptSecret, encryptSecret } from '../secrets/crypto';
import { checkoutFields, DOUYINLOOP_WEBHOOK, DouyinLoopCommerceError, parseCatalog, safeOrderStatus } from './douyinloop';
import type { DouyinLoopCatalog } from './douyinloop';
import { WAFFO_STORE_ID } from './catalog';
import { callDouyinLoopMerchant, receiptFromSecret, startDouyinLoopCheckout, verifyProviderProduct } from './douyinloop-commerce';
import type { AgentGrant, CheckoutStore, PendingCheckout } from './douyinloop-commerce';
import { dedicatedWebhookId } from './douyinloop-provider-drafts';
import { ACCEPTANCE_PERMIT_KEY, assertAcceptancePurchase, resolveAcceptancePermit } from './douyinloop-acceptance';
import type { ResolvedAcceptance } from './douyinloop-acceptance';

export const RECEIPT_COOKIE = '__Host-douyinloop_receipt';
export const AGENT_COOKIE = '__Host-douyinloop_agent';
export function encryptionKey(): string {
  const key = env.SECRETS_KEK;
  if (!key || key.length < 32) throw new DouyinLoopCommerceError('shop_credentials_unavailable');
  return key;
}
export async function douyinLoopRequest(operation: string, input: Record<string, unknown> = {}) {
  // A separate credential may be provisioned; the current merchant secret can
  // also authenticate the new product endpoint without exposing it to shoppers.
  const secret = env.DOUYINLOOP_BRIDGE_SECRET ?? env.DOUYIN_BRIDGE_SECRET;
  return callDouyinLoopMerchant(operation, input, { secret, fetcher: fetch });
}
function checkoutStore(permit: ResolvedAcceptance | null = null): CheckoutStore {
  const db = env.DB;
  const fence = permit ? ' AND ? > unixepoch() AND EXISTS(SELECT 1 FROM settings WHERE key=? AND value=?)' : '';
  const fenceArgs = permit ? [permit.expires_at, ACCEPTANCE_PERMIT_KEY, permit.storage_fence] : [];
  return {
    async claim(id, hash, expires) {
      return !!await db.prepare(`INSERT INTO douyinloop_checkout_sessions
        (merchant_order_id,request_hash,state,created_at,expires_at) SELECT ?,?,'creating',?,? WHERE 1=1` + fence +
        ' ON CONFLICT(merchant_order_id) DO NOTHING RETURNING merchant_order_id')
        .bind(id, hash, Math.floor(Date.now() / 1000), expires, ...fenceArgs).first();
    },
    async get(id) { return db.prepare('SELECT * FROM douyinloop_checkout_sessions WHERE merchant_order_id=?' + fence)
      .bind(id, ...fenceArgs).first<PendingCheckout>(); },
    async intent(id, intent, secret) {
      const changed = await db.prepare(`UPDATE douyinloop_checkout_sessions SET intent_id=?,receipt_secret=?,expires_at=MIN(expires_at,?)
        WHERE merchant_order_id=? AND state='creating' AND intent_id IS NULL RETURNING merchant_order_id`)
        .bind(intent.intent_id, secret, intent.expires_at, id).first();
      if (!changed) throw new DouyinLoopCommerceError('checkout_conflict', 409);
    },
    async ready(id, session, secret) {
      const changed = await db.prepare(`UPDATE douyinloop_checkout_sessions SET provider_session_id=?,checkout_url_secret=?,state='ready'
        WHERE merchant_order_id=? AND state='creating' AND intent_id IS NOT NULL RETURNING merchant_order_id`)
        .bind(session, secret, id).first();
      if (!changed) throw new DouyinLoopCommerceError('checkout_conflict', 409);
    },
    async uncertain(id) {
      await db.prepare("UPDATE douyinloop_checkout_sessions SET state='uncertain' WHERE merchant_order_id=? AND state='creating'").bind(id).run();
    },
  };
}
export interface DouyinLoopShopCatalog extends DouyinLoopCatalog {
  acceptance?: Pick<ResolvedAcceptance, 'product_id' | 'buyer_email' | 'merchant_order_id' | 'expires_at'>;
}
function acceptanceDay(catalog: DouyinLoopCatalog) {
  return catalog.products.find(product => product.id === 'dl26_customer_day' && product.kind === 'customer_license'
    && product.source_app === 'douyinloop' && product.plan_id === 'dl26_day'
    && product.billing_type === 'one_time' && product.currency === 'USD' && !!product.provider_product_id);
}
function reviewedCustomer(id: string) {
  return ['day', 'month', 'quarter', 'halfyear', 'year', 'permanent'].some(period => id === 'dl26_customer_' + period);
}
function salesMode(raw: Record<string, unknown>) {
  if (raw.sales_mode !== undefined && !['closed', 'maintenance', 'acceptance', 'public'].includes(String(raw.sales_mode)))
    throw new DouyinLoopCommerceError('invalid_catalog');
  return raw.sales_mode;
}
export async function douyinLoopCatalog(request?: Request): Promise<DouyinLoopShopCatalog> {
  const raw = await douyinLoopRequest('catalog'), catalog = parseCatalog(raw);
  const mode = salesMode(raw);
  const hookReady = (await douyinLoopWebhookState())?.state === 'ready';
  if (request && mode === 'acceptance' && raw.ready === true && hookReady) {
    const permit = await resolveAcceptancePermit(request), day = acceptanceDay(catalog);
    if (permit && day) return { ...catalog, ready: true,
      products: catalog.products.map(product => reviewedCustomer(product.id) ? { ...product, enabled: product.id === day.id } : product),
      acceptance: { product_id: permit.product_id, buyer_email: permit.buyer_email,
        merchant_order_id: permit.merchant_order_id, expires_at: permit.expires_at } };
  }
  // The backend's acceptance `ready` concerns the new day offer. Its separate
  // legacy flag keeps already-ready renewal products on their original path.
  if (mode === 'acceptance') return { ...catalog,
    products: catalog.products.map(product => reviewedCustomer(product.id) ? { ...product, enabled: false } : product),
    ready: hookReady && raw.legacy_ready === true && catalog.products.some(product => product.source_app === 'legacy_dy'
      && product.kind === 'customer_license' && product.enabled && !!product.provider_product_id) };
  return { ...catalog, ready: catalog.ready && hookReady };
}
export function cookieValue(request: Request, name: string): string | null {
  const raw = request.headers.get('Cookie')?.split(';').map(item => item.trim()).find(item => item.startsWith(name + '='));
  if (!raw || raw.length > 4096) return null;
  try { return decodeURIComponent(raw.slice(name.length + 1)); } catch { return null; }
}
export function secureCookie(name: string, secret: string, seconds: number): string {
  return `${name}=${encodeURIComponent(secret)}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${Math.max(0, Math.min(2700, Math.floor(seconds)))}`;
}
export async function agentGrant(request: Request): Promise<AgentGrant | null> {
  const secret = cookieValue(request, AGENT_COOKIE);
  if (!secret) return null;
  const raw = await decryptSecret(encryptionKey(), secret);
  try {
    const value = raw ? JSON.parse(raw) as AgentGrant : null;
    return value && typeof value.agent_authorization === 'string' && value.agent_authorization.length >= 20
      && value.agent_authorization.length <= 2048 && typeof value.agent_id === 'string'
      && value.agent_id.length <= 128 && Number.isSafeInteger(value.expires_at) && value.expires_at > Date.now() / 1000 ? value : null;
  } catch { return null; }
}
export async function loginDouyinLoopAgent(username: string, password: string) {
  const value = await douyinLoopRequest('agent-login', { username, password });
  if (typeof value.agent_authorization !== 'string' || value.agent_authorization.length < 20 || value.agent_authorization.length > 2048
      || typeof value.agent_id !== 'string' || !value.agent_id || ![1, 2].includes(Number(value.level)) || !Number.isSafeInteger(value.expires_at)
      || Number(value.expires_at) <= Date.now() / 1000) throw new DouyinLoopCommerceError('agent_login_failed', 403);
  const grant = { agent_authorization: value.agent_authorization, agent_id: value.agent_id, expires_at: Number(value.expires_at) };
  return { secret: await encryptSecret(encryptionKey(), JSON.stringify(grant)), expires_at: grant.expires_at };
}
export async function createDouyinLoopCheckout(form: URLSearchParams, request: Request) {
  if ((await douyinLoopWebhookState())?.state !== 'ready') throw new DouyinLoopCommerceError('checkout_not_ready', 503);
  const raw = await douyinLoopRequest('catalog');
  const mode = salesMode(raw);
  const fields = checkoutFields(form);
  let permit: ResolvedAcceptance | null = null;
  if (mode === 'acceptance' && reviewedCustomer(fields.product_id)) {
    if (raw.ready !== true || !acceptanceDay(parseCatalog(raw))) throw new DouyinLoopCommerceError('checkout_not_ready', 503);
    permit = await resolveAcceptancePermit(request);
    if (!permit) throw new DouyinLoopCommerceError('invalid_acceptance', 403);
    assertAcceptancePurchase(permit, fields);
    if (fields.invite_code) throw new DouyinLoopCommerceError('invalid_acceptance', 403);
  } else if (['closed', 'maintenance'].includes(String(mode)) && reviewedCustomer(fields.product_id)) {
    throw new DouyinLoopCommerceError('checkout_not_ready', 503);
  }
  // Only a server-validated private permit adds this merchant field. Shopper
  // form fields and an old agent cookie cannot enable acceptance purchases.
  return startDouyinLoopCheckout(form, permit ? null : await agentGrant(request), {
    store: checkoutStore(permit), merchant: (operation, input = {}) => douyinLoopRequest(operation,
      permit && operation === 'order-intent' ? { ...input, acceptance: true } : input),
    encryptionKey: encryptionKey(),
    verifyProduct: async product => {
      const result = await createWaffoClient().graphql.query<Record<string, unknown>>({
        query: `query ($storeId: String!) {
          onetimeProductsCount(storeId: $storeId)
          subscriptionProductsCount(storeId: $storeId)
          onetimeProducts(storeId: $storeId, limit: 1000, offset: 0) { id status prices { currency priceInfo { amount } } }
          subscriptionProducts(storeId: $storeId, limit: 1000, offset: 0) { id status billingPeriod prices { currency priceInfo { amount } } }
        }`, variables: { storeId: WAFFO_STORE_ID } });
      if (result.errors?.length || !result.data) throw new DouyinLoopCommerceError('provider_product_unconfirmed');
      verifyProviderProduct(product, result.data);
    },
    createSession: input => createWaffoClient().checkout.createSession(input) });
}
export async function douyinLoopOrderStatus(request: Request) {
  const receipt = await receiptFromSecret(encryptionKey(), cookieValue(request, RECEIPT_COOKIE));
  if (!receipt) throw new DouyinLoopCommerceError('order_not_found', 404);
  return safeOrderStatus(await douyinLoopRequest('order-status', {
    intent_id: receipt.intent_id, checkout_token: receipt.checkout_token }));
}
export async function douyinLoopWebhookState() {
  return env.DB.prepare("SELECT state,provider_id FROM douyinloop_integrations WHERE name='webhook'")
    .first<{ state: string; provider_id: string | null }>();
}
export async function registerDouyinLoopWebhook() {
  const claimed = await env.DB.prepare(`UPDATE douyinloop_integrations SET state='creating',updated_at=?
    WHERE name='webhook' AND state='new' RETURNING name`).bind(Math.floor(Date.now() / 1000)).first();
  if (!claimed) throw new DouyinLoopCommerceError('integration_already_started', 409);
  try {
    const { webhook } = await createWaffoClient().webhooks.add({ storeId: WAFFO_STORE_ID, channel: 'http',
      url: DOUYINLOOP_WEBHOOK, events: ['order.completed', 'subscription.payment_succeeded', 'refund.succeeded'], testMode: false });
    await env.DB.prepare("UPDATE douyinloop_integrations SET state='ready',provider_id=?,updated_at=? WHERE name='webhook' AND state='creating'")
      .bind(webhook.id, Math.floor(Date.now() / 1000)).run();
  } catch {
    await env.DB.prepare("UPDATE douyinloop_integrations SET state='uncertain',updated_at=? WHERE name='webhook' AND state='creating'")
      .bind(Math.floor(Date.now() / 1000)).run();
    throw new DouyinLoopCommerceError('integration_uncertain', 409);
  }
}
export async function reconcileDouyinLoopWebhook() {
  const result = await createWaffoClient().graphql.query<Record<string, unknown>>({
    query: `query ($storeId: String!) { store(id: $storeId) { id storeWebhooks { id url channel events testMode } } }`,
    variables: { storeId: WAFFO_STORE_ID } });
  if (result.errors?.length || !result.data) throw new DouyinLoopCommerceError('integration_uncertain', 409);
  const id = dedicatedWebhookId(result.data, WAFFO_STORE_ID, DOUYINLOOP_WEBHOOK);
  const changed = await env.DB.prepare("UPDATE douyinloop_integrations SET state='ready',provider_id=?,updated_at=? WHERE name='webhook' AND (provider_id IS NULL OR provider_id=?) RETURNING name")
    .bind(id, Math.floor(Date.now() / 1000), id).first();
  if (!changed) throw new DouyinLoopCommerceError('integration_uncertain', 409);
}
