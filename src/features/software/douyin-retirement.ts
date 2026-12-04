/** The old purchase entry is retired; existing payment/renewal handlers remain. */
export function currentDouyinShop(url: URL): string {
  const target = new URL('/software/douyinloop', url.origin), invite = url.searchParams.get('invite_code');
  if (invite && /^[A-Za-z0-9_-]{1,64}$/.test(invite)) target.searchParams.set('invite_code', invite);
  return target.href;
}
