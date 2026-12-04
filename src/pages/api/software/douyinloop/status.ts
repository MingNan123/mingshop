import type { APIRoute } from 'astro';
import { commerceFailure } from '../../../../features/software/douyinloop-http';
import { douyinLoopOrderStatus } from '../../../../features/software/douyinloop-service';
export const prerender = false;
export const GET: APIRoute = async ({ request }) => {
  try { return Response.json(await douyinLoopOrderStatus(request), { headers: { 'Cache-Control': 'no-store' } }); }
  catch (error) { return commerceFailure(error); }
};
