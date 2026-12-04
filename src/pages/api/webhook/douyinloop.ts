import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { verifyWebhook } from '../../../features/payments/waffo';
import { WAFFO_STORE_ID } from '../../../features/software/catalog';
import { receiveDouyinLoopPayment } from '../../../features/software/douyinloop-http';
import { douyinLoopRequest, encryptionKey } from '../../../features/software/douyinloop-service';
import { archiveCardOrder } from '../../../features/software/douyinloop-card-orders';
export const prerender = false;
export const POST: APIRoute = ({ request }) => receiveDouyinLoopPayment(request, {
  storeId: WAFFO_STORE_ID, merchant: douyinLoopRequest,
  archive: receipt => archiveCardOrder(env.DB, encryptionKey(), receipt),
  verify: (raw, proof) => verifyWebhook(raw, proof, { environment: 'prod' }),
});
