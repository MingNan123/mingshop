import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { cardAdminForm, cardAdminReply as reply } from '../../../../../features/software/douyinloop-card-admin';
import { revealCardCode } from '../../../../../features/software/douyinloop-card-orders';

export const prerender = false;

export const POST: APIRoute = async ({ request, locals }) => {
  const form = await cardAdminForm(request, locals.adminEmail, 2048);
  if (form instanceof Response) return form;
  const intent = form.get('intent') ?? '', payment = form.get('payment') ?? '';
  if (!/^dl_[0-9a-f]{32}$/.test(intent) || !payment || payment.length > 256) return reply('订单或付款流水无效。', 400);
  try {
    const code = await revealCardCode(env.DB, env.SECRETS_KEK ?? '', intent, payment);
    return code === null ? reply('此订单没有对应的发卡记录。', 404) : reply(code, 200);
  } catch { return reply('暂时无法读取卡密。', 503); }
};
