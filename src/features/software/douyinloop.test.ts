import { describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { verifyWebhook } from '@waffo/pancake-ts';
import { checkoutFields, checkoutURL, DOUYINLOOP_MERCHANT, DouyinLoopCommerceError, parseCatalog, parseIntent, safeOrderStatus } from './douyinloop';
import { callDouyinLoopMerchant, receiptFromSecret, startDouyinLoopCheckout, verifyProviderProduct } from './douyinloop-commerce';
import { verifyBridge } from './signing';
import type { CheckoutDependencies, PendingCheckout } from './douyinloop-commerce';
import { purchaseForm, receiveDouyinLoopPayment } from './douyinloop-http';

const at = Math.floor(Date.now() / 1000), intentId = 'dl_' + 'a'.repeat(32);
const encryptionKey = 'test-only-vault-key-012345678901234567890123';
const product = { id: 'dl_month', name: 'DouyinLoop 月卡', kind: 'customer_license', amount: 2000,
  currency: 'USD', plan_id: 'month', provider_product_id: 'PROD_fixture', enabled: true, period: null, billing_type: 'one_time' };
const envelope = (value: Record<string, unknown>) => ({ app_id: 'douyinloop', version: 1, ok: true, ...value });
const intent = (extra: Record<string, unknown> = {}) => envelope({ intent_id: intentId, checkout_token: 'fixture-checkout-token-0123456789',
  orderMerchantExternalId: intentId, product, agent_id: null, expires_at: at + 1200, ...extra });
function form(extra: Record<string, string> = {}) {
  return new URLSearchParams({ product_id: product.id, email: 'buyer@example.invalid', merchant_order_id: 'b'.repeat(32), ...extra });
}
function dependencies() {
  const rows = new Map<string, PendingCheckout>();
  const store = {
    claim: vi.fn(async (id: string, hash: string, expires: number) => {
      if (rows.has(id)) return false;
      rows.set(id, { merchant_order_id: id, request_hash: hash, expires_at: expires, state: 'creating', receipt_secret: null, checkout_url_secret: null });
      return true;
    }),
    get: vi.fn(async (id: string) => rows.get(id) ?? null),
    intent: vi.fn(async (id: string, _intent: unknown, secret: string) => { rows.get(id)!.receipt_secret = secret; }),
    ready: vi.fn(async (id: string, _session: string, secret: string) => { Object.assign(rows.get(id)!, { state: 'ready', checkout_url_secret: secret }); }),
    uncertain: vi.fn(async (id: string) => { rows.get(id)!.state = 'uncertain'; }),
  };
  const merchant = vi.fn(async (operation: string, _input?: Record<string, unknown>) => operation === 'order-intent' ? intent() : envelope({}));
  const createSession = vi.fn(async () => ({ sessionId: 'SESSION_real_fixture', checkoutUrl: 'https://pancake.waffo.ai/checkout/fixture#token=provider-capability' }));
  const verifyProduct = vi.fn(async () => undefined);
  const deps: CheckoutDependencies = { store, merchant, createSession, verifyProduct, encryptionKey, now: () => at };
  return { deps, rows, store, merchant, createSession, verifyProduct };
}

describe('DouyinLoop isolated merchant contract', () => {
  it('identifies Worker requests and logs only whitelisted bridge diagnostics', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const fetcher = vi.fn(async (_input: unknown, _init?: RequestInit) => new Response(JSON.stringify({ error: 'private-password-customer@example.invalid' }),
        { status: 401, headers: { 'Content-Type': 'application/json; private="private-password"' } }));
      await expect(callDouyinLoopMerchant('agent-login', { username: 'private-customer', password: 'private-password' },
        { secret: encryptionKey, fetcher: fetcher as typeof fetch })).rejects.toThrow();
      const headers = fetcher.mock.calls[0][1]?.headers as Record<string, string>;
      expect(headers['User-Agent']).toBe('MingShop-DouyinLoop-Bridge/1');
      expect(warning).toHaveBeenCalledWith('[douyinloop-bridge]', { operation: 'agent-login', phase: 'http',
        http_status: 401, content_type: 'application/json', code: 'backend_rejected' });
      const logged = JSON.stringify(warning.mock.calls);
      for (const secret of [encryptionKey, 'private-password', 'private-customer', 'customer@example.invalid', headers['X-MingShop-Signature']])
        expect(logged).not.toContain(secret);
      warning.mockClear();
      await expect(callDouyinLoopMerchant('private-operation', {}, { secret: encryptionKey,
        fetcher: vi.fn(async () => { throw new Error('private-network-secret'); }) as typeof fetch })).rejects.toThrow();
      expect(warning).toHaveBeenCalledWith('[douyinloop-bridge]', { operation: 'invalid', phase: 'network', code: 'network_error' });
      expect(JSON.stringify(warning.mock.calls)).not.toContain('private');
    } finally { warning.mockRestore(); }
  });
  it('uses integer minor prices, explicit product kind and no legacy envelope', () => {
    expect(parseCatalog(envelope({ products: [product], invite_required: false })).products[0].amount).toBe(2000);
    for (const invalid of [{ ...product, amount: '20.00' }, { ...product, amount: 20.1 }, { ...product, kind: 'commission' }])
      expect(() => parseCatalog(envelope({ products: [invalid], invite_required: false }))).toThrow();
    expect(() => parseCatalog({ app_id: 'wetask-1', version: 1, products: [product], invite_required: false })).toThrow();
    expect(() => parseCatalog(envelope({ products: [product, product], invite_required: false }))).toThrow();
  });
  it('rejects changed intent product, expired intent and fabricated external reference', () => {
    expect(parseIntent(intent(), product.id, at).intent_id).toBe(intentId);
    for (const value of [intent({ expires_at: at }), intent({ orderMerchantExternalId: 'caller-order' }),
      intent({ product: { ...product, id: 'other' } })]) expect(() => parseIntent(value, product.id, at)).toThrow();
  });
  it('preserves the source and purpose of a same-source legacy renewal product', () => {
    const legacy = parseCatalog(envelope({ products: [{ ...product, source_app: 'legacy_dy', purpose: 'legacy_renewal' }], invite_required: false })).products[0];
    expect(legacy.source_app).toBe('legacy_dy');
    expect(legacy.purpose).toBe('legacy_renewal');
    expect(() => parseCatalog(envelope({ products: [{ ...product, source_app: 'legacy_dy', purpose: 'suite_license' }], invite_required: false }))).toThrow();
  });
  it('ignores posted agent permissions, arbitrary amount and backend endpoint', () => {
    const parsed = checkoutFields(form({ invite_code: '', agent_id: 'attacker-agent', kind: 'agent_quota',
      amount: '1', authorized: 'true', agent_authorization: 'forged', endpoint: 'https://attacker.invalid' }));
    expect(parsed).toEqual({ product_id: product.id, buyer_email: 'buyer@example.invalid', invite_code: '', merchant_order_id: 'b'.repeat(32) });
  });
  it('permits only HTTPS Waffo redirect hosts without credentials or custom ports', () => {
    expect(checkoutURL('https://pancake.waffo.ai/checkout/fixture')).toContain('pancake.waffo.ai');
    for (const url of ['http://waffo.ai/', 'https://waffo.ai.attacker.invalid/', 'https://user:secret@waffo.ai/', 'https://waffo.ai:1234/'])
      expect(() => checkoutURL(url)).toThrow();
  });
  it('public status strips card, email, authorization and agent fields', () => {
    const result = safeOrderStatus(envelope({ status: 'paid', kind: 'customer_license', delivery_status: 'queued',
      code: 'must-not-expose-card', buyer_email: 'private@example.invalid', agent_authorization: 'must-not-expose', agent_id: 'private-agent' }));
    expect(result).toMatchObject({ status: 'paid', delivery_status: 'queued' });
    expect(JSON.stringify(result)).not.toContain('must-not-expose');
    expect(JSON.stringify(result)).not.toContain('private');
  });
});

