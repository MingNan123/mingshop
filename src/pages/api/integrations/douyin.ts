import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { limitedText, verifyBridge } from '../../../features/software/signing';
import { connectOffers, offerRows, prepareOffer, probeProvider, publishOffer, registerWebhook } from '../../../features/software/service';
export const prerender = false;
// Dedicated authenticated automation surface; never accepts shopper cookies or API keys.
export const POST: APIRoute = async ({ request }) => {
  let raw: string;
  try { raw = await limitedText(request); } catch { return new Response('Payload too large',{status:413}); }
  if (!(await verifyBridge(env.DOUYIN_BRIDGE_SECRET ?? '',raw,request.headers.get('X-MingShop-Time'),request.headers.get('X-MingShop-Signature')))) return new Response('Unauthorized',{status:401});
  let input: Record<string,unknown>;
  try { input = JSON.parse(raw) as Record<string,unknown>; } catch { return new Response('Invalid JSON',{status:400}); }
  if (!input || typeof input !== 'object' || typeof input.nonce !== 'string' || !/^[a-f0-9]{32}$/.test(input.nonce)) return new Response('Invalid request',{status:400});
  await env.DB.prepare('DELETE FROM software_bridge_nonces WHERE expires<?').bind(Math.floor(Date.now()/1000)).run();
  const claim = await env.DB.prepare('INSERT INTO software_bridge_nonces(nonce,expires) VALUES(?,?) ON CONFLICT(nonce) DO NOTHING RETURNING nonce').bind(input.nonce,Math.floor(Date.now()/1000)+180).first();
  if (!claim) return new Response('Request already used',{status:409});
  try {
    if (input.operation === 'probe') return Response.json({provider_ready:await probeProvider()},{headers:{'Cache-Control':'no-store'}});
    if (input.operation === 'prepare') await prepareOffer(String(input.sku));
    else if (input.operation === 'publish') await publishOffer(String(input.sku));
    else if (input.operation === 'connect') await connectOffers();
    else if (input.operation === 'webhook') await registerWebhook();
    else if (input.operation !== 'status') return new Response('Unknown action',{status:400});
    return Response.json({ok:true,products:await offerRows()},{headers:{'Cache-Control':'no-store'}});
  } catch (error) {
    return Response.json({error:error instanceof Error?error.message:'操作未完成'},{status:409,headers:{'Cache-Control':'no-store'}});
  }
};
