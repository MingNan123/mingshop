import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { Miniflare } from 'miniflare';
import type { D1Database } from '@cloudflare/workers-types';
import type { APIContext } from 'astro';
import { createDouyinLoopCheckout, douyinLoopCatalog, douyinLoopOrderStatus, RECEIPT_COOKIE } from './douyinloop-service';
import { POST } from '../../pages/api/software/douyinloop/checkout';
import { ACCEPTANCE_PERMIT_KEY, CUSTOMER_ARTIFACT_PREFIX, renewAcceptancePermit } from './douyinloop-acceptance';

const fixture = vi.hoisted(() => ({ resolve: vi.fn(), graphql: vi.fn(), session: vi.fn(),
  env: { DB: undefined as unknown, SECRETS_KEK: 'fixture-vault-' + 'k'.repeat(40),
    DOUYINLOOP_BRIDGE_SECRET: 'fixture-merchant-' + 'm'.repeat(40) } }));
vi.mock('cloudflare:workers', () => ({ env: fixture.env }));
vi.mock('../payments/waffo', () => ({ createWaffoClient: () => ({ graphql: { query: fixture.graphql },
  checkout: { createSession: fixture.session } }) }));
vi.mock('./douyinloop-acceptance', async original => ({ ...await original<typeof import('./douyinloop-acceptance')>(),
  resolveAcceptancePermit: fixture.resolve }));

const orderId = 'a'.repeat(32), intentId = 'dl_' + 'b'.repeat(32), checkoutToken = 'fixture-private-receipt-' + 'c'.repeat(32);
const products = ['day','month','quarter','halfyear','year','permanent'].map((period, index) => ({
  id: 'dl26_customer_' + period, plan_id: 'dl26_' + period, name: 'fixture ' + period, amount: 147 + index,
  currency: 'USD', kind: 'customer_license', source_app: 'douyinloop', purpose: 'suite_license',
  provider_product_id: 'PROD_' + String.fromCharCode(65 + index).repeat(22), billing_type: 'one_time', period: null, enabled: false,
}));
const legacyProduct = { ...products[0], id: 'legacy_renew', source_app: 'legacy_dy', purpose: 'legacy_renewal',
  plan_id: 'legacy_month', amount: 2000, provider_product_id: 'PROD_' + 'L'.repeat(22), enabled: true };
const permitFacts = { request_id: 'd'.repeat(32), product_id: 'dl26_customer_day' as const,
  buyer_email: 'owner@example.test', buyer_email_sha256: 'e'.repeat(64), merchant_order_id: orderId,
  source_sha256: 'f'.repeat(64), manifest_sha256: '0'.repeat(64),
  issued_at: Math.floor(Date.now() / 1000), expires_at: Math.floor(Date.now() / 1000) + 3600 };
const permitRecord = { version: 1, state: 'open', request_id: permitFacts.request_id, product_id: permitFacts.product_id,
  merchant_order_id: orderId, buyer_email_sha256: permitFacts.buyer_email_sha256, buyer_email_secret: 'synthetic-fixture-encrypted-email',
  token_sha256: '2'.repeat(64), source_sha256: permitFacts.source_sha256, manifest_sha256: permitFacts.manifest_sha256,
  rows_sha256: '3'.repeat(64), issued_at: permitFacts.issued_at, expires_at: permitFacts.expires_at,
  artifact_key: CUSTOMER_ARTIFACT_PREFIX + permitFacts.request_id };
const permit = { ...permitFacts, storage_fence: JSON.stringify(permitRecord) };
const changedPurchases: Record<string, string>[] = [{ email: 'other@example.test' }, { product_id: products[1].id },
  { merchant_order_id: '9'.repeat(32) }, { invite_code: 'DLC-unapproved' }];
