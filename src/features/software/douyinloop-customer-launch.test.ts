import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { Miniflare } from 'miniflare';
import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import { canonical, correlation, customerManifest, hash, parseDraftManifest } from './douyinloop-provider-drafts';
import type { ProviderProduct } from './douyinloop-provider-drafts';
import { draftStore, providerRows, readProviderManifest } from './douyinloop-provider-drafts-db';
import { CUSTOMER_LAUNCH_EVIDENCE_DOMAIN, inspectDedicatedWebhook, runCustomerLaunch } from './douyinloop-customer-launch';
import type { CustomerLaunchDependencies, CustomerLaunchJob } from './douyinloop-customer-launch';
import { ACCEPTANCE_COOKIE, ACCEPTANCE_PERMIT_KEY, CUSTOMER_INPUT_PREFIX, CUSTOMER_LAUNCH_KEY,
  customerRowsFingerprint, resolveAcceptancePermit, textSHA256 } from './douyinloop-acceptance';
import { DOUYINLOOP_WEBHOOK } from './douyinloop';
import { WAFFO_STORE_ID } from './catalog';

const fixture = vi.hoisted(() => ({ env: { DB: undefined as unknown, SECRETS_KEK: 'synthetic-launch-kek-' + 'k'.repeat(32) },
  waffo: undefined as unknown }));
vi.mock('cloudflare:workers', () => ({ env: fixture.env }));
vi.mock('../payments/waffo', () => ({ createWaffoClient: () => {
  if (!fixture.waffo) throw Error('No real provider');return fixture.waffo;
} }));
vi.mock('./douyinloop-provider-drafts-service', () => ({ providerDependencies: () => { throw Error('No real provider'); } }));
vi.mock('./douyinloop-service', () => ({ douyinLoopRequest: () => { throw Error('No real merchant'); },
  douyinLoopWebhookState: () => null, reconcileDouyinLoopWebhook: () => {}, registerDouyinLoopWebhook: () => {} }));
