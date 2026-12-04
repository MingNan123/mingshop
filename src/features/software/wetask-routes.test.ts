import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import type { APIContext, APIRoute } from 'astro';
import { signature } from './signing';
import { WETASK_STORE_ID } from './wetask';

const mocks = vi.hoisted(() => ({
  env: { DB: undefined as unknown, WETASK_BRIDGE_SECRET: 'test-only-bridge-secret-01234567890123456789', CHECKOUT_RATE_LIMITER: undefined as unknown },
  createSession: vi.fn(), verifyWebhook: vi.fn(), wetaskRequest: vi.fn(), email: vi.fn(), sendEmail: vi.fn(),
  prepare: vi.fn(), publish: vi.fn(), connect: vi.fn(), webhook: vi.fn(), rows: vi.fn(), probe: vi.fn(),
}));
vi.mock('cloudflare:workers', () => ({ env: mocks.env }));
vi.mock('../payments/waffo', () => ({ createWaffoClient: () => ({ checkout: { createSession: mocks.createSession } }), verifyWebhook: mocks.verifyWebhook }));
vi.mock('../email', () => ({ getEmailProvider: mocks.email }));
vi.mock('./service', () => ({ probeProvider: mocks.probe }));
vi.mock('./wetask-service', () => ({
  wetaskRequest: mocks.wetaskRequest, prepareWetaskOffer: mocks.prepare, publishWetaskOffer: mocks.publish,
  connectWetaskOffers: mocks.connect, registerWetaskWebhook: mocks.webhook, wetaskOfferRows: mocks.rows,
}));
import { POST as checkout } from '../../pages/api/software/wetask/checkout';
import { POST as receivePayment } from '../../pages/api/webhook/wetask';
import { POST as integrate } from '../../pages/api/integrations/wetask';

function database() {
  const sql = new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('../../../migrations/0047_douyin_software.sql', import.meta.url), 'utf8'));
  sql.exec(`CREATE TABLE products(id INTEGER PRIMARY KEY, slug TEXT UNIQUE, active INTEGER);
    INSERT INTO products VALUES(1,'wetask',1);
    INSERT INTO software_offers(sku,product_id,state) VALUES('wetask_month','PROD_wetask_month_fixture','ready');`);
  const prepare = (query: string, args: (string | number | null)[] = []) => ({
    bind(...values: (string | number | null)[]) { return prepare(query, values); },
    async first() { return sql.prepare(query).get(...args) ?? null; },
    async all() { return { results: sql.prepare(query).all(...args) }; },
    async run() { const result = sql.prepare(query).run(...args); return { meta: { changes: Number(result.changes) } }; },
  });
  return { sql, db: { prepare } };
}
async function invoke(route: APIRoute, request: Request) {
  const response = await route({ request } as APIContext);
  if (!(response instanceof Response)) throw new Error('Expected a response');
  return response;
}
function purchase(sku = 'wetask_month', email = 'buyer@example.invalid') {
  return new Request('https://mingshop123.com/api/software/wetask/checkout', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://mingshop123.com' },
    body: new URLSearchParams({ sku, email }),
  });
}
function event() {
  return { id: 'fixture-delivery-record', eventId: 'PAY_fixture', eventType: 'subscription.payment_succeeded',
    timestamp: new Date().toISOString(), storeId: WETASK_STORE_ID, mode: 'prod',
    data: { orderId: 'ORD_fixture', buyerEmail: 'buyer@example.invalid', currency: 'USD', amount: '20.00',
      taxAmount: '0.00', productName: '微任务 · 月度订阅', paymentId: 'PAY_fixture', paymentStatus: 'succeeded',
      productMetadata: { license_sku: 'wetask_month' } } };
}
const delivery = { id: 'fixture-payment-delivery', token: 'fixture-lease-token-0123456789', to: 'buyer@example.invalid',
  code: 'WT-M-0123-4567-89AB-CDEF-0123-4567-89AB-CDEF', plan: 'month', label: '微任务月卡', attempt: 1 };
function notification(raw = '{"fixture":true}') {
  return new Request('https://mingshop123.com/api/webhook/wetask', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Waffo-Signature': 'fixture-proof' }, body: raw,
  });
}
async function bridge(input: Record<string, unknown>, delta = 0) {
  const raw = JSON.stringify(input), stamp = Math.floor(Date.now() / 1000) + delta;
  return new Request('https://mingshop123.com/api/integrations/wetask', { method: 'POST', body: raw,
    headers: { 'Content-Type': 'application/json', 'X-MingShop-Time': String(stamp),
      'X-MingShop-Signature': await signature(mocks.env.WETASK_BRIDGE_SECRET, stamp, raw) } });
}

