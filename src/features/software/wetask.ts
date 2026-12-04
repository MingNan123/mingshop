import { SOFTWARE_OFFERS, WAFFO_STORE_ID } from './catalog';

/** Same published price schedule; fulfillment remains a separate application. */
export const WETASK_OFFERS = SOFTWARE_OFFERS.map(offer => ({
  ...offer,
  sku: `wetask_${offer.plan}`,
  name: offer.name.replace('抖音任务台', '微任务'),
}));
export const WETASK_ORIGIN = 'https://license.mingshop123.com';
export const WETASK_STORE_ID = WAFFO_STORE_ID;
export function wetaskOffer(value: unknown) {
  return typeof value === 'string' ? WETASK_OFFERS.find(offer => offer.sku === value) ?? null : null;
}
export function paymentForWetask(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const meta = (value as Record<string, unknown>).productMetadata;
  return !!meta && typeof meta === 'object' && wetaskOffer((meta as Record<string, unknown>).license_sku) !== null;
}