const now = 1800000000, storeId = 'STO_fixture', secret = 'synthetic-launch-secret-' + 'x'.repeat(32);
vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });
function manifestFixture() {
  if (process.env.DOUYINLOOP_LAUNCH_QA_SOURCE) return parseDraftManifest(JSON.parse(readFileSync(process.env.DOUYINLOOP_LAUNCH_QA_SOURCE, 'utf8')));
  return parseDraftManifest({ version: 1, app_id: 'douyinloop', namespace: 'dl26_pricing_v1', source_sha256: 'a'.repeat(64),
    offers: ['day','month','quarter','halfyear','year','permanent'].flatMap(period => ['customer','agent'].map(kind => ({
      id: `dl26_${kind}_${period}`, name: `fixture ${kind} ${period}`, kind: kind === 'customer' ? 'customer_license' : 'agent_quota',
      source_app: 'douyinloop', plan_id: `dl26_${period}`, amount: 147, currency: 'USD', quantity: 1,
      billing_type: 'one_time', enabled: false, provider_product_id: '' }))) });
}
/** Count real binding executions and batch SQL separately, without changing SQL. */
function countedD1(database: D1Database) {
  const counts = { binding_calls: 0, sql_statements: 0 }, statements = new WeakMap<object, D1PreparedStatement>();
  const statement = (raw: D1PreparedStatement): D1PreparedStatement => {
    const wrapped = new Proxy(raw, { get(target, key) {
      if (key === 'bind') return (...values: unknown[]) => statement(target.bind(...values));
      if (['first','all','run','raw'].includes(String(key))) return (...args: unknown[]) => {
        counts.binding_calls++;counts.sql_statements++;return Reflect.apply(Reflect.get(target, key), target, args);
      };
      return Reflect.get(target, key, target);
    } });
    statements.set(wrapped, raw);return wrapped;
  };
  const databaseProxy = new Proxy(database, { get(target, key) {
    if (key === 'prepare') return (sql: string) => statement(target.prepare(sql));
    if (key === 'batch') return (batch: D1PreparedStatement[]) => {
      counts.binding_calls++;counts.sql_statements += batch.length;
      return target.batch(batch.map(item => statements.get(item) ?? item));
    };
    const value = Reflect.get(target, key, target);return typeof value === 'function' ? value.bind(target) : value;
  } });
  return { db: databaseProxy, counts };
}
describe('fixed customer owner launch with real D1 receipts', () => {
  let mf: Miniflare, db: D1Database, source: ReturnType<typeof manifestFixture>, deps: CustomerLaunchDependencies;
  let inventory: ProviderProduct[], hooks: Record<string, unknown>[], hook: { state: string; provider_id: string | null }, sequence: number;
  const desired = () => ({ id: 'fixture_hook', url: DOUYINLOOP_WEBHOOK, channel: 'http', testMode: false,
    events: ['order.completed','subscription.payment_succeeded','refund.succeeded'] });
  beforeAll(async () => {
    mf = new Miniflare({ modules: true, script: 'export default {fetch(){return new Response("fixture")}}',
      compatibilityDate: '2026-07-20', d1Databases: ['DB'] });
    db = await mf.getD1Database('DB') as unknown as D1Database;fixture.env.DB = db;
    await db.exec('CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL,updated_at TEXT DEFAULT CURRENT_TIMESTAMP)');
    await db.exec("CREATE TABLE douyinloop_integrations(name TEXT PRIMARY KEY,state TEXT NOT NULL DEFAULT 'new',provider_id TEXT,updated_at INTEGER NOT NULL DEFAULT 0)");
    await db.exec(readFileSync(new URL('../../../migrations/0050_douyinloop_checkout.sql', import.meta.url), 'utf8').replace(/--[^\n]*/g, '').replace(/\s+/g, ' '));
    await db.exec(readFileSync(new URL('../../../migrations/0051_douyinloop_provider_drafts.sql', import.meta.url), 'utf8').replace(/--[^\n]*/g, '').replace(/\s+/g, ' '));
  });
  beforeEach(async () => {
    fixture.env.DB = db;fixture.waffo = undefined;
    await db.batch([db.prepare('DELETE FROM settings'), db.prepare('DELETE FROM douyinloop_provider_drafts'), db.prepare('DELETE FROM douyinloop_provider_draft_batches'),
      db.prepare('DELETE FROM douyinloop_checkout_sessions'),
      db.prepare('DELETE FROM douyinloop_integrations'), db.prepare("INSERT INTO douyinloop_integrations(name) VALUES('webhook')")]);
    source = manifestFixture();sequence = 0;inventory = [];hooks = [];hook = { state: 'new', provider_id: null };
    await db.batch([db.prepare('INSERT INTO douyinloop_provider_draft_batches(namespace,manifest_hash,manifest_json,created_at,updated_at) VALUES(?,?,?,?,?)')
      .bind(source.namespace, await hash(source), canonical(source), now, now), ...source.offers.map(offer =>
      db.prepare("INSERT INTO douyinloop_provider_drafts(namespace,offer_id,state,updated_at) VALUES(?,?,'imported',?)").bind(source.namespace, offer.id, now))]);
    const retired = source.offers.find(offer => offer.id === 'dl26_agent_day')!;
    await db.prepare("UPDATE douyinloop_provider_drafts SET state='inactive_verified',provider_id=?,create_nonce=?,before_ids_json='[]',started_at=? WHERE offer_id=?")
      .bind('PROD_' + 'A'.repeat(22), 'f'.repeat(32), now, retired.id).run();
    inventory.push({ id: 'PROD_' + 'A'.repeat(22), name: retired.name, storeId, status: 'inactive', type: 'one_time', period: null,
      prices: { USD: { amount: (retired.amount / 100).toFixed(2) } }, metadata: { ...correlation(source, retired), create_nonce: 'f'.repeat(32) }, createdAt: new Date(now * 1000).toISOString() });
    deps = { manifest: vi.fn(async () => structuredClone(source)), rows: () => providerRows(db, source.namespace), storeId, secret,
      provider: { store: draftStore(db), taxCategory: 'software', storeId, now: () => now,
        inventory: vi.fn(async () => structuredClone(inventory)),
        create: vi.fn(async input => {
          const product: ProviderProduct = { id: 'PROD_' + String(++sequence).padStart(22, '0'), name: input.name,
            storeId: input.storeId, status: 'active', type: 'one_time', period: null, prices: input.prices,
            metadata: input.metadata, createdAt: new Date(now * 1000).toISOString() };
          inventory.push(product);return structuredClone(product);
        }), status: vi.fn(async (id, state) => { inventory.find(product => product.id === id)!.status = state; }) },
      hookState: async () => ({ ...hook }),
      hookInventory: vi.fn(async () => ({ data: { store: { id: storeId, storeWebhooks: structuredClone(hooks) } } })),
      registerHook: vi.fn(async () => { hooks.push(desired());hook = { state: 'ready', provider_id: 'fixture_hook' }; }),
      reconcileHook: vi.fn(async () => { if (inspectDedicatedWebhook({ data: { store: { id: storeId, storeWebhooks: hooks } } }, storeId).kind !== 'exact') throw Error('Unconfirmed fixture hook');
        hook = { state: 'ready', provider_id: 'fixture_hook' }; }),
      holdHook: vi.fn(async () => { if (hook.state !== 'new') hook.state = 'uncertain'; }),
      backendCatalog: vi.fn(async () => ({ sales_mode: 'acceptance', ready: true })), now: () => now };
  });
  afterAll(async () => { await mf?.dispose(); });
  async function queue(action: CustomerLaunchJob['action'], emailHash: string | null = null, stamp = now) {
    const job: CustomerLaunchJob = { version: 1, state: 'queued', action, request_id: crypto.randomUUID().replaceAll('-', ''),
      namespace: source.namespace, source_sha256: source.source_sha256, manifest_sha256: await hash(source),
      rows_sha256: await customerRowsFingerprint(await providerRows(db, source.namespace)), requested_at: stamp - 1,
      expires_at: stamp + 600, requested_by: 'cloudflare-owner-cli', acceptance_email_sha256: emailHash };
    await db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .bind(CUSTOMER_LAUNCH_KEY, canonical(job)).run();return job;
  }
  async function result() { return JSON.parse((await db.prepare('SELECT value FROM settings WHERE key=?').bind(CUSTOMER_LAUNCH_KEY).first<{ value: string }>())!.value); }
  async function artifact() { const completed = await result();return JSON.parse((await db.prepare('SELECT value FROM settings WHERE key=?').bind(completed.artifact_key).first<{ value: string }>())!.value); }
  async function prepared() { await queue('prepare_and_export');await runCustomerLaunch(db, deps, now);expect((await result()).state).toBe('complete'); }
  async function useCountedDependencies() {
    const counter = countedD1(db), counted = counter.db;
    fixture.env.DB = counted;
    // Execute the production webhook SQL and manifest/store helpers; only the
    // external SDK transport is synthetic. No original guard is batched away.
    fixture.waffo = { webhooks: { add: vi.fn(async () => { hooks.push(desired());return { webhook: { id: 'fixture_hook' } }; }) },
      graphql: { query: vi.fn(async () => ({ data: { store: { id: WAFFO_STORE_ID, storeWebhooks: structuredClone(hooks) } } })) } };
    const real = await vi.importActual<typeof import('./douyinloop-service')>('./douyinloop-service');
    inventory.forEach(product => { product.storeId = WAFFO_STORE_ID; });
    deps = { ...deps, manifest: () => readProviderManifest(counted, source.namespace), rows: () => providerRows(counted, source.namespace),
      storeId: WAFFO_STORE_ID, provider: { ...deps.provider, store: draftStore(counted), storeId: WAFFO_STORE_ID },
      hookState: real.douyinLoopWebhookState, registerHook: real.registerDouyinLoopWebhook, reconcileHook: real.reconcileDouyinLoopWebhook,
      hookInventory: async () => ({ data: { store: { id: WAFFO_STORE_ID, storeWebhooks: structuredClone(hooks) } } }),
      holdHook: async () => { await counted.prepare("UPDATE douyinloop_integrations SET state='uncertain',updated_at=? WHERE name='webhook' AND state!='new'").bind(now).run(); } };
    return counter;
  }
  it('CAS claims once, prepares six inactive customers, verifies the hook and exports without altering the source or retired nonce', async () => {
    const sourceBefore = canonical(source);await queue('prepare_and_export');
    await Promise.all([runCustomerLaunch(db, deps, now), runCustomerLaunch(db, deps, now)]);
    expect(await result()).toMatchObject({ state: 'complete', completed_customers: 6, provider_create_calls: 6, provider_request_attempts: 28 });
    expect(deps.provider.create).toHaveBeenCalledTimes(6);expect(deps.registerHook).toHaveBeenCalledOnce();
    const proof = (await artifact()).payload;expect(proof.version).toBe(2);expect(proof.offers).toHaveLength(6);
    expect(proof.offers.every((offer: { kind: string; enabled: boolean }) => offer.kind === 'customer_license' && !offer.enabled)).toBe(true);
    expect(canonical(source)).toBe(sourceBefore);
    expect(await draftStore(db).row(source.namespace, 'dl26_agent_day')).toMatchObject({ state: 'inactive_verified', create_nonce: 'f'.repeat(32) });
    await runCustomerLaunch(db, deps, now);expect(deps.provider.create).toHaveBeenCalledTimes(6);
  });
  it('runs one fixed SKU per Free job and keeps every actual D1 invocation below thirty SQL statements', async () => {
    const counter = await useCountedDependencies(), budgets: Record<string, unknown>[] = [];
    const run = async (action: 'prepare_one' | 'activate_one', label: string) => {
      await queue(action);counter.counts.binding_calls = 0;counter.counts.sql_statements = 0;
      await runCustomerLaunch(counter.db, deps, now);
      const measured = { label, ...counter.counts };budgets.push(measured);
      expect(measured.binding_calls).toBeGreaterThan(0);expect(measured.sql_statements).toBeGreaterThan(0);
      expect(measured.binding_calls).toBeLessThanOrEqual(30);expect(measured.sql_statements).toBeLessThanOrEqual(30);
      expect((await result()).state).toBe('complete');return { terminal: await result(), measured };
    };
    const periods = ['day','month','quarter','halfyear','year','permanent'];
    for (let index = 0; index < periods.length; index++) {
      const { terminal } = await run('prepare_one', `prepare_${periods[index]}`);
      expect(terminal).toMatchObject({ completed_customers: 1, provider_create_calls: 1, artifact_key: null, artifact_sha256: null });
      expect(deps.provider.create).toHaveBeenCalledTimes(index + 1);
      expect(vi.mocked(deps.provider.create).mock.calls[index][0].metadata.offer_id).toBe(`dl26_customer_${periods[index]}`);
      // A completed queue is never resumed without a separate owner job.
      await runCustomerLaunch(counter.db, deps, now);expect(deps.provider.create).toHaveBeenCalledTimes(index + 1);
      expect(hooks).toHaveLength(0);
    }
    const preparedRows = await providerRows(db, source.namespace);
    const mapping = await run('prepare_one', 'prepare_aggregate_hook_export');
    expect(mapping.terminal).toMatchObject({ completed_customers: 0, provider_create_calls: 0 });
    expect((await artifact()).kind).toBe('provider_mapping_v2');expect(hooks).toHaveLength(1);
    // A previously issued capability must be closed before the first status POST.
    await db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').bind(ACCEPTANCE_PERMIT_KEY,
      canonical({ version: 1, state: 'open', request_id: 'd'.repeat(32) })).run();
    const status = vi.mocked(deps.provider.status).getMockImplementation()!;
    vi.mocked(deps.provider.status).mockImplementation(async (id, state) => {
      const permit = await db.prepare('SELECT value FROM settings WHERE key=?').bind(ACCEPTANCE_PERMIT_KEY).first<{ value: string }>();
      expect(JSON.parse(permit!.value).state).toBe('closed');await status(id, state);
    });
    for (let index = 0; index < periods.length; index++) {
      const before = vi.mocked(deps.provider.status).mock.calls.length;
      const { terminal } = await run('activate_one', `activate_${periods[index]}`);
      expect(terminal).toMatchObject({ completed_customers: 1, provider_create_calls: 0, artifact_key: null, artifact_sha256: null });
      expect(deps.provider.status).toHaveBeenCalledTimes(before + 1);
      const changedId = vi.mocked(deps.provider.status).mock.calls.at(-1)![0];
      expect(inventory.find(product => product.id === changedId)!.metadata.offer_id).toBe(`dl26_customer_${periods[index]}`);
      await runCustomerLaunch(counter.db, deps, now);expect(deps.provider.status).toHaveBeenCalledTimes(before + 1);
    }
    const launched = await run('activate_one', 'activate_aggregate_evidence');
    expect(launched.terminal).toMatchObject({ completed_customers: 0, provider_create_calls: 0 });
    expect((await artifact()).kind).toBe('launch_evidence_v1');
    expect((await artifact()).payload.products.every((item: { status: string }) => item.status === 'active')).toBe(true);
    expect((await providerRows(db, source.namespace)).map(row => [row.offer_id,row.provider_id,row.create_nonce]))
      .toEqual(preparedRows.map(row => [row.offer_id,row.provider_id,row.create_nonce]));
    if (process.env.DOUYINLOOP_LAUNCH_FREE_QA_OUTPUT) {
      const output = process.env.DOUYINLOOP_LAUNCH_FREE_QA_OUTPUT;mkdirSync(dirname(output), { recursive: true });
      writeFileSync(output, JSON.stringify({ fixture_only: true, real_d1: true, production_hook_sql: true, real_provider_calls: 0,
        counts_exclude_fixture_setup_and_assertions: true, batch_sql_counted_separately: true, maximum: 30, budgets }, null, 2) + '\n', 'utf8');
    }
  }, 60000);
  it.each(['creating','created','uncertain','conflict'])('prepare_one holds on %s anywhere without skipping it or creating another item', async state => {
    await db.prepare("UPDATE douyinloop_provider_drafts SET state=? WHERE offer_id='dl26_customer_year'").bind(state).run();
    await queue('prepare_one');await runCustomerLaunch(db, deps, now);
    expect(await result()).toMatchObject({ state: 'uncertain', safe_error: 'draft_uncertain', completed_customers: 0 });
    expect(deps.provider.inventory).not.toHaveBeenCalled();expect(deps.provider.create).not.toHaveBeenCalled();expect(deps.provider.status).not.toHaveBeenCalled();
  });
  it.each(['imported','creating','created','uncertain','conflict'])('activate_one holds on %s anywhere before closing a capability or changing provider status', async state => {
    await prepared();await db.prepare("UPDATE douyinloop_provider_drafts SET state=? WHERE offer_id='dl26_customer_year'").bind(state).run();
    const calls = vi.mocked(deps.provider.status).mock.calls.length;
    await db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').bind(ACCEPTANCE_PERMIT_KEY, canonical({ version: 1, state: 'open' })).run();
    await queue('activate_one');await runCustomerLaunch(db, deps, now);
    expect(await result()).toMatchObject({ state: 'uncertain', safe_error: 'draft_uncertain', completed_customers: 0 });
    expect(deps.provider.status).toHaveBeenCalledTimes(calls);
    expect(JSON.parse((await db.prepare('SELECT value FROM settings WHERE key=?').bind(ACCEPTANCE_PERMIT_KEY).first<{ value: string }>())!.value).state).toBe('open');
  });
  it('stops after a lost create response and never rebuilds the uncertain item', async () => {
    const create = vi.mocked(deps.provider.create).getMockImplementation()!;
    vi.mocked(deps.provider.create).mockImplementationOnce(create).mockImplementationOnce(async input => { await create(input);throw Error('SENSITIVE_UNCONFIRMED'); });
    await queue('prepare_and_export');await runCustomerLaunch(db, deps, now);
    expect(await result()).toMatchObject({ state: 'uncertain', safe_error: 'draft_uncertain', completed_customers: 1, provider_create_calls: 2 });
    expect(JSON.stringify(await result())).not.toContain('SENSITIVE_UNCONFIRMED');
    expect(deps.registerHook).not.toHaveBeenCalled();
    await runCustomerLaunch(db, deps, now);expect(deps.provider.create).toHaveBeenCalledTimes(2);
    await queue('prepare_and_export');await runCustomerLaunch(db, deps, now);expect(deps.provider.create).toHaveBeenCalledTimes(2);
  });
  it('detects another row changing across its own awaited provider effect', async () => {
    vi.mocked(deps.provider.status).mockImplementationOnce(async (id, status) => {
      inventory.find(product => product.id === id)!.status = status;
      await db.prepare("UPDATE douyinloop_provider_drafts SET create_nonce=? WHERE offer_id='dl26_customer_year'").bind('e'.repeat(32)).run();
    });
    await queue('prepare_and_export');await runCustomerLaunch(db, deps, now);
    expect(await result()).toMatchObject({ state: 'uncertain', safe_error: 'customer_launch_scope_changed' });
    expect(deps.provider.create).toHaveBeenCalledOnce();expect(deps.registerHook).not.toHaveBeenCalled();
  });
  it('rejects a changed pinned nonce before any provider operation', async () => {
    await queue('prepare_and_export');
    await db.prepare("UPDATE douyinloop_provider_drafts SET create_nonce=? WHERE offer_id='dl26_agent_day'").bind('e'.repeat(32)).run();
    await runCustomerLaunch(db, deps, now);
    expect(await result()).toMatchObject({ state: 'uncertain', safe_error: 'customer_launch_scope_changed' });
    expect(deps.provider.inventory).not.toHaveBeenCalled();expect(deps.provider.create).not.toHaveBeenCalled();
  });
  it('does not create a webhook from unknown JSON-string events and can recover an already created exact hook without adding again', async () => {
    hooks = [{ ...desired(), events: JSON.stringify(desired().events) }];
    await queue('prepare_and_export');await runCustomerLaunch(db, deps, now);
    expect(await result()).toMatchObject({ state: 'uncertain', safe_error: 'webhook_wire_unconfirmed' });
    expect(deps.registerHook).not.toHaveBeenCalled();expect((await result()).reports[0].events_wire_types).toEqual(['string']);
    hooks = [desired()];hook.state = 'uncertain';await queue('prepare_and_export');await runCustomerLaunch(db, deps, now);
    expect((await result()).state).toBe('complete');expect(deps.registerHook).not.toHaveBeenCalled();
    expect(deps.provider.create).toHaveBeenCalledTimes(6);
  });
  it('activates only day, signs exact launch evidence, issues one private permit and closes it before all activation', async () => {
    await prepared();const originalRows = await providerRows(db, source.namespace), mapping = (await artifact()).payload;
    await queue('activate_day');await runCustomerLaunch(db, deps, now);
    const evidence = (await artifact()).payload, { launch_hmac, ...payload } = evidence;
    expect(launch_hmac).toBe(createHmac('sha256', secret).update(CUSTOMER_LAUNCH_EVIDENCE_DOMAIN + canonical(payload)).digest('hex'));
    expect(evidence.products.filter((product: { status: string }) => product.status === 'active')).toHaveLength(1);
    expect(evidence.products.find((product: { status: string }) => product.status === 'active').offer_id).toBe('dl26_customer_day');
    if (process.env.DOUYINLOOP_LAUNCH_QA_OUTPUT) {
      const output = process.env.DOUYINLOOP_LAUNCH_QA_OUTPUT;
      mkdirSync(dirname(output), { recursive: true });
      writeFileSync(output, JSON.stringify(evidence, null, 2) + '\n', 'utf8');
      writeFileSync(output.replace(/\.json$/, '-mapping.json'), JSON.stringify(mapping, null, 2) + '\n', 'utf8');
      writeFileSync(output.replace(/\.json$/, '-info.json'), JSON.stringify({ fixture_only: true, synthetic_hmac_key: secret,
        clock: now, canonical_signed_payload: canonical(payload), real_provider_calls: 0 }, null, 2) + '\n', 'utf8');
    }
    const email = 'controlled-fixture@example.test', open = await queue('open_acceptance', await textSHA256(email));
    await db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').bind(CUSTOMER_INPUT_PREFIX + open.request_id,
      canonical({ version: 1, request_id: open.request_id, buyer_email: email })).run();
    await runCustomerLaunch(db, deps, now);expect((await result()).state).toBe('complete');
    const privatePayload = (await artifact()).payload, token = new URL(privatePayload.url).searchParams.get('acceptance');
    expect(JSON.stringify(await result())).not.toContain(email);expect(JSON.stringify(await result())).not.toContain(token);
    const request = new Request('https://mingshop123.com/software/douyinloop', { headers: { Cookie: `${ACCEPTANCE_COOKIE}=${token}` } });
    expect(await resolveAcceptancePermit(request, now)).toMatchObject({ buyer_email: email });
    const originalStatus = vi.mocked(deps.provider.status).getMockImplementation()!;
    vi.mocked(deps.provider.status).mockImplementation(async (id, status) => {
      expect(JSON.parse((await db.prepare('SELECT value FROM settings WHERE key=?').bind(ACCEPTANCE_PERMIT_KEY).first<{ value: string }>())!.value).state).toBe('closed');
      await originalStatus(id, status);
    });
    await queue('activate_all');await runCustomerLaunch(db, deps, now);
    expect((await result()).state).toBe('complete');expect((await artifact()).payload.products.every((product: { status: string }) => product.status === 'active')).toBe(true);
    expect(await resolveAcceptancePermit(request, now)).toBeNull();
    const finalRows = await providerRows(db, source.namespace);
    expect(finalRows.map(row => [row.offer_id, row.provider_id, row.create_nonce])).toEqual(originalRows.map(row => [row.offer_id, row.provider_id, row.create_nonce]));
    expect((await db.prepare('SELECT value FROM settings WHERE key=?').bind(ACCEPTANCE_PERMIT_KEY).first<{ value: string }>())!.value).not.toContain(email);
  });
  it('does not issue a permit in public mode or from duplicate correlation evidence', async () => {
    await prepared();await queue('activate_day');await runCustomerLaunch(db, deps, now);
    vi.mocked(deps.backendCatalog).mockResolvedValue({ sales_mode: 'public', ready: true });
    await queue('open_acceptance', 'e'.repeat(64));await runCustomerLaunch(db, deps, now);
    expect(await result()).toMatchObject({ state: 'uncertain', safe_error: 'acceptance_not_ready' });
    expect(await db.prepare('SELECT value FROM settings WHERE key=?').bind(ACCEPTANCE_PERMIT_KEY).first()).toBeNull();
    vi.mocked(deps.backendCatalog).mockResolvedValue({ sales_mode: 'acceptance', ready: true });
    const day = inventory.find(product => product.metadata.offer_id === 'dl26_customer_day')!;
    inventory.push({ ...structuredClone(day), id: 'PROD_' + 'D'.repeat(22) });
    await queue('open_acceptance', 'e'.repeat(64));await runCustomerLaunch(db, deps, now);
    expect(await result()).toMatchObject({ state: 'uncertain', safe_error: 'acceptance_not_ready' });
  });
  it('renews only the expired unused acceptance order through fresh readiness with a bounded Free D1 budget', async () => {
    await prepared();await queue('activate_day');await runCustomerLaunch(db, deps, now);
    const email = 'renewal-fixture@example.test', hash = await textSHA256(email), opened = await queue('open_acceptance', hash);
    await db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').bind(CUSTOMER_INPUT_PREFIX + opened.request_id,
      canonical({ version: 1, request_id: opened.request_id, buyer_email: email })).run();
    await runCustomerLaunch(db, deps, now);expect((await result()).state).toBe('complete');
    const original = JSON.parse((await db.prepare('SELECT value FROM settings WHERE key=?').bind(ACCEPTANCE_PERMIT_KEY).first<{ value: string }>())!.value);
    const creates = vi.mocked(deps.provider.create).mock.calls.length, writes = vi.mocked(deps.provider.status).mock.calls.length;
    const counter = await useCountedDependencies(), renewedAt = now + 3601;deps.now = () => renewedAt;
    await queue('renew_acceptance', hash, renewedAt);counter.counts.binding_calls = 0;counter.counts.sql_statements = 0;
    await runCustomerLaunch(counter.db, deps, renewedAt);
    const observed = { ...counter.counts };
    expect(observed.binding_calls).toBeGreaterThan(0);expect(observed.sql_statements).toBeGreaterThan(0);
    expect(observed.binding_calls).toBeLessThanOrEqual(30);expect(observed.sql_statements).toBeLessThanOrEqual(30);
    const terminal = await result(), proof = await artifact();
    expect(terminal).toMatchObject({ state: 'complete', action: 'renew_acceptance', provider_create_calls: 0, payments: 0, emails: 0 });
    expect(proof).toMatchObject({ kind: 'acceptance_permit', created_at: renewedAt, expires_at: renewedAt + 3600 });
    expect(proof.payload).toMatchObject({ merchant_order_id: original.merchant_order_id, buyer_email_sha256: hash, expires_at: renewedAt + 3600 });
    const current = JSON.parse((await db.prepare('SELECT value FROM settings WHERE key=?').bind(ACCEPTANCE_PERMIT_KEY).first<{ value: string }>())!.value);
    expect(current.buyer_email_secret).toBe(original.buyer_email_secret);expect(current.merchant_order_id).toBe(original.merchant_order_id);
    expect(deps.provider.create).toHaveBeenCalledTimes(creates);expect(deps.provider.status).toHaveBeenCalledTimes(writes);
    expect(JSON.stringify(terminal)).not.toContain(email);expect(JSON.stringify(terminal)).not.toContain('acceptance=');
    expect(await db.prepare('SELECT 1 FROM douyinloop_checkout_sessions').first()).toBeNull();
    await runCustomerLaunch(counter.db, deps, renewedAt);expect(deps.provider.create).toHaveBeenCalledTimes(creates);
    if (process.env.DOUYINLOOP_RENEW_QA_OUTPUT) {
      const output = process.env.DOUYINLOOP_RENEW_QA_OUTPUT;mkdirSync(dirname(output), { recursive: true });
      writeFileSync(output, JSON.stringify({ fixture_only: true, real_d1: true, production_hook_sql: true,
        real_provider_calls: 0, provider_writes: 0, payments: 0, emails: 0, maximum: 30, observed }, null, 2) + '\n', 'utf8');
    }
  });
  it('requires a buyer hash for renewal before claiming or accessing provider readiness', async () => {
    await queue('renew_acceptance');await runCustomerLaunch(db, deps, now);
    expect((await result()).state).toBe('queued');expect(deps.provider.inventory).not.toHaveBeenCalled();
  });
  it.each([{ action: 'create' }, { expires_at: now - 1 }, { unknown: true }])('ignores an invalid job without provider calls %s', async extra => {
    const job = await queue('prepare_and_export');
    await db.prepare('UPDATE settings SET value=? WHERE key=?').bind(canonical({ ...job, ...extra }), CUSTOMER_LAUNCH_KEY).run();
    await runCustomerLaunch(db, deps, now);expect(deps.provider.inventory).not.toHaveBeenCalled();expect(deps.provider.create).not.toHaveBeenCalled();
  });
});

