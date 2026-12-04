import { BillingPeriod,ProductVersionStatus,TaxCategory } from '@waffo/pancake-ts';
import { env } from 'cloudflare:workers';
import { createWaffoClient } from '../payments/waffo';
import { LICENSE_ORIGIN, SOFTWARE_OFFERS, WAFFO_STORE_ID, softwareOffer } from './catalog';
import { signature } from './signing';

export interface OfferRow { sku: string; product_id: string | null; state: string; }
export async function offerRows(): Promise<OfferRow[]> {
  const result = await env.DB.prepare('SELECT sku,product_id,state FROM software_offers').all<OfferRow>();
  return result.results ?? [];
}

export async function probeProvider(): Promise<boolean> {
  const result = await createWaffoClient().graphql.query<{ stores: Array<{ id: string }> }>({
    query: 'query { stores { id } }',
  });
  if (result.errors?.length) throw new Error('Waffo 商品连接校验未通过');
  return result.data?.stores?.some(store => store.id === WAFFO_STORE_ID) === true;
}

async function setOfferStatus(sku: string, productId: string, status: ProductVersionStatus): Promise<void> {
  const offer = softwareOffer(sku);
  if (!offer) throw new Error('未知软件套餐');
  const client = createWaffoClient();
  const result = offer.period
    ? await client.subscriptionProducts.updateStatus({ id: productId, status })
    : await client.onetimeProducts.updateStatus({ id: productId, status });
  if (result.product.status !== status) throw new Error('商品状态未确认，请在 Waffo 后台核对');
}
export async function licenseRequest(operation: string, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const secret = env.DOUYIN_BRIDGE_SECRET;
  if (!secret || secret.length < 32) throw new Error('授权后台连接尚未配置');
  const timestamp = Math.floor(Date.now() / 1000);
  const raw = JSON.stringify({ ...extra, operation, nonce: crypto.randomUUID().replaceAll('-', '') });
  const response = await fetch(`${LICENSE_ORIGIN}/api/licensing/merchant`, {
    method: 'POST', body: raw, redirect: 'manual', signal: AbortSignal.timeout(12000),
    headers: { 'Content-Type': 'application/json', 'X-MingShop-Time': String(timestamp), 'X-MingShop-Signature': await signature(secret, timestamp, raw) },
  });
  const result = await response.json() as Record<string, unknown>;
  if (!response.ok) throw new Error(typeof result.error === 'string' ? result.error : '授权后台暂时不可连接');
  return result;
}

/** A lost create response is held for review, never blindly creates a second product. */
export async function prepareOffer(sku: string): Promise<void> {
  const offer = softwareOffer(sku);
  if (!offer) throw new Error('未知软件套餐');
  const db = env.DB;
  const existing = await db.prepare('SELECT sku,product_id,state FROM software_offers WHERE sku=?').bind(sku).first<OfferRow>();
  if (!existing) throw new Error('软件目录尚未迁移');
  if (existing.product_id) {
    if (existing.state === 'ready') return;
    await setOfferStatus(sku, existing.product_id, ProductVersionStatus.Inactive);
    await db.prepare("UPDATE software_offers SET state='draft',updated_at=? WHERE sku=?").bind(Date.now(),sku).run();
    return;
  }
  if (existing.state !== 'new') throw new Error('上次创建结果待核对，请从 Waffo 后台核对商品编号后绑定');
  const claim = crypto.randomUUID();
  const held = await db.prepare("UPDATE software_offers SET state='creating',lease_token=?,updated_at=? WHERE sku=? AND state='new' AND product_id IS NULL RETURNING sku").bind(claim, Date.now(), sku).first();
  if (!held) throw new Error('该套餐正在创建或需核对');
  try {
    const client = createWaffoClient();
    const common = { storeId: WAFFO_STORE_ID, name: offer.name, description: `${offer.label}。购买后通过邮箱发放卡密，在抖音任务台桌面端激活或续费。`, prices: { USD: { amount: (offer.cents / 100).toFixed(2), taxCategory: TaxCategory.Software } }, metadata: { license_sku: sku }, successUrl: 'https://mingshop123.com/software/douyin?paid=1' };
    const result = offer.period
      ? await client.subscriptionProducts.create({ ...common, billingPeriod: ({monthly:BillingPeriod.Monthly,quarterly:BillingPeriod.Quarterly,yearly:BillingPeriod.Yearly})[offer.period] })
      : await client.onetimeProducts.create(common);
    // The merchant API creates production products as active. Keep the new ID
    // before the second call, then explicitly hold sales until delivery passes.
    // A lost hold response can safely retry against this ID without duplicating it.
    await db.prepare("UPDATE software_offers SET product_id=?,updated_at=? WHERE sku=? AND lease_token=?").bind(result.product.id, Date.now(), sku, claim).run();
    await setOfferStatus(sku, result.product.id, ProductVersionStatus.Inactive);
    await db.prepare("UPDATE software_offers SET state='draft',updated_at=? WHERE sku=? AND lease_token=?").bind(Date.now(),sku,claim).run();
  } catch {
    await db.prepare("UPDATE software_offers SET state='uncertain',updated_at=? WHERE sku=? AND lease_token=? AND product_id IS NULL").bind(Date.now(), sku, claim).run();
    throw new Error('创建结果未确认，请核对 Waffo 商品列表，避免重复创建');
  }
}

