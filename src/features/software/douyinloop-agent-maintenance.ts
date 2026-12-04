/** Fixed owner-CLI maintenance, consumed by cron; no HTTP enqueue endpoint. */
import type { D1Database } from '@cloudflare/workers-types';
import { DRAFT_NAMESPACE, hash, ensureOwnedStatus } from './douyinloop-provider-drafts';
import type { DraftManifest, DraftRow } from './douyinloop-provider-drafts';
import { readProviderManifest, providerRows } from './douyinloop-provider-drafts-db';
import { diagnoseExistingProvider, providerDependencies } from './douyinloop-provider-drafts-service';

export const AGENT_MAINTENANCE_KEY = 'maintenance:douyinloop-agent-products:v1';
const AGENTS = ['day', 'month', 'quarter', 'halfyear', 'year', 'permanent'].map(p => 'dl26_agent_' + p);
interface Job {
  version: 1; state: 'queued'; action: 'diagnose' | 'ensure_inactive'; request_id: string;
  namespace: string; source_sha256: string; rows_sha256: string;
  requested_at: number; expires_at: number; requested_by: 'cloudflare-owner-cli';
}
interface Dependencies {
  manifest(): Promise<DraftManifest | null>;
  rows(): Promise<DraftRow[]>;
  diagnose(manifest: DraftManifest, offerId: string): Promise<Record<string, unknown>>;
  inactive(manifest: DraftManifest, offerId: string): Promise<void>;
}
function parse(raw: string, now: number): Job {
  const value = JSON.parse(raw) as Job;
  const fields = ['version','state','action','request_id','namespace','source_sha256','rows_sha256',
    'requested_at','expires_at','requested_by'];
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== fields.length ||
      fields.some(key => !Object.hasOwn(value, key)) || value.version !== 1 || value.state !== 'queued' ||
      !['diagnose', 'ensure_inactive'].includes(value.action) || value.namespace !== DRAFT_NAMESPACE ||
      value.requested_by !== 'cloudflare-owner-cli' || !/^[a-f0-9]{32}$/.test(value.request_id) ||
      !/^[a-f0-9]{64}$/.test(value.source_sha256) || !/^[a-f0-9]{64}$/.test(value.rows_sha256) ||
      !Number.isSafeInteger(value.requested_at) || !Number.isSafeInteger(value.expires_at) ||
      value.requested_at > now + 60 || value.expires_at <= now || value.expires_at > value.requested_at + 7200)
    throw new Error('invalid_operator_job');
  return value;
}
export async function agentRowsFingerprint(rows: DraftRow[]): Promise<string> {
  return hash(rows.filter(row => AGENTS.includes(row.offer_id)).map(row => ({
    offer_id: row.offer_id, provider_id: row.provider_id, create_nonce: row.create_nonce,
  })).sort((a, b) => a.offer_id < b.offer_id ? -1 : a.offer_id > b.offer_id ? 1 : 0));
}
function confirmed(report: Record<string, unknown>, status?: 'inactive'): boolean {
  const inventory = report.inventory as Record<string, unknown> | undefined;
  const product = inventory?.product as Record<string, unknown> | undefined;
  return report.provider_writes === 0 && inventory?.graphql_error_count === 0 &&
    inventory.existing_id_occurrences === 1 && inventory.onetime_count_matches_length === true &&
    inventory.subscription_count_matches_length === true && !!product && product.found === true &&
    ['id_matches','store_matches','name_matches','metadata_required_keys_match','metadata_nonce_matches','price_matches']
      .every(key => product[key] === true) && (!status || product.status === status);
}
/** The sole authority to enqueue is authenticated Cloudflare account D1 write access. */
export async function runAgentMaintenance(db: D1Database, deps: Dependencies = {
  manifest: () => readProviderManifest(db, DRAFT_NAMESPACE), rows: () => providerRows(db, DRAFT_NAMESPACE),
  diagnose: diagnoseExistingProvider,
  inactive: (manifest, id) => ensureOwnedStatus(manifest, id, 'inactive', providerDependencies()),
}, now = Math.floor(Date.now() / 1000)): Promise<void> {
  const record = await db.prepare('SELECT value FROM settings WHERE key=?').bind(AGENT_MAINTENANCE_KEY).first<{ value: string }>();
  if (!record || record.value.length > 4096) return;
  let job: Job;
  try { job = parse(record.value, now); } catch { return; }
  const running = JSON.stringify({ ...job, state: 'running' });
  const claim = await db.prepare('UPDATE settings SET value=?,updated_at=datetime(\'now\') WHERE key=? AND value=? RETURNING key')
    .bind(running, AGENT_MAINTENANCE_KEY, record.value).first();
  if (!claim) return;
  const reports: Array<Record<string, unknown>> = [];
  let state = 'complete', error = '';
  try {
    const manifest = await deps.manifest(), rows = await deps.rows();
    if (!manifest || manifest.namespace !== DRAFT_NAMESPACE || manifest.source_sha256 !== job.source_sha256 ||
        await agentRowsFingerprint(rows) !== job.rows_sha256) throw new Error('operator_scope_changed');
    const agents = rows.filter(row => AGENTS.includes(row.offer_id));
    if (agents.length !== 6 || new Set(agents.map(row => row.offer_id)).size !== 6 || agents.some(row =>
      row.namespace !== DRAFT_NAMESPACE || manifest.offers.find(o => o.id === row.offer_id)?.kind !== 'agent_quota'))
      throw new Error('operator_scope_changed');
    const recheck = async () => {
      if (await agentRowsFingerprint(await deps.rows()) !== job.rows_sha256)
        throw new Error('operator_scope_changed');
    };
    for (const row of agents.filter(row => row.provider_id)) {
      if (!/^PROD_[A-Za-z0-9]+$/.test(row.provider_id!) || !/^[a-f0-9]{32}$/.test(row.create_nonce ?? ''))
        throw new Error('operator_scope_changed');
      const before = await deps.diagnose(manifest, row.offer_id);
      reports.push({ offer_id: row.offer_id, before });
      await recheck();
      if (job.action === 'ensure_inactive') {
        if (!confirmed(before)) throw new Error('provider_identity_unconfirmed');
        await deps.inactive(manifest, row.offer_id);
        const after = await deps.diagnose(manifest, row.offer_id);
        reports[reports.length - 1].after = after;
        await recheck();
        if (!confirmed(after, 'inactive')) throw new Error('provider_inactive_unconfirmed');
      }
    }
  } catch (failure) {
    state = 'uncertain';
    const allowed = ['operator_scope_changed','provider_identity_unconfirmed','provider_inactive_unconfirmed'];
    error = failure instanceof Error && allowed.includes(failure.message) ? failure.message : 'operator_action_unconfirmed';
  }
  await db.prepare('UPDATE settings SET value=?,updated_at=datetime(\'now\') WHERE key=? AND value=?')
    .bind(JSON.stringify({ ...job, state, safe_error: error, completed_at: now, reports,
      provider_create_calls: 0, payments: 0, emails: 0 }), AGENT_MAINTENANCE_KEY, running).run();
}