let fixture: ReturnType<typeof database>;
beforeEach(() => {
  vi.resetAllMocks();
  fixture = database(); mocks.env.DB = fixture.db; mocks.env.CHECKOUT_RATE_LIMITER = undefined;
  mocks.createSession.mockResolvedValue({ checkoutUrl: 'https://checkout.waffo.ai/session-fixture' });
  mocks.email.mockResolvedValue({ send: mocks.sendEmail }); mocks.sendEmail.mockResolvedValue(undefined);
  mocks.wetaskRequest.mockResolvedValue({ ready: true, enabled_plans: ['month'] });
  mocks.verifyWebhook.mockReturnValue(event()); mocks.rows.mockResolvedValue([]); mocks.probe.mockResolvedValue(true);
});
afterEach(() => fixture.sql.close());

describe('WeTask checkout uses its own published catalog and delivery gate', () => {
  it('creates only the selected WeTask checkout with the fixed currency and return page', async () => {
    const response = await invoke(checkout, purchase());
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('https://checkout.waffo.ai/session-fixture');
    expect(mocks.createSession).toHaveBeenCalledExactlyOnceWith({ productId: 'PROD_wetask_month_fixture', currency: 'USD',
      buyerEmail: 'buyer@example.invalid', successUrl: 'https://mingshop123.com/software/wetask?paid=1', expiresInSeconds: 2700 });
    expect(mocks.wetaskRequest).toHaveBeenCalledExactlyOnceWith('readiness');
  });
  it('prevents direct POST purchase while the product is inactive', async () => {
    fixture.sql.exec("UPDATE products SET active=0 WHERE slug='wetask'");
    expect((await invoke(checkout, purchase())).status).toBe(503);
    expect(mocks.createSession).not.toHaveBeenCalled();
  });
  it('prevents direct POST purchase while the offer is not ready', async () => {
    fixture.sql.exec("UPDATE software_offers SET state='draft' WHERE sku='wetask_month'");
    expect((await invoke(checkout, purchase())).status).toBe(503);
    expect(mocks.createSession).not.toHaveBeenCalled();
  });
  it('rejects a Douyin SKU at the WeTask checkout', async () => {
    expect((await invoke(checkout, purchase('douyin_month'))).status).toBe(400);
    expect(mocks.createSession).not.toHaveBeenCalled();
  });
  it('holds payment creation when mail or the selected licensing plan is unavailable', async () => {
    mocks.email.mockResolvedValueOnce(null);
    expect((await invoke(checkout, purchase())).status).toBe(503);
    mocks.wetaskRequest.mockResolvedValueOnce({ ready: true, enabled_plans: ['year'] });
    expect((await invoke(checkout, purchase())).status).toBe(503);
    expect(mocks.createSession).not.toHaveBeenCalled();
  });
  it('rejects an unexpected checkout destination', async () => {
    mocks.createSession.mockResolvedValueOnce({ checkoutUrl: 'https://waffo.ai.attacker.invalid/checkout' });
    expect((await invoke(checkout, purchase())).status).toBe(502);
  });
  it('enforces the rate limiter before creating a checkout', async () => {
    mocks.env.CHECKOUT_RATE_LIMITER = { limit: vi.fn().mockResolvedValue({ success: false }) };
    expect((await invoke(checkout, purchase())).status).toBe(429);
    expect(mocks.createSession).not.toHaveBeenCalled();
  });
  it('bounds a request even without a Content-Length header', async () => {
    const request = new Request('https://mingshop123.com/api/software/wetask/checkout', { method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'padding=' + 'a'.repeat(5000) });
    expect((await invoke(checkout, request)).status).toBe(413);
    expect(mocks.createSession).not.toHaveBeenCalled();
  });
});

