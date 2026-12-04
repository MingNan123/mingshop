import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Miniflare } from 'miniflare';
import type { D1Database } from '@cloudflare/workers-types';
import { WaffoPancake } from '@waffo/pancake-ts';
import { decodeProductMetadata, PRODUCT_METADATA_MAX_BYTES } from './douyinloop-provider-metadata';
import { canonical, correlation, hash, parseDraftManifest, prepareProviderDraft, ensureOwnedStatus } from './douyinloop-provider-drafts';
import { importProviderManifest, draftStore } from './douyinloop-provider-drafts-db';
import { diagnoseExistingProvider, productInventory, providerDependencies } from './douyinloop-provider-drafts-service';
import { WAFFO_STORE_ID } from './catalog';

const fixture = vi.hoisted(() => ({ client: undefined as unknown,
  env: { DB: undefined as unknown, WAFFO_TAX_CATEGORY: 'software' } }));
vi.mock('cloudflare:workers', () => ({ env: fixture.env }));
vi.mock('../payments/waffo', () => ({ createWaffoClient: () => fixture.client }));

function manifest(legacy = false) {
  return parseDraftManifest({ version: legacy ? 1 : 2, ...(legacy ? {} : { selection: 'customer_only' }),
    app_id: 'douyinloop', namespace: 'dl26_pricing_v1', source_sha256: 'a'.repeat(64),
    offers: ['day','month','quarter','halfyear','year','permanent'].flatMap(period => (legacy ? ['customer','agent'] : ['customer']).map(kind => ({
      id: `dl26_${kind}_${period}`, name: `fixture ${kind} ${period}`, kind: kind === 'customer' ? 'customer_license' : 'agent_quota',
      source_app: 'douyinloop', plan_id: `dl26_${period}`, amount: 118, currency: 'USD', quantity: 1,
      billing_type: 'one_time', enabled: false, provider_product_id: '' }))) });
}
describe('bounded shared provider metadata decoding', () => {
  it('preserves exact fields from object and JSON-string wire formats, with absent unrelated metadata remaining uncorrelated', () => {
    const expected = { create_nonce: 'a'.repeat(32), app_id: 'douyinloop', note: '中文' };
    expect(decodeProductMetadata(expected)).toEqual(expected);
    expect(decodeProductMetadata(JSON.stringify(expected))).toEqual(expected);
    expect(decodeProductMetadata(null)).toEqual({});expect(decodeProductMetadata(undefined)).toEqual({});
  });
  it.each(['{', '[]', 'null', '1', 'true', '"scalar"', [], 7, true, new Date(0),
    'x'.repeat(PRODUCT_METADATA_MAX_BYTES + 1), JSON.stringify({ note: '中'.repeat(PRODUCT_METADATA_MAX_BYTES / 3 + 1) })])(
    'rejects malformed, non-object or oversized metadata without echoing it (case %#)', value => {
      expect(() => decodeProductMetadata(value)).toThrow('provider_unconfirmed');
    });
});

