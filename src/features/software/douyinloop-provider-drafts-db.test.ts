import { beforeAll, beforeEach, afterAll, describe, expect, it } from 'vitest';
import { Miniflare } from 'miniflare';
import { readFileSync } from 'node:fs';
import type { D1Database } from '@cloudflare/workers-types';
import { importProviderManifest, providerRows, draftStore, readProviderManifest } from './douyinloop-provider-drafts-db';
import { canonical, customerManifest, DRAFT_NAMESPACE, hash, parseDraftManifest } from './douyinloop-provider-drafts';

function legacyManifest() {
  return { version: 1, app_id: 'douyinloop', namespace: DRAFT_NAMESPACE, source_sha256: 'a'.repeat(64),
    offers: ['day','month','quarter','halfyear','year','permanent'].flatMap(period => ['customer','agent'].map(kind => ({
      id: `dl26_${kind}_${period}`, name: `fixture ${kind} ${period}`, kind: kind === 'customer' ? 'customer_license' : 'agent_quota',
      source_app: 'douyinloop', plan_id: `dl26_${period}`, amount: 111, currency: 'USD', quantity: 1,
      billing_type: 'one_time', enabled: false, provider_product_id: '',
    }))) };
}
const manifest = () => customerManifest(parseDraftManifest(legacyManifest()));
describe('provider draft D1 transaction and CAS fixtures', () => {
  let mf: Miniflare, db: D1Database;
  beforeAll(async () => {
    mf = new Miniflare({ modules: true, script: 'export default {fetch(){return new Response("fixture")}}',
      compatibilityDate: '2026-08-01', d1Databases: ['DB'] });
    db = await mf.getD1Database('DB') as unknown as D1Database;
    await db.exec(readFileSync(new URL('../../../migrations/0051_douyinloop_provider_drafts.sql', import.meta.url), 'utf8').replace(/--[^\n]*/g, '').replace(/\s+/g, ' '));
  });
  beforeEach(async () => { await db.batch([db.prepare('DELETE FROM douyinloop_provider_drafts'), db.prepare('DELETE FROM douyinloop_provider_draft_batches')]); });
  afterAll(async () => { await mf?.dispose(); });
  it('imports exact runtime values atomically and refuses changed same-namespace values', async () => {
    const value = manifest();
    await importProviderManifest(db, value);await importProviderManifest(db, value);
    expect(await providerRows(db, DRAFT_NAMESPACE)).toHaveLength(6);
    value.offers[0].amount = 222;
    await expect(importProviderManifest(db, value)).rejects.toThrow('draft_conflict');
    expect((await readProviderManifest(db, DRAFT_NAMESPACE))!.offers.every(row => row.amount === 111)).toBe(true);
    expect((await providerRows(db, DRAFT_NAMESPACE)).every(row => row.state === 'imported' && row.provider_id === null)).toBe(true);
  });
  it('rejects a fresh historical twelve-offer import without writing a batch', async () => {
    await expect(importProviderManifest(db, legacyManifest())).rejects.toThrow('invalid_draft');
    expect(await readProviderManifest(db, DRAFT_NAMESPACE)).toBeNull();
    expect(await providerRows(db, DRAFT_NAMESPACE)).toEqual([]);
  });
  it('projects an existing v1 batch without rewriting its body, hash, twelve rows or agent claim', async () => {
    const old = parseDraftManifest(legacyManifest());
    await db.batch([
      db.prepare('INSERT INTO douyinloop_provider_draft_batches VALUES(?,?,?,?,?)')
        .bind(old.namespace, await hash(old), canonical(old), 100, 101),
      ...old.offers.map(offer => db.prepare("INSERT INTO douyinloop_provider_drafts(namespace,offer_id,state,updated_at) VALUES(?,?,'imported',?)")
        .bind(old.namespace, offer.id, 102)),
    ]);
    await db.prepare("UPDATE douyinloop_provider_drafts SET state='uncertain',provider_id=?,create_nonce=?,before_ids_json=?,started_at=?,safe_error=?,updated_at=? WHERE offer_id=?")
      .bind('PROD_ExistingAgent', 'f'.repeat(32), '["PROD_Old"]', 103, 'create_or_deactivate_unconfirmed', 104, 'dl26_agent_day').run();
    const snapshot = async () => ({
      batches: (await db.prepare('SELECT * FROM douyinloop_provider_draft_batches ORDER BY namespace').all()).results,
      rows: (await db.prepare('SELECT * FROM douyinloop_provider_drafts ORDER BY offer_id').all()).results,
    });
    const before = await snapshot();
    const readOnly = {
      prepare(query: string) {
        if (!/^SELECT\b/i.test(query.trim())) throw new Error('Existing v1 projection must not write');
        return db.prepare(query);
      },
      batch() { throw new Error('Existing v1 projection must not batch-write'); },
    } as unknown as D1Database;
    const incoming = customerManifest(old);
    expect(incoming.version).toBe(2);expect(incoming.selection).toBe('customer_only');
    expect(incoming.offers).toHaveLength(6);
    const accepted = await importProviderManifest(readOnly, incoming, 999);
    expect(accepted).toEqual(old);expect(accepted.version).toBe(1);
    expect(await readProviderManifest(db, DRAFT_NAMESPACE)).toEqual(old);
    expect(await snapshot()).toEqual(before);
    const changed = structuredClone(incoming);changed.offers[0].amount++;
    await expect(importProviderManifest(readOnly, changed, 1000)).rejects.toThrow('draft_conflict');
    expect(await snapshot()).toEqual(before);
  });
  it('sixteen concurrent requests have one durable creation claim, including after a new store instance', async () => {
    const value = await importProviderManifest(db, manifest()), store = draftStore(db), id = value.offers[0].id;
    const results = await Promise.all(Array.from({ length: 16 }, (_, i) => store.claim(DRAFT_NAMESPACE, id,
      ['PROD_Old'], 1794456000, i.toString(16).padStart(32, '0'))));
    expect(results.filter(Boolean)).toHaveLength(1);
    const row = await store.row(DRAFT_NAMESPACE, id);
    expect(row!.state).toBe('creating');expect(row!.create_nonce).toMatch(/^[a-f0-9]{32}$/);
    expect(await draftStore(db).claim(DRAFT_NAMESPACE, id, [], 1794457000, 'f'.repeat(32))).toBe(false);
  });
  it('never imports mapped values or gives two drafts the same provider ID', async () => {
    const value = manifest();value.offers[0].provider_product_id = 'PROD_Old';
    await expect(importProviderManifest(db, value)).rejects.toThrow();
    expect(await providerRows(db, DRAFT_NAMESPACE)).toEqual([]);
    value.offers[0].provider_product_id = '';
    const accepted = await importProviderManifest(db, value), store = draftStore(db);
    for (const offer of accepted.offers.slice(0, 2)) await store.claim(DRAFT_NAMESPACE, offer.id, [], 1794456000, 'a'.repeat(32));
    await store.created(DRAFT_NAMESPACE, accepted.offers[0].id, 'PROD_New');
    await expect(store.created(DRAFT_NAMESPACE, accepted.offers[1].id, 'PROD_New')).rejects.toThrow();
    expect((await store.row(DRAFT_NAMESPACE, accepted.offers[0].id))!.provider_id).toBe('PROD_New');
    expect((await store.row(DRAFT_NAMESPACE, accepted.offers[1].id))!.provider_id).toBeNull();
  });
});