describe('fixed authenticated merchant transport', () => {
  const secret = 'fixture-merchant-secret-01234567890123456789';
  it('preserves the global receiver required by the Workers fetch implementation', async () => {
    const fetcher = vi.fn(async function (this: unknown) {
      if (this !== globalThis) throw new TypeError('Illegal invocation');
      return Response.json(envelope({ products: [] }));
    });
    await expect(callDouyinLoopMerchant('catalog', {}, {
      secret, fetcher: fetcher as typeof fetch,
    })).resolves.toMatchObject({ app_id: 'douyinloop', products: [] });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('pins endpoint and authenticates the exact body without following redirects', async () => {
    const fetcher = vi.fn(async () => Response.json(envelope({ products: [] })));
    await callDouyinLoopMerchant('catalog', { version: 99, operation: 'forged', nonce: 'forged' }, {
      secret, fetcher, timestamp: at, nonce: 'c'.repeat(32) });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(DOUYINLOOP_MERCHANT);
    expect(init.redirect).toBe('manual');
    expect(JSON.parse(String(init.body))).toMatchObject({ version: 1, operation: 'catalog', nonce: 'c'.repeat(32) });
    const headers = new Headers(init.headers);
    expect(await verifyBridge(secret, String(init.body), headers.get('X-MingShop-Time'), headers.get('X-MingShop-Signature'), at * 1000)).toBe(true);
  });
  it('rejects absent credentials before network and never trusts a legacy app response', async () => {
    const fetcher = vi.fn(async () => Response.json({ app_id: 'wetask-1', version: 1 }));
    await expect(callDouyinLoopMerchant('catalog', {}, { secret: undefined, fetcher })).rejects.toMatchObject({ code: 'shop_credentials_unavailable' });
    expect(fetcher).not.toHaveBeenCalled();
    await expect(callDouyinLoopMerchant('catalog', {}, { secret, fetcher })).rejects.toMatchObject({ code: 'invalid_response' });
  });
  it('holds redirects, unbounded responses and arbitrary backend errors without leaking content', async () => {
    for (const response of [new Response('{}', { status: 302, headers: { Location: 'https://attacker.invalid' } }),
      new Response('x'.repeat(128001)), Response.json({ error: 'private-password-or-token' }, { status: 403 })]) {
      const fetcher = vi.fn(async () => response);
      let error;
      try { await callDouyinLoopMerchant('catalog', {}, { secret, fetcher }); } catch (caught) { error = caught; }
      expect(error).toBeInstanceOf(DouyinLoopCommerceError);
      expect(String(error)).not.toContain('private-password-or-token');
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  });
});

describe('server-owned checkout intent and session binding', () => {
  it('keeps no-invite direct ownership and binds the actual SDK session before redirect', async () => {
    const fixture = dependencies();
    const result = await startDouyinLoopCheckout(form(), null, fixture.deps);
    expect(fixture.merchant.mock.calls[0]).toEqual(['order-intent', { product_id: product.id, buyer_email: 'buyer@example.invalid',
      merchant_order_id: 'b'.repeat(32), invite_code: '' }]);
    expect(fixture.createSession).toHaveBeenCalledExactlyOnceWith({ productId: 'PROD_fixture', currency: 'USD',
      buyerEmail: 'buyer@example.invalid', orderMerchantExternalId: intentId,
      metadata: { app_id: 'douyinloop', intent_id: intentId }, successUrl: `https://mingshop123.com/software/douyinloop?intent=${intentId}`, expiresInSeconds: 2700 });
    expect(fixture.merchant.mock.calls[1]).toEqual(['bind-payment', { intent_id: intentId,
      checkout_token: 'fixture-checkout-token-0123456789', provider_session_id: 'SESSION_real_fixture' }]);
    expect(result.receipt.intent_id).toBe(intentId);
    expect(JSON.stringify([...fixture.rows.values()])).not.toContain('provider-capability');
    expect(JSON.stringify([...fixture.rows.values()])).not.toContain('fixture-checkout-token');
    expect(await receiptFromSecret(encryptionKey, result.receipt_secret, at)).toEqual(result.receipt);
  });
  it('uses the backend invite snapshot without forwarding a forged agent id to Waffo', async () => {
    const fixture = dependencies();
    fixture.merchant.mockImplementation(async operation => operation === 'order-intent' ? intent({ agent_id: 'server-agent' }) : envelope({}));
    await startDouyinLoopCheckout(form({ invite_code: 'VALID-CODE', agent_id: 'attacker-agent' }), null, fixture.deps);
    expect(fixture.merchant.mock.calls[0][1]).toMatchObject({ invite_code: 'VALID-CODE' });
    expect(fixture.merchant.mock.calls[0][1]).not.toHaveProperty('agent_id');
    expect(fixture.createSession.mock.calls[0][0].metadata).not.toHaveProperty('agent_id');
  });
  it('refuses invalid invites before any payment session and never silently switches to direct', async () => {
    const fixture = dependencies();
    fixture.merchant.mockRejectedValue(new DouyinLoopCommerceError('invalid_invite', 400));
    await expect(startDouyinLoopCheckout(form({ invite_code: 'BAD' }), null, fixture.deps)).rejects.toMatchObject({ code: 'invalid_invite' });
    expect(fixture.createSession).not.toHaveBeenCalled();
  });
  it('an invite cannot authorize agent quota; an authenticated agent gets a separate intent', async () => {
    const fixture = dependencies();
    fixture.merchant.mockImplementation(async operation => operation === 'order-intent'
      ? intent({ product: { ...product, kind: 'agent_quota' } }) : envelope({}));
    await expect(startDouyinLoopCheckout(form({ invite_code: 'CUSTOMER-CODE' }), null, fixture.deps)).rejects.toMatchObject({ code: 'agent_required' });
    expect(fixture.createSession).not.toHaveBeenCalled();
    const grant = { agent_id: 'server-agent', agent_authorization: 'server-agent-authorization', expires_at: at + 600 };
    await startDouyinLoopCheckout(form({ merchant_order_id: 'c'.repeat(32) }), grant, fixture.deps);
    expect(fixture.merchant.mock.calls.at(-2)?.[1]).toMatchObject({ agent_authorization: grant.agent_authorization });
  });
  it('a completed form retry reuses its encrypted checkout and makes no second provider request', async () => {
    const fixture = dependencies();
    const first = await startDouyinLoopCheckout(form(), null, fixture.deps);
    const second = await startDouyinLoopCheckout(form(), null, fixture.deps);
    expect(second.url).toBe(first.url);
    expect(fixture.createSession).toHaveBeenCalledTimes(1);
    expect(fixture.merchant).toHaveBeenCalledTimes(2);
    await expect(startDouyinLoopCheckout(form({ invite_code: 'CHANGED' }), null, fixture.deps)).rejects.toMatchObject({ code: 'checkout_conflict' });
  });
  it('a concurrent double POST permits only one provider request', async () => {
    const fixture = dependencies();
    const results = await Promise.allSettled([startDouyinLoopCheckout(form(), null, fixture.deps), startDouyinLoopCheckout(form(), null, fixture.deps)]);
    expect(results.filter(item => item.status === 'fulfilled')).toHaveLength(1);
    expect(fixture.createSession).toHaveBeenCalledTimes(1);
  });
  it('lost provider/binding outcomes are uncertain and cannot automatically create another checkout', async () => {
    for (const failure of ['provider', 'bind']) {
      const fixture = dependencies();
      if (failure === 'provider') fixture.createSession.mockRejectedValue(new Error('private provider response'));
      else fixture.merchant.mockImplementation(async operation => { if (operation === 'bind-payment') throw new Error('bind uncertain'); return intent(); });
      await expect(startDouyinLoopCheckout(form(), null, fixture.deps)).rejects.toThrow();
      await expect(startDouyinLoopCheckout(form(), null, fixture.deps)).rejects.toMatchObject({ code: 'checkout_pending' });
      expect(fixture.createSession).toHaveBeenCalledTimes(1);
      expect(fixture.rows.get('b'.repeat(32))?.state).toBe('uncertain');
    }
  });
  it('holds payment creation when the real provider product cannot be verified', async () => {
    const fixture = dependencies();
    fixture.verifyProduct.mockRejectedValue(new DouyinLoopCommerceError('provider_product_mismatch'));
    await expect(startDouyinLoopCheckout(form(), null, fixture.deps)).rejects.toMatchObject({ code: 'provider_product_mismatch' });
    expect(fixture.createSession).not.toHaveBeenCalled();
  });
});

describe('provider billing type and price are independently checked', () => {
  const row = { id: 'PROD_fixture', status: 'active', prices: [{ currency: 'USD', priceInfo: { amount: '20.00' } }] };
  const inventory = (onetimeProducts: unknown[], subscriptionProducts: unknown[] = []) => ({ onetimeProducts, subscriptionProducts,
    onetimeProductsCount: onetimeProducts.length, subscriptionProductsCount: subscriptionProducts.length });
  it('accepts only the configured billing type and exact currency price', () => {
    const configured = parseIntent(intent(), product.id, at).product;
    expect(() => verifyProviderProduct(configured, inventory([row]))).not.toThrow();
    for (const value of [inventory([], [{ ...row, billingPeriod: 'monthly' }]),
      inventory([{ ...row, status: 'inactive' }]),
      inventory([{ ...row, prices: [{ currency: 'USD', priceInfo: { amount: '19.00' } }] }]),
      inventory([row, row])]) expect(() => verifyProviderProduct(configured, value)).toThrow();
    const subscription = { ...configured, billing_type: 'subscription' as const, period: 'monthly' };
    expect(() => verifyProviderProduct(subscription, inventory([], [{ ...row, billingPeriod: 'yearly' }]))).toThrow();
    expect(() => verifyProviderProduct(subscription, inventory([], [{ ...row, billingPeriod: 'monthly' }]))).not.toThrow();
  });
  it.each(['onetimeProductsCount', 'subscriptionProductsCount'])('rejects invalid inventory counts: %s', field => {
    const configured = parseIntent(intent(), product.id, at).product;
    for (const count of [undefined, -1, Number.NaN, Number.POSITIVE_INFINITY, 0.5, 1001, '1'])
      expect(() => verifyProviderProduct(configured, { ...inventory([row]), [field]: count }))
        .toThrow('provider_product_unconfirmed');
  });
  it('rejects either truncated list even when the target product is present', () => {
    const configured = parseIntent(intent(), product.id, at).product;
    for (const changed of [{ onetimeProductsCount: 2 }, { subscriptionProductsCount: 1 }])
      expect(() => verifyProviderProduct(configured, { ...inventory([row]), ...changed }))
        .toThrow('provider_product_unconfirmed');
  });
});

describe('isolated additive D1 checkout schema', () => {
  it('keeps old orders and cards untouched while enforcing intent/session uniqueness', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec("CREATE TABLE orders(id TEXT PRIMARY KEY); INSERT INTO orders VALUES('legacy-order'); CREATE TABLE cards(id TEXT PRIMARY KEY); INSERT INTO cards VALUES('legacy-card');");
      const migration = readFileSync(new URL('../../../migrations/0050_douyinloop_checkout.sql', import.meta.url), 'utf8');
      db.exec(migration); db.exec(migration);
      db.prepare("INSERT INTO douyinloop_checkout_sessions VALUES(?,?,?,?,?,?,?,?,?)")
        .run('first', 'hash', intentId, 'encrypted', 'session', 'encrypted-url', 'ready', 1, 2);
      expect(() => db.prepare("INSERT INTO douyinloop_checkout_sessions(merchant_order_id,request_hash,intent_id,state,created_at,expires_at) VALUES('second','hash',?,'creating',1,2)").run(intentId)).toThrow();
      expect(db.prepare('SELECT id FROM orders').get()).toMatchObject({ id: 'legacy-order' });
      expect(db.prepare('SELECT id FROM cards').get()).toMatchObject({ id: 'legacy-card' });
    } finally { db.close(); }
  });
});

describe('same-origin bounded forms', () => {
  it('rejects cross-site and oversized forms before bridge calls', async () => {
    await expect(purchaseForm(new Request('https://mingshop123.com/api/software/douyinloop/checkout', {
      method: 'POST', headers: { Origin: 'https://attacker.invalid', 'Content-Type': 'application/x-www-form-urlencoded' }, body: form() }))).rejects.toMatchObject({ status: 403 });
    await expect(purchaseForm(new Request('https://mingshop123.com/api/software/douyinloop/checkout', {
      method: 'POST', headers: { Origin: 'https://mingshop123.com', 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'x'.repeat(8193) }))).rejects.toMatchObject({ status: 413 });
  });
});

describe('provider RSA proof and byte-preserving backend delivery', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const event = { id: 'fixture-event', eventType: 'order.completed', timestamp: new Date().toISOString(),
    storeId: 'fixture-store', mode: 'prod', data: { orderId: 'ORD_fixture', paymentId: 'PAY_fixture', orderMerchantExternalId: intentId,
      amount: '20.00', taxAmount: '0.00', currency: 'USD', agent_id: 'forged-agent-metadata', orderMetadata: { agent_id: 'forged' } } };
  function notification(raw: string, proof = true) {
    const stamp = Date.now(), signer = createSign('RSA-SHA256'); signer.update(`${stamp}.${raw}`); signer.end();
    return new Request('https://mingshop123.com/api/webhook/douyinloop', { method: 'POST', body: raw,
      headers: { 'X-Waffo-Signature': proof ? `t=${stamp},v1=${signer.sign(privateKey, 'base64')}` : 'invalid' } });
  }
  const verify = (raw: string, proof: string) => verifyWebhook(raw, proof, { environment: 'prod', publicKey });
  const card = {
    intent_id: intentId, payment_id: 'PAY_fixture', provider_order_id: 'ORD_fixture', provider_session_id: 'SESSION_fixture',
    currency: 'USD', amount_minor: 2000, product_name: 'Example', issued_at: at, license_id: 'example-license', card_code: 'fixture-only',
  };
  const paid = { status: 'paid', delivery_status: 'queued', intent_id: intentId, card_order: card };
  it('forwards the original signed bytes without adopting external agent claims', async () => {
    const raw = JSON.stringify(event, null, 2) + '\n';
    const merchant = vi.fn(async () => envelope(paid));
    const archive = vi.fn(async () => {});
    const request = notification(raw);
    const response = await receiveDouyinLoopPayment(request, { storeId: 'fixture-store', verify, merchant, archive });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('OK');
    expect(archive).toHaveBeenCalledWith(card);
    const call = merchant.mock.calls[0] as unknown as [string, Record<string, string>];
    expect(call[0]).toBe('payment-event');
    expect(Object.keys(call[1]).sort()).toEqual(['order_card_receipt', 'raw_event_b64', 'waffo_signature']);
    expect(Buffer.from(call[1].raw_event_b64, 'base64').toString('utf8')).toBe(raw);
  });
  it('requires the matching card and durable storage before acknowledging a paid customer event', async () => {
    for (const receipt of [undefined, { ...card, payment_id: 'other' }, { ...card, intent_id: 'wrong' },
      { ...card, provider_order_id: 'another' }, { ...card, amount_minor: 1999 }, { ...card, currency: 'EUR' }]) {
      const archive = vi.fn();
      const reply = await receiveDouyinLoopPayment(notification(JSON.stringify(event)), {
        storeId: 'fixture-store', verify, merchant: async () => envelope({ ...paid, card_order: receipt }), archive,
      });
      expect(reply.status).toBe(503);
      expect(archive).not.toHaveBeenCalled();
      expect(await reply.text()).not.toContain(card.card_code);
    }
    const reply = await receiveDouyinLoopPayment(notification(JSON.stringify(event)), {
      storeId: 'fixture-store', verify, merchant: async () => envelope(paid), archive: async () => { throw new Error('DB unavailable'); },
    });
    expect(reply.status).toBe(503);
  });
  it('keeps refund review and agent-quota acknowledgements separate from customer cards', async () => {
    const archive = vi.fn();
    for (const result of [{ status: 'paid', delivery_status: 'not_required' }, { status: 'refund_review', delivery_status: 'held' },
      { status: 'payment_review', delivery_status: 'held' }]) {
      const reply = await receiveDouyinLoopPayment(notification(JSON.stringify(event)), {
        storeId: 'fixture-store', verify, merchant: async () => envelope(result), archive,
      });
      expect(reply.status).toBe(200);
    }
    expect(archive).not.toHaveBeenCalled();
  });
  it('rejects invalid proof, wrong store and test mode before contacting the backend', async () => {
    const merchant = vi.fn();
    expect((await receiveDouyinLoopPayment(notification(JSON.stringify(event), false), { storeId: 'fixture-store', verify, merchant, archive: vi.fn() })).status).toBe(401);
    for (const value of [{ ...event, storeId: 'other' }, { ...event, mode: 'test' }])
      expect((await receiveDouyinLoopPayment(notification(JSON.stringify(value)), { storeId: 'fixture-store', verify, merchant, archive: vi.fn() })).status).toBe(403);
    expect(merchant).not.toHaveBeenCalled();
  });
  it('ignores old marketplace orders and fails closed when persistence is unconfirmed', async () => {
    const merchant = vi.fn(async () => envelope({ status: 'pending' }));
    const legacy = { ...event, data: { ...event.data, orderMerchantExternalId: 'legacy-order' } };
    expect((await receiveDouyinLoopPayment(notification(JSON.stringify(legacy)), { storeId: 'fixture-store', verify, merchant, archive: vi.fn() })).status).toBe(200);
    expect(merchant).not.toHaveBeenCalled();
    expect((await receiveDouyinLoopPayment(notification(JSON.stringify(event)), { storeId: 'fixture-store', verify, merchant, archive: vi.fn() })).status).toBe(503);
  });
});
