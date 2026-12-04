import type { APIRoute } from 'astro';
import { connectWetaskOffers, prepareWetaskOffer, publishWetaskOffer, registerWetaskWebhook } from '../../../features/software/wetask-service';
export const prerender = false;
// Covered by the existing fail-closed /api/admin/* authentication middleware.
export const POST: APIRoute = async ({ request }) => {
  const data = await request.formData();
  try {
    const action = data.get('action');
    if (action === 'prepare') await prepareWetaskOffer(String(data.get('sku')));
    else if (action === 'publish') await publishWetaskOffer(String(data.get('sku')));
    else if (action === 'connect') await connectWetaskOffers();
    else if (action === 'webhook') await registerWetaskWebhook();
    else return new Response('Unknown action', { status: 400 });
    return Response.redirect(new URL('/admin/wetask?message=' + encodeURIComponent('操作已完成'), request.url), 303);
  } catch (error) {
    return Response.redirect(new URL('/admin/wetask?message=' + encodeURIComponent(error instanceof Error ? error.message : '操作未完成'), request.url), 303);
  }
};
