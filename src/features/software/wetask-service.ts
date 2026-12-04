import { BillingPeriod, ProductVersionStatus, TaxCategory } from '@waffo/pancake-ts';
import { env } from 'cloudflare:workers';
import { createWaffoClient } from '../payments/waffo';
import { getEmailProvider } from '../email';
import { signature } from './signing';
import { WETASK_OFFERS, WETASK_ORIGIN, WETASK_STORE_ID, wetaskOffer } from './wetask';
import type { OfferRow } from './service';

export async function wetaskOfferRows(): Promise<OfferRow[]> {
  const result = await env.DB.prepare("SELECT sku,product_id,state FROM software_offers WHERE sku LIKE 'wetask_%'").all<OfferRow>();
  return result.results ?? [];
}

export async function wetaskRequest(operation: string, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const secret = env.WETASK_BRIDGE_SECRET;
  if (!secret || secret.length < 32) throw new Error('微任务授权连接尚未配置');
  const stamp = Math.floor(Date.now() / 1000);
  const raw = JSON.stringify({ ...extra, operation, nonce: crypto.randomUUID().replaceAll('-', '') });
  const url = `${WETASK_ORIGIN}/api/licensing/merchant`;
  const init = { method: 'POST', body: raw, redirect: 'manual' as const,
    headers: { 'Content-Type': 'application/json', Origin: 'https://mingshop123.com',
      'X-MingShop-Time': String(stamp), 'X-MingShop-Signature': await signature(secret, stamp, raw) } };
  const response = env.WETASK_LICENSE ? await env.WETASK_LICENSE.fetch(url, init)
    : await fetch(url, { ...init, signal: AbortSignal.timeout(15000) });
  const result = await response.json() as Record<string, unknown>;
  if (!response.ok || result.ok === false) throw new Error(typeof result.error === 'string' ? result.error : '微任务发卡服务暂时不可连接');
  return result;
}

async function setStatus(sku: string, productId: string, status: ProductVersionStatus): Promise<void> {
  const offer = wetaskOffer(sku);
  if (!offer) throw new Error('未知微任务套餐');
  const client = createWaffoClient();
  const result = offer.period ? await client.subscriptionProducts.updateStatus({ id: productId, status })
    : await client.onetimeProducts.updateStatus({ id: productId, status });
  if (result.product.status !== status) throw new Error('支付商品状态尚未确认，请核对');
}

export async function prepareWetaskOffer(sku: string): Promise<void> {
  const offer = wetaskOffer(sku);
  if (!offer) throw new Error('未知微任务套餐');
  const row = await env.DB.prepare('SELECT sku,product_id,state FROM software_offers WHERE sku=?').bind(sku).first<OfferRow>();
  if (!row) throw new Error('请先应用微任务商品迁移');
  if (row.product_id) {
    if (row.state === 'ready') return;
    await setStatus(sku, row.product_id, ProductVersionStatus.Inactive);
    await env.DB.prepare("UPDATE software_offers SET state='draft',updated_at=? WHERE sku=?").bind(Date.now(), sku).run();
    return;
  }
  if (row.state !== 'new') throw new Error('上次创建结果待核对，请勿重复创建商品');
  const token = crypto.randomUUID();
  const claim = await env.DB.prepare("UPDATE software_offers SET state='creating',lease_token=?,updated_at=? WHERE sku=? AND state='new' AND product_id IS NULL RETURNING sku")
    .bind(token, Date.now(), sku).first();
  if (!claim) throw new Error('商品正在创建或需核对');
  try {
    const client = createWaffoClient();
    const common = { storeId: WETASK_STORE_ID, name: offer.name,
      description: `${offer.label}。付款确认后通过邮箱发放微任务卡密，在微任务桌面端“账号与授权”中激活或续费。`,
      prices: { USD: { amount: (offer.cents / 100).toFixed(2), taxCategory: TaxCategory.Software } },
      metadata: { license_sku: sku }, successUrl: 'https://mingshop123.com/software/wetask?paid=1' };
    const created = offer.period
      ? await client.subscriptionProducts.create({ ...common, billingPeriod: ({ monthly: BillingPeriod.Monthly, quarterly: BillingPeriod.Quarterly, yearly: BillingPeriod.Yearly })[offer.period] })
      : await client.onetimeProducts.create(common);
    await env.DB.prepare('UPDATE software_offers SET product_id=?,updated_at=? WHERE sku=? AND lease_token=?')
      .bind(created.product.id, Date.now(), sku, token).run();
    await setStatus(sku, created.product.id, ProductVersionStatus.Inactive);
    await env.DB.prepare("UPDATE software_offers SET state='draft',updated_at=? WHERE sku=? AND lease_token=?")
      .bind(Date.now(), sku, token).run();
  } catch {
    await env.DB.prepare("UPDATE software_offers SET state='uncertain',updated_at=? WHERE sku=? AND lease_token=? AND product_id IS NULL")
      .bind(Date.now(), sku, token).run();
    throw new Error('商品创建或暂停结果待核对，请勿重复创建');
  }
}

