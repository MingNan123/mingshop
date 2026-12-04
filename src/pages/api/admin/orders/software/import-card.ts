import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { cardAdminForm, cardAdminReply } from '../../../../../features/software/douyinloop-card-admin';
import { importArchivedCard } from '../../../../../features/software/douyinloop-card-import';
import { encryptionKey } from '../../../../../features/software/douyinloop-service';

export const prerender = false;

export const POST: APIRoute = async ({ request, locals }) => {
  const form = await cardAdminForm(request, locals.adminEmail, 8192);
  if (form instanceof Response) return form;
  const envelope = form.get('envelope');
  if (form.size !== 1 || !envelope) return cardAdminReply('导入数据无效。', 400);
  try {
    await importArchivedCard(env.DB, encryptionKey(), env.DOUYINLOOP_BRIDGE_SECRET ?? env.DOUYIN_BRIDGE_SECRET ?? '', envelope);
    return cardAdminReply('OK', 200);
  } catch { return cardAdminReply('未能导入发卡记录。', 400); }
};
