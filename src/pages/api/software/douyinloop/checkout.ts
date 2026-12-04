import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { commerceFailure, purchaseForm } from '../../../../features/software/douyinloop-http';
import { createDouyinLoopCheckout, RECEIPT_COOKIE, secureCookie } from '../../../../features/software/douyinloop-service';
export const prerender = false;
export const POST: APIRoute = async ({ request }) => {
  if (env.CHECKOUT_RATE_LIMITER && !(await env.CHECKOUT_RATE_LIMITER.limit({ key: 'douyinloop:' + (request.headers.get('CF-Connecting-IP') ?? 'unknown') })).success)
    return new Response('请求较多，请稍后重试。', { status: 429 });
  try {
    const result = await createDouyinLoopCheckout(await purchaseForm(request), request);
    return new Response(null, { status: 303, headers: { Location: result.url, 'Cache-Control': 'no-store',
      'Set-Cookie': secureCookie(RECEIPT_COOKIE, result.receipt_secret!, result.receipt.expires_at - Date.now() / 1000) } });
  } catch (error) { return commerceFailure(error); }
};