describe('dedicated webhook preflight distinguishes absence from unknown data', () => {
  const hook = { id: 'fixture_hook', url: DOUYINLOOP_WEBHOOK, channel: 'http', testMode: false,
    events: ['order.completed','subscription.payment_succeeded','refund.succeeded'] };
  it('only reports proven empty inventory as absent', () => {
    expect(inspectDedicatedWebhook({ data: { store: { id: storeId, storeWebhooks: [] } } }, storeId).kind).toBe('absent');
    for (const wire of [null, { errors: [{ message: 'SYNTHETIC_PRIVATE' }] }, { data: { store: { id: storeId } } },
      { data: { store: { id: 'other', storeWebhooks: [] } } }]) expect(inspectDedicatedWebhook(wire, storeId).kind).toBe('unconfirmed');
  });
  it('requires one exact production HTTP hook and never treats ambiguous/string-event data as absent', () => {
    const wire = (hooks: unknown[]) => ({ data: { store: { id: storeId, storeWebhooks: hooks } } });
    expect(inspectDedicatedWebhook(wire([hook]), storeId).kind).toBe('exact');
    for (const hooks of [[hook, hook], [{ ...hook, events: JSON.stringify(hook.events) }], [{ ...hook, testMode: true }]])
      expect(inspectDedicatedWebhook(wire(hooks), storeId).kind).toBe('unconfirmed');
  });
});
