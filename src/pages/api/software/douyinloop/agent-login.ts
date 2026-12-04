import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { DouyinLoopCommerceError } from '../../../../features/software/douyinloop';
import { commerceFailure, purchaseForm, returnToShop } from '../../../../features/software/douyinloop-http';
import { AGENT_COOKIE, loginDouyinLoopAgent, secureCookie } from '../../../../features/software/douyinloop-service';
export const prerender = false;
export const POST: APIRoute = async ({ request }) => {
  if (env.AUTH_RATE_LIMITER && !(await env.AUTH_RATE_LIMITER.limit({ key: 'douyinloop-agent:' + (request.headers.get('CF-Connecting-IP') ?? 'unknown') })).success)
    return new Response('登录尝试较多，请稍后重试。', { status: 429 });
  try {
    const form = await purchaseForm(request);
    if (form.get('action') === 'logout') return returnToShop(secureCookie(AGENT_COOKIE, '', 0));
    const username = String(form.get('username') ?? '').trim(), password = String(form.get('password') ?? '');
    if (!username || username.length > 128 || password.length < 8 || password.length > 128)
      throw new DouyinLoopCommerceError('agent_login_failed', 400);
    const result = await loginDouyinLoopAgent(username, password);
    return returnToShop(secureCookie(AGENT_COOKIE, result.secret, result.expires_at - Date.now() / 1000));
  } catch (error) { return commerceFailure(error); }
};
