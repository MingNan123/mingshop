import { normalDraftAdmin } from './douyinloop-provider-drafts-service';
import { limitedText } from './signing';

export function cardAdminReply(body: string, status: number) {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
    },
  });
}

export async function cardAdminForm(request: Request, adminEmail: string | undefined, maxBytes: number) {
  if (request.headers.get('Origin') !== new URL(request.url).origin) return cardAdminReply('请从商城后台操作。', 403);
  // Middleware populates adminEmail only from a verified Access JWT. Require
  // a real password session on the other path, including local development.
  if (!adminEmail) {
    try { await normalDraftAdmin(request); } catch { return cardAdminReply('请使用管理员账号登录。', 403); }
  }
  if (request.headers.get('Content-Type')?.split(';')[0].trim() !== 'application/x-www-form-urlencoded') {
    return cardAdminReply('表单格式无效。', 415);
  }
  try { return new URLSearchParams(await limitedText(request, maxBytes)); }
  catch { return cardAdminReply('表单数据无效。', 400); }
}
