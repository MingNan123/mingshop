import type { APIRoute } from 'astro';
import { connectOffers, licenseRequest, prepareOffer, publishOffer, registerWebhook } from '../../../features/software/service';
export const prerender = false;
// Existing middleware protects /api/admin/* with the store's original admin auth.
export const POST: APIRoute = async ({ request }) => {
  const data = await request.formData();
  try {
    const action = data.get('action');
    if (action === 'sso') {
      const result = await licenseRequest('sso');
      if (typeof result.url !== 'string' || !result.url.startsWith('https://douyin.mingshop123.com/license-admin#connect=')) throw new Error('授权后台返回地址无效');
      return Response.redirect(result.url, 303);
    }
    if (action === 'prepare') await prepareOffer(String(data.get('sku')));
    else if (action === 'publish') await publishOffer(String(data.get('sku')));
    else if (action === 'connect') await connectOffers();
    else if (action === 'webhook') await registerWebhook();
    else return new Response('Unknown action', { status: 400 });
    return Response.redirect(new URL('/admin/douyin?message=' + encodeURIComponent('操作已完成'), request.url), 303);
  } catch (error) {
    const message = error instanceof Error ? error.message : '操作未完成';
    return Response.redirect(new URL('/admin/douyin?message=' + encodeURIComponent(message), request.url), 303);
  }
};