export async function connectWetaskOffers(): Promise<void> {
  const rows = await wetaskOfferRows();
  if (WETASK_OFFERS.some(offer => !rows.find(row => row.sku === offer.sku)?.product_id)) throw new Error('请先准备全部五档微任务商品');
  const emailReady = (await getEmailProvider()) !== null;
  if (!emailReady) throw new Error('请先配置商城卡密邮件服务');
  await wetaskRequest('configure', { store_id: WETASK_STORE_ID, delivery_ready: emailReady,
    products: WETASK_OFFERS.map(offer => ({ sku: offer.sku, plan_id: offer.plan,
      product_id: rows.find(row => row.sku === offer.sku)!.product_id, enabled: true })) });
}

export async function publishWetaskOffer(sku: string): Promise<void> {
  const offer = wetaskOffer(sku);
  if (!offer) throw new Error('未知微任务套餐');
  const rows = await wetaskOfferRows();
  const row = rows.find(item => item.sku === sku), hook = rows.find(item => item.sku === 'wetask_webhook');
  if (!row?.product_id || !['draft', 'ready'].includes(row.state)) throw new Error('请先准备并核对商品');
  if (hook?.state !== 'ready' || !hook.product_id) throw new Error('请先接入微任务支付通知');
  if (!(await getEmailProvider())) throw new Error('邮件服务尚未配置');
  const status = await wetaskRequest('readiness');
  if (status.ready !== true || !Array.isArray(status.enabled_plans) || !status.enabled_plans.includes(offer.plan)) throw new Error('微任务发卡服务尚未就绪');
  await setStatus(sku, row.product_id, ProductVersionStatus.Active);
  await env.DB.prepare("UPDATE software_offers SET state='ready',updated_at=? WHERE sku=?").bind(Date.now(), sku).run();
}

export async function registerWetaskWebhook(): Promise<void> {
  const token = crypto.randomUUID();
  const claim = await env.DB.prepare("UPDATE software_offers SET state='creating',lease_token=?,updated_at=? WHERE sku='wetask_webhook' AND state='new' RETURNING sku")
    .bind(token, Date.now()).first();
  if (!claim) return;
  try {
    const { webhook } = await createWaffoClient().webhooks.add({ storeId: WETASK_STORE_ID, channel: 'http',
      url: 'https://mingshop123.com/api/webhook/wetask', events: ['order.completed', 'subscription.payment_succeeded', 'refund.succeeded'], testMode: false });
    await env.DB.prepare("UPDATE software_offers SET state='ready',product_id=?,updated_at=? WHERE sku='wetask_webhook' AND lease_token=?")
      .bind(webhook.id, Date.now(), token).run();
  } catch {
    await env.DB.prepare("UPDATE software_offers SET state='uncertain',updated_at=? WHERE sku='wetask_webhook' AND lease_token=?")
      .bind(Date.now(), token).run();
    throw new Error('支付通知创建结果待核对，请勿重复创建');
  }
}
