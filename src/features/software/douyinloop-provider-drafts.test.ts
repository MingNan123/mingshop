import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { canonical, correlation, customerManifest, DRAFT_NAMESPACE, ensureOwnedStatus, EXPORT_DOMAIN, hmac, mintDraftCSRF,
  parseDraftManifest, prepareProviderDraft, providerExport, reconcileProviderDraft, validDraftCSRF } from './douyinloop-provider-drafts';
import type { DraftManifest, DraftPersistence, DraftRow, DraftState, ProviderDraftDependencies, ProviderProduct } from './douyinloop-provider-drafts';

export function draftFixture(): DraftManifest {
  const periods = ['day', 'month', 'quarter', 'halfyear', 'year', 'permanent'];
  return parseDraftManifest({ version: 2, selection: 'customer_only', app_id: 'douyinloop', namespace: DRAFT_NAMESPACE,
    source_sha256: 'a'.repeat(64), offers: periods.map((period, index) =>
      ({ id: `dl26_customer_${period}`, name: `fixture customer ${period}`,
        kind: 'customer_license', source_app: 'douyinloop',
        plan_id: `dl26_${period}`, amount: 101 + index, currency: 'USD', quantity: 1,
        billing_type: 'one_time', provider_product_id: '', enabled: false })) });
}
function legacyFixture(): DraftManifest {
  const current = draftFixture();
  return parseDraftManifest({ version: 1, app_id: current.app_id, namespace: current.namespace, source_sha256: current.source_sha256,
    offers: [...current.offers, ...current.offers.map(offer => ({ ...offer, id: offer.id.replace('_customer_', '_agent_'), kind: 'agent_quota' }))] });
}
class Store implements DraftPersistence {
  rows: DraftRow[];
  constructor(manifest: DraftManifest) { this.rows = manifest.offers.map(offer => ({ namespace: manifest.namespace,
    offer_id: offer.id, state: 'imported', provider_id: null, before_ids_json: null, started_at: null, safe_error: null, create_nonce: null })); }
  async row(namespace: string, id: string) { return this.rows.find(row => row.namespace === namespace && row.offer_id === id) ?? null; }
  async claim(namespace: string, id: string, before: string[], now: number, nonce = 'f'.repeat(32)) {
    const row = await this.row(namespace, id); if (!row || row.state !== 'imported') return false;
    Object.assign(row, { state: 'creating', before_ids_json: JSON.stringify(before), started_at: now, create_nonce: nonce }); return true;
  }
  async created(namespace: string, id: string, provider: string) { Object.assign((await this.row(namespace, id))!, { state: 'created', provider_id: provider }); }
  async state(namespace: string, id: string, state: DraftState, error = '') { Object.assign((await this.row(namespace, id))!, { state, safe_error: error }); }
}
describe('runtime provider drafts with once-only creation', () => {
  let manifest: DraftManifest, store: Store, inventory: ProviderProduct[], deps: ProviderDraftDependencies;
  let sequence = 0;
  const clock = 1794456000;
  beforeEach(() => {
    manifest = draftFixture(); store = new Store(manifest); inventory = []; sequence = 0;
    deps = { store, storeId: 'STO_fixture', taxCategory: 'software', now: () => clock,
      inventory: vi.fn(async () => structuredClone(inventory)),
      create: vi.fn(async input => {
        expect((await store.row(manifest.namespace, input.metadata.offer_id))!.state).toBe('creating');
        const product: ProviderProduct = { id: 'PROD_New' + ++sequence, name: input.name, storeId: input.storeId,
          status: 'active', type: 'one_time', period: null, prices: input.prices,
          metadata: input.metadata, createdAt: new Date(clock * 1000).toISOString() };
        inventory.push(product);return structuredClone(product);
      }),
      status: vi.fn(async (id, status) => { inventory.find(item => item.id === id)!.status = status; }),
    };
  });
  it('imports prices only from runtime JSON and rejects enabled, mapped or malformed offers', () => {
    const raw = structuredClone(manifest); raw.offers[0].amount = 98765;
    expect(parseDraftManifest(raw).offers[0].amount).toBe(98765);
    for (const changes of [{ enabled: true }, { provider_product_id: 'PROD_Old' }, { currency: 'CNY' },
      { amount: 1.5 }, { quantity: 2 }, { billing_type: 'subscription' }, { source_app: 'legacy_dy' }, { unknown: true }]) {
      const bad = structuredClone(raw); Object.assign(bad.offers[0], changes);
      expect(() => parseDraftManifest(bad)).toThrow();
    }
    expect(() => parseDraftManifest({ ...raw, offers: raw.offers.slice(1) })).toThrow();
    expect(() => parseDraftManifest({ ...raw, offers: [...raw.offers.slice(1), raw.offers[1]] })).toThrow();
    for (const version of ['1', '2', true, 3]) expect(() => parseDraftManifest({ ...legacyFixture(), version })).toThrow();
    expect(() => parseDraftManifest({ ...raw, selection: 'all' })).toThrow();
    expect(() => parseDraftManifest({ ...raw, offers: raw.offers.map((offer, index) => index ? offer :
      { ...offer, id: offer.id.replace('_customer_', '_agent_'), kind: 'agent_quota' }) })).toThrow();
  });
  it('claims durably, creates once, saves ID then deactivates and reads back', async () => {
    const id = manifest.offers[0].id;
    await prepareProviderDraft(manifest, id, deps);
    expect(deps.create).toHaveBeenCalledTimes(1);expect(deps.status).toHaveBeenCalledWith('PROD_New1', 'inactive');
    expect((await store.row(manifest.namespace, id))!.state).toBe('inactive_verified');
    expect(inventory[0].status).toBe('inactive');
    expect(vi.mocked(deps.create).mock.calls[0][0].prices.USD.amount).toBe('1.01');
    await prepareProviderDraft(manifest, id, deps);
    expect(deps.create).toHaveBeenCalledTimes(1);
  });
  it('concurrent requests have only one creation winner', async () => {
    const id = manifest.offers[0].id;
    await Promise.allSettled([prepareProviderDraft(manifest, id, deps), prepareProviderDraft(manifest, id, deps)]);
    expect(deps.create).toHaveBeenCalledTimes(1);
  });
  it('a lost create response is uncertain and never recreated across another invocation', async () => {
    vi.mocked(deps.create).mockRejectedValueOnce(new Error('private provider response'));
    const id = manifest.offers[0].id;
    await expect(prepareProviderDraft(manifest, id, deps)).rejects.toThrow('draft_uncertain');
    await expect(prepareProviderDraft(manifest, id, deps)).rejects.toThrow('draft_uncertain');
    expect(deps.create).toHaveBeenCalledTimes(1);expect(deps.status).not.toHaveBeenCalled();
    expect((await store.row(manifest.namespace, id))!.safe_error).not.toContain('private');
  });
  it('refuses a provider returning an old ID and never deactivates that old product', async () => {
    inventory.push({ id: 'PROD_Old', name: 'old', storeId: deps.storeId, type: 'one_time', period: null,
      prices: { USD: { amount: '1.01' } }, status: 'active', metadata: {}, createdAt: '2020-01-01T00:00:00Z' });
    vi.mocked(deps.create).mockResolvedValue(inventory[0]);
    await expect(prepareProviderDraft(manifest, manifest.offers[0].id, deps)).rejects.toThrow();
    expect(deps.status).not.toHaveBeenCalled();expect(inventory[0].status).toBe('active');
  });
  it('never adopts an existing matching product as a new creation', async () => {
    inventory.push({ id: 'PROD_Old', name: manifest.offers[0].name, storeId: deps.storeId, type: 'one_time', period: null,
      prices: { USD: { amount: '1.01' } }, status: 'inactive',
      metadata: correlation(manifest, manifest.offers[0]), createdAt: new Date(clock * 1000).toISOString() });
    await expect(prepareProviderDraft(manifest, manifest.offers[0].id, deps)).rejects.toThrow('draft_conflict');
    expect(deps.create).not.toHaveBeenCalled();expect(deps.status).not.toHaveBeenCalled();
  });
  it('read-only reconciliation recovers only one new correlated product and never calls create/status', async () => {
    const id = manifest.offers[0].id;
    await store.claim(manifest.namespace, id, ['PROD_Old'], clock);
    inventory.push({ id: 'PROD_New1', name: manifest.offers[0].name, storeId: deps.storeId, type: 'one_time', period: null,
      prices: { USD: { amount: '1.01' } }, status: 'inactive',
      metadata: { ...correlation(manifest, manifest.offers[0]), create_nonce: 'f'.repeat(32) }, createdAt: new Date(clock * 1000).toISOString() });
    await reconcileProviderDraft(manifest, id, deps);
    expect((await store.row(manifest.namespace, id))!.provider_id).toBe('PROD_New1');
    expect(deps.create).not.toHaveBeenCalled();expect(deps.status).not.toHaveBeenCalled();
  });
  it('ambiguous or older metadata matches cannot be reconciled', async () => {
    const id = manifest.offers[0].id;
    await store.claim(manifest.namespace, id, [], clock);
    inventory.push({ id: 'PROD_Old', name: manifest.offers[0].name, storeId: deps.storeId, type: 'one_time', period: null,
      prices: { USD: { amount: '1.01' } }, status: 'inactive',
      metadata: { ...correlation(manifest, manifest.offers[0]), create_nonce: 'f'.repeat(32) }, createdAt: '2020-01-01T00:00:00Z' });
    await expect(reconcileProviderDraft(manifest, id, deps)).rejects.toThrow();
    inventory[0].createdAt = new Date(clock * 1000).toISOString();
    inventory.push({ ...inventory[0], id: 'PROD_Another' });
    await expect(reconcileProviderDraft(manifest, id, deps)).rejects.toThrow();
    expect(deps.create).not.toHaveBeenCalled();expect(deps.status).not.toHaveBeenCalled();
  });
  it('known ID can be explicitly deactivated after lost status response without another creation', async () => {
    vi.mocked(deps.status).mockRejectedValueOnce(new Error('fixture transport lost'));
    const id = manifest.offers[0].id;
    await expect(prepareProviderDraft(manifest, id, deps)).rejects.toThrow();
    expect((await store.row(manifest.namespace, id))!.provider_id).toBe('PROD_New1');
    await ensureOwnedStatus(manifest, id, 'inactive', deps);
    expect(deps.create).toHaveBeenCalledTimes(1);
    expect((await store.row(manifest.namespace, id))!.state).toBe('inactive_verified');
  });
  it('explicit activate/deactivate never applies to an imported or unrelated ID', async () => {
    const id = manifest.offers[0].id;
    await expect(ensureOwnedStatus(manifest, id, 'active', deps)).rejects.toThrow();
    await prepareProviderDraft(manifest, id, deps);
    await ensureOwnedStatus(manifest, id, 'active', deps);
    expect(inventory[0].status).toBe('active');
    inventory[0].metadata.app_id = 'wetask';
    const calls = vi.mocked(deps.status).mock.calls.length;
    await expect(ensureOwnedStatus(manifest, id, 'inactive', deps)).rejects.toThrow('provider_mismatch');
    expect(deps.status).toHaveBeenCalledTimes(calls);
  });
  it('fresh export verifies all 6 customer IDs, exact metadata/prices and v2 HMAC with 15-minute expiry', async () => {
    for (const offer of customerManifest(manifest).offers) await prepareProviderDraft(manifest, offer.id, deps);
    const secret = 'fixture-export-secret-' + 'x'.repeat(32);
    const result = await providerExport(manifest, store.rows, deps, secret, clock);
    expect(result.offers).toHaveLength(6);
    expect(new Set(result.offers.map(row => row.provider_product_id)).size).toBe(6);
    expect(result.offers.every(row => !row.enabled)).toBe(true);
    expect(result.provider_evidence.expires_at).toBe(clock + 900);
    const { export_hmac, ...payload } = result;
    expect(export_hmac).toBe(createHmac('sha256', secret).update(EXPORT_DOMAIN + canonical(payload), 'utf8').digest('hex'));
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(JSON.stringify(result)).not.toContain('privateKey');
    inventory[0].prices = { USD: { amount: '9.99' } };
    await expect(providerExport(manifest, store.rows, deps, secret, clock)).rejects.toThrow();
  });
  it('partial, active, duplicated or changed-store export is rejected', async () => {
    const secret = 'x'.repeat(40);
    await expect(providerExport(manifest, store.rows, deps, secret, clock)).rejects.toThrow('export_not_ready');
    for (const offer of customerManifest(manifest).offers) await prepareProviderDraft(manifest, offer.id, deps);
    inventory[0].storeId = 'STO_Other';
    await expect(providerExport(manifest, store.rows, deps, secret, clock)).rejects.toThrow();
    inventory[0].storeId = deps.storeId; inventory[0].status = 'active';
    await expect(providerExport(manifest, store.rows, deps, secret, clock)).rejects.toThrow();
    inventory[0].status = 'inactive'; store.rows[1].provider_id = store.rows[0].provider_id;
    await expect(providerExport(manifest, store.rows, deps, secret, clock)).rejects.toThrow();
  });
  it('produces a complete cross-language signed proof from synthetic provider dependencies', async () => {
    if (process.env.DOUYINLOOP_PROVIDER_QA_SOURCE) {
      manifest = parseDraftManifest(JSON.parse(readFileSync(process.env.DOUYINLOOP_PROVIDER_QA_SOURCE, 'utf8')));
      store = new Store(manifest);deps.store = store;
    }
    for (const offer of customerManifest(manifest).offers) await prepareProviderDraft(manifest, offer.id, deps);
    const key = 'fixture-provider-export-key-not-real-' + 'x'.repeat(32);
    const result = await providerExport(manifest, store.rows, deps, key, clock);
    expect(new Set(result.provider_evidence.products.map(row => row.metadata.create_nonce)).size).toBe(6);
    expect(result.version).toBe(2);expect(result.selection).toBe('customer_only');
    expect(result.offers).toHaveLength(6);expect(result.offers.every(offer => offer.kind === 'customer_license')).toBe(true);
    const { export_hmac, ...body } = result;
    expect(export_hmac).toBe(createHmac('sha256', key).update(EXPORT_DOMAIN + canonical(body), 'utf8').digest('hex'));
    if (process.env.DOUYINLOOP_PROVIDER_QA_OUTPUT) {
      const output = process.env.DOUYINLOOP_PROVIDER_QA_OUTPUT;
      mkdirSync(dirname(output), { recursive: true });
      writeFileSync(output, JSON.stringify(result, null, 2) + '\n', 'utf8');
      writeFileSync(output.replace(/\.json$/, '-info.json'), JSON.stringify({ fixture_only: true,
        synthetic_hmac_key: key, clock, source_sha256: manifest.source_sha256,
        canonical_signed_payload: canonical(body), real_provider_calls: 0 }, null, 2) + '\n', 'utf8');
    }
  });
  it('never creates or activates retired agent offers, preserving their immutable ledger', async () => {
    manifest = legacyFixture();store = new Store(manifest);deps.store = store;
    const agent = manifest.offers.find(offer => offer.kind === 'agent_quota')!;
    await expect(prepareProviderDraft(manifest, agent.id, deps)).rejects.toThrow('customer_only');
    await expect(ensureOwnedStatus(manifest, agent.id, 'active', deps)).rejects.toThrow('customer_only');
    expect(deps.create).not.toHaveBeenCalled();expect(deps.status).not.toHaveBeenCalled();
    expect(store.rows.every(row => row.state === 'imported' && !row.create_nonce && !row.provider_id)).toBe(true);
  });
  it('holds customer creation until the existing retired ID is verified inactive without losing its nonce', async () => {
    manifest = legacyFixture();store = new Store(manifest);deps.store = store;
    const agent = manifest.offers.find(offer => offer.kind === 'agent_quota')!, customer = customerManifest(manifest).offers[0];
    const row = (await store.row(manifest.namespace, agent.id))!;
    Object.assign(row, { state: 'uncertain', provider_id: 'PROD_Retired', create_nonce: 'f'.repeat(32), before_ids_json: '[]', started_at: clock });
    inventory.push({ id: row.provider_id!, name: agent.name, storeId: deps.storeId, type: 'one_time', period: null,
      status: 'active', prices: { USD: { amount: (agent.amount / 100).toFixed(2) } },
      metadata: { ...correlation(manifest, agent), create_nonce: row.create_nonce! }, createdAt: new Date(clock * 1000).toISOString() });
    await expect(prepareProviderDraft(manifest, customer.id, deps)).rejects.toThrow('retired_agent_pending');
    expect(deps.create).not.toHaveBeenCalled();
    await ensureOwnedStatus(manifest, agent.id, 'inactive', deps);
    expect(row.provider_id).toBe('PROD_Retired');expect(row.create_nonce).toBe('f'.repeat(32));
    await prepareProviderDraft(manifest, customer.id, deps);
    expect(deps.create).toHaveBeenCalledOnce();expect(row.state).toBe('inactive_verified');
    expect(store.rows.filter(item => item.offer_id !== agent.id && item.offer_id.includes('_agent_')).every(item => item.state === 'imported' && !item.provider_id)).toBe(true);
  });
  it('exports only six customer proofs while retaining a stopped agent audit entry', async () => {
    manifest = legacyFixture();store = new Store(manifest);deps.store = store;
    const original = canonical(manifest), agent = manifest.offers.find(offer => offer.kind === 'agent_quota')!;
    const row = (await store.row(manifest.namespace, agent.id))!;
    Object.assign(row, { state: 'inactive_verified', provider_id: 'PROD_Retired', create_nonce: 'e'.repeat(32), before_ids_json: '[]', started_at: clock });
    inventory.push({ id: row.provider_id!, name: agent.name, storeId: deps.storeId, type: 'one_time', period: null,
      status: 'inactive', prices: { USD: { amount: (agent.amount / 100).toFixed(2) } },
      metadata: { ...correlation(manifest, agent), create_nonce: row.create_nonce! }, createdAt: new Date(clock * 1000).toISOString() });
    for (const offer of customerManifest(manifest).offers) await prepareProviderDraft(manifest, offer.id, deps);
    const result = await providerExport(manifest, store.rows, deps, 'x'.repeat(40), clock);
    expect(result.version).toBe(2);expect(result.offers).toHaveLength(6);
    expect(result.offers.every(offer => offer.kind === 'customer_license')).toBe(true);
    expect(JSON.stringify(result)).not.toContain(row.provider_id);expect(JSON.stringify(result)).not.toContain(row.create_nonce);
    expect(canonical(manifest)).toBe(original);expect(row.state).toBe('inactive_verified');
    inventory[0].status = 'active';
    await expect(providerExport(manifest, store.rows, deps, 'x'.repeat(40), clock)).rejects.toThrow();
  });
});
describe('admin-bound CSRF and canonical signature boundaries', () => {
  it('binds CSRF to the current normal admin session, key and expiry', async () => {
    const key = 'fixture-admin-key-' + 'x'.repeat(32), now = 1794456000;
    const token = await mintDraftCSRF(key, 'session-a', now + 900);
    expect(await validDraftCSRF(key, 'session-a', token, now)).toBe(true);
    expect(await validDraftCSRF(key, 'session-b', token, now)).toBe(false);
    expect(await validDraftCSRF('z'.repeat(40), 'session-a', token, now)).toBe(false);
    expect(await validDraftCSRF(key, 'session-a', token, now + 901)).toBe(false);
    expect(await validDraftCSRF(key, 'session-a', token, now - 1)).toBe(false);
    expect(await validDraftCSRF(key, 'session-a', null, now)).toBe(false);
  });
  it('matches Python-compatible UTF-8 key order without float/undefined values', async () => {
    expect(canonical({ z: '中文', a: [1, false, null] })).toBe('{"a":[1,false,null],"z":"中文"}');
    expect(() => canonical({ number: 1.1 })).toThrow();
    expect(() => canonical({ hidden: undefined })).toThrow();
    const secret = 'x'.repeat(32);
    expect(await hmac(secret, 'fixture')).toBe(createHmac('sha256', secret).update('fixture').digest('hex'));
  });
});
