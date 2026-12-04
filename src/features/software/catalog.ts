export const SOFTWARE_OFFERS = [
  { sku: 'douyin_trial', plan: 'trial', name: '抖音任务台 · 一天体验卡', cents: 100, period: null, label: '一次性购买 · 体验一天' },
  { sku: 'douyin_month', plan: 'month', name: '抖音任务台 · 月度订阅', cents: 2000, period: 'monthly', label: '每月自动续订' },
  { sku: 'douyin_quarter', plan: 'quarter', name: '抖音任务台 · 季度订阅', cents: 5000, period: 'quarterly', label: '每三个月自动续订' },
  { sku: 'douyin_year', plan: 'year', name: '抖音任务台 · 年度订阅', cents: 10000, period: 'yearly', label: '每年自动续订' },
  { sku: 'douyin_permanent', plan: 'permanent', name: '抖音任务台 · 永久卡', cents: 60000, period: null, label: '一次性购买 · 永久授权' },
] as const;
export type SoftwareSku = typeof SOFTWARE_OFFERS[number]['sku'];
export const LICENSE_ORIGIN = 'https://douyin.mingshop123.com';
export const WAFFO_STORE_ID = 'STO_3aQjdX3r1JlxBvivhCmD5n';
export function softwareOffer(value: unknown) {
  return SOFTWARE_OFFERS.find(offer => offer.sku === value) ?? null;
}
export function paymentForSoftware(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const data = value as Record<string, unknown>;
  const meta = data.productMetadata;
  return !!meta && typeof meta === 'object' && softwareOffer((meta as Record<string, unknown>).license_sku) !== null;
}
