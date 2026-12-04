import { beforeEach, describe, expect, it, vi } from 'vitest';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import Page from '../../pages/admin/douyinloop.astro';
import { customerManifest, parseDraftManifest } from './douyinloop-provider-drafts';
import type { DraftManifest, DraftRow } from './douyinloop-provider-drafts';

const fixtures = vi.hoisted(() => ({ state: vi.fn(), catalog: vi.fn(), hook: vi.fn() }));
vi.mock('cloudflare:workers', () => ({ env: { DB: {} } }));
vi.mock('../payments', () => ({ paymentsInDemoMode: () => false }));
vi.mock('../orders/db', () => ({ countUnresolvedInventoryExceptions: async () => 0 }));
vi.mock('./douyinloop-service', () => ({ douyinLoopCatalog: fixtures.catalog, douyinLoopWebhookState: fixtures.hook }));
vi.mock('./douyinloop-provider-drafts-service', () => ({ providerDraftAdminState: fixtures.state }));
function legacyData(): DraftManifest {
  return parseDraftManifest({ version: 1, app_id: 'douyinloop', namespace: 'dl26_pricing_v1', source_sha256: 'a'.repeat(64),
    offers: ['day','month','quarter','halfyear','year','permanent'].flatMap(period => ['customer','agent'].map(kind => ({
      id: `dl26_${kind}_${period}`, name: `fixture ${kind} ${period}`, plan_id: `dl26_${period}`,
      kind: kind === 'customer' ? 'customer_license' : 'agent_quota', source_app: 'douyinloop', amount: 111,
      currency: 'USD', quantity: 1, billing_type: 'one_time', enabled: false, provider_product_id: '',
    }))) });
}
function data(): DraftManifest {
  return process.env.DOUYINLOOP_PROVIDER_QA_SOURCE
    ? parseDraftManifest(JSON.parse(readFileSync(process.env.DOUYINLOOP_PROVIDER_QA_SOURCE, 'utf8')))
    : legacyData();
}
let manifest: DraftManifest, rows: DraftRow[];
function resetRows(value: DraftManifest) {
  manifest = value;rows = manifest.offers.map(offer => ({ namespace: manifest.namespace,
    offer_id: offer.id, state: 'imported', provider_id: null, create_nonce: null, before_ids_json: null, started_at: null, safe_error: null }));
}
function known(row: DraftRow, index = 1) {
  Object.assign(row, { provider_id: 'PROD_Fixture' + index, before_ids_json: '[]',
    started_at: 1794456000, create_nonce: index.toString(16).padStart(32, '0') });
}
const retiredPanel = (html: string) => html.match(/<details\b[^>]*data-retired-agent-panel[\s\S]*?<\/details>/)?.[0] ?? '';
beforeEach(() => {
  vi.resetAllMocks();resetRows(data());
  fixtures.state.mockImplementation(async () => ({ csrf: 'fixture-csrf-not-a-real-session', manifest, rows }));
  fixtures.catalog.mockResolvedValue({ products: [], ready: false, invite_required: false });
  fixtures.hook.mockResolvedValue({ state: 'new', provider_id: null });
});
async function render(name: string) {
  const container = await AstroContainer.create();
  const html = await container.renderToString(Page, { request: new Request('https://mingshop123.com/admin/douyinloop'), locals: {} });
  if (process.env.DOUYINLOOP_PROVIDER_QA_OUTPUT) {
    const output = process.env.DOUYINLOOP_PROVIDER_QA_OUTPUT;
    mkdirSync(output, { recursive: true });writeFileSync(join(output, name + '.html'), html, 'utf8');
    const component = readFileSync(new URL('./DouyinLoopProviderDrafts.astro', import.meta.url), 'utf8');
    const source = component.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    if (!source) throw new Error('Actual provider listener missing');
    writeFileSync(join(output, 'provider-admin-listeners.js'), ts.transpileModule(source,
      { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText, 'utf8');
  }
  return html;
}
describe('normal administrator runtime provider draft page', () => {
  it('renders runtime values, explicit CSRF forms and no automatic provider creation', async () => {
    const html = await render('provider-admin-imported');
    expect(html).toContain('导入后台草稿 JSON');expect(html).toContain('name="csrf"');
    expect(html).toContain(customerManifest(manifest).offers[0].name);expect(html).toContain('尚未创建');
    expect(html.match(/data-offer-id=/g)).toHaveLength(6);
    expect(html).toContain('停用核验完成 0 / 6');expect(html).toContain('最多 6 项');
    expect(html).not.toContain('data-retired-agent-panel');
    for (const offer of manifest.offers.filter(offer => offer.kind === 'agent_quota')) expect(html).not.toContain(offer.name);
    expect(html).toContain('不会在页面加载时自动创建商品');
    expect(html).not.toContain('name="merchantId"');expect(html).not.toContain('privateKey');
  });
  it('disables batch preparation on uncertainty without discarding row state', async () => {
    const id = customerManifest(manifest).offers[0].id, row = rows.find(row => row.offer_id === id)!;
    row.state = 'uncertain';known(row);
    const html = await render('provider-admin-uncertain');
    expect(html).toMatch(/data-prepare-drafts[^>]*disabled/);
    expect(html).toContain('只读核对本项');expect(html).toContain('有结果待核或冲突');
    expect(html).toContain('只读诊断已有商品');
  });
  it('exports six inactive customer products and offers activation only for those six', async () => {
    const ids = new Set(customerManifest(manifest).offers.map(offer => offer.id));
    rows.filter(row => ids.has(row.offer_id)).forEach((row, index) => { row.state = 'inactive_verified';known(row, index + 1); });
    const retired = rows.find(row => row.offer_id === 'dl26_agent_day');
    if (retired) { retired.state = 'inactive_verified';known(retired, 10); }
    const html = await render('provider-admin-ready');
    expect(html).toContain('停用核验完成 6 / 6');expect(html).toContain('导出已停用 ID 映射');
    expect(html).toMatch(/name="confirm" value="activate-owned-product" required/);
    expect(html.match(/value="activate-owned-product" required/g)).toHaveLength(6);
    if (retired) {
      const archive = retiredPanel(html);
      expect(archive).toContain('确保已退出商品停用');
      expect(archive).not.toContain('value="draft-prepare"');expect(archive).not.toContain('value="draft-active"');
      expect(archive).not.toContain('data-draft-state');
    }
    expect(html).toContain('先独立核验一天卡');expect(html).not.toContain('DOUYINLOOP_BRIDGE_SECRET');
  });
  it('keeps a known uncertain retired product in a separate read-only and deactivate archive', async () => {
    resetRows(legacyData());
    const row = rows.find(row => row.offer_id === 'dl26_agent_day')!;row.state = 'uncertain';known(row);
    const html = await render('provider-admin-retired-uncertain'), archive = retiredPanel(html);
    expect(html).toMatch(/data-prepare-drafts[^>]*disabled/);
    expect(html).toMatch(/name="action" value="draft-export"[^]*?<button disabled/);
    expect(html.match(/data-offer-id=/g)).toHaveLength(6);
    expect(archive).toContain('value="draft-diagnose"');expect(archive).toContain('value="draft-reconcile"');
    expect(archive).toContain('value="draft-inactive"');expect(archive).toContain('value="dl26_agent_day"');
    expect(archive).not.toContain('value="draft-prepare"');expect(archive).not.toContain('value="draft-active"');
    expect(archive).not.toContain('data-draft-state');
  });
  it('allows read-only reconciliation of a retired attempt with a nonce but no returned ID', async () => {
    resetRows(legacyData());
    const row = rows.find(row => row.offer_id === 'dl26_agent_day')!;row.state = 'uncertain';known(row);row.provider_id = null;
    const html = await render('provider-admin-retired-no-id'), archive = retiredPanel(html);
    expect(html).toMatch(/data-prepare-drafts[^>]*disabled/);
    expect(archive).toContain('value="draft-reconcile"');
    expect(archive).not.toContain('value="draft-prepare"');expect(archive).not.toContain('value="draft-active"');
    expect(archive).not.toContain('value="draft-inactive"');
  });
  it('renders a new customer-only v2 batch without adding retired records', async () => {
    resetRows(customerManifest(legacyData()));
    const html = await render('provider-admin-v2-imported');
    expect(html.match(/data-offer-id=/g)).toHaveLength(6);
    expect(html).toContain('停用核验完成 0 / 6');
    expect(html).not.toContain('data-retired-agent-panel');
  });
  it('escapes runtime names and shows an honest login state when normal admin auth is unavailable', async () => {
    customerManifest(manifest).offers[0].name = '<img src=x onerror=alert(1)>';
    const html = await render('provider-admin-escaped');
    expect(html).not.toContain('<img src=x onerror=alert(1)>');
    expect(html).toContain('&lt;img');
    fixtures.state.mockRejectedValue(new Error('private credentials must not appear'));
    const signedOut = await render('provider-admin-signed-out');
    expect(signedOut).toContain('需要有效管理员会话');expect(signedOut).not.toContain('private credentials');
    expect(signedOut).not.toContain('data-prepare-drafts');
  });
});
