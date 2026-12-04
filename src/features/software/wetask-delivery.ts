import type { EmailMessage } from '../email/provider';
import { wetaskOffer } from './wetask';

export interface WetaskDelivery { id: string; token: string; to: string; code: string; plan: string; label: string; attempt: number; }
export function parseWetaskDelivery(value: unknown, sku: unknown, buyer: unknown): WetaskDelivery {
  if (!value || typeof value !== 'object') throw new Error('Invalid delivery');
  const row = value as Record<string, unknown>, offer = wetaskOffer(sku);
  if (!offer || typeof buyer !== 'string' || typeof row.to !== 'string' || row.to.toLowerCase() !== buyer.trim().toLowerCase()
    || row.to.length > 254 || !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(row.to)
    || typeof row.id !== 'string' || !/^[A-Za-z0-9:._-]{1,160}$/.test(row.id)
    || typeof row.token !== 'string' || !/^[A-Za-z0-9_-]{16,256}$/.test(row.token)
    || typeof row.code !== 'string' || !/^WT-[TMQYP]-(?:[A-F0-9]{4}-){7}[A-F0-9]{4}$/.test(row.code)
    || row.plan !== offer.plan || typeof row.label !== 'string' || row.label.length > 80
    || !Number.isSafeInteger(row.attempt) || Number(row.attempt) < 1 || Number(row.attempt) > 100) throw new Error('Invalid delivery');
  return { id: row.id, token: row.token, to: row.to, code: row.code, plan: offer.plan, label: offer.name, attempt: Number(row.attempt) };
}
const escape = (value: string) => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
export function wetaskCardEmail(delivery: WetaskDelivery): EmailMessage {
  const text = `感谢购买${delivery.label}。\n\n您的微任务卡密：${delivery.code}\n\n请在微任务桌面端“账号与授权”中注册/登录并激活或续费。卡密有效期从激活时开始计算；订阅每次扣款成功后发放本期续费卡。体验卡每个账号与设备各限一次。\n\n软件版本与安装协助：support@mingshop123.com\n授权账号入口：https://license.mingshop123.com/login\n订阅管理：请使用 Waffo 付款凭证中的客户门户。\n请妥善保存卡密，不要转发给他人。\n\nMingShop`;
  return { to: delivery.to, subject: `${delivery.label} · 卡密与激活说明`, text,
    html: `<div style="font-family:Arial,sans-serif;line-height:1.8;max-width:640px;margin:auto"><h1>${escape(delivery.label)}</h1><p>付款已确认，您的微任务卡密如下：</p><p style="padding:18px;background:#edf7f3;font-family:monospace;word-break:break-all">${escape(delivery.code)}</p><p>在微任务桌面端“账号与授权”中注册/登录并激活或续费，期限从激活开始计算。</p><p>周期订阅每次扣款成功后发放本期续费卡；体验卡每个账号与设备各限一次。</p><p>安装版本与售后：<a href="mailto:support@mingshop123.com">support@mingshop123.com</a></p><p><a href="https://license.mingshop123.com/login">微任务账号入口</a> · 订阅可在 Waffo 付款凭证的客户门户管理。</p></div>`,
    idempotencyKey: `wetask-card/${delivery.id}:${delivery.attempt}` };
}
