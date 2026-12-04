import type { APIRoute } from 'astro';
import { commerceMessage } from '../../../features/software/douyinloop';
import { registerDouyinLoopWebhook, reconcileDouyinLoopWebhook } from '../../../features/software/douyinloop-service';
import { draftAdminForm, runProviderDraftAction } from '../../../features/software/douyinloop-provider-drafts-service';
import { draftMessage, ProviderDraftError } from '../../../features/software/douyinloop-provider-drafts';
export const prerender = false;
// Existing fail-closed middleware protects every /api/admin/* mutation.
export const POST: APIRoute = async ({ request }) => {
  let message = '操作已完成';
  try {
    const data = await draftAdminForm(request), action = data.get('action');
    if (action === 'webhook') await registerDouyinLoopWebhook();
    else if (action === 'webhook-reconcile') await reconcileDouyinLoopWebhook();
    else {
      const response = await runProviderDraftAction(data);
      if (response) return response;
    }
    if (request.headers.get('Accept')?.includes('application/json'))
      return Response.json({ success: true }, { headers: { 'Cache-Control': 'no-store' } });
    message = action === 'draft-import' ? '停用草稿已导入，尚未创建支付商品。' :
      action === 'draft-check' || action === 'draft-reconcile' || action === 'webhook-reconcile' ? '已完成只读核对，请检查下方状态。' :
      action === 'draft-active' ? '已核验并启用本项支付商品；授权后台映射仍需独立维护。' :
      action === 'draft-prepare' || action === 'draft-inactive' ? '本项支付商品已确认停用，未开放购买。' : '操作已完成';
  } catch (error) {
    message = error instanceof ProviderDraftError ? draftMessage(error) : commerceMessage(error);
    if (request.headers.get('Accept')?.includes('application/json'))
      return Response.json({ success: false, error: message }, { status: error instanceof ProviderDraftError && error.code === 'admin_csrf' ? 403 : 409, headers: { 'Cache-Control': 'no-store' } });
  }
  return new Response(null, { status: 303, headers: { 'Cache-Control': 'no-store',
    Location: new URL('/admin/douyinloop?message=' + encodeURIComponent(message), request.url).href } });
};
