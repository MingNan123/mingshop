import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { APIContext } from 'astro';
import { signSession } from '../auth/session';
import { draftCSRF } from './douyinloop-provider-drafts-service';
import { createDouyinLoopCheckout, reconcileDouyinLoopWebhook } from './douyinloop-service';
import { correlation, dedicatedWebhookId, hash, mintDraftCSRF, parseDraftManifest } from './douyinloop-provider-drafts';
import { WAFFO_STORE_ID } from './catalog';
import { DOUYINLOOP_WEBHOOK } from './douyinloop';
const fixture = vi.hoisted(() => ({ credential: vi.fn(), graphql: vi.fn(), create: vi.fn(), status: vi.fn(),
  checkout: vi.fn(), hook: vi.fn(), hookState: 'new',
  env: { DB: undefined as unknown, AUTH_SECRET: 'fixture-normal-admin-key-' + 'x'.repeat(32),
    WAFFO_TAX_CATEGORY: 'software', DOUYINLOOP_BRIDGE_SECRET: 'fixture-bridge-' + 'y'.repeat(32) } }));
vi.mock('cloudflare:workers', () => ({ env: fixture.env }));
vi.mock('../auth/admin', () => ({ adminCredential: fixture.credential }));
vi.mock('../payments/waffo', () => ({ createWaffoClient: () => ({ graphql: { query: fixture.graphql },
  onetimeProducts: { create: fixture.create, updateStatus: fixture.status },
  checkout: { createSession: fixture.checkout }, webhooks: { add: fixture.hook } }) }));
