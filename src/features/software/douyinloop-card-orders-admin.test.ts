import type { APIContext } from 'astro';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import OrderPage from '../../pages/admin/orders/software/[intent].astro';
import { POST } from '../../pages/api/admin/orders/software/card';
import { POST as importCard } from '../../pages/api/admin/orders/software/import-card';

const fixture = vi.hoisted(() => ({ order: vi.fn(), reveal: vi.fn(), admin: vi.fn(), import: vi.fn() }));
vi.mock('cloudflare:workers', () => ({ env: { DB: {}, SECRETS_KEK: 'fixture', DOUYINLOOP_BRIDGE_SECRET: 'test-bridge' } }));
vi.mock('../orders/db', () => ({ countUnresolvedInventoryExceptions: async () => 0 }));
vi.mock('../payments', () => ({ paymentsInDemoMode: () => false }));
vi.mock('./douyinloop-provider-drafts-service', () => ({ normalDraftAdmin: fixture.admin }));
vi.mock('./douyinloop-card-orders', () => ({ getCardOrder: fixture.order, revealCardCode: fixture.reveal }));
vi.mock('./douyinloop-card-import', () => ({ importArchivedCard: fixture.import }));
vi.mock('./douyinloop-service', () => ({ encryptionKey: () => 'test-key' }));

const intent = 'dl_' + 'a'.repeat(32);
const origin = 'https://shop.example';
const code = 'synthetic-card-do-not-include-in-markup';
const url = origin + '/api/admin/orders/software/card';
function reveal(originHeader: string, email?: string) {
  const request = new Request(url, {
    method: 'POST', headers: { Origin: originHeader }, body: new URLSearchParams({ intent, payment: 'p2' }),
  });
  return POST({ request, locals: { adminEmail: email } } as APIContext);
}

describe('admin order card access', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    fixture.reveal.mockResolvedValue(code);
  });
  it('renders a separate reveal action per payment without fetching the codes', async () => {
    fixture.order.mockResolvedValue({
      merchant_order_id: 'merchant-1', intent_id: intent,
      entries: ['p2', 'p1'].map(payment_id => ({
        product_name: '测试套餐', payment_id, currency: 'USD', amount_minor: 147, issued_at: 1720000000,
      })),
    });
    const astro = await AstroContainer.create();
    const html = await astro.renderToString(OrderPage, {
      request: new Request(origin + '/admin/orders/software/' + intent), params: { intent }, locals: {},
    });
    expect(html).toContain('发卡记录（2 张）');
    expect(html.match(/action="\/api\/admin\/orders\/software\/card"/g)).toHaveLength(2);
    expect(html).toContain('name="payment" value="p2"');
    expect(html).toContain('name="payment" value="p1"');
    expect(html).not.toContain(code);
    expect(fixture.reveal).not.toHaveBeenCalled();
  });
  it('requires a same-origin request and a verified administrator before reading any code', async () => {
    expect((await reveal('https://other.example', 'admin@example.com')).status).toBe(403);
    fixture.admin.mockRejectedValueOnce(new Error('session missing'));
    expect((await reveal(origin)).status).toBe(403);
    expect(fixture.reveal).not.toHaveBeenCalled();
  });
  it('returns only the requested payment’s code to either type of authenticated administrator', async () => {
    for (const email of ['admin@example.com', undefined]) {
      const response = await reveal(origin, email);
      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('private, no-store');
      expect(await response.text()).toBe(code);
    }
    expect(fixture.admin).toHaveBeenCalledTimes(1);
    expect(fixture.reveal).toHaveBeenCalledWith({}, 'fixture', intent, 'p2');
  });
});

describe('admin archival import', () => {
  const envelope = 'opaque-test-envelope';
  function post(body: BodyInit, from = origin, adminEmail?: string) {
    const request = new Request(origin + '/api/admin/orders/software/import-card', { method: 'POST', headers: { Origin: from }, body });
    return importCard({ request, locals: { adminEmail } } as APIContext);
  }
  beforeEach(() => vi.resetAllMocks());
  it('requires the store origin and an authenticated admin before accepting an envelope', async () => {
    const form = new URLSearchParams({ envelope });
    expect((await post(form, 'https://other.example', 'admin@example.com')).status).toBe(403);
    fixture.admin.mockRejectedValueOnce(new Error('session missing'));
    expect((await post(form)).status).toBe(403);
    expect(fixture.import).not.toHaveBeenCalled();
  });
  it('accepts only the bounded, single-field form and never echoes sensitive material', async () => {
    for (const body of [
      envelope, new URLSearchParams({ envelope, extra: 'unused' }), new URLSearchParams({ envelope: 'x'.repeat(8193) }),
    ]) {
      expect((await post(body)).ok).toBe(false);
    }
    expect(fixture.import).not.toHaveBeenCalled();
    for (const email of [undefined, 'admin@example.com']) {
      const response = await post(new URLSearchParams({ envelope }), origin, email);
      expect(response.headers.get('Cache-Control')).toBe('private, no-store');
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('OK');
    }
    expect(fixture.import).toHaveBeenCalledWith({}, 'test-key', 'test-bridge', envelope);
    fixture.import.mockRejectedValueOnce(new Error(envelope));
    const bad = await post(new URLSearchParams({ envelope }));
    expect(bad.ok).toBe(false);
    expect(bad.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await bad.text()).not.toContain(envelope);
  });
});
