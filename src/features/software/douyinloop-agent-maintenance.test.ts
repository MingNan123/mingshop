import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Miniflare } from 'miniflare';
import type { D1Database } from '@cloudflare/workers-types';
import { AGENT_MAINTENANCE_KEY, agentRowsFingerprint, runAgentMaintenance } from './douyinloop-agent-maintenance';
import type { DraftManifest, DraftRow } from './douyinloop-provider-drafts';

vi.mock('cloudflare:workers', () => ({ env: {} }));
const now = 1800000000;
function fixture() {
  const rows: DraftRow[] = ['day','month','quarter','halfyear','year','permanent'].map((period, index) => ({
    namespace: 'dl26_pricing_v1', offer_id: 'dl26_agent_' + period, state: index ? 'imported' : 'uncertain',
    provider_id: index ? null : 'PROD_' + 'A'.repeat(22), create_nonce: index ? null : 'b'.repeat(32),
    before_ids_json: index ? null : '[]', started_at: index ? null : now - 300, safe_error: '',
  }));
  const manifest = { version: 1, app_id: 'douyinloop', namespace: 'dl26_pricing_v1',
    source_sha256: 'a'.repeat(64), offers: rows.map(row => ({ id: row.offer_id, kind: 'agent_quota' })) } as DraftManifest;
  const report = (status: 'active' | 'inactive') => ({ provider_writes: 0, inventory: {
    graphql_error_count: 0, existing_id_occurrences: 1, onetime_count_matches_length: true,
    subscription_count_matches_length: true, product: { found: true, id_matches: true,
      store_matches: true, name_matches: true, metadata_required_keys_match: true,
      metadata_nonce_matches: true, price_matches: true, status },
  } });
  const deps = { rows: vi.fn(async () => rows), manifest: vi.fn(async () => manifest),
    diagnose: vi.fn(async () => report('inactive')), inactive: vi.fn(async () => {}) };
  return { rows, manifest, deps, report };
}
describe('fixed Cloudflare-owner agent maintenance', () => {
  let mf: Miniflare, db: D1Database;
  beforeAll(async () => {
    mf = new Miniflare({ modules: true, script: 'export default {fetch(){return new Response("fixture")}}',
      compatibilityDate: '2026-07-20', d1Databases: ['DB'] });
    db = await mf.getD1Database('DB') as unknown as D1Database;
    await db.exec('CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL,updated_at TEXT)');
  });
  beforeEach(async () => { await db.prepare('DELETE FROM settings').run(); });
  afterAll(async () => { await mf?.dispose(); });
  async function queue(f: ReturnType<typeof fixture>, action = 'diagnose', extra = {}) {
    const job = { version: 1, state: 'queued', action, request_id: 'c'.repeat(32),
      namespace: f.manifest.namespace, source_sha256: f.manifest.source_sha256,
      rows_sha256: await agentRowsFingerprint(f.rows), requested_at: now - 10, expires_at: now + 600,
      requested_by: 'cloudflare-owner-cli', ...extra };
    await db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').bind(AGENT_MAINTENANCE_KEY, JSON.stringify(job)).run();
  }
  async function result() {
    return JSON.parse((await db.prepare('SELECT value FROM settings WHERE key=?').bind(AGENT_MAINTENANCE_KEY).first<{ value: string }>())!.value);
  }
  it('does nothing without an owner-CLI job', async () => {
    const f = fixture();await runAgentMaintenance(db, f.deps, now);
    expect(f.deps.manifest).not.toHaveBeenCalled();expect(f.deps.inactive).not.toHaveBeenCalled();
  });
  it('diagnoses the existing ID once across simultaneous cron invocations', async () => {
    const f = fixture();await queue(f);
    await Promise.all([runAgentMaintenance(db, f.deps, now), runAgentMaintenance(db, f.deps, now)]);
    expect(f.deps.diagnose).toHaveBeenCalledTimes(1);expect(f.deps.inactive).not.toHaveBeenCalled();
    expect(await result()).toMatchObject({ state: 'complete', provider_create_calls: 0, payments: 0, emails: 0 });
    await runAgentMaintenance(db, f.deps, now);
    expect(f.deps.diagnose).toHaveBeenCalledTimes(1);
  });
  it('refuses changed IDs or nonces after owner authorization', async () => {
    const f = fixture();await queue(f);f.rows[0].create_nonce = 'd'.repeat(32);
    await runAgentMaintenance(db, f.deps, now);
    expect(f.deps.diagnose).not.toHaveBeenCalled();expect(f.deps.inactive).not.toHaveBeenCalled();
    expect(await result()).toMatchObject({ state: 'uncertain', safe_error: 'operator_scope_changed' });
  });
  it('only inactivates an identity-confirmed existing agent item', async () => {
    const f = fixture();f.deps.diagnose.mockResolvedValueOnce(f.report('active')).mockResolvedValueOnce(f.report('inactive'));
    await queue(f, 'ensure_inactive');await runAgentMaintenance(db, f.deps, now);
    expect(f.deps.inactive).toHaveBeenCalledExactlyOnceWith(f.manifest, 'dl26_agent_day');
    expect(await result()).toMatchObject({ state: 'complete', provider_create_calls: 0 });
  });
  it('rechecks the pinned ID and nonce after an awaited diagnostic before inactivation', async () => {
    const f = fixture();await queue(f, 'ensure_inactive');
    f.deps.diagnose.mockImplementation(async () => {
      f.rows[0].create_nonce = 'e'.repeat(32);return f.report('active');
    });
    await runAgentMaintenance(db, f.deps, now);
    expect(f.deps.inactive).not.toHaveBeenCalled();
    expect(await result()).toMatchObject({ state: 'uncertain', safe_error: 'operator_scope_changed' });
  });
  it('keeps unconfirmed wire metadata paused without a provider mutation', async () => {
    const f = fixture();const wire = f.report('active');wire.inventory.product.metadata_required_keys_match = false;
    f.deps.diagnose.mockResolvedValue(wire);await queue(f, 'ensure_inactive');
    await runAgentMaintenance(db, f.deps, now);await runAgentMaintenance(db, f.deps, now);
    expect(f.deps.inactive).not.toHaveBeenCalled();expect(f.deps.diagnose).toHaveBeenCalledTimes(1);
    expect(await result()).toMatchObject({ state: 'uncertain', safe_error: 'provider_identity_unconfirmed' });
  });
  it('does not accept a customer item hidden under an agent offer ID', async () => {
    const f = fixture();await queue(f);f.manifest.offers[0].kind = 'customer_license';
    await runAgentMaintenance(db, f.deps, now);expect(f.deps.inactive).not.toHaveBeenCalled();
    expect(await result()).toMatchObject({ state: 'uncertain', safe_error: 'operator_scope_changed' });
  });
  it.each([{ expires_at: now - 1 }, { action: 'create' }, { namespace: 'wetask' }, { unknown: true }])(
    'ignores expired or unrecognized owner jobs %s', async extra => {
      const f = fixture();await queue(f, 'diagnose', extra);await runAgentMaintenance(db, f.deps, now);
      expect(f.deps.manifest).not.toHaveBeenCalled();expect(f.deps.inactive).not.toHaveBeenCalled();
    });
});