interface Product { id: string; storeId: string; name: string; status: string; prices: unknown; metadata: Record<string, unknown>; createdAt: string; }
describe('real locked SDK transport and D1 with production-shaped GraphQL JSON strings', () => {
  let mf: Miniflare, db: D1Database, product: Product | null, wireOverride: unknown, generic: boolean;
  const paths: string[] = [], providerId = 'PROD_' + 'C'.repeat(22), nonce = 'f'.repeat(32);
  beforeAll(async () => {
    mf = new Miniflare({ modules: true, script: 'export default {fetch(){return new Response("fixture")}}',
      compatibilityDate: '2026-08-01', d1Databases: ['DB'] });
    db = await mf.getD1Database('DB') as unknown as D1Database;fixture.env.DB = db;
    await db.exec(readFileSync(new URL('../../../migrations/0051_douyinloop_provider_drafts.sql', import.meta.url), 'utf8').replace(/--[^\n]*/g, '').replace(/\s+/g, ' '));
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    fixture.client = new WaffoPancake({ merchantId: 'MER_' + 'M'.repeat(22), privateKey,
      fetch: async (input, init) => {
        const path = new URL(String(input)).pathname, body = JSON.parse(String(init?.body));paths.push(path);
        let data: unknown;
        if (path === '/v1/graphql') {
          const current = product ? { id: product.id, name: product.name, store: { id: product.storeId }, status: product.status,
            metadata: wireOverride === undefined ? JSON.stringify(product.metadata) : wireOverride, createdAt: product.createdAt,
            prices: Object.entries(product.prices as Record<string, unknown>).map(([currency, priceInfo]) => ({ currency, priceInfo })) } : null;
          const products = current ? [current] : [];
          if (generic) products.push({ id: 'PROD_' + 'G'.repeat(22), name: 'unrelated fixture', store: { id: WAFFO_STORE_ID },
            status: 'active', metadata: null, createdAt: '2026-11-12T12:00:00Z', prices: [{ currency: 'USD', priceInfo: { amount: '9.99' } }] });
          data = body.query.includes('onetimeProduct(id:') ? { onetimeProduct: current } :
            { onetimeProducts: products, onetimeProductsCount: products.length, subscriptionProducts: [], subscriptionProductsCount: 0 };
        } else if (path === '/v1/actions/onetime-product/create-product') {
          product = { id: providerId, storeId: body.storeId, name: body.name, status: 'active',
            prices: body.prices, metadata: body.metadata, createdAt: '2026-11-12T12:00:00Z' };data = { product };
        } else if (path === '/v1/actions/onetime-product/update-status') {
          if (!product || body.id !== product.id) throw new Error('Unexpected fixture target');
          product.status = body.status;data = { product };
        } else throw new Error('Unexpected fixture transport operation');
        return new Response(JSON.stringify({ data }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      } });
  });
  beforeEach(async () => {
    await db.batch([db.prepare('DELETE FROM douyinloop_provider_drafts'), db.prepare('DELETE FROM douyinloop_provider_draft_batches')]);
    paths.length = 0;product = null;wireOverride = undefined;generic = false;
  });
  afterAll(async () => { await mf?.dispose(); });
  async function existing() {
    const source = manifest(true), offer = source.offers.find(item => item.id === 'dl26_agent_day')!;
    await db.batch([db.prepare('INSERT INTO douyinloop_provider_draft_batches(namespace,manifest_hash,manifest_json,created_at,updated_at) VALUES(?,?,?,?,?)')
      .bind(source.namespace, await hash(source), canonical(source), 1, 1), ...source.offers.map(item =>
      db.prepare("INSERT INTO douyinloop_provider_drafts(namespace,offer_id,state,updated_at) VALUES(?,?,'imported',1)").bind(source.namespace, item.id))]);
    await db.prepare("UPDATE douyinloop_provider_drafts SET state='uncertain',provider_id=?,create_nonce=?,before_ids_json='[]',started_at=1 WHERE namespace=? AND offer_id=?")
      .bind(providerId, nonce, source.namespace, offer.id).run();
    product = { id: providerId, name: offer.name, storeId: WAFFO_STORE_ID, status: 'inactive',
      prices: { USD: { amount: '1.18' } }, metadata: { ...correlation(source, offer), create_nonce: nonce }, createdAt: '2026-11-12T12:00:00Z' };
    return { source, offer };
  }
  it('reconciles the actual inactive existing-ID scenario without any create/status POST and preserves ID/nonce', async () => {
    const { source, offer } = await existing();generic = true;
    const before = await draftStore(db).row(source.namespace, offer.id);
    const report = await diagnoseExistingProvider(source, offer.id);
    expect((report.inventory as { product: unknown }).product).toMatchObject({ status: 'inactive', metadata_wire_type: 'string',
      metadata_required_keys_match: true, metadata_raw_object_keys_match: false, metadata_nonce_matches: true, price_matches: true });
    expect((await productInventory()).find(item => item.name === 'unrelated fixture')!.metadata).toEqual({});
    await ensureOwnedStatus(source, offer.id, 'inactive', providerDependencies());
    const after = await draftStore(db).row(source.namespace, offer.id);
    expect(after).toMatchObject({ state: 'inactive_verified', provider_id: before!.provider_id, create_nonce: before!.create_nonce });
    expect(paths.every(path => path === '/v1/graphql')).toBe(true);
  });
  it('completes once-only creation through real SDK serialization and string-metadata GraphQL readback', async () => {
    const source = await importProviderManifest(db, manifest()), id = source.offers[0].id;
    await prepareProviderDraft(source, id, providerDependencies());
    await prepareProviderDraft(source, id, providerDependencies());
    expect(paths.filter(path => path.endsWith('/create-product'))).toHaveLength(1);
    expect(paths.filter(path => path.endsWith('/update-status'))).toHaveLength(1);
    expect(await draftStore(db).row(source.namespace, id)).toMatchObject({ state: 'inactive_verified', provider_id: providerId });
  });
  it.each(['wrong_nonce','malformed','array','scalar','oversize','missing_metadata'])(
    'keeps existing identity unconfirmed before a provider write for %s', async mode => {
      const { source, offer } = await existing();
      wireOverride = mode === 'wrong_nonce' ? JSON.stringify({ ...product!.metadata, create_nonce: 'e'.repeat(32) }) :
        mode === 'malformed' ? '{' : mode === 'array' ? '[]' : mode === 'scalar' ? 'true' :
        mode === 'missing_metadata' ? null : 'x'.repeat(PRODUCT_METADATA_MAX_BYTES + 1);
      await expect(ensureOwnedStatus(source, offer.id, 'inactive', providerDependencies())).rejects.toThrow();
      expect(paths.every(path => path === '/v1/graphql')).toBe(true);
      expect(await draftStore(db).row(source.namespace, offer.id)).toMatchObject({ state: 'uncertain', provider_id: providerId, create_nonce: nonce });
    });
});
