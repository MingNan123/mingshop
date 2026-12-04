import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { wetaskOffer } from '../../../../features/software/wetask';
import { createWaffoClient } from '../../../../features/payments/waffo';
import { wetaskRequest } from '../../../../features/software/wetask-service';
import { getEmailProvider } from '../../../../features/email';
import { limitedText } from '../../../../features/software/signing';
export const prerender = false;
export const POST: APIRoute = async ({ request }) => {
  if (env.CHECKOUT_RATE_LIMITER && !(await env.CHECKOUT_RATE_LIMITER.limit({ key: 'wetask:' + (request.headers.get('CF-Connecting-IP') ?? 'unknown') })).success) return new Response('请求较多，请稍后重试', { status: 429 });
  if (!request.headers.get('Content-Type')?.toLowerCase().startsWith('application/x-www-form-urlencoded')) return new Response('请求格式无效', { status: 415 });
  let form: URLSearchParams;
  try { form = new URLSearchParams(await limitedText(request, 4096)); }
  catch { return new Response('请求过大或格式无效', { status: 413 }); }
  const offer = wetaskOffer(form.get('sku')), email = String(form.get('email') ?? '').trim();
  if (!offer || email.length > 254 || !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(email)) return new Response('请核对微任务套餐和收卡邮箱', { status: 400 });
  const row = await env.DB.prepare("SELECT product_id FROM software_offers WHERE sku=? AND state='ready' AND EXISTS(SELECT 1 FROM products WHERE slug='wetask' AND active=1)")
    .bind(offer.sku).first<{ product_id: string }>();
  if (!row?.product_id) return new Response('此套餐暂未开放购买', { status: 503 });
  try {
    if (!(await getEmailProvider())) throw new Error('Email unavailable');
    const status = await wetaskRequest('readiness');
    if (status.ready !== true || !Array.isArray(status.enabled_plans) || !status.enabled_plans.includes(offer.plan)) throw new Error('Delivery unavailable');
  } catch { return new Response('发卡服务正在核对，暂未开放收款，请稍后重试。', { status: 503 }); }
  try {
    const session = await createWaffoClient().checkout.createSession({ productId: row.product_id, currency: 'USD', buyerEmail: email,
      successUrl: 'https://mingshop123.com/software/wetask?paid=1', expiresInSeconds: 2700 });
    const url = new URL(session.checkoutUrl);
    if (url.protocol !== 'https:' || !(url.hostname === 'waffo.ai' || url.hostname.endsWith('.waffo.ai'))) throw new Error('Unexpected checkout origin');
    return Response.redirect(url.href, 303);
  } catch { return new Response('暂时无法打开支付页面，请稍后重试；没有创建软件授权。', { status: 502 }); }
};
