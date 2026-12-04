import { beforeEach, describe, expect, it, vi } from 'vitest';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Page from '../../pages/software/douyinloop.astro';

const fixture = vi.hoisted(() => ({ catalog: vi.fn(), grant: vi.fn(), status: vi.fn(), exchange: vi.fn() }));
vi.mock('./douyinloop-service', () => ({ douyinLoopCatalog: fixture.catalog, agentGrant: fixture.grant, douyinLoopOrderStatus: fixture.status }));
vi.mock('./douyinloop-acceptance', () => ({ acceptanceExchange: fixture.exchange }));
const product = { id: 'dl_month', name: 'DouyinLoop 月度授权', amount: 2000, currency: 'USD',
  source_app: 'douyinloop', plan_id: 'month', provider_product_id: 'PROD_local_fixture', enabled: true, period: null, billing_type: 'one_time' };
const quota = { ...product, id: 'dl_quota_private_fixture', name: '代理充值内部价格',
  amount: 987654, provider_product_id: 'PROD_private_quota_fixture', kind: 'agent_quota' };
beforeEach(() => {
  vi.resetAllMocks();
  fixture.exchange.mockResolvedValue(null);
  fixture.catalog.mockResolvedValue({ ready: true, invite_required: false, products: [
    { ...product, kind: 'customer_license' }, quota] });
  fixture.grant.mockResolvedValue(null);
  fixture.status.mockResolvedValue({ status: 'paid', kind: 'customer_license', delivery_status: 'uncertain' });
});
async function render(url = 'https://mingshop123.com/software/douyinloop') {
  const container = await AstroContainer.create();
  return container.renderToString(Page, { request: new Request(url), locals: {} });
}
describe('DouyinLoop shopper page', () => {
  it('exchanges a private link before fetching a catalog or rendering its query token', async () => {
    fixture.exchange.mockResolvedValue(new Response(null, { status: 303, headers: {
      Location: 'https://mingshop123.com/software/douyinloop', 'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer', 'Set-Cookie': '__Host-douyinloop_acceptance=fixture; Path=/; Secure; HttpOnly; SameSite=Lax',
    } }));
    const container = await AstroContainer.create();
    const response = await container.renderToResponse(Page, { request: new Request(
      'https://mingshop123.com/software/douyinloop?acceptance=' + 'f'.repeat(64)), locals: {} });
    expect(response.status).toBe(303);
    expect(response.headers.get('Location')).toBe('https://mingshop123.com/software/douyinloop');
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(await response.text()).not.toContain('f'.repeat(64));
    expect(fixture.catalog).not.toHaveBeenCalled();
  });
  it.each([false, true])('the clean form page preserves a native same-origin POST Origin (private=%s)', async privatePage => {
    if (privatePage) fixture.catalog.mockResolvedValue({ ready: true, invite_required: false,
      acceptance: { product_id: 'dl26_customer_day', buyer_email: 'owner@example.test', merchant_order_id: 'a'.repeat(32), expires_at: 1800000000 },
      products: [{ ...product, id: 'dl26_customer_day', kind: 'customer_license', amount: 147 }] });
    const container = await AstroContainer.create();
    const response = await container.renderToResponse(Page, { request: new Request('https://mingshop123.com/software/douyinloop'), locals: {} });
    expect(response.headers.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
    const html = await response.text();expect(html).toContain('method="post" action="/api/software/douyinloop/checkout"');
    expect(html).not.toContain('acceptance=');expect(html).not.toContain('storage_fence');
    if (process.env.DOUYINLOOP_REFERRER_QA_OUTPUT) {
      mkdirSync(process.env.DOUYINLOOP_REFERRER_QA_OUTPUT, { recursive: true });
      const name = privatePage ? 'private' : 'public';
      writeFileSync(join(process.env.DOUYINLOOP_REFERRER_QA_OUTPUT, name + '.html'), html);
      writeFileSync(join(process.env.DOUYINLOOP_REFERRER_QA_OUTPUT, name + '-headers.json'), JSON.stringify({
        'Referrer-Policy': response.headers.get('Referrer-Policy'), 'Content-Type': 'text/html; charset=utf-8',
      }, null, 2) + '\n');
    }
  });
  it('renders a permitted acceptance day with a fixed order and mailbox while other choices stay disabled', async () => {
    const day = { ...product, id: 'dl26_customer_day', kind: 'customer_license', amount: 147, name: '一天体验卡' };
    const others = [['month', '月卡', 2948], ['quarter', '季卡', 7414], ['halfyear', '半年卡', 13368],
      ['year', '年卡', 25129], ['permanent', '永久卡', 74255]].map(([period, name, amount]) => ({
        ...product, id: 'dl26_customer_' + period, name: 'DouyinLoop ' + name, amount, kind: 'customer_license', enabled: false }));
    fixture.catalog.mockResolvedValue({ ready: true, invite_required: false,
      acceptance: { product_id: day.id, buyer_email: 'owner@example.test', merchant_order_id: 'a'.repeat(32), expires_at: 1800000000 },
      products: [day, ...others] });
    const html = await render('https://mingshop123.com/software/douyinloop?invite_code=DLC-IGNORED-FOR-ACCEPTANCE');
    expect(html).toContain('临时验收页');
    expect(html).toMatch(/name="merchant_order_id"[^>]*value="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"/);
    expect(html).toMatch(/name="email"[^>]*value="owner@example.test"[^>]*readonly/);
    expect(html.match(/<button disabled/g)).toHaveLength(5);
    expect(html).not.toContain('acceptance:true');
    expect(html).not.toContain('acceptance_token');
    expect(html.match(/owner@example.test/g)).toHaveLength(1);
    if (process.env.DOUYINLOOP_QA_OUTPUT) {
      mkdirSync(process.env.DOUYINLOOP_QA_OUTPUT, { recursive: true });
      writeFileSync(join(process.env.DOUYINLOOP_QA_OUTPUT, 'douyinloop-customer-acceptance.html'), html);
    }
  });
  it('states that an empty catalog is being prepared without exposing administration details', async () => {
    fixture.catalog.mockResolvedValue({ ready: false, invite_required: false, products: [] });
    const html = await render();
    expect(html).toContain('套餐准备中，暂未开放购买');
    expect(html).not.toContain('source_sha256');
    expect(html).not.toContain('provider_evidence');
    expect(html).not.toContain('draft-import');
  });
  it('renders only customer products from a mixed catalog and makes invites optional', async () => {
    const html = await render();
    expect(html).toContain('邀请码（选填）');
    expect(html).toContain('留空由商城直接服务');
    expect(html).toContain('收卡邮箱');
    expect(html).toContain('DouyinLoop 月度授权');
    expect(html).not.toMatch(/name="invite_code"[^>]*required/);
    expect(html).not.toContain(quota.name);
    expect(html).not.toContain(quota.id);
    expect(html).not.toContain(quota.provider_product_id);
    expect(html).not.toContain('9,876.54');
    expect(html).not.toContain('agent_quota');
    expect(html).not.toContain('代理');
    expect(html).not.toContain('/api/software/douyinloop/agent-login');
    expect(html).not.toContain('name="agent_id"');
    expect(html).not.toContain('name="agent_authorization"');
    expect(html).toContain('/api/software/douyinloop/checkout');
    expect(html.match(/name="product_id"/g)).toHaveLength(1);
    if (process.env.DOUYINLOOP_QA_OUTPUT) {
      mkdirSync(process.env.DOUYINLOOP_QA_OUTPUT, { recursive: true });
      writeFileSync(join(process.env.DOUYINLOOP_QA_OUTPUT, 'douyinloop-customer.html'), html);
    }
  });
  it('does not read an existing agent grant or expose its credential', async () => {
    fixture.grant.mockResolvedValue({ agent_id: 'local-agent', agent_authorization: 'private-authorization', expires_at: 9999999999 });
    const html = await render();
    expect(fixture.grant).not.toHaveBeenCalled();
    expect(html).not.toContain('代理');
    expect(html).not.toContain('private-authorization');
  });
  it('preserves all six customer choices and their prices without rendering quota prices', async () => {
    const choices = [
      ['day', '一天体验卡', 147], ['month', '月卡', 2948], ['quarter', '季卡', 7414],
      ['halfyear', '半年卡', 13368], ['year', '年卡', 25129], ['permanent', '永久卡', 74255],
    ] as const;
    fixture.catalog.mockResolvedValue({ ready: true, invite_required: false, products: [quota, ...choices.map(([id, name, amount]) =>
      ({ ...product, id: 'fixture_customer_' + id, name: 'DouyinLoop ' + name, amount, kind: 'customer_license' }))] });
    const html = await render();
    expect(html.match(/name="product_id"/g)).toHaveLength(6);
    expect(html.match(/name="invite_code"/g)).toHaveLength(6);
    expect(html).toContain('$1.47');
    expect(html).toContain('$29.48');
    expect(html).toContain('$74.14');
    expect(html).toContain('$133.68');
    expect(html).toContain('$251.29');
    expect(html).toContain('$742.55');
    expect(html).not.toContain(quota.id);
    expect(html).not.toContain('代理');
    if (process.env.DOUYINLOOP_QA_OUTPUT) {
      mkdirSync(process.env.DOUYINLOOP_QA_OUTPUT, { recursive: true });
      writeFileSync(join(process.env.DOUYINLOOP_QA_OUTPUT, 'douyinloop-customer-six.html'), html);
    }
  });
  it('treats a catalog containing only quota products as an unavailable customer catalog', async () => {
    fixture.catalog.mockResolvedValue({ ready: true, invite_required: false, products: [quota] });
    const html = await render();
    expect(html).toContain('套餐准备中，暂未开放购买');
    expect(html).not.toContain(quota.id);
    expect(html).not.toContain(quota.name);
    expect(html).not.toContain('name="product_id"');
  });
  it('keeps the invitation field optional and preserves a supplied code for customer checkout', async () => {
    fixture.catalog.mockResolvedValue({ ready: true, invite_required: true, products: [{ ...product, kind: 'customer_license' }] });
    const html = await render('https://mingshop123.com/software/douyinloop?invite_code=DLC-FIXTURE');
    expect(html).toContain('邀请码（选填）');
    expect(html).toMatch(/name="invite_code"[^>]*value="DLC-FIXTURE"/);
    expect(html).not.toMatch(/name="invite_code"[^>]*required/);
    expect(html).not.toContain('邀请码（必填）');
  });
  it('shows unavailable state instead of opening payment from stale legacy products', async () => {
    fixture.catalog.mockRejectedValue(new Error('private backend error'));
    const html = await render();
    expect(html).toContain('当前不开放支付');
    expect(html).not.toContain('private backend error');
    expect(html).not.toContain('/api/software/checkout');
  });
  it('does not call an uncertain mail response delivered or automatically resend', async () => {
    const html = await render('https://mingshop123.com/software/douyinloop?intent=dl_fixture');
    expect(html).toContain('邮件投递结果需人工核对');
    expect(html).toContain('请勿重复购买或要求自动重发');
    expect(html).not.toContain('private-authorization');
  });
  it('does not expose quota order details or claim they receive a customer card', async () => {
    fixture.status.mockResolvedValue({ status: 'credited', kind: 'agent_quota', delivery_status: 'not_required' });
    const html = await render('https://mingshop123.com/software/douyinloop?intent=dl_fixture');
    expect(html).toContain('订单以服务端确认结果为准');
    expect(html).not.toContain('额度已入账');
    expect(html).not.toContain('代理');
    expect(html).not.toContain('卡密由授权后台确认付款后发往收卡邮箱');
  });
  it('labels old Douyin renewal scope without presenting it as a suite upgrade', async () => {
    fixture.catalog.mockResolvedValue({ ready: false, invite_required: false, products: [
      { ...product, name: '原月度套餐', kind: 'customer_license', source_app: 'legacy_dy', purpose: 'legacy_renewal' }] });
    const html = await render();
    expect(html).toContain('旧抖音授权续费专用');
    expect(html).toContain('不升级全平台');
    expect(html).toContain('DYL 套件卡与旧抖音卡不能交叉续费');
    expect(html).toContain('原套餐本机 AI 草稿额度');
  });
});
