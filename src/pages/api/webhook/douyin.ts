import type { APIRoute } from 'astro';
import { limitedText } from '../../../features/software/signing';
import { verifyWebhook } from '../../../features/payments/waffo';
import { LICENSE_ORIGIN, WAFFO_STORE_ID, paymentForSoftware } from '../../../features/software/catalog';
export const prerender = false;
export const POST: APIRoute = async ({ request }) => {
  const size = Number(request.headers.get('Content-Length') ?? '0');
  if (size > 256000) return new Response('Payload too large', { status: 413 });
  // Keep the exact bytes/string: the origin verifies the production RSA signature again.
  let raw: string;
  try { raw = await limitedText(request,256000); } catch { return new Response('Payload too large',{status:413}); }
  if (new TextEncoder().encode(raw).length > 256000) return new Response('Payload too large', { status: 413 });
  const proof = request.headers.get('X-Waffo-Signature') ?? '';
  try {
    const event = verifyWebhook(raw, proof);
    if (event.storeId !== WAFFO_STORE_ID || event.mode !== 'prod') return new Response('Wrong store or environment', { status: 403 });
    if (!paymentForSoftware(event.data)) return new Response('Unrelated product ignored', { status: 200 });
  } catch { return new Response('Invalid signature', { status: 401 }); }
  try {
    const result = await fetch(`${LICENSE_ORIGIN}/api/payments/waffo`, { method: 'POST', body: raw, headers: { 'Content-Type': 'application/json', 'X-Waffo-Signature': proof }, redirect: 'manual', signal: AbortSignal.timeout(12000) });
    // Propagate failure so Waffo retries; do not acknowledge work not persisted.
    return new Response(result.ok ? 'OK' : 'License delivery pending; retry required', { status: result.ok ? 200 : 503 });
  } catch { return new Response('License backend unavailable; retry required', { status: 503 }); }
};
