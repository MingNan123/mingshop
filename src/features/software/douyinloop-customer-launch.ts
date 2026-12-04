/** Fixed Cloudflare-owner launch queue. No HTTP enqueue, arbitrary SKU or key export. */
import type { D1Database } from '@cloudflare/workers-types';
import { env } from 'cloudflare:workers';
import { createWaffoClient } from '../payments/waffo';
import { WAFFO_STORE_ID } from './catalog';
import { DOUYINLOOP_WEBHOOK } from './douyinloop';
import { canonical, correlation, customerManifest, dedicatedWebhookId, DRAFT_NAMESPACE, ensureOwnedStatus, hash, hmac,
  prepareProviderDraft, providerExport, requireRetiredAgentsInactive, verifyDraftProduct } from './douyinloop-provider-drafts';
import type { DraftManifest, DraftRow, ProviderDraftDependencies } from './douyinloop-provider-drafts';
import { providerRows, readProviderManifest } from './douyinloop-provider-drafts-db';
import { providerDependencies } from './douyinloop-provider-drafts-service';
import { douyinLoopRequest, douyinLoopWebhookState, reconcileDouyinLoopWebhook, registerDouyinLoopWebhook } from './douyinloop-service';
import { buildPrivateArtifact, closeAcceptancePermit, CUSTOMER_LAUNCH_KEY, customerRowsFingerprint,
  openAcceptancePermit, renewAcceptancePermit, savePrivateArtifact } from './douyinloop-acceptance';
export { CUSTOMER_LAUNCH_KEY, customerRowsFingerprint } from './douyinloop-acceptance';
export const CUSTOMER_LAUNCH_EVIDENCE_DOMAIN = 'DOUYINLOOP_CUSTOMER_LAUNCH_EVIDENCE/v1\n';
export const CUSTOMER_ACTIONS = ['prepare_and_export', 'prepare_one', 'export_inactive', 'activate_day', 'ensure_day_inactive',
  'activate_all', 'activate_one', 'open_acceptance', 'renew_acceptance', 'close_acceptance'] as const;
export const CUSTOMER_SAFE_ERRORS = ['customer_launch_scope_changed','webhook_wire_unconfirmed','webhook_creation_unconfirmed',
  'acceptance_not_ready','acceptance_already_issued','invalid_acceptance','customer_only','retired_agent_pending',
  'provider_mismatch','provider_unconfirmed','draft_uncertain','export_not_ready','customer_launch_unconfirmed'] as const;
