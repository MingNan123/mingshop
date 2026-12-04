/** Runtime owner imports and a persistent once boundary; no environment imports. */
import { minorAmount } from '../payments/waffoLedger';

export const DRAFT_NAMESPACE = 'dl26_pricing_v1';
export const EXPORT_DOMAIN = 'DOUYINLOOP_PROVIDER_DRAFT_EXPORT/v2\n';
export interface DraftOffer {
  id: string; name: string; kind: 'customer_license' | 'agent_quota'; source_app: 'douyinloop';
  plan_id: string; amount: number; currency: 'USD'; quantity: 1; billing_type: 'one_time';
  provider_product_id: string; enabled: false;
}
export interface DraftManifest { version: 1 | 2; selection?: 'customer_only'; app_id: 'douyinloop'; namespace: string; source_sha256: string; offers: DraftOffer[]; }
export type DraftState = 'imported' | 'creating' | 'created' | 'inactive_verified' | 'active_verified' | 'uncertain' | 'conflict';
export interface DraftRow {
  namespace: string; offer_id: string; state: DraftState; provider_id: string | null;
  before_ids_json: string | null; started_at: number | null; safe_error: string | null;
  create_nonce: string | null;
}
export interface ProviderProduct {
  id: string; name: string; storeId: string; status: string; type: 'one_time' | 'subscription'; period: string | null;
  prices: unknown; metadata: Record<string, unknown>; createdAt: string;
}
export interface DraftPersistence {
  row(namespace: string, id: string): Promise<DraftRow | null>;
  claim(namespace: string, id: string, beforeIds: string[], now: number, nonce: string): Promise<boolean>;
  created(namespace: string, id: string, providerId: string): Promise<void>;
  state(namespace: string, id: string, state: DraftState, error?: string): Promise<void>;
}
export interface ProviderDraftDependencies {
  store: DraftPersistence; storeId: string;
  inventory(): Promise<ProviderProduct[]>;
  create(input: { storeId: string; name: string; prices: Record<string, { amount: string; taxCategory: string }>;
    metadata: Record<string, string> }): Promise<ProviderProduct>;
  status(id: string, value: 'active' | 'inactive'): Promise<void>;
  taxCategory: string; now?: () => number;
}
export class ProviderDraftError extends Error {
  constructor(public readonly code = 'draft_unavailable') { super(code); this.name = 'ProviderDraftError'; }
}
export function draftMessage(error: unknown): string {
  const code = error instanceof ProviderDraftError ? error.code : '';
  return ({ invalid_draft: '草稿文件无效，请导入授权后台导出的完整停用商品。',
    draft_conflict: '该批次或商品已有不同记录，未覆盖原商品。',
    draft_uncertain: '准备结果尚未确认，请使用只读核对；不会重复创建商品。',
    provider_mismatch: '支付商品的店铺、类型、价格或关联信息不符，已停止。',
    provider_unconfirmed: '暂时无法确认支付商品，未开始新的创建。',
    export_not_ready: '请先确认全部 6 个客户商品已创建并停用，再导出映射。',
    admin_csrf: '管理员会话或表单已失效，请重新登录并刷新页面。',
    hook_not_ready: '专用支付通知尚未确认，暂未开放付款。',
    customer_only: '代理充值商品已退出，新建和启用只允许客户授权卡。',
    retired_agent_pending: '已退出的支付商品尚未确认停用，请先完成只读核对和停用归档。',
  } as Record<string, string>)[code] ?? '操作未完成，请稍后核对状态；未自动重复创建。';
}
function invalid(): never { throw new ProviderDraftError('invalid_draft'); }
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}
function text(value: unknown, max: number): string {
  if (typeof value !== 'string' || !value || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) invalid();
  for (const char of value) { const cp = char.codePointAt(0)!; if (cp >= 0xd800 && cp <= 0xdfff) invalid(); }
  return value;
}
function exactKeys(value: Record<string, unknown>, keys: string[]): void {
  if (Object.keys(value).some(key => !keys.includes(key)) || keys.some(key => !(key in value))) invalid();
}
export function canonical(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(key =>
    JSON.stringify(key) + ':' + canonical((value as Record<string, unknown>)[key])).join(',') + '}';
  invalid();
}
export async function hash(value: unknown): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical(value)));
  return [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('');
}
export async function hmac(key: string, value: string): Promise<string> {
  if (key.length < 32) throw new ProviderDraftError();
  const imported = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const bytes = await crypto.subtle.sign('HMAC', imported, new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('');
}
export function parseDraftManifest(value: unknown): DraftManifest {
  const input = record(value);
  const customerOnly = input.version === 2;
  exactKeys(input, ['version', 'app_id', 'namespace', 'source_sha256', 'offers', ...(customerOnly ? ['selection'] : [])]);
  if ((input.version !== 1 && !customerOnly) || (customerOnly && input.selection !== 'customer_only') || input.app_id !== 'douyinloop' || input.namespace !== DRAFT_NAMESPACE ||
      typeof input.source_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(input.source_sha256) ||
      !Array.isArray(input.offers) || input.offers.length !== (customerOnly ? 6 : 12)) invalid();
  const ids = new Set<string>(), pairs = new Set<string>();
  const offers = input.offers.map(raw => {
    const row = record(raw);
    exactKeys(row, ['id', 'name', 'kind', 'source_app', 'plan_id', 'amount', 'currency', 'quantity', 'billing_type', 'provider_product_id', 'enabled']);
    const id = text(row.id, 100), plan = text(row.plan_id, 40);
    if (!/^dl26_(customer|agent)_(day|month|quarter|halfyear|year|permanent)$/.test(id) ||
        !/^dl26_(day|month|quarter|halfyear|year|permanent)$/.test(plan) ||
        id.split('_').slice(2).join('_') !== plan.slice(5) || ids.has(id) ||
        row.source_app !== 'douyinloop' || row.currency !== 'USD' || row.quantity !== 1 ||
        row.billing_type !== 'one_time' || row.provider_product_id !== '' || row.enabled !== false ||
        !Number.isSafeInteger(row.amount) || Number(row.amount) < 1 || Number(row.amount) > 10**9 ||
        !['customer_license', 'agent_quota'].includes(String(row.kind)) ||
        (id.startsWith('dl26_customer_') ? row.kind !== 'customer_license' : row.kind !== 'agent_quota') ||
        (customerOnly && row.kind !== 'customer_license')) invalid();
    const pair = plan + ':' + row.kind;
    if (pairs.has(pair)) invalid(); ids.add(id);pairs.add(pair);
    return { ...row, id, plan_id: plan, name: text(row.name, 100) } as unknown as DraftOffer;
  }).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return { version: customerOnly ? 2 : 1, ...(customerOnly ? { selection: 'customer_only' as const } : {}),
    app_id: 'douyinloop', namespace: DRAFT_NAMESPACE, source_sha256: input.source_sha256, offers };
}
export function customerManifest(manifest: DraftManifest): DraftManifest {
  return { version: 2, selection: 'customer_only', app_id: manifest.app_id, namespace: manifest.namespace,
    source_sha256: manifest.source_sha256, offers: manifest.offers.filter(offer => offer.kind === 'customer_license') };
}
export function correlation(manifest: DraftManifest, offer: DraftOffer): Record<string, string> {
  return { app_id: 'douyinloop', draft_namespace: manifest.namespace, offer_id: offer.id,
    plan_id: offer.plan_id, kind: offer.kind, source_sha256: manifest.source_sha256 };
}
export async function mintDraftCSRF(key: string, sessionHash: string, expiry: number): Promise<string> {
  return `${expiry}.${await hmac(key, 'DOUYINLOOP_ADMIN_DRAFT_CSRF/v1\n' + sessionHash + '\n' + expiry)}`;
}
export async function validDraftCSRF(key: string, sessionHash: string, token: unknown, at: number): Promise<boolean> {
  if (typeof token !== 'string' || !/^\d{10}\.[a-f0-9]{64}$/.test(token)) return false;
  const expiry = Number(token.split('.')[0]);
  if (expiry < at || expiry > at + 900) return false;
  const expected = await mintDraftCSRF(key, sessionHash, expiry);
  let difference = expected.length ^ token.length;
  for (let index = 0; index < expected.length; index++) difference |= expected.charCodeAt(index) ^ token.charCodeAt(index);
  return difference === 0;
}
function correlated(item: ProviderProduct, metadata: Record<string, string>): boolean {
  return Object.entries(metadata).every(([key, value]) => item.metadata[key] === value);
}
export function verifyDraftProduct(item: ProviderProduct, manifest: DraftManifest, offer: DraftOffer,
    storeId: string, status: 'active' | 'inactive', nonce: string | null): void {
  if (!/^PROD_[A-Za-z0-9]+$/.test(item.id) || item.storeId !== storeId || item.type !== offer.billing_type ||
      item.name !== offer.name || item.period !== null || item.status !== status ||
      !nonce || !/^[a-f0-9]{32}$/.test(nonce) || item.metadata.create_nonce !== nonce ||
      !correlated(item, correlation(manifest, offer)))
    throw new ProviderDraftError('provider_mismatch');
  const prices = record(item.prices);
  if (Object.keys(prices).length !== 1 || !('USD' in prices)) throw new ProviderDraftError('provider_mismatch');
  const price = record(prices.USD);
  if (minorAmount(price.amount, 'USD') !== offer.amount) throw new ProviderDraftError('provider_mismatch');
}
function offerFor(manifest: DraftManifest, id: string): DraftOffer {
  const offer = manifest.offers.find(item => item.id === id);
  if (!offer) invalid();return offer;
}
function oldIds(row: DraftRow): string[] {
  const values: unknown = JSON.parse(row.before_ids_json ?? 'null');
  if (!Array.isArray(values) || values.some(v => typeof v !== 'string')) throw new ProviderDraftError('draft_uncertain');
  return values;
}
export function requireRetiredAgentsInactive(manifest: DraftManifest, rows: DraftRow[], inventory: ProviderProduct[], storeId: string) {
  for (const offer of manifest.offers.filter(item => item.kind === 'agent_quota')) {
    const row = rows.find(item => item.offer_id === offer.id);
    if (!row) throw new ProviderDraftError('retired_agent_pending');
    if (row.state === 'imported' && !row.provider_id && !row.create_nonce) continue;
    if (!row.provider_id || row.state !== 'inactive_verified' || oldIds(row).includes(row.provider_id))
      throw new ProviderDraftError('retired_agent_pending');
    const selected = inventory.filter(item => item.id === row.provider_id);
    if (selected.length !== 1) throw new ProviderDraftError('retired_agent_pending');
    verifyDraftProduct(selected[0], manifest, offer, storeId, 'inactive', row.create_nonce);
  }
}
export async function prepareProviderDraft(manifest: DraftManifest, id: string, deps: ProviderDraftDependencies): Promise<void> {
  const offer = offerFor(manifest, id);
  if (offer.kind !== 'customer_license') throw new ProviderDraftError('customer_only');
  const row = await deps.store.row(manifest.namespace, id);
  if (!row || row.namespace !== manifest.namespace) invalid();
  if (row.state === 'inactive_verified') return;
  if (row.state !== 'imported') throw new ProviderDraftError('draft_uncertain');
  const inventory = await deps.inventory();
  const retiredRows = await Promise.all(manifest.offers.filter(item => item.kind === 'agent_quota').map(item => deps.store.row(manifest.namespace, item.id)));
  requireRetiredAgentsInactive(manifest, retiredRows.filter((item): item is DraftRow => !!item), inventory, deps.storeId);
  if (inventory.some(item => correlated(item, correlation(manifest, offer)))) {
    await deps.store.state(manifest.namespace, id, 'conflict', 'preexisting_metadata');
    throw new ProviderDraftError('draft_conflict');
  }
  const before = inventory.map(item => item.id);
  const nonce = crypto.randomUUID().replaceAll('-', '');
  if (!await deps.store.claim(manifest.namespace, id, before, Math.floor((deps.now?.() ?? Date.now() / 1000)), nonce))
    throw new ProviderDraftError('draft_uncertain');
  try {
    const result = await deps.create({ storeId: deps.storeId, name: offer.name,
      prices: { USD: { amount: `${Math.floor(offer.amount / 100)}.${String(offer.amount % 100).padStart(2, '0')}`, taxCategory: deps.taxCategory } },
      metadata: { ...correlation(manifest, offer), create_nonce: nonce } });
    if (!/^PROD_[A-Za-z0-9]+$/.test(result.id) || before.includes(result.id)) throw new ProviderDraftError('provider_mismatch');
    if (result.status !== 'active' && result.status !== 'inactive') throw new ProviderDraftError('provider_mismatch');
    verifyDraftProduct(result, manifest, offer, deps.storeId, result.status, nonce);
    await deps.store.created(manifest.namespace, id, result.id);
    // The signed create response proves this new ID before the immediate hold;
    // do not add another network read while a newly created product is active.
    await deps.status(result.id, 'inactive');
    const readback = await deps.inventory(), matches = readback.filter(item => item.id === result.id);
    if (matches.length !== 1 || readback.filter(item => correlated(item, correlation(manifest, offer))).length !== 1)
      throw new ProviderDraftError('provider_unconfirmed');
    verifyDraftProduct(matches[0], manifest, offer, deps.storeId, 'inactive', nonce);
    await deps.store.state(manifest.namespace, id, 'inactive_verified');
  } catch {
    await deps.store.state(manifest.namespace, id, 'uncertain', 'create_or_deactivate_unconfirmed');
    throw new ProviderDraftError('draft_uncertain');
  }
}
export async function ensureOwnedStatus(manifest: DraftManifest, id: string, status: 'active' | 'inactive',
    deps: ProviderDraftDependencies): Promise<void> {
  const offer = offerFor(manifest, id);
  if (offer.kind !== 'customer_license' && status !== 'inactive') throw new ProviderDraftError('customer_only');
  const row = await deps.store.row(manifest.namespace, id);
  if (!row?.provider_id || row.namespace !== manifest.namespace || row.state === 'imported' || row.state === 'creating' || oldIds(row).includes(row.provider_id))
    throw new ProviderDraftError('draft_uncertain');
  const inventory = await deps.inventory(), selected = inventory.filter(item => item.id === row.provider_id);
  if (status === 'active') {
    const retired = await Promise.all(manifest.offers.filter(item => item.kind === 'agent_quota').map(item => deps.store.row(manifest.namespace, item.id)));
    requireRetiredAgentsInactive(manifest, retired.filter((item): item is DraftRow => !!item), inventory, deps.storeId);
  }
  if (selected.length !== 1) throw new ProviderDraftError('provider_unconfirmed');
  const item = selected[0];
  if (item.status !== 'active' && item.status !== 'inactive') throw new ProviderDraftError('provider_mismatch');
  verifyDraftProduct(item, manifest, offer, deps.storeId, item.status, row.create_nonce);
  if (inventory.filter(other => correlated(other, correlation(manifest, offer))).length !== 1)
    throw new ProviderDraftError('provider_mismatch');
  try {
    if (item.status !== status) await deps.status(item.id, status);
    const after = (await deps.inventory()).filter(product => product.id === row.provider_id);
    if (after.length !== 1) throw new ProviderDraftError('provider_unconfirmed');
    verifyDraftProduct(after[0], manifest, offer, deps.storeId, status, row.create_nonce);
    await deps.store.state(manifest.namespace, id, status === 'inactive' ? 'inactive_verified' : 'active_verified');
  } catch {
    await deps.store.state(manifest.namespace, id, 'uncertain', 'status_unconfirmed');
    throw new ProviderDraftError('draft_uncertain');
  }
}
/** Read-only reconciliation; never calls create, publish or payment APIs. */
export async function reconcileProviderDraft(manifest: DraftManifest, id: string, deps: ProviderDraftDependencies): Promise<void> {
  const offer = offerFor(manifest, id), row = await deps.store.row(manifest.namespace, id);
  if (!row || row.namespace !== manifest.namespace || !['creating', 'uncertain', 'created'].includes(row.state) || !row.started_at)
    throw new ProviderDraftError('draft_uncertain');
  const before = oldIds(row), matches = (await deps.inventory()).filter(item =>
    !before.includes(item.id) && correlated(item, correlation(manifest, offer)) &&
    !!row.create_nonce && item.metadata.create_nonce === row.create_nonce &&
    Number.isFinite(Date.parse(item.createdAt)) && Date.parse(item.createdAt) / 1000 >= row.started_at! - 60);
  if (matches.length !== 1 || (row.provider_id && row.provider_id !== matches[0].id)) throw new ProviderDraftError('draft_uncertain');
  const item = matches[0];
  if (item.status !== 'active' && item.status !== 'inactive') throw new ProviderDraftError('provider_mismatch');
  verifyDraftProduct(item, manifest, offer, deps.storeId, item.status, row.create_nonce);
  await deps.store.created(manifest.namespace, id, item.id);
  if (item.status === 'inactive') await deps.store.state(manifest.namespace, id, 'inactive_verified');
}
export async function providerExport(manifest: DraftManifest, rows: DraftRow[], deps: ProviderDraftDependencies,
    secret: string, at = Math.floor(Date.now() / 1000)) {
  const inventory = await deps.inventory(), used = new Set<string>();
  requireRetiredAgentsInactive(manifest, rows, inventory, deps.storeId);
  const selectedManifest = customerManifest(manifest);
  if (selectedManifest.offers.length !== 6) throw new ProviderDraftError('invalid_draft');
  const offers: DraftOffer[] = [], evidence = [];
  for (const offer of selectedManifest.offers) {
    const row = rows.find(r => r.offer_id === offer.id);
    if (!row?.provider_id || row.namespace !== manifest.namespace || row.state !== 'inactive_verified' || used.has(row.provider_id) || oldIds(row).includes(row.provider_id))
      throw new ProviderDraftError('export_not_ready');
    const items = inventory.filter(item => item.id === row.provider_id);
    if (items.length !== 1 || inventory.filter(item => correlated(item, correlation(manifest, offer))).length !== 1)
      throw new ProviderDraftError('provider_unconfirmed');
    verifyDraftProduct(items[0], manifest, offer, deps.storeId, 'inactive', row.create_nonce);
    used.add(row.provider_id);offers.push({ ...offer, provider_product_id: row.provider_id });
    evidence.push({ offer_id: offer.id, provider_product_id: row.provider_id, status: 'inactive', billing_type: 'one_time',
      period: null, currency: 'USD', amount: offer.amount,
      metadata: { ...correlation(manifest, offer), create_nonce: row.create_nonce! } });
  }
  const payload = { ...selectedManifest, offers, provider_evidence: { store_id: deps.storeId, fetched_at: at,
    expires_at: at + 900, export_id: crypto.randomUUID().replaceAll('-', ''), products: evidence } };
  return { ...payload, export_hmac: await hmac(secret, EXPORT_DOMAIN + canonical(payload)) };
}
export function dedicatedWebhookId(value: unknown, storeId: string, url: string): string {
  const store = record(record(value).store);
  if (store.id !== storeId || !Array.isArray(store.storeWebhooks)) throw new ProviderDraftError('provider_unconfirmed');
  const events = ['order.completed', 'subscription.payment_succeeded', 'refund.succeeded'];
  const matches = store.storeWebhooks.filter(raw => {
    const row = record(raw);
    return row.url === url && row.channel === 'http' && row.testMode === false &&
      Array.isArray(row.events) && row.events.length === events.length &&
      new Set(row.events).size === events.length && events.every(event => (row.events as unknown[]).includes(event));
  });
  if (matches.length !== 1 || typeof matches[0].id !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(matches[0].id))
    throw new ProviderDraftError('provider_unconfirmed');
  return matches[0].id;
}