function request(fields: Record<string, string> = {}, cookie = 'fixture-permit=valid') {
  return new Request('https://mingshop123.com/api/software/douyinloop/checkout', { method: 'POST',
    headers: { Origin: 'https://mingshop123.com', Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ product_id: products[0].id, merchant_order_id: orderId,
      email: permit.buyer_email, invite_code: '', ...fields }) });
}
describe('private acceptance through the normal checkout, receipt and return service', () => {
  let mf: Miniflare, db: D1Database, mode: string, ready: boolean, legacy: boolean;
  const calls: Array<Record<string, unknown>> = [];
  beforeAll(async () => {
    mf = new Miniflare({ modules: true, script: 'export default {fetch(){return new Response("fixture")}}',
      compatibilityDate: '2026-07-20', d1Databases: ['DB'] });
    db = await mf.getD1Database('DB') as unknown as D1Database;fixture.env.DB = db;
    await db.exec('CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL,updated_at TEXT DEFAULT CURRENT_TIMESTAMP)');
    await db.exec(readFileSync(new URL('../../../migrations/0050_douyinloop_checkout.sql', import.meta.url), 'utf8')
      .replace(/--[^\n]*/g, '').replace(/\s+/g, ' '));
  });
  beforeEach(async () => {
    vi.clearAllMocks();calls.length = 0;mode = 'acceptance';ready = true;legacy = false;
    await db.batch([db.prepare('DELETE FROM douyinloop_checkout_sessions'),
      db.prepare('DELETE FROM settings'), db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').bind(ACCEPTANCE_PERMIT_KEY, permit.storage_fence),
      db.prepare("UPDATE douyinloop_integrations SET state='ready',provider_id='fixture-hook'")]);
    fixture.resolve.mockImplementation(async (req: Request) => req.headers.get('Cookie')?.includes('fixture-permit=valid') ? permit : null);
    fixture.session.mockResolvedValue({ sessionId: 'fixture-session', checkoutUrl: 'https://pancake.waffo.ai/checkout/fixture' });
    fixture.graphql.mockResolvedValue({ data: { onetimeProducts: [...products, legacyProduct].map(product => ({ id: product.provider_product_id,
      status: 'active', prices: [{ currency: 'USD', priceInfo: { amount: (product.amount / 100).toFixed(2) } }] })),
      onetimeProductsCount: products.length + 1, subscriptionProducts: [], subscriptionProductsCount: 0 } });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body));calls.push(body);
      const common = { version: 1, app_id: 'douyinloop', ok: true };
      let data: Record<string, unknown>;
      if (body.operation === 'catalog') data = { ...common, ready, sales_mode: mode, legacy_ready: legacy, invite_required: false,
        products: [...products.map(product => ({ ...product, enabled: mode === 'public' })), ...(legacy ? [legacyProduct] : [])] };
      else if (body.operation === 'order-intent') data = { ...common, intent_id: intentId, orderMerchantExternalId: intentId,
        checkout_token: checkoutToken, expires_at: Math.floor(Date.now() / 1000) + 2700,
        product: { ...(body.product_id === legacyProduct.id ? legacyProduct : products[0]), enabled: true }, agent_id: null };
      else if (body.operation === 'bind-payment') data = common;
      else if (body.operation === 'order-status') {
        expect(body.intent_id).toBe(intentId);expect(body.checkout_token).toBe(checkoutToken);
        data = { ...common, status: 'delivered', kind: 'customer_license', delivery_status: 'sent',
          product_name: 'fixture day', amount: 147, currency: 'USD' };
      } else throw new Error('Unexpected fixture merchant operation');
      return new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });
    });
  });
  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(async () => { await mf?.dispose(); });
  it('keeps public choices closed while only a valid private request exposes the fixed day', async () => {
    const publicView = await douyinLoopCatalog(new Request('https://mingshop123.com/software/douyinloop'));
    expect(publicView.ready).toBe(false);expect(publicView.acceptance).toBeUndefined();
    const privateView = await douyinLoopCatalog(new Request('https://mingshop123.com/software/douyinloop', { headers: { Cookie: 'fixture-permit=valid' } }));
    expect(privateView.ready).toBe(true);expect(privateView.products.filter(product => product.enabled).map(product => product.id)).toEqual([products[0].id]);
    expect(privateView.acceptance).toMatchObject({ buyer_email: permit.buyer_email, merchant_order_id: orderId });
    expect(JSON.stringify(privateView)).not.toContain('storage_fence');expect(JSON.stringify(privateView)).not.toContain(permit.storage_fence);
  });
  it('renew-first rejects an already resolved old request before any merchant quote or SDK session', async () => {
    let reached!: () => void, resume!: () => void;
    const paused = new Promise<void>(resolve => { reached = resolve; }), released = new Promise<void>(resolve => { resume = resolve; });
    fixture.resolve.mockImplementationOnce(async () => { reached();await released;return permit; });
    const pending = POST({ request: request() } as APIContext);await paused;
    await db.prepare('UPDATE settings SET value=? WHERE key=?').bind(JSON.stringify({ ...permitRecord, request_id: '9'.repeat(32),
      token_sha256: '8'.repeat(64) }), ACCEPTANCE_PERMIT_KEY).run();
    resume();const response = await pending;
    expect(response.status).toBe(409);expect(fixture.session).not.toHaveBeenCalled();
    expect(calls.some(call => call.operation === 'order-intent')).toBe(false);
    expect(await db.prepare('SELECT 1 FROM douyinloop_checkout_sessions').first()).toBeNull();
  });
  it('claim-first blocks a renewal even while the one SDK request remains in flight', async () => {
    let reached!: () => void, resume!: () => void;
    const started = new Promise<void>(resolve => { reached = resolve; }), released = new Promise<void>(resolve => { resume = resolve; });
    fixture.session.mockImplementationOnce(async () => { reached();await released;return { sessionId: 'fixture-session', checkoutUrl: 'https://pancake.waffo.ai/checkout/fixture' }; });
    const pending = POST({ request: request() } as APIContext);await started;
    const before = (await db.prepare('SELECT value FROM settings WHERE key=?').bind(ACCEPTANCE_PERMIT_KEY).first<{ value: string }>())!.value;
    try {
      await expect(renewAcceptancePermit(db, { request_id: '9'.repeat(32), source_sha256: permit.source_sha256,
        manifest_sha256: permit.manifest_sha256, rows_sha256: permitRecord.rows_sha256,
        acceptance_email_sha256: permit.buyer_email_sha256 }, 'fixture-running', permit.expires_at + 1)).rejects.toThrow('invalid_acceptance');
      expect((await db.prepare('SELECT value FROM settings WHERE key=?').bind(ACCEPTANCE_PERMIT_KEY).first<{ value: string }>())!.value).toBe(before);
    } finally { resume(); }
    expect((await pending).status).toBe(303);expect(fixture.session).toHaveBeenCalledTimes(1);
  });
  it('an old generation cannot reuse a new generation ready checkout, while the new generation can', async () => {
    const renewed = { ...permit, request_id: '9'.repeat(32), storage_fence: JSON.stringify({ ...permitRecord,
      request_id: '9'.repeat(32), token_sha256: '8'.repeat(64) }) };
    await db.prepare('UPDATE settings SET value=? WHERE key=?').bind(renewed.storage_fence, ACCEPTANCE_PERMIT_KEY).run();
    fixture.resolve.mockResolvedValue(renewed);
    const first = await POST({ request: request() } as APIContext);expect(first.status).toBe(303);
    fixture.resolve.mockResolvedValue(permit);
    const stale = await POST({ request: request() } as APIContext);expect(stale.status).toBe(409);expect(stale.headers.get('Location')).toBeNull();
    fixture.resolve.mockResolvedValue(renewed);
    const repeated = await POST({ request: request() } as APIContext);
    expect(repeated.status).toBe(303);expect(repeated.headers.get('Location')).toBe(first.headers.get('Location'));
    expect(fixture.session).toHaveBeenCalledTimes(1);expect(calls.filter(call => call.operation === 'order-intent')).toHaveLength(1);
  });
  it('the database expiry fence blocks a previously resolved capability that expired before claim', async () => {
    const expires = Math.floor(Date.now() / 1000) - 1, stale = { ...permit, expires_at: expires,
      storage_fence: JSON.stringify({ ...permitRecord, issued_at: expires - 3600, expires_at: expires }) };
    await db.prepare('UPDATE settings SET value=? WHERE key=?').bind(stale.storage_fence, ACCEPTANCE_PERMIT_KEY).run();
    fixture.resolve.mockResolvedValue(stale);
    expect((await POST({ request: request() } as APIContext)).status).toBe(409);
    expect(fixture.session).not.toHaveBeenCalled();expect(calls.some(call => call.operation === 'order-intent')).toBe(false);
  });
  it('cannot use a valid permit to override backend or webhook readiness', async () => {
    const req = new Request('https://mingshop123.com/software/douyinloop', { headers: { Cookie: 'fixture-permit=valid' } });
    ready = false;expect((await douyinLoopCatalog(req)).ready).toBe(false);
    ready = true;await db.prepare("UPDATE douyinloop_integrations SET state='uncertain'").run();
    expect((await douyinLoopCatalog(req)).ready).toBe(false);
    await expect(createDouyinLoopCheckout(new URLSearchParams(await request().text()), request())).rejects.toThrow('checkout_not_ready');
    expect(fixture.session).not.toHaveBeenCalled();
  });
  it.each(['acceptance', 'maintenance'])('preserves ready legacy renewal view and ordinary checkout during %s', async state => {
    mode = state;legacy = true;ready = state !== 'acceptance';
    const view = await douyinLoopCatalog(new Request('https://mingshop123.com/software/douyinloop'));
    expect(view.ready).toBe(true);expect(view.acceptance).toBeUndefined();
    expect(view.products.filter(product => product.enabled).map(product => product.id)).toEqual([legacyProduct.id]);
    const response = await POST({ request: request({ product_id: legacyProduct.id, email: 'legacy@example.test' }, '') } as APIContext);
    expect(response.status).toBe(303);expect(fixture.resolve).not.toHaveBeenCalled();
    expect(calls.find(call => call.operation === 'order-intent')).not.toHaveProperty('acceptance');
  });
  it('a valid private day does not disable an already-ready legacy renewal offer', async () => {
    legacy = true;
    const view = await douyinLoopCatalog(new Request('https://mingshop123.com/software/douyinloop', { headers: { Cookie: 'fixture-permit=valid' } }));
    expect(view.products.filter(product => product.enabled).map(product => product.id)).toEqual([products[0].id, legacyProduct.id]);
    const response = await POST({ request: request({ product_id: legacyProduct.id }, 'fixture-permit=valid') } as APIContext);
    expect(response.status).toBe(303);expect(calls.find(call => call.operation === 'order-intent')).not.toHaveProperty('acceptance');
  });
  it.each(changedPurchases)('rejects changed private purchase fields before claiming or creating: %s', async fields => {
    const response = await POST({ request: request(fields) } as APIContext);
    expect(response.status).toBe(403);expect(fixture.session).not.toHaveBeenCalled();
    expect(calls.some(call => call.operation === 'order-intent')).toBe(false);
    expect(await db.prepare('SELECT COUNT(*) AS n FROM douyinloop_checkout_sessions').first('n')).toBe(0);
  });
  it('ignores a shopper-supplied acceptance field without a valid private cookie', async () => {
    const response = await POST({ request: request({ acceptance: 'true' }, '') } as APIContext);
    expect(response.status).toBe(403);expect(fixture.session).not.toHaveBeenCalled();
    expect(calls.some(call => call.operation === 'order-intent')).toBe(false);
  });
  it('checks the day beyond a synthetic default page and binds only its real session', async () => {
    // Twenty is a synthetic fixture boundary, not a claim about Waffo defaults.
    const syntheticPageSize = 20;
    const unrelated = Array.from({ length: syntheticPageSize + 5 }, (_, index) => ({ id: 'PROD_unrelated_' + index,
      status: 'active', prices: [{ currency: 'USD', priceInfo: { amount: '9.99' } }] }));
    const day = { id: products[0].provider_product_id, status: 'active',
      prices: [{ currency: 'USD', priceInfo: { amount: (products[0].amount / 100).toFixed(2) } }] };
    const all = [...unrelated, day];
    fixture.graphql.mockImplementationOnce(async (input: { query: string }) => {
      expect(input.query).toContain('onetimeProductsCount(storeId: $storeId)');
      expect(input.query).toContain('subscriptionProductsCount(storeId: $storeId)');
      expect(input.query).toContain('onetimeProducts(storeId: $storeId, limit: 1000, offset: 0)');
      expect(input.query).toContain('subscriptionProducts(storeId: $storeId, limit: 1000, offset: 0)');
      const complete = input.query.includes('limit: 1000, offset: 0');
      return { data: { onetimeProducts: complete ? all : all.slice(0, syntheticPageSize),
        onetimeProductsCount: all.length, subscriptionProducts: [], subscriptionProductsCount: 0 } };
    });
    const response = await POST({ request: request() } as APIContext);
    expect(response.status).toBe(303);expect(fixture.session).toHaveBeenCalledTimes(1);
    expect(fixture.session).toHaveBeenCalledWith(expect.objectContaining({ productId: day.id, orderMerchantExternalId: intentId }));
    expect(calls.filter(call => call.operation === 'bind-payment')).toHaveLength(1);
  });
  it('holds truncated inventory before createSession even if the selected day is visible', async () => {
    const day = { id: products[0].provider_product_id, status: 'active',
      prices: [{ currency: 'USD', priceInfo: { amount: (products[0].amount / 100).toFixed(2) } }] };
    fixture.graphql.mockResolvedValueOnce({ data: { onetimeProducts: [day], onetimeProductsCount: 26,
      subscriptionProducts: [], subscriptionProductsCount: 0 } });
    const response = await POST({ request: request() } as APIContext);
    expect(response.status).toBe(503);expect(fixture.session).not.toHaveBeenCalled();
    expect(calls.some(call => call.operation === 'bind-payment')).toBe(false);
    expect(await db.prepare('SELECT state FROM douyinloop_checkout_sessions').first('state')).toBe('uncertain');
  });
  it('sets the real encrypted receipt cookie and reuses the same provider session on repeat submission', async () => {
    const first = await POST({ request: request() } as APIContext), second = await POST({ request: request() } as APIContext);
    expect(first.status).toBe(303);expect(second.headers.get('Location')).toBe(first.headers.get('Location'));
    expect(fixture.session).toHaveBeenCalledTimes(1);
    const quotes = calls.filter(call => call.operation === 'order-intent');expect(quotes).toHaveLength(1);
    expect(quotes[0]).toMatchObject({ acceptance: true, product_id: products[0].id, buyer_email: permit.buyer_email });
    expect(calls.filter(call => call.operation === 'bind-payment')).toHaveLength(1);
    expect(calls.filter(call => call.operation !== 'order-intent').some(call => 'acceptance' in call)).toBe(false);
    const cookie = first.headers.get('Set-Cookie')!;
    expect(cookie).toContain(RECEIPT_COOKIE + '=');expect(cookie).toContain('Secure; HttpOnly; SameSite=Lax');
    expect(cookie).not.toContain(checkoutToken);expect(cookie).not.toContain(permit.buyer_email);
    const saved = await db.prepare('SELECT receipt_secret,checkout_url_secret FROM douyinloop_checkout_sessions').first<{receipt_secret: string;checkout_url_secret: string}>();
    expect(saved!.receipt_secret).not.toContain(checkoutToken);expect(saved!.checkout_url_secret).not.toContain('waffo.ai');
    const status = await douyinLoopOrderStatus(new Request('https://mingshop123.com/software/douyinloop?intent=' + intentId,
      { headers: { Cookie: cookie.split(';')[0] } }));
    expect(status).toMatchObject({ status: 'delivered', delivery_status: 'sent' });
    expect(JSON.stringify(status)).not.toContain(checkoutToken);
  });
  it('public opening ignores stale private cookies and never sends an acceptance marker', async () => {
    mode = 'public';
    const view = await douyinLoopCatalog(new Request('https://mingshop123.com/software/douyinloop', { headers: { Cookie: 'fixture-permit=valid' } }));
    expect(view.products.filter(product => product.enabled)).toHaveLength(6);expect(view.acceptance).toBeUndefined();
    const response = await POST({ request: request({ acceptance: 'true' }) } as APIContext);
    expect(response.status).toBe(303);expect(calls.find(call => call.operation === 'order-intent')).not.toHaveProperty('acceptance');
    expect(fixture.resolve).not.toHaveBeenCalled();
  });
  it.each(['closed', 'maintenance'])('holds a direct checkout POST during %s mode without provider creation', async closed => {
    mode = closed;
    expect((await POST({ request: request() } as APIContext)).status).toBe(503);
    expect(fixture.session).not.toHaveBeenCalled();expect(calls.some(call => call.operation === 'order-intent')).toBe(false);
  });
});