import { POST } from '../../pages/api/admin/douyinloop';
let cookie = '';
const credential = 'fixture-hashed-credential';
function request(form: Record<string, string>, options: { cookie?: string; origin?: string } = {}) {
  return new Request('https://mingshop123.com/api/admin/douyinloop', { method: 'POST',
    headers: { Cookie: options.cookie ?? cookie, Origin: options.origin ?? 'https://mingshop123.com',
      'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams(form) });
}
beforeEach(async () => {
  vi.clearAllMocks();fixture.hookState = 'new';
  fixture.credential.mockResolvedValue({ enabled: true, tagSource: credential });
  cookie = 'admin_session=' + await signSession(fixture.env.AUTH_SECRET, credential, 3600, Date.now() / 1000);
  fixture.graphql.mockResolvedValue({ data: { onetimeProducts: [], subscriptionProducts: [], onetimeProductsCount: 0, subscriptionProductsCount: 0 } });
  fixture.env.DB = { prepare(query: string) { return { bind() { return this; }, async first() {
    return query.includes('douyinloop_integrations') ? { state: fixture.hookState, provider_id: null, name: 'webhook' } : null;
  } }; } };
});
describe('normal administrator route gates before provider effects', () => {
  it('rejects missing/forged cookie before every create, export and webhook path', async () => {
    for (const action of ['draft-prepare', 'draft-export', 'draft-diagnose', 'webhook', 'webhook-reconcile']) {
      for (const bad of ['', 'admin_session=forged']) {
        const result = await POST({ request: request({ action, csrf: 'forged' }, { cookie: bad }) } as APIContext);
        expect(result.status).toBe(403);
      }
    }
    expect(fixture.create).not.toHaveBeenCalled();expect(fixture.status).not.toHaveBeenCalled();
    expect(fixture.graphql).not.toHaveBeenCalled();expect(fixture.hook).not.toHaveBeenCalled();
  });
  it('rejects wrong CSRF, another session, expired token and cross-origin with a valid cookie', async () => {
    const valid = await draftCSRF(request({}));
    const other = 'admin_session=' + await signSession(fixture.env.AUTH_SECRET, credential, 3601, Date.now() / 1000);
    const expired = await mintDraftCSRF(fixture.env.AUTH_SECRET, 'ignored-session', Math.floor(Date.now() / 1000) - 1);
    for (const [csrf, options] of [['forged', {}], [valid, { cookie: other }], [expired, {}],
      [valid, { origin: 'https://attacker.example' }]] as [string, { cookie?: string; origin?: string }][]) {
      const result = await POST({ request: request({ action: 'draft-check', csrf }, options) } as APIContext);
      expect(result.status).toBe(403);
    }
    expect(fixture.graphql).not.toHaveBeenCalled();expect(fixture.create).not.toHaveBeenCalled();expect(fixture.hook).not.toHaveBeenCalled();
  });
  it('allows an authenticated CSRF-protected read-only capability check without creation', async () => {
    const csrf = await draftCSRF(request({}));
    const result = await POST({ request: request({ action: 'draft-check', csrf }) } as APIContext);
    expect(result.status).toBe(200);expect(await result.json()).toEqual({ success: true });
    expect(fixture.graphql).toHaveBeenCalledOnce();expect(fixture.create).not.toHaveBeenCalled();
    expect(fixture.status).not.toHaveBeenCalled();expect(fixture.checkout).not.toHaveBeenCalled();
  });
  it('does not start provider effects for oversized or invalid runtime imports', async () => {
    const csrf = await draftCSRF(request({}));
    for (const value of ['invalid JSON', 'x'.repeat(130000)]) {
      const result = await POST({ request: request({ action: 'draft-import', csrf, drafts_json: value }) } as APIContext);
      expect(result.status).toBe(409);
    }
    expect(fixture.create).not.toHaveBeenCalled();expect(fixture.graphql).not.toHaveBeenCalled();
  });
  it('diagnoses only the stored existing ID and returns booleans/types without provider or DB writes', async () => {
    const manifest = parseDraftManifest({ version: 1, app_id: 'douyinloop', namespace: 'dl26_pricing_v1', source_sha256: 'a'.repeat(64),
      offers: ['day','month','quarter','halfyear','year','permanent'].flatMap(period => ['customer','agent'].map(kind => ({
        id: `dl26_${kind}_${period}`, name: `private fixture ${kind} ${period}`, plan_id: `dl26_${period}`,
        kind: kind === 'customer' ? 'customer_license' : 'agent_quota', source_app: 'douyinloop', amount: 118,
        currency: 'USD', quantity: 1, billing_type: 'one_time', enabled: false, provider_product_id: '' }))) });
    const offer = manifest.offers[0], id = 'PROD_' + 'b'.repeat(22), nonce = 'f'.repeat(32);
    const fingerprint = await hash(manifest);
    fixture.env.DB = { prepare(query: string) {
      expect(query).toMatch(/^SELECT /);
      return { bind() { return this; }, async first() { return query.includes('draft_batches') ?
        { manifest_hash: fingerprint, manifest_json: JSON.stringify(manifest) } :
        { namespace: manifest.namespace, offer_id: offer.id, provider_id: id, state: 'uncertain',
          safe_error: 'create_or_deactivate_unconfirmed', create_nonce: nonce, before_ids_json: '[]' }; } };
    } };
    const product = { id, name: offer.name, store: { id: WAFFO_STORE_ID }, status: 'inactive',
      metadata: JSON.stringify({ ...correlation(manifest, offer), create_nonce: nonce }),
      prices: [{ currency: 'USD', priceInfo: { amount: '1.18' } }], createdAt: '2026-11-12T12:00:00Z' };
    fixture.graphql.mockResolvedValue({ data: { onetimeProducts: [product], onetimeProductsCount: 1,
      subscriptionProducts: [], subscriptionProductsCount: 0, onetimeProduct: product } });
    const csrf = await draftCSRF(request({}));
    const result = await POST({ request: request({ action: 'draft-diagnose', offer_id: offer.id, provider_id: 'PROD_attacker', csrf }) } as APIContext);
    expect(result.status).toBe(200);
    const text = await result.text(), report = JSON.parse(text).diagnostic;
    expect(report.inventory.product).toMatchObject({ status: 'inactive', metadata_wire_type: 'string',
      metadata_required_keys_match: true, metadata_raw_object_keys_match: false, metadata_decode_valid: true,
      metadata_json_object_keys_match: true, price_matches: true });
    expect(report.single.product.id_matches).toBe(true);
    expect(fixture.graphql.mock.calls[1][0].variables).toEqual({ id });
    for (const secret of [nonce, id, offer.name, manifest.source_sha256]) expect(text).not.toContain(secret);
    expect(fixture.create).not.toHaveBeenCalled();expect(fixture.status).not.toHaveBeenCalled();expect(fixture.hook).not.toHaveBeenCalled();
  });
  it('does not diagnose an imported item without a persisted provider ID', async () => {
    const csrf = await draftCSRF(request({}));
    const response = await POST({ request: request({ action: 'draft-diagnose', offer_id: 'PROD_attacker', csrf }) } as APIContext);
    expect(response.status).toBe(409);expect(fixture.graphql).not.toHaveBeenCalled();
  });
  it('closes checkout before merchant or provider access until dedicated webhook is ready', async () => {
    const remote = vi.spyOn(globalThis, 'fetch');
    try {
      for (const state of ['new', 'creating', 'uncertain']) {
        fixture.hookState = state;
        await expect(createDouyinLoopCheckout(new URLSearchParams(), request({}))).rejects.toThrow('checkout_not_ready');
      }
      expect(remote).not.toHaveBeenCalled();expect(fixture.checkout).not.toHaveBeenCalled();expect(fixture.graphql).not.toHaveBeenCalled();
    } finally { remote.mockRestore(); }
  });
  it('reconciles one exact production webhook with only GraphQL, never another add', async () => {
    fixture.graphql.mockResolvedValue({ data: { store: { id: WAFFO_STORE_ID, storeWebhooks: [{ id: 'fixture-hook',
      url: DOUYINLOOP_WEBHOOK, channel: 'http', testMode: false,
      events: ['order.completed', 'subscription.payment_succeeded', 'refund.succeeded'] }] } } });
    await reconcileDouyinLoopWebhook();
    expect(fixture.graphql).toHaveBeenCalledOnce();expect(fixture.hook).not.toHaveBeenCalled();
  });
  it('does not adopt duplicate, test-mode or another-store notifications', () => {
    const hook = { id: 'fixture-hook', url: DOUYINLOOP_WEBHOOK, channel: 'http', testMode: false,
      events: ['order.completed', 'subscription.payment_succeeded', 'refund.succeeded'] };
    for (const store of [{ id: 'other', storeWebhooks: [hook] }, { id: WAFFO_STORE_ID, storeWebhooks: [hook, hook] },
      { id: WAFFO_STORE_ID, storeWebhooks: [{ ...hook, testMode: true }] }]) {
      expect(() => dedicatedWebhookId({ store }, WAFFO_STORE_ID, DOUYINLOOP_WEBHOOK)).toThrow();
    }
  });
});
