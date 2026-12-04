import type { APIRoute } from 'astro';
import { limitedText } from '../../../features/software/signing';
export const prerender = false;
// New purchases only. Historical webhooks and recurring payments keep their handlers.
export const POST: APIRoute = async ({ request }) => {
  // Finish a bounded small upload before closing it; do not interpret purchase
  // fields or enter the legacy database/provider path.
  try { await limitedText(request, 4096); } catch { /* The retired endpoint stays closed. */ }
  return new Response(
  '旧购买入口已停止使用。请前往 https://mingshop123.com/software/douyinloop 查看当前套餐。',
  { status: 410, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store',
    Link: '<https://mingshop123.com/software/douyinloop>; rel="alternate"' } },
  );
};
