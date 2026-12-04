import type { APIRoute } from 'astro';
import { verifyWebhook } from '../../../features/payments/waffo';
import { WAFFO_STORE_ID } from '../../../features/software/catalog';
import { receiveDouyinLoopPayment } from '../../../features/software/douyinloop-http';
import { douyinLoopRequest } from '../../../features/software/douyinloop-service';
export const prerender = false;
export const POST: APIRoute = ({ request }) => receiveDouyinLoopPayment(request, {
  storeId: WAFFO_STORE_ID, merchant: douyinLoopRequest,
  verify: (raw, proof) => verifyWebhook(raw, proof, { environment: 'prod' }),
});
