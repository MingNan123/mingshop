import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { limitedText, verifyBridge } from '../../../features/software/signing';
import { connectWetaskOffers, wetaskOfferRows, prepareWetaskOffer, publishWetaskOffer, registerWetaskWebhook, wetaskRequest } from '../../../features/software/wetask-service';
import { probeProvider } from '../../../features/software/service';
import { getEmailProvider } from '../../../features/email';
export const prerender = false;
export const POST: APIRoute = async ({ request }) => {
  let raw: string;
  try { raw = await limitedText(request); } catch { return new Response('Payload too large', { status: 413 }); }
  if (!(await verifyBridge(env.WETASK_BRIDGE_SECRET ?? '', raw, request.headers.get('X-MingShop-Time'), request.headers.get('X-MingShop-Signature')))) return new Response('Unauthorized', { status: 401 });
  let input: Record<string, unknown>;
  try { input = JSON.parse(raw) as Record<string, unknown>; } catch { return new Response('Invalid JSON', { status: 400 }); }
  if (!input || typeof input !== 'object' || typeof input.nonce !== 'string' || !/^[a-f0-9]{32}$/.test(input.nonce)) return new Response('Invalid request', { status: 400 });
  const stamp = Math.floor(Date.now() / 1000);
  await env.DB.prepare('DELETE FROM software_bridge_nonces WHERE expires<?').bind(stamp).run();
  const held = await env.DB.prepare('INSERT INTO software_bridge_nonces(nonce,expires) VALUES(?,?) ON CONFLICT(nonce) DO NOTHING RETURNING nonce')
    .bind(input.nonce, stamp + 180).first();
  if (!held) return new Response('Request already used', { status: 409 });
  try {
    if (input.operation === 'probe') return Response.json({ provider_ready: await probeProvider(), email_ready: (await getEmailProvider()) !== null }, { headers: { 'Cache-Control': 'no-store' } });
    if (input.operation === 'prepare') await prepareWetaskOffer(String(input.sku));
    else if (input.operation === 'publish') await publishWetaskOffer(String(input.sku));
    else if (input.operation === 'connect') await connectWetaskOffers();
    else if (input.operation === 'webhook') await registerWetaskWebhook();
    else if (input.operation === 'readiness') return Response.json(await wetaskRequest('readiness'), { headers: { 'Cache-Control': 'no-store' } });
    else if (input.operation !== 'status') return new Response('Unknown action', { status: 400 });
    return Response.json({ ok: true, products: await wetaskOfferRows() }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) { return Response.json({ error: error instanceof Error ? error.message : '操作未完成' }, { status: 409, headers: { 'Cache-Control': 'no-store' } }); }
};
