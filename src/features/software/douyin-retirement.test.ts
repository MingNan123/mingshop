import { describe, expect, it, vi } from 'vitest';
import type { APIContext } from 'astro';
import { currentDouyinShop } from './douyin-retirement';
import { POST } from '../../pages/api/software/checkout';
import { POST as retiredAdminPost } from '../../pages/api/admin/software';
import { readFileSync } from 'node:fs';
describe('old Douyin new-purchase retirement only', () => {
  it('closes a valid old SKU without decoding purchase fields, DB, rate limiter or provider', async () => {
    const request = new Request('https://mingshop123.com/api/software/checkout', { method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'sku=douyin_year&email=fixture@example.test' });
    const body = vi.spyOn(request, 'formData');
    const result = await POST({ request } as APIContext);
    expect(result.status).toBe(410);expect(await result.text()).toContain('/software/douyinloop');
    expect(body).not.toHaveBeenCalled();body.mockRestore();
    const source = readFileSync(new URL('../../pages/api/software/checkout.ts', import.meta.url), 'utf8');
    expect(source).not.toContain('createWaffoClient');expect(source).not.toContain('env.DB');
  });
  it('keeps malformed and oversized uploads closed without decoding purchase fields', async () => {
    for (const body of [new Uint8Array([255]), new Uint8Array(5000)]) {
      const request = new Request('https://mingshop123.com/api/software/checkout', { method: 'POST', body });
      const result = await POST({ request } as APIContext);
      expect(result.status).toBe(410);
    }
  });
  it('keeps only a valid optional invitation when moving the old page', () => {
    expect(currentDouyinShop(new URL('https://mingshop123.com/software/douyin?invite_code=DLC-fixture&paid=1&token=secret&product_id=old')))
      .toBe('https://mingshop123.com/software/douyinloop?invite_code=DLC-fixture');
    expect(currentDouyinShop(new URL('https://mingshop123.com/software/douyin?invite_code=%3Cscript%3E')))
      .toBe('https://mingshop123.com/software/douyinloop');
  });
  it('takes stale admin forms to DouyinLoop without executing their actions', async () => {
    const request = new Request('https://mingshop123.com/api/admin/software?sku=old', {
      method: 'POST', body: new URLSearchParams({ action: 'publish', sku: 'douyin_year' }),
    });
    const result = await retiredAdminPost({ request } as APIContext);
    expect(result.status).toBe(303);
    const target = new URL(result.headers.get('location')!);
    expect(target.pathname).toBe('/admin/douyinloop');
    expect(target.searchParams.has('action')).toBe(false);
    expect(target.searchParams.has('sku')).toBe(false);
    expect(request.bodyUsed).toBe(false);
  });
  it('keeps WeTask and historical notification handlers separate', () => {
    const wetask = readFileSync(new URL('../../pages/api/software/wetask/checkout.ts', import.meta.url), 'utf8');
    expect(wetask).toContain('createWaffoClient().checkout.createSession');expect(wetask).toContain('wetaskOffer');
    expect(wetask).not.toContain('status: 410');
    const notice = readFileSync(new URL('../../pages/api/webhook/douyin.ts', import.meta.url), 'utf8');
    expect(notice).toContain('verifyWebhook');expect(notice).not.toContain('status: 410');
  });
});
