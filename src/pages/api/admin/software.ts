import type { APIRoute } from 'astro';

export const prerender = false;

// A form left open before retirement must never publish an old offer or replay
// its action against DouyinLoop. A 303 takes the administrator to a fresh GET.
export const POST: APIRoute = ({ request }) => {
  const current = new URL('/admin/douyinloop', request.url);
  current.searchParams.set('message', '旧版任务台已停用，本次操作未执行。');
  return Response.redirect(current, 303);
};