type Action = typeof CUSTOMER_ACTIONS[number];
export interface CustomerLaunchJob {
  version: 1; state: 'queued'; action: Action; request_id: string; namespace: string;
  source_sha256: string; manifest_sha256: string; rows_sha256: string;
  requested_at: number; expires_at: number; requested_by: 'cloudflare-owner-cli';
  acceptance_email_sha256: string | null;
}
export interface CustomerLaunchDependencies {
  manifest(): Promise<DraftManifest | null>; rows(): Promise<DraftRow[]>;
  provider: ProviderDraftDependencies; storeId: string; secret: string;
  hookState(): Promise<{ state: string; provider_id: string | null } | null>;
  hookInventory(): Promise<unknown>; registerHook(): Promise<void>; reconcileHook(): Promise<void>;
  holdHook(): Promise<void>;
  backendCatalog(): Promise<Record<string, unknown>>;
  now(): number;
}
const PERIODS = ['day', 'month', 'quarter', 'halfyear', 'year', 'permanent'];
const CUSTOMER_IDS = PERIODS.map(period => 'dl26_customer_' + period);
function fail(code: string): never { throw new Error(code); }
function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function parseJob(raw: string, at: number): CustomerLaunchJob {
  const job = object(JSON.parse(raw));
  const keys = ['version','state','action','request_id','namespace','source_sha256','manifest_sha256','rows_sha256',
    'requested_at','expires_at','requested_by','acceptance_email_sha256'];
  if (!job || Object.keys(job).length !== keys.length || keys.some(key => !Object.hasOwn(job, key)) ||
      job.version !== 1 || job.state !== 'queued' || !CUSTOMER_ACTIONS.includes(job.action as Action) ||
      job.namespace !== DRAFT_NAMESPACE || job.requested_by !== 'cloudflare-owner-cli' ||
      typeof job.request_id !== 'string' || !/^[a-f0-9]{32}$/.test(job.request_id) ||
      ['source_sha256','manifest_sha256','rows_sha256'].some(key => typeof job[key] !== 'string' || !/^[a-f0-9]{64}$/.test(job[key] as string)) ||
      !Number.isSafeInteger(job.requested_at) || !Number.isSafeInteger(job.expires_at) ||
      Number(job.requested_at) > at + 60 || Number(job.expires_at) <= at || Number(job.expires_at) > Number(job.requested_at) + 7200 ||
      (['open_acceptance', 'renew_acceptance'].includes(String(job.action)) ?
        !/^[a-f0-9]{64}$/.test(String(job.acceptance_email_sha256)) : job.acceptance_email_sha256 !== null))
    fail('invalid_customer_launch_job');
  return job as unknown as CustomerLaunchJob;
}
export function inspectDedicatedWebhook(value: unknown, storeId: string) {
  const response = object(value), data = object(response?.data), store = object(data?.store);
  const errors = Array.isArray(response?.errors) ? response.errors.length : 0;
  if (errors || !store || store.id !== storeId || !Array.isArray(store.storeWebhooks) || store.storeWebhooks.length > 1000 ||
      store.storeWebhooks.some(item => !object(item) || typeof object(item)!.url !== 'string'))
    return { kind: 'unconfirmed' as const, graphql_error_count: errors, url_matches: null, events_wire_types: [] as string[] };
  const matching = store.storeWebhooks.map(item => object(item)!).filter(item => item.url === DOUYINLOOP_WEBHOOK);
  const wireTypes = matching.map(item => Array.isArray(item.events) ? 'array' : item.events === null ? 'null' : typeof item.events);
  if (!matching.length) return { kind: 'absent' as const, graphql_error_count: 0, url_matches: 0, events_wire_types: wireTypes };
  if (matching.length !== 1) return { kind: 'unconfirmed' as const, graphql_error_count: 0, url_matches: matching.length, events_wire_types: wireTypes };
  try {
    dedicatedWebhookId(data, storeId, DOUYINLOOP_WEBHOOK);
    return { kind: 'exact' as const, graphql_error_count: 0, url_matches: 1, events_wire_types: wireTypes };
  } catch { return { kind: 'unconfirmed' as const, graphql_error_count: 0, url_matches: 1, events_wire_types: wireTypes }; }
}
function defaultDependencies(db: D1Database): CustomerLaunchDependencies {
  return { manifest: () => readProviderManifest(db, DRAFT_NAMESPACE), rows: () => providerRows(db, DRAFT_NAMESPACE),
    provider: providerDependencies(), storeId: WAFFO_STORE_ID,
    secret: env.DOUYINLOOP_BRIDGE_SECRET ?? env.DOUYIN_BRIDGE_SECRET ?? '',
    hookState: douyinLoopWebhookState,
    hookInventory: () => createWaffoClient().graphql.query({ query: `query ($storeId: String!) {
      store(id: $storeId) { id storeWebhooks { id url channel events testMode } }
    }`, variables: { storeId: WAFFO_STORE_ID } }),
    registerHook: registerDouyinLoopWebhook, reconcileHook: reconcileDouyinLoopWebhook,
    holdHook: async () => { await db.prepare("UPDATE douyinloop_integrations SET state='uncertain',updated_at=? WHERE name='webhook' AND state!='new'")
      .bind(Math.floor(Date.now() / 1000)).run(); },
    backendCatalog: () => douyinLoopRequest('catalog'), now: () => Math.floor(Date.now() / 1000) };
}
function rowScope(rows: DraftRow[]) {
  return rows.map(row => ({ offer_id: row.offer_id, state: row.state, provider_id: row.provider_id, create_nonce: row.create_nonce }))
    .sort((a, b) => a.offer_id < b.offer_id ? -1 : a.offer_id > b.offer_id ? 1 : 0);
}
/** Expiry limits claim time; an already claimed recorded task may finish safely. */
export async function runCustomerLaunch(db: D1Database, supplied?: CustomerLaunchDependencies,
    at = Math.floor(Date.now() / 1000)): Promise<void> {
  const stored = await db.prepare('SELECT value FROM settings WHERE key=?').bind(CUSTOMER_LAUNCH_KEY).first<{ value: string }>();
  if (!stored || stored.value.length > 4096) return;
  let job: CustomerLaunchJob;
  try { job = parseJob(stored.value, at); } catch { return; }
  const running = JSON.stringify({ ...job, state: 'running' });
  if (!await db.prepare('UPDATE settings SET value=?,updated_at=datetime(\'now\') WHERE key=? AND value=? RETURNING key')
    .bind(running, CUSTOMER_LAUNCH_KEY, stored.value).first()) return;
  let stage = 'scope', state = 'complete', safeError = '', completed = 0, attempts = 0, creates = 0;
  let artifact: { key: string; digest: string } | null = null;
  const reports: Record<string, unknown>[] = [];
  try {
    const deps = supplied ?? defaultDependencies(db), manifest = await deps.manifest();
    let expectedRows = structuredClone(await deps.rows());
    if (!manifest || manifest.namespace !== DRAFT_NAMESPACE || manifest.version !== 1 || manifest.offers.length !== 12 ||
        manifest.source_sha256 !== job.source_sha256 || await hash(manifest) !== job.manifest_sha256 ||
        expectedRows.length !== 12 || new Set(expectedRows.map(row => row.offer_id)).size !== 12 ||
        expectedRows.some(row => row.namespace !== DRAFT_NAMESPACE || !manifest.offers.some(offer => offer.id === row.offer_id)) ||
        await customerRowsFingerprint(expectedRows) !== job.rows_sha256 ||
        customerManifest(manifest).offers.length !== 6 || CUSTOMER_IDS.some(id => !manifest.offers.some(offer => offer.id === id && offer.kind === 'customer_license')))
      fail('customer_launch_scope_changed');
    const call = async <T>(fn: () => Promise<T>): Promise<T> => { attempts++;return fn(); };
    const provider: ProviderDraftDependencies = { ...deps.provider,
      inventory: () => call(() => deps.provider.inventory()), create: input => { creates++;return call(() => deps.provider.create(input)); },
      status: (id, status) => call(() => deps.provider.status(id, status)) };
    const recheck = async () => {
      const current = await deps.manifest();
      if (!current || await hash(current) !== job.manifest_sha256 ||
          await customerRowsFingerprint(await deps.rows()) !== await customerRowsFingerprint(expectedRows)) fail('customer_launch_scope_changed');
    };
    const acceptOwnUpdate = async (offerId: string) => {
      const current = await deps.rows(), before = rowScope(expectedRows), after = rowScope(current);
      if (before.length !== after.length || await hash(before.filter(row => row.offer_id !== offerId)) !==
          await hash(after.filter(row => row.offer_id !== offerId))) fail('customer_launch_scope_changed');
      const next = current.find(row => row.offer_id === offerId), previous = expectedRows.find(row => row.offer_id === offerId);
      if (!next || !previous || next.namespace !== DRAFT_NAMESPACE || !next.provider_id || !/^[a-f0-9]{32}$/.test(next.create_nonce ?? '') ||
          !['inactive_verified','active_verified'].includes(next.state) ||
          (previous.provider_id && previous.provider_id !== next.provider_id) ||
          (previous.create_nonce && previous.create_nonce !== next.create_nonce)) fail('customer_launch_scope_changed');
      expectedRows = structuredClone(current);
    };
    const readyHook = async (mayCreate: boolean) => {
      stage = 'webhook_inspect';
      const summary = inspectDedicatedWebhook(await call(deps.hookInventory), deps.storeId);reports.push({ stage, ...summary });
      const local = await deps.hookState();
      if (summary.kind === 'unconfirmed') { await deps.holdHook();fail('webhook_wire_unconfirmed'); }
      if (summary.kind === 'absent') {
        if (!mayCreate || local?.state !== 'new') fail('webhook_creation_unconfirmed');
        stage = 'webhook_create';await recheck();await call(deps.registerHook);
      }
      stage = 'webhook_readback';
      try { await call(deps.reconcileHook); }
      catch {
        await deps.holdHook();
        try { reports.push({ stage, ...inspectDedicatedWebhook(await call(deps.hookInventory), deps.storeId) }); }
        catch { reports.push({ stage, transport_unconfirmed: true }); }
        fail('webhook_creation_unconfirmed');
      }
      if ((await deps.hookState())?.state !== 'ready') fail('webhook_creation_unconfirmed');
      reports.push({ stage, fresh_verified: true });
    };
    const mappingArtifact = async () => {
      stage = 'export_inactive';await recheck();
      const proof = await providerExport(manifest, expectedRows, provider, deps.secret, deps.now());
      const built = await buildPrivateArtifact(job, 'provider_mapping_v2', proof,
        proof.provider_evidence.fetched_at, proof.provider_evidence.expires_at);
      await savePrivateArtifact(db, built);artifact = built;
    };
    const launchEvidence = async (expected: 'day' | 'all') => {
      stage = 'launch_evidence';await recheck();
      const inventory = await provider.inventory();requireRetiredAgentsInactive(manifest, expectedRows, inventory, deps.storeId);
      const offers = customerManifest(manifest).offers, products = [];
      for (const offer of offers) {
        const row = expectedRows.find(item => item.offer_id === offer.id)!;
        const status = expected === 'all' || offer.id === 'dl26_customer_day' ? 'active' : 'inactive';
        const matches = inventory.filter(item => item.id === row.provider_id);
        const correlated = inventory.filter(item => Object.entries(correlation(manifest, offer)).every(([key, value]) => item.metadata[key] === value));
        let before: unknown;
        try { before = JSON.parse(row.before_ids_json ?? 'null'); } catch { fail('customer_launch_scope_changed'); }
        if (!row.provider_id || !Array.isArray(before) || before.includes(row.provider_id) || matches.length !== 1 || correlated.length !== 1 ||
            row.state !== (status === 'active' ? 'active_verified' : 'inactive_verified')) fail('customer_launch_scope_changed');
        verifyDraftProduct(matches[0], manifest, offer, deps.storeId, status, row.create_nonce);
        products.push({ offer_id: offer.id, provider_product_id: row.provider_id, status, billing_type: 'one_time', period: null,
          currency: offer.currency, amount: offer.amount,
          metadata: { app_id: 'douyinloop', draft_namespace: manifest.namespace, offer_id: offer.id,
            plan_id: offer.plan_id, kind: offer.kind, source_sha256: manifest.source_sha256, create_nonce: row.create_nonce! } });
      }
      const mapped = offers.map(offer => ({ ...offer, provider_product_id: expectedRows.find(row => row.offer_id === offer.id)!.provider_id!, enabled: false }));
      const fetched = deps.now(), payload = { version: 1, app_id: 'douyinloop', namespace: manifest.namespace, selection: 'customer_only',
        source_sha256: manifest.source_sha256,
        mapping_sha256: await hash({ version: 2, selection: 'customer_only', source_sha256: manifest.source_sha256, offers: mapped }),
        store_id: deps.storeId, fetched_at: fetched, expires_at: fetched + 900, export_id: crypto.randomUUID().replaceAll('-', ''), products };
      const proof = { ...payload, launch_hmac: await hmac(deps.secret, CUSTOMER_LAUNCH_EVIDENCE_DOMAIN + canonical(payload)) };
      const built = await buildPrivateArtifact(job, 'launch_evidence_v1', proof, fetched, fetched + 900);
      await savePrivateArtifact(db, built);artifact = built;
    };
    if (job.action === 'prepare_one') {
      // A new owner job is required for each effect. Never skip an unresolved
      // customer or repeat already verified items just to reach the next one.
      const customers = CUSTOMER_IDS.map(id => expectedRows.find(row => row.offer_id === id)!);
      if (customers.some(row => !['imported', 'inactive_verified'].includes(row.state))) fail('draft_uncertain');
      const next = customers.find(row => row.state === 'imported');
      if (next) {
        stage = 'prepare_customer';await recheck();
        await prepareProviderDraft(manifest, next.offer_id, provider);await acceptOwnUpdate(next.offer_id);completed++;
      } else {
        await readyHook(true);await mappingArtifact();
      }
    } else if (job.action === 'activate_one') {
      const customers = CUSTOMER_IDS.map(id => expectedRows.find(row => row.offer_id === id)!);
      if (customers.some(row => !['inactive_verified', 'active_verified'].includes(row.state))) fail('draft_uncertain');
      // Closing the single acceptance capability precedes every activation.
      await closeAcceptancePermit(db, deps.now());await readyHook(false);
      const next = customers.find(row => row.state === 'inactive_verified');
      if (next) {
        stage = 'activate_one';await recheck();
        await ensureOwnedStatus(manifest, next.offer_id, 'active', provider);await acceptOwnUpdate(next.offer_id);completed++;
      } else {
        await launchEvidence('all');
      }
    } else if (job.action === 'prepare_and_export') {
      for (const id of CUSTOMER_IDS) {
        stage = 'prepare_customer';await recheck();await prepareProviderDraft(manifest, id, provider);await acceptOwnUpdate(id);completed++;
      }
      await readyHook(true);await mappingArtifact();
    } else if (job.action === 'export_inactive') {
      await readyHook(false);await mappingArtifact();
    } else if (job.action === 'activate_day' || job.action === 'ensure_day_inactive' || job.action === 'activate_all') {
      await readyHook(false);
      if (job.action === 'activate_all') await closeAcceptancePermit(db, deps.now());
      for (const id of job.action === 'activate_all' ? CUSTOMER_IDS : ['dl26_customer_day']) {
        stage = job.action;await recheck();
        await ensureOwnedStatus(manifest, id, job.action === 'ensure_day_inactive' ? 'inactive' : 'active', provider);
        await acceptOwnUpdate(id);completed++;
      }
      if (job.action !== 'ensure_day_inactive') await launchEvidence(job.action === 'activate_all' ? 'all' : 'day');
    } else if (job.action === 'open_acceptance' || job.action === 'renew_acceptance') {
      stage = 'acceptance_readiness';await recheck();await readyHook(false);
      const catalog = await call(deps.backendCatalog);
      if (catalog.sales_mode !== 'acceptance' || catalog.ready !== true) fail('acceptance_not_ready');
      const inventory = await provider.inventory();requireRetiredAgentsInactive(manifest, expectedRows, inventory, deps.storeId);
      for (const offer of customerManifest(manifest).offers) {
        const row = expectedRows.find(item => item.offer_id === offer.id)!, matches = inventory.filter(item => item.id === row.provider_id);
        const correlated = inventory.filter(item => Object.entries(correlation(manifest, offer)).every(([key, value]) => item.metadata[key] === value));
        const status = offer.id === 'dl26_customer_day' ? 'active' : 'inactive';
        if (matches.length !== 1 || correlated.length !== 1 || row.state !== (status === 'active' ? 'active_verified' : 'inactive_verified')) fail('acceptance_not_ready');
        verifyDraftProduct(matches[0], manifest, offer, deps.storeId, status, row.create_nonce);
      }
      stage = job.action;await recheck();
      const issue = job.action === 'renew_acceptance' ? renewAcceptancePermit : openAcceptancePermit;
      artifact = await issue(db, { ...job, acceptance_email_sha256: job.acceptance_email_sha256! }, running, deps.now());
    } else {
      stage = 'close_acceptance';await recheck();await closeAcceptancePermit(db, deps.now());
    }
  } catch (error) {
    state = 'uncertain';
    safeError = error instanceof Error && CUSTOMER_SAFE_ERRORS.includes(error.message as typeof CUSTOMER_SAFE_ERRORS[number]) ? error.message : 'customer_launch_unconfirmed';
  }
  await db.prepare('UPDATE settings SET value=?,updated_at=datetime(\'now\') WHERE key=? AND value=?')
    .bind(JSON.stringify({ ...job, state, safe_error: safeError, stage, completed_at: Math.floor(Date.now() / 1000),
      completed_customers: completed, provider_request_attempts: attempts, artifact_key: artifact?.key ?? null,
      artifact_sha256: artifact?.digest ?? null, reports, provider_create_calls: creates,
      payments: 0, emails: 0 }), CUSTOMER_LAUNCH_KEY, running).run();
}