export async function connectOffers(): Promise<void> {
  const rows = await offerRows();
  if (SOFTWARE_OFFERS.some(offer => !rows.find(row => row.sku === offer.sku)?.product_id)) throw new Error('请先准备全部五个商品');
  await licenseRequest('configure', { store_id: WAFFO_STORE_ID, products: SOFTWARE_OFFERS.map(offer => ({ sku: offer.sku, plan_id: offer.plan })) });
}

export async function publishOffer(sku: string): Promise<void> {
  const offer = softwareOffer(sku);
  if (!offer) throw new Error('未知软件套餐');
  const row = await env.DB.prepare('SELECT sku,product_id,state FROM software_offers WHERE sku=?').bind(sku).first<OfferRow>();
  if (!row?.product_id || !['draft','ready'].includes(row.state)) throw new Error('请先准备并核对商品');
  const webhook = await env.DB.prepare("SELECT product_id,state FROM software_offers WHERE sku='douyin_webhook'").first<{ product_id: string | null; state: string }>();
  if (webhook?.state !== 'ready' || !webhook.product_id) throw new Error('请先完成软件支付通知的配置与核对');
  // A separate readiness gate prevents collecting payment before email delivery works.
  const status = await licenseRequest('readiness');
  if (status.ready !== true || !Array.isArray(status.enabled_plans) || !status.enabled_plans.includes(offer.plan)) throw new Error('请先完成发卡验证，并确认该套餐处于售卖状态');
  await setOfferStatus(sku, row.product_id, ProductVersionStatus.Active);
  await env.DB.prepare("UPDATE software_offers SET state='ready',updated_at=? WHERE sku=?").bind(Date.now(), sku).run();
}

export async function registerWebhook(): Promise<void> {
  const claim = crypto.randomUUID();
  const row = await env.DB.prepare("UPDATE software_offers SET state='creating',lease_token=?,updated_at=? WHERE sku='douyin_webhook' AND state='new' RETURNING sku").bind(claim, Date.now()).first();
  if (!row) return;
  try {
    const { webhook } = await createWaffoClient().webhooks.add({ storeId: WAFFO_STORE_ID, channel: 'http', url: 'https://mingshop123.com/api/webhook/douyin', events: ['order.completed', 'subscription.payment_succeeded', 'refund.succeeded'], testMode: false });
    await env.DB.prepare("UPDATE software_offers SET state='ready',product_id=?,updated_at=? WHERE sku='douyin_webhook' AND lease_token=?").bind(webhook.id, Date.now(), claim).run();
  } catch {
    await env.DB.prepare("UPDATE software_offers SET state='uncertain' WHERE sku='douyin_webhook' AND lease_token=?").bind(claim).run();
    throw new Error('通知创建结果待核对，请勿重复创建');
  }
}
