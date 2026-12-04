import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Miniflare } from 'miniflare';
import { readFileSync } from 'node:fs';
import type { D1Database } from '@cloudflare/workers-types';
import { canonical, hash, parseDraftManifest } from './douyinloop-provider-drafts';
import { providerRows } from './douyinloop-provider-drafts-db';
import { ACCEPTANCE_COOKIE, ACCEPTANCE_PERMIT_KEY, acceptanceExchange, assertAcceptancePurchase,
  closeAcceptancePermit, CUSTOMER_ARTIFACT_PREFIX, CUSTOMER_INPUT_PREFIX, CUSTOMER_LAUNCH_KEY, customerRowsFingerprint,
  openAcceptancePermit, renewAcceptancePermit, resolveAcceptancePermit, textSHA256 } from './douyinloop-acceptance';

const fixture = vi.hoisted(() => ({ env: { DB: undefined as unknown, SECRETS_KEK: 'synthetic-acceptance-kek-' + 'k'.repeat(32) } }));
vi.mock('cloudflare:workers', () => ({ env: fixture.env }));
const now = 1800000000, email = 'fixture-buyer@example.test';
function source() {
  return parseDraftManifest({ version: 1, app_id: 'douyinloop', namespace: 'dl26_pricing_v1', source_sha256: 'a'.repeat(64),
    offers: ['day','month','quarter','halfyear','year','permanent'].flatMap(period => ['customer','agent'].map(kind => ({
      id: `dl26_${kind}_${period}`, name: `fixture ${kind} ${period}`, kind: kind === 'customer' ? 'customer_license' : 'agent_quota',
      source_app: 'douyinloop', plan_id: `dl26_${period}`, amount: 147, currency: 'USD', quantity: 1,
      billing_type: 'one_time', enabled: false, provider_product_id: '' }))) });
}
describe('private one-order customer acceptance capability', () => {
  let mf: Miniflare, db: D1Database;
  beforeAll(async () => {
    mf = new Miniflare({ modules: true, script: 'export default {fetch(){return new Response("fixture")}}',
      compatibilityDate: '2026-07-20', d1Databases: ['DB'] });
    db = await mf.getD1Database('DB') as unknown as D1Database;fixture.env.DB = db;
    await db.exec('CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL,updated_at TEXT DEFAULT CURRENT_TIMESTAMP)');
    await db.exec(readFileSync(new URL('../../../migrations/0050_douyinloop_checkout.sql', import.meta.url), 'utf8').replace(/--[^\n]*/g, '').replace(/\s+/g, ' '));
    await db.exec(readFileSync(new URL('../../../migrations/0051_douyinloop_provider_drafts.sql', import.meta.url), 'utf8').replace(/--[^\n]*/g, '').replace(/\s+/g, ' '));
  });
  beforeEach(async () => {
    await db.batch([db.prepare('DELETE FROM settings'), db.prepare('DELETE FROM douyinloop_checkout_sessions'),
      db.prepare('DELETE FROM douyinloop_provider_drafts'), db.prepare('DELETE FROM douyinloop_provider_draft_batches')]);
    const manifest = source();
    await db.batch([db.prepare('INSERT INTO douyinloop_provider_draft_batches(namespace,manifest_hash,manifest_json,created_at,updated_at) VALUES(?,?,?,?,?)')
      .bind(manifest.namespace, await hash(manifest), canonical(manifest), now, now),
    ...manifest.offers.map(offer => db.prepare("INSERT INTO douyinloop_provider_drafts(namespace,offer_id,state,updated_at) VALUES(?,?,'imported',?)")
      .bind(manifest.namespace, offer.id, now))]);
  });
  afterAll(async () => { await mf?.dispose(); });
  async function issue(requestId = 'b'.repeat(32), overrideDb = db) {
    const manifest = source(), job = { request_id: requestId, source_sha256: manifest.source_sha256,
      manifest_sha256: await hash(manifest), rows_sha256: await customerRowsFingerprint(await providerRows(db, manifest.namespace)),
      acceptance_email_sha256: await textSHA256(email) }, running = canonical({ request_id: requestId, state: 'running' });
    await db.batch([db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .bind(CUSTOMER_LAUNCH_KEY, running), db.prepare('INSERT INTO settings(key,value) VALUES(?,?)')
      .bind(CUSTOMER_INPUT_PREFIX + requestId, canonical({ version: 1, request_id: requestId, buyer_email: email }))]);
    const artifact = await openAcceptancePermit(overrideDb, job, running, now);
    const body = JSON.parse(artifact.value), token = new URL(body.payload.url).searchParams.get('acceptance')!;
    return { artifact, body, token, job, cookie: `${ACCEPTANCE_COOKIE}=${token}` };
  }
  async function renewal(issued: Awaited<ReturnType<typeof issue>>, overrideDb = db,
      options: { at?: number; requestId?: string; extra?: Record<string, unknown> } = {}) {
    const job = { ...issued.job, request_id: options.requestId ?? 'c'.repeat(32), ...options.extra },
      running = canonical({ request_id: job.request_id, state: 'running' });
    await db.prepare('UPDATE settings SET value=? WHERE key=?').bind(running, CUSTOMER_LAUNCH_KEY).run();
    return renewAcceptancePermit(overrideDb, job, running, options.at ?? now + 3601);
  }
  async function permitValue() {
    return (await db.prepare('SELECT value FROM settings WHERE key=?').bind(ACCEPTANCE_PERMIT_KEY).first<{ value: string }>())!.value;
  }
  it('renews an expired unused link for the same buyer and order, invalidates old tokens and preserves the old artifact', async () => {
    const issued = await issue(), before = JSON.parse(await permitValue()), oldArtifact = issued.artifact.value;
    const changed = await renewal(issued), body = JSON.parse(changed.value), next = JSON.parse(await permitValue());
    const token = new URL(body.payload.url).searchParams.get('acceptance')!;
    expect(token).not.toBe(issued.token);expect(body.payload).toMatchObject({ merchant_order_id: before.merchant_order_id,
      buyer_email_sha256: before.buyer_email_sha256, expires_at: now + 7201 });
    const mutable = ['request_id','token_sha256','issued_at','expires_at','artifact_key'];
    expect(Object.fromEntries(Object.entries(next).filter(([key]) => !mutable.includes(key))))
      .toEqual(Object.fromEntries(Object.entries(before).filter(([key]) => !mutable.includes(key))));
    expect((await db.prepare('SELECT value FROM settings WHERE key=?').bind(issued.artifact.key).first<{ value: string }>())!.value).toBe(oldArtifact);
    expect((await acceptanceExchange(new Request(issued.body.payload.url), now + 3602))!.headers.get('Set-Cookie')).toContain('Max-Age=0');
    const exchange = await acceptanceExchange(new Request(body.payload.url), now + 3602);
    expect(exchange!.headers.get('Set-Cookie')).toContain(`${ACCEPTANCE_COOKIE}=${token}`);
    expect(exchange!.headers.get('Set-Cookie')).toContain('Max-Age=3599');expect(exchange!.headers.get('Referrer-Policy')).toBe('no-referrer');
    const fresh = await resolveAcceptancePermit(new Request('https://mingshop123.com', { headers: { Cookie: `${ACCEPTANCE_COOKIE}=${token}` } }), now + 3602);
    expect(fresh).toMatchObject({ merchant_order_id: before.merchant_order_id, buyer_email: email, storage_fence: await permitValue() });
    expect(await db.prepare('SELECT 1 FROM douyinloop_checkout_sessions').first()).toBeNull();
    expect((await db.prepare('SELECT key FROM settings WHERE key LIKE ?').bind(CUSTOMER_INPUT_PREFIX + '%').all()).results).toEqual([]);
    await expect(issue('d'.repeat(32))).rejects.toThrow('acceptance_already_issued');
  });
  it.each(['not_expired','closed','buyer','source','manifest','rows'])('refuses renewal when the existing capability is not the same expired open scope: %s', async reason => {
    const issued = await issue();if (reason === 'closed') await closeAcceptancePermit(db, now + 1);
    const before = await permitValue();
    const extra = reason === 'buyer' ? { acceptance_email_sha256: 'e'.repeat(64) } : reason === 'source' ? { source_sha256: 'e'.repeat(64) } :
      reason === 'manifest' ? { manifest_sha256: 'e'.repeat(64) } : reason === 'rows' ? { rows_sha256: 'e'.repeat(64) } : {};
    await expect(renewal(issued, db, { at: reason === 'not_expired' ? now + 3599 : now + 3601, extra })).rejects.toThrow('invalid_acceptance');
    expect(await permitValue()).toBe(before);
    expect(await db.prepare('SELECT 1 FROM settings WHERE key=?').bind(CUSTOMER_ARTIFACT_PREFIX + 'c'.repeat(32)).first()).toBeNull();
  });
  it.each(['creating','ready','uncertain'])('refuses renewal after any %s checkout claim even when that row has expired', async state => {
    const issued = await issue(), before = await permitValue();
    await db.prepare('INSERT INTO douyinloop_checkout_sessions(merchant_order_id,request_hash,state,created_at,expires_at) VALUES(?,?,?,?,?)')
      .bind(issued.body.payload.merchant_order_id, 'fixture', state, now - 100, now - 1).run();
    await expect(renewal(issued)).rejects.toThrow('invalid_acceptance');expect(await permitValue()).toBe(before);
  });
  it('only one simultaneous renewal commits, and a lost batch acknowledgement never permits an immediate second rotation', async () => {
    const issued = await issue(), job = { ...issued.job, request_id: 'c'.repeat(32) }, running = canonical({ state: 'running' });
    await db.prepare('UPDATE settings SET value=? WHERE key=?').bind(running, CUSTOMER_LAUNCH_KEY).run();
    const outcomes = await Promise.allSettled([renewAcceptancePermit(db, job, running, now + 3601), renewAcceptancePermit(db, job, running, now + 3601)]);
    expect(outcomes.filter(item => item.status === 'fulfilled')).toHaveLength(1);
    expect((await db.prepare('SELECT key FROM settings WHERE substr(key,1,?)=?')
      .bind(CUSTOMER_ARTIFACT_PREFIX.length, CUSTOMER_ARTIFACT_PREFIX).all()).results).toHaveLength(2);
    const committed = await permitValue();
    await expect(renewal(issued, db, { requestId: 'd'.repeat(32) })).rejects.toThrow('invalid_acceptance');expect(await permitValue()).toBe(committed);
  });
  it('logical CAS loss changes neither the replacement permit nor its artifact', async () => {
    const issued = await issue(), replacement = canonical({ ...JSON.parse(await permitValue()), state: 'closed' });
    const wrapped = { prepare: db.prepare.bind(db), batch: async (statements: Parameters<D1Database['batch']>[0]) => {
      await db.prepare('UPDATE settings SET value=? WHERE key=?').bind(replacement, ACCEPTANCE_PERMIT_KEY).run();return db.batch(statements);
    } } as D1Database;
    await expect(renewal(issued, wrapped)).rejects.toThrow('invalid_acceptance');expect(await permitValue()).toBe(replacement);
    expect(await db.prepare('SELECT 1 FROM settings WHERE key=?').bind(CUSTOMER_ARTIFACT_PREFIX + 'c'.repeat(32)).first()).toBeNull();
  });
  it('an SQL failure after artifact insertion rolls the complete renewal batch back', async () => {
    const issued = await issue(), before = await permitValue();
    await db.prepare(`CREATE TRIGGER fixture_block_renew BEFORE UPDATE ON settings WHEN NEW.key='${ACCEPTANCE_PERMIT_KEY}'
      BEGIN SELECT RAISE(ABORT,'fixture_renew_rollback'); END`).run();
    try { await expect(renewal(issued)).rejects.toThrow(); } finally { await db.prepare('DROP TRIGGER fixture_block_renew').run(); }
    expect(await permitValue()).toBe(before);
    expect(await db.prepare('SELECT 1 FROM settings WHERE key=?').bind(CUSTOMER_ARTIFACT_PREFIX + 'c'.repeat(32)).first()).toBeNull();
  });
  it('a conflicting artifact key or an unconfirmed committed batch never replaces or remints the order', async () => {
    const issued = await issue(), before = await permitValue(), key = CUSTOMER_ARTIFACT_PREFIX + 'c'.repeat(32);
    await db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').bind(key, 'fixture_existing_artifact').run();
    await expect(renewal(issued)).rejects.toThrow();expect(await permitValue()).toBe(before);
    const wrapped = { prepare: db.prepare.bind(db), batch: async (statements: Parameters<D1Database['batch']>[0]) => {
      await db.batch(statements);throw Error('fixture_lost_ack');
    } } as D1Database;
    await expect(renewal(issued, wrapped, { requestId: 'd'.repeat(32) })).rejects.toThrow('fixture_lost_ack');
    const committed = await permitValue();expect(JSON.parse(committed).merchant_order_id).toBe(JSON.parse(before).merchant_order_id);
    await expect(renewal(issued, db, { requestId: 'e'.repeat(32) })).rejects.toThrow('invalid_acceptance');expect(await permitValue()).toBe(committed);
  });
  it('exchanges GET repeatedly without consumption, strips query and preserves only the purchase cookie', async () => {
    const issued = await issue();
    const snapshot = (await db.prepare('SELECT key,value FROM settings ORDER BY key').all()).results;
    for (let i = 0; i < 2; i++) {
      const response = await acceptanceExchange(new Request(issued.body.payload.url + '&invite_code=Valid_fixture&ignored=cap'), now);
      expect(response!.status).toBe(303);
      expect(response!.headers.get('Location')).toBe('https://mingshop123.com/software/douyinloop?invite_code=Valid_fixture');
      expect(response!.headers.get('Set-Cookie')).toContain(`${ACCEPTANCE_COOKIE}=${issued.token}`);
      expect(response!.headers.get('Set-Cookie')).toContain('Secure; HttpOnly; SameSite=Lax');
      expect(response!.headers.get('Referrer-Policy')).toBe('no-referrer');
      expect(await response!.text()).toBe('');
    }
    expect((await db.prepare('SELECT key,value FROM settings ORDER BY key').all()).results).toEqual(snapshot);
    const permit = await resolveAcceptancePermit(new Request('https://mingshop123.com/software/douyinloop', { headers: { Cookie: issued.cookie } }), now);
    expect(permit).toMatchObject({ buyer_email: email, product_id: 'dl26_customer_day', merchant_order_id: issued.body.payload.merchant_order_id });
    const stored = (await db.prepare('SELECT value FROM settings WHERE key=?').bind(ACCEPTANCE_PERMIT_KEY).first<{ value: string }>())!.value;
    expect(stored).not.toContain(email);expect(stored).not.toContain(issued.token);expect(stored).toContain('gcm$');
    expect(await db.prepare('SELECT value FROM settings WHERE key=?').bind(CUSTOMER_INPUT_PREFIX + issued.job.request_id).first()).toBeNull();
  });
  it('rejects token tampering, wrong cookie, expired permits and altered row scopes without exposing data', async () => {
    const issued = await issue(), url = 'https://mingshop123.com/software/douyinloop';
    const request = (cookie: string) => new Request(url, { headers: { Cookie: cookie } });
    const bad = (issued.token[0] === 'a' ? 'b' : 'a') + issued.token.slice(1);
    expect(await resolveAcceptancePermit(request(`${ACCEPTANCE_COOKIE}=${bad}`), now)).toBeNull();
    expect(await resolveAcceptancePermit(request(`__Host-douyinloop_receipt=${issued.token}`), now)).toBeNull();
    expect(await resolveAcceptancePermit(request(issued.cookie), now + 3601)).toBeNull();
    await db.prepare("UPDATE douyinloop_provider_drafts SET create_nonce=? WHERE offer_id='dl26_customer_day'").bind('e'.repeat(32)).run();
    expect(await resolveAcceptancePermit(request(issued.cookie), now)).toBeNull();
    const failed = await acceptanceExchange(new Request(url + '?acceptance=' + bad), now);
    expect(failed!.headers.get('Set-Cookie')).toContain('Max-Age=0');expect(failed!.headers.get('Location')).toBe(url);
  });
  it('pins product, normalized buyer email and the exact merchant order ID', async () => {
    const issued = await issue(), permit = (await resolveAcceptancePermit(new Request('https://mingshop123.com', { headers: { Cookie: issued.cookie } }), now))!;
    const fields = { product_id: permit.product_id, merchant_order_id: permit.merchant_order_id, buyer_email: email };
    expect(() => assertAcceptancePurchase(permit, fields)).not.toThrow();
    for (const altered of [{ product_id: 'dl26_customer_month' }, { merchant_order_id: '0'.repeat(32) }, { buyer_email: 'other@example.test' }])
      expect(() => assertAcceptancePurchase(permit, { ...fields, ...altered })).toThrow('invalid_acceptance');
  });
  it('closing preserves audit and prevents old cookie use or issuing another order', async () => {
    const issued = await issue();await closeAcceptancePermit(db, now + 1);
    expect(await resolveAcceptancePermit(new Request('https://mingshop123.com', { headers: { Cookie: issued.cookie } }), now + 2)).toBeNull();
    const before = (await db.prepare('SELECT value FROM settings WHERE key=?').bind(ACCEPTANCE_PERMIT_KEY).first<{ value: string }>())!.value;
    await expect(issue('c'.repeat(32))).rejects.toThrow('acceptance_already_issued');
    expect((await db.prepare('SELECT value FROM settings WHERE key=?').bind(ACCEPTANCE_PERMIT_KEY).first<{ value: string }>())!.value).toBe(before);
  });
  it('input CAS loss never issues a capability or deletes replacement private input', async () => {
    const requestId = 'd'.repeat(32), replacement = canonical({ version: 1, request_id: requestId, buyer_email: 'replacement@example.test' });
    const wrapped = { prepare: db.prepare.bind(db), batch: async (statements: Parameters<D1Database['batch']>[0]) => {
      await db.prepare('UPDATE settings SET value=? WHERE key=?').bind(replacement, CUSTOMER_INPUT_PREFIX + requestId).run();
      return db.batch(statements);
    } } as D1Database;
    await expect(issue(requestId, wrapped)).rejects.toThrow('invalid_acceptance');
    expect(await db.prepare('SELECT value FROM settings WHERE key=?').bind(ACCEPTANCE_PERMIT_KEY).first()).toBeNull();
    expect((await db.prepare('SELECT value FROM settings WHERE key=?').bind(CUSTOMER_INPUT_PREFIX + requestId).first<{ value: string }>())!.value).toBe(replacement);
  });
});
