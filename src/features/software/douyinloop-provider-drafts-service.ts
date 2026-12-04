import { env } from 'cloudflare:workers';
import { createWaffoClient } from '../payments/waffo';
import { ProductVersionStatus, type CreateOnetimeProductParams } from '@waffo/pancake-ts';
import { adminCredential } from '../auth/admin';
import { verifySession } from '../auth/session';
import { limitedText } from './signing';
import { WAFFO_STORE_ID } from './catalog';
import { DRAFT_NAMESPACE, ProviderDraftError, hash, prepareProviderDraft, reconcileProviderDraft,
  ensureOwnedStatus, providerExport, mintDraftCSRF, validDraftCSRF } from './douyinloop-provider-drafts';
import type { ProviderDraftDependencies, ProviderProduct } from './douyinloop-provider-drafts';
import { importProviderManifest, readProviderManifest, providerRows, draftStore } from './douyinloop-provider-drafts-db';
import { diagnosticFailure, diagnosticInventory, diagnosticProduct } from './douyinloop-provider-diagnostics';
import type { DraftManifest } from './douyinloop-provider-drafts';
import { decodeProductMetadata } from './douyinloop-provider-metadata';

export async function normalDraftAdmin(request: Request): Promise<{ key: string; sessionHash: string }> {
  const cookie = request.headers.get('Cookie')?.split(';').map(part => part.trim()).find(part => part.startsWith('admin_session='))?.slice(14) ?? '';
  const credential = await adminCredential(env.DB);
  const key = env.AUTH_SECRET || credential.tagSource;
  if (!cookie || !credential.enabled || !await verifySession(cookie, key, credential.tagSource, Date.now() / 1000))
    throw new ProviderDraftError('admin_csrf');
  return { key, sessionHash: await hash(cookie) };
}
export async function draftCSRF(request: Request): Promise<string> {
  const { key, sessionHash } = await normalDraftAdmin(request), expiry = Math.floor(Date.now() / 1000) + 900;
  return mintDraftCSRF(key, sessionHash, expiry);
}
export async function draftAdminForm(request: Request): Promise<FormData> {
  const auth = await normalDraftAdmin(request);
  if (request.headers.get('Origin') !== new URL(request.url).origin) throw new ProviderDraftError('admin_csrf');
  const type = request.headers.get('Content-Type') ?? '';
  if (!type.startsWith('application/x-www-form-urlencoded') && !type.startsWith('multipart/form-data;'))
    throw new ProviderDraftError('admin_csrf');
  const raw = await limitedText(request, 128000);
  const form = await new Response(raw, { headers: { 'Content-Type': type } }).formData();
  const csrf = form.get('csrf');
  if (!await validDraftCSRF(auth.key, auth.sessionHash, csrf, Math.floor(Date.now() / 1000))) throw new ProviderDraftError('admin_csrf');
  return form;
}
export async function providerDraftAdminState(request: Request) {
  const csrf = await draftCSRF(request), manifest = await readProviderManifest(env.DB, DRAFT_NAMESPACE);
  return { csrf, manifest, rows: manifest ? await providerRows(env.DB, manifest.namespace) : [] };
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ProviderDraftError('provider_unconfirmed');
  return value as Record<string, unknown>;
}
async function inventoryWire() {
  const client = createWaffoClient();
  return client.graphql.query<Record<string, unknown>>({
    query: `query ($storeId: String!) {
      onetimeProductsCount(storeId: $storeId)
      subscriptionProductsCount(storeId: $storeId)
      onetimeProducts(storeId: $storeId, limit: 1000, offset: 0) { id name status metadata createdAt store { id } prices { currency priceInfo { amount } } }
      subscriptionProducts(storeId: $storeId, limit: 1000, offset: 0) { id name status metadata createdAt billingPeriod store { id } prices { currency priceInfo { amount } } }
    }`, variables: { storeId: WAFFO_STORE_ID } });
}
export async function productInventory(): Promise<ProviderProduct[]> {
  const result = await inventoryWire();
  if (result.errors?.length || !result.data) throw new ProviderDraftError('provider_unconfirmed');
  const output: ProviderProduct[] = [];
  for (const [key, count, type] of [['onetimeProducts', 'onetimeProductsCount', 'one_time'],
      ['subscriptionProducts', 'subscriptionProductsCount', 'subscription']] as const) {
    const rows = result.data[key], total = result.data[count];
    if (!Array.isArray(rows) || !Number.isSafeInteger(total) || Number(total) > 1000 || rows.length !== total)
      throw new ProviderDraftError('provider_unconfirmed');
    for (const value of rows) {
      const row = object(value), prices: Record<string, unknown> = {};
      if (typeof row.id !== 'string' || !/^PROD_[A-Za-z0-9]+$/.test(row.id) || !Array.isArray(row.prices))
        throw new ProviderDraftError('provider_unconfirmed');
      for (const raw of row.prices) {
        const price = object(raw);
        if (typeof price.currency !== 'string' || Object.hasOwn(prices, price.currency)) throw new ProviderDraftError('provider_unconfirmed');
        prices[price.currency] = object(price.priceInfo);
      }
      output.push({ id: row.id, name: String(row.name), storeId: String(object(row.store).id), status: String(row.status), type,
        period: type === 'one_time' ? null : String(row.billingPeriod), prices,
        metadata: decodeProductMetadata(row.metadata),
        createdAt: typeof row.createdAt === 'string' ? row.createdAt : '' });
    }
  }
  if (new Set(output.map(row => row.id)).size !== output.length) throw new ProviderDraftError('provider_unconfirmed');
  return output;
}
export async function diagnoseExistingProvider(manifest: DraftManifest, id: string) {
  const offer = manifest.offers.find(item => item.id === id), row = await draftStore(env.DB).row(manifest.namespace, id);
  if (!offer || !row?.provider_id || row.namespace !== manifest.namespace ||
      !/^PROD_[A-Za-z0-9]+$/.test(row.provider_id) || !/^[a-f0-9]{32}$/.test(row.create_nonce ?? ''))
    throw new ProviderDraftError('draft_uncertain');
  const report: Record<string, unknown> = { stage: 'existing_id_read_only', stored_state: row.state,
    stored_error: row.safe_error === 'create_or_deactivate_unconfirmed' ? row.safe_error : 'other',
    existing_id_valid_sdk_format: /^PROD_[0-9A-Za-z]{22}$/.test(row.provider_id),
    provider_writes: 0, database_writes: 0 };
  try { report.inventory = diagnosticInventory(await inventoryWire(), manifest, offer, row, WAFFO_STORE_ID); }
  catch (error) { report.inventory = diagnosticFailure(error); }
  try {
    const result = await createWaffoClient().graphql.query<Record<string, unknown>>({
      query: `query ($id: ID!) { onetimeProduct(id: $id) { id name status metadata createdAt store { id } prices { currency priceInfo { amount } } }`,
      variables: { id: row.provider_id } });
    report.single = { graphql_error_count: result.errors?.length ?? 0,
      product: diagnosticProduct(result.data?.onetimeProduct, manifest, offer, row, WAFFO_STORE_ID) };
  } catch (error) { report.single = diagnosticFailure(error); }
  return report;
}
export function providerDependencies(): ProviderDraftDependencies {
  const client = createWaffoClient();
  return { store: draftStore(env.DB), storeId: WAFFO_STORE_ID, inventory: productInventory,
    taxCategory: env.WAFFO_TAX_CATEGORY ?? '',
    create: async input => {
      const { product } = await client.onetimeProducts.create(input as CreateOnetimeProductParams);
      return { id: product.id, name: product.name, storeId: product.storeId, status: product.status,
        type: 'one_time', period: null, prices: product.prices, metadata: product.metadata, createdAt: product.createdAt };
    },
    status: async (id, status) => { await client.onetimeProducts.updateStatus({ id,
      status: status === 'active' ? ProductVersionStatus.Active : ProductVersionStatus.Inactive }); },
  };
}
export async function runProviderDraftAction(form: FormData): Promise<Response | null> {
  const action = String(form.get('action') ?? '');
  if (action === 'draft-check') { await productInventory();return null; }
  if (action === 'draft-import') {
    const text = form.get('drafts_json'), file = form.get('drafts_file');
    const fromFile = file instanceof File && file.size > 0;
    if ((fromFile && typeof text === 'string' && text.trim()) || (!fromFile && typeof text !== 'string'))
      throw new ProviderDraftError('invalid_draft');
    const raw = fromFile ? await file.text() : String(text);
    if (new TextEncoder().encode(raw).length > 64000) throw new ProviderDraftError('invalid_draft');
    let value: unknown;
    try { value = JSON.parse(raw); } catch { throw new ProviderDraftError('invalid_draft'); }
    await importProviderManifest(env.DB, value);return null;
  }
  const manifest = await readProviderManifest(env.DB, DRAFT_NAMESPACE);
  if (!manifest) throw new ProviderDraftError('invalid_draft');
  if (action === 'draft-diagnose') return Response.json({ success: true,
    diagnostic: await diagnoseExistingProvider(manifest, String(form.get('offer_id') ?? '')) },
    { headers: { 'Cache-Control': 'no-store' } });
  const deps = providerDependencies(), id = String(form.get('offer_id') ?? '');
  if (action === 'draft-prepare') await prepareProviderDraft(manifest, id, deps);
  else if (action === 'draft-reconcile') await reconcileProviderDraft(manifest, id, deps);
  else if (action === 'draft-inactive' || action === 'draft-active') {
    if (form.get('confirm') !== (action === 'draft-active' ? 'activate-owned-product' : 'deactivate-owned-product'))
      throw new ProviderDraftError('invalid_draft');
    await ensureOwnedStatus(manifest, id, action === 'draft-active' ? 'active' : 'inactive', deps);
  } else if (action === 'draft-export') {
    const secret = env.DOUYINLOOP_BRIDGE_SECRET ?? env.DOUYIN_BRIDGE_SECRET ?? '';
    const result = await providerExport(manifest, await providerRows(env.DB, manifest.namespace), deps, secret);
    return new Response(JSON.stringify(result, null, 2), { headers: { 'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': 'attachment; filename="douyinloop-provider-mapping.json"', 'Cache-Control': 'no-store' } });
  } else throw new ProviderDraftError('invalid_draft');
  return null;
}