describe('WeTask payment notifications stay authenticated and retryable', () => {
  it('rejects a forged signature before calling licensing or mail', async () => {
    mocks.verifyWebhook.mockImplementationOnce(() => { throw new Error('invalid signature'); });
    expect((await invoke(receivePayment, notification())).status).toBe(401);
    expect(mocks.wetaskRequest).not.toHaveBeenCalled(); expect(mocks.sendEmail).not.toHaveBeenCalled();
  });
  it.each([{ storeId: 'STO_other' }, { mode: 'test' }])('rejects another store or environment: %j', async change => {
    mocks.verifyWebhook.mockReturnValueOnce({ ...event(), ...change });
    expect((await invoke(receivePayment, notification())).status).toBe(403);
    expect(mocks.wetaskRequest).not.toHaveBeenCalled();
  });
  it('leaves valid Douyin notifications to their existing fulfillment route', async () => {
    const original = event(); original.data.productMetadata.license_sku = 'douyin_month';
    mocks.verifyWebhook.mockReturnValueOnce(original);
    expect((await invoke(receivePayment, notification())).status).toBe(200);
    expect(mocks.wetaskRequest).not.toHaveBeenCalled(); expect(mocks.sendEmail).not.toHaveBeenCalled();
  });
  it('does not acknowledge a still-pending fulfillment', async () => {
    mocks.wetaskRequest.mockResolvedValueOnce({ action: 'pending' });
    expect((await invoke(receivePayment, notification())).status).toBe(503);
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });
  it('acknowledges an already fulfilled or refunded payment without another email', async () => {
    mocks.wetaskRequest.mockResolvedValueOnce({ action: 'none' });
    expect((await invoke(receivePayment, notification())).status).toBe(200);
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });
  it('binds the mail recipient to the buyer of the verified notification', async () => {
    mocks.wetaskRequest.mockResolvedValueOnce({ action: 'deliver', delivery: { ...delivery, to: 'wrong@example.invalid' } });
    expect((await invoke(receivePayment, notification())).status).toBe(503);
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });
  it('releases its delivery lease and requests a retry after mail failure', async () => {
    mocks.wetaskRequest.mockResolvedValueOnce({ action: 'deliver', delivery });
    mocks.sendEmail.mockRejectedValueOnce(new Error('provider timeout'));
    expect((await invoke(receivePayment, notification())).status).toBe(503);
    expect(mocks.wetaskRequest).toHaveBeenLastCalledWith('delivery_result', { id: delivery.id, token: delivery.token, delivered: false });
  });
  it('keeps the same card and mail dedupe key when the successful-send acknowledgement is lost', async () => {
    let paymentCalls = 0, acknowledgementCalls = 0;
    mocks.wetaskRequest.mockImplementation(async (operation: string) => {
      if (operation === 'payment') return { action: 'deliver', delivery: { ...delivery,
        token: `fixture-retry-lease-${++paymentCalls}-0123456789`, attempt: 1 } };
      if (operation === 'delivery_result' && ++acknowledgementCalls === 1) throw new Error('acknowledgement lost');
      return { ok: true };
    });
    expect((await invoke(receivePayment, notification())).status).toBe(503);
    expect((await invoke(receivePayment, notification())).status).toBe(200);
    expect(mocks.sendEmail).toHaveBeenCalledTimes(2);
    const [first, second] = mocks.sendEmail.mock.calls.map(call => call[0]);
    expect(first.idempotencyKey).toBe(second.idempotencyKey);
    expect(first.text).toBe(second.text); expect(second.to).toBe(delivery.to);
  });
  it('bounds webhook payloads before asking the provider to verify them', async () => {
    expect((await invoke(receivePayment, notification('a'.repeat(256001)))).status).toBe(413);
    expect(mocks.verifyWebhook).not.toHaveBeenCalled();
  });
});

describe('WeTask management bridge requires authenticated non-replayed requests', () => {
  it('rejects an unsigned management action', async () => {
    const request = new Request('https://mingshop123.com/api/integrations/wetask', { method: 'POST', body: JSON.stringify({ operation: 'publish', nonce: 'a'.repeat(32) }) });
    expect((await invoke(integrate, request)).status).toBe(401);
    expect(mocks.publish).not.toHaveBeenCalled();
  });
  it('rejects stale signed actions without invoking the operation', async () => {
    expect((await invoke(integrate, await bridge({ operation: 'publish', sku: 'wetask_month', nonce: 'a'.repeat(32) }, -120))).status).toBe(401);
    expect(mocks.publish).not.toHaveBeenCalled();
  });
  it('accepts a signed action once and rejects a repeated nonce', async () => {
    const input = { operation: 'publish', sku: 'wetask_month', nonce: 'b'.repeat(32) };
    expect((await invoke(integrate, await bridge(input))).status).toBe(200);
    expect((await invoke(integrate, await bridge(input))).status).toBe(409);
    expect(mocks.publish).toHaveBeenCalledExactlyOnceWith('wetask_month');
  });
});
