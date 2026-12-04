import type { APIRoute } from 'astro';
import { limitedText } from '../../../features/software/signing';
import { verifyWebhook } from '../../../features/payments/waffo';
import { WETASK_STORE_ID, paymentForWetask, wetaskOffer } from '../../../features/software/wetask';
import { wetaskRequest } from '../../../features/software/wetask-service';
import { getEmailProvider } from '../../../features/email';
import { parseWetaskDelivery, wetaskCardEmail } from '../../../features/software/wetask-delivery';
export const prerender = false;
export const POST: APIRoute = async ({ request }) => {
  let raw: string;
  try { raw = await limitedText(request, 256000); } catch { return new Response('Payload too large', { status: 413 }); }
  let event: ReturnType<typeof verifyWebhook>;
  try {
    event = verifyWebhook(raw, request.headers.get('X-Waffo-Signature') ?? '', { environment: 'prod' });
    if (event.storeId !== WETASK_STORE_ID || event.mode !== 'prod') return new Response('Wrong store or environment', { status: 403 });
    if (!paymentForWetask(event.data)) return new Response('Unrelated product ignored');
  } catch { return new Response('Invalid signature', { status: 401 }); }
  try {
    const result = await wetaskRequest('payment', { event });
    if (result.action === 'none') return new Response('OK');
    if (result.action !== 'deliver') return new Response('Delivery pending; retry required', { status: 503 });
    const data = event.data as Record<string, unknown>;
    const meta = data.productMetadata as Record<string, unknown>;
    const offer = wetaskOffer(meta.license_sku);
    const delivery = parseWetaskDelivery(result.delivery, offer?.sku, data.buyerEmail);
    try {
      const email = await getEmailProvider();
      if (!email) throw new Error('Email unavailable');
      await email.send(wetaskCardEmail(delivery));
    } catch {
      await wetaskRequest('delivery_result', { id: delivery.id, token: delivery.token, delivered: false });
      return new Response('Email delivery pending; retry required', { status: 503 });
    }
    await wetaskRequest('delivery_result', { id: delivery.id, token: delivery.token, delivered: true });
    return new Response('OK');
  } catch {
    // No raw event, recipient or card is written to logs or response text.
    return new Response('License delivery pending; retry required', { status: 503 });
  }
};
