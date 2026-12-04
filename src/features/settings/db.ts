import type { D1Database } from '@cloudflare/workers-types';
import { normalizeTimeZone } from './timeZone';
import {
  parseRuntimeShippingConfig,
  type ParsedRuntimeShippingConfig,
} from '../shipping/settings';
import { defaultWeightUnit, isWeightUnit, type WeightUnit } from '../shipping/weight';
import { enabledStablecoinProfiles, parseStablecoinProfiles } from '../payments/stablecoin-networks';

/** Runtime settings stored in D1. */
export type SettingKey =
  | 'setup_complete' | 'store_name' | 'time_zone' | 'stripe_webhook_secret'
  | 'payment_methods_disabled' | 'cart_enabled' | 'buy_now_enabled' | 'search_provider'
  | 'discounts_enabled' | 'tax_enabled' | 'accounts_enabled' | 'image_optimize'
  | 'image_delivery' | 'shipping_enabled' | 'shipping_config' | 'weight_unit'
  | 'ship_from' | 'parcel_default' | 'admin_password_hash' | 'email_enabled'
  | 'email_provider' | 'logo_image_key' | 'home_page' | 'announcement'
  | 'announcement_href' | 'email_from' | 'store_url' | 'email_from_name'
  | 'email_notify_to' | 'admin_recovery_email' | 'turnstile_enabled' | 'turnstile_site_key'
  | 'payment_provider' | 'lightning_backend' | 'lnbits_url' | 'phoenixd_url'
  | 'opennode_api_url' | 'alipay_payment_url' | 'wechatpay_payment_url'
  | 'usdc_address' | 'usdc_network' | 'usdt_address' | 'usdt_network'
  | `stablecoin_${string}` | `enc:${string}`;

export type FeatureKey = 'cart_enabled' | 'buy_now_enabled';
export type StoredPaymentProvider = 'stripe' | 'waffo' | 'lightning' | 'opennode' | 'alipay' | 'wechatpay' | 'usdc' | 'usdt';

export interface StoreSettings {
  setupComplete: boolean; storeName: string | null; timeZone: string | null; stripeWebhookSecret: string | null;
  disabledPaymentMethods: string[]; cartEnabled: boolean; buyNowEnabled: boolean; searchProvider: 'fts' | 'vector' | null;
  configuredSecrets: string[]; emailEnabled: boolean; emailProvider: 'resend' | 'cloudflare'; logoImageKey: string | null;
  homePage: string | null; announcement: string | null; announcementHref: string | null; emailFrom: string | null;
  emailFromName: string | null; emailNotifyTo: string | null; adminRecoveryEmail: string | null; discountsEnabled: boolean | null; taxEnabled: boolean | null;
  accountsEnabled: boolean | null; imageOptimize: boolean | null; imageDelivery: 'original' | 'cloudflare'; shippingEnabled: boolean | null;
  shippingConfig: ParsedRuntimeShippingConfig; weightUnit: WeightUnit; turnstileEnabled: boolean; turnstileSiteKey: string | null;
  paymentProvider: StoredPaymentProvider; lightningBackend: 'phoenixd' | 'lnbits'; lnbitsUrl: string | null; phoenixdUrl: string | null;
  opennodeApiUrl: string | null; alipayPaymentUrl: string | null; wechatpayPaymentUrl: string | null;
  usdcAddress: string | null; usdcNetwork: string | null; usdtAddress: string | null; usdtNetwork: string | null;
  usdcAutoVerifyReady: boolean; usdtAutoVerifyReady: boolean;
}

export async function getSetting(db: D1Database, key: SettingKey): Promise<string | null> {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first<{ value: string }>();
  return row?.value ?? null;
}
export function settingStatement(db: D1Database, key: SettingKey, value: string | null | undefined) {
  if (value == null || value === '') return db.prepare('DELETE FROM settings WHERE key = ?').bind(key);
  return db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`).bind(key, value);
}

export async function setSetting(db: D1Database, key: SettingKey, value: string | null | undefined): Promise<void> {
  await settingStatement(db, key, value).run();
}
export const STORE_SETTINGS_SQL = 'SELECT key, value FROM settings';
export async function getStoreSettings(db: D1Database): Promise<StoreSettings> {
  const { results } = await db.prepare(STORE_SETTINGS_SQL).all<{ key: string; value: string }>();
  return parseStoreSettings(results ?? []);
}
export function parseStoreSettings(results: Array<{ key: string; value: string }>): StoreSettings {
  const map = new Map((results ?? []).map((r) => [r.key, r.value]));
  const configuredSecrets = (results ?? []).filter((r) => r.key.startsWith('enc:') && r.value).map((r) => r.key.slice(4));
  const secretSet = new Set(configuredSecrets);
  const networkJson = map.get('stablecoin_networks_json');
  const profiles = parseStablecoinProfiles(networkJson);
  const enabledProfiles = enabledStablecoinProfiles(profiles);
  const profileReady = (coin: 'usdc' | 'usdt') => enabledProfiles.some((profile) => {
    if (profile.token !== coin) return false;
    if (profile.kind !== 'tron') return true;
    try {
      const host = new URL(profile.endpoint).host.toLowerCase();
      return host !== 'api.trongrid.io' || secretSet.has('trongrid_api_key');
    } catch {
      return false;
    }
  });
  const firstProfile = (coin: 'usdc' | 'usdt') => enabledProfiles.find((p) => p.token === coin) ?? null;

  // Legacy single-network fallback keeps an existing installation operable until
  // the merchant saves the new multi-network settings page once.
  const evmReady = (coin: 'usdc' | 'usdt') => {
    const rpc = map.get(`stablecoin_${coin}_rpc_url`) ?? '';
    const token = map.get(`stablecoin_${coin}_token_address`) ?? '';
    const receive = map.get(`${coin}_address`) ?? '';
    return /^https:\/\//i.test(rpc) && /^0x[0-9a-fA-F]{40}$/.test(token) && /^0x[0-9a-fA-F]{40}$/.test(receive);
  };
  const tronReady = () => {
    const base = map.get('stablecoin_usdt_tron_base_url') ?? 'https://api.trongrid.io';
    const token = map.get('stablecoin_usdt_tron_token_address') ?? '';
    const receive = map.get('usdt_address') ?? '';
    const tronAddress = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;
    let host = '';
    try { host = new URL(base).host.toLowerCase(); } catch { return false; }
    const needsKey = host === 'api.trongrid.io';
    return /^https:\/\//i.test(base) && tronAddress.test(token) && tronAddress.test(receive) && (!needsKey || secretSet.has('trongrid_api_key'));
  };
  const usdtMode = map.get('stablecoin_usdt_mode') === 'tron' ? 'tron' : 'evm';
  const hasProfiles = !!networkJson;
  const usdcProfile = firstProfile('usdc');
  const usdtProfile = firstProfile('usdt');

  return {
    setupComplete: map.get('setup_complete') === '1', storeName: map.get('store_name') ?? null,
    timeZone: normalizeTimeZone(map.get('time_zone')), stripeWebhookSecret: map.get('stripe_webhook_secret') ?? null,
    disabledPaymentMethods: (map.get('payment_methods_disabled') ?? '').split(',').map((s) => s.trim()).filter((s) => s && s !== 'demo'),
    cartEnabled: map.get('cart_enabled') !== '0', buyNowEnabled: map.get('buy_now_enabled') !== '0',
    searchProvider: map.get('search_provider') === 'vector' ? 'vector' : map.get('search_provider') === 'fts' ? 'fts' : null,
    configuredSecrets,
    emailEnabled: map.get('email_enabled') !== '0', emailProvider: map.get('email_provider') === 'cloudflare' ? 'cloudflare' : 'resend',
    logoImageKey: map.get('logo_image_key') ?? null, homePage: map.get('home_page') ?? null, announcement: map.get('announcement') ?? null,
    announcementHref: map.get('announcement_href') ?? null, emailFrom: map.get('email_from') ?? null, emailFromName: map.get('email_from_name') ?? null,
    emailNotifyTo: map.get('email_notify_to') ?? null, adminRecoveryEmail: map.get('admin_recovery_email') ?? null,
    discountsEnabled: map.get('discounts_enabled') == null ? null : map.get('discounts_enabled') === '1',
    taxEnabled: map.get('tax_enabled') == null ? null : map.get('tax_enabled') === '1', accountsEnabled: map.get('accounts_enabled') == null ? null : map.get('accounts_enabled') === '1',
    imageOptimize: map.get('image_optimize') == null ? null : map.get('image_optimize') === '1', imageDelivery: map.get('image_delivery') === 'cloudflare' ? 'cloudflare' : 'original',
    shippingEnabled: map.get('shipping_enabled') == null ? null : map.get('shipping_enabled') === '1', shippingConfig: parseRuntimeShippingConfig(map.get('shipping_config')),
    weightUnit: isWeightUnit(map.get('weight_unit')) ? (map.get('weight_unit') as WeightUnit) : defaultWeightUnit(normalizeTimeZone(map.get('time_zone'))),
    turnstileEnabled: map.get('turnstile_enabled') === '1', turnstileSiteKey: map.get('turnstile_site_key') ?? null,
    paymentProvider:
      map.get('payment_provider') === 'waffo'
        ? 'waffo'
        : map.get('payment_provider') === 'usdc'
          ? 'usdc'
          : 'usdt',
    lightningBackend: map.get('lightning_backend') === 'lnbits' ? 'lnbits' : 'phoenixd', lnbitsUrl: map.get('lnbits_url') ?? null,
    phoenixdUrl: map.get('phoenixd_url') ?? null, opennodeApiUrl: map.get('opennode_api_url') ?? null,
    alipayPaymentUrl: map.get('alipay_payment_url') ?? null, wechatpayPaymentUrl: map.get('wechatpay_payment_url') ?? null,
    usdcAddress: usdcProfile?.receiveAddress ?? map.get('usdc_address') ?? null,
    usdcNetwork: usdcProfile?.label ?? map.get('usdc_network') ?? null,
    usdtAddress: usdtProfile?.receiveAddress ?? map.get('usdt_address') ?? null,
    usdtNetwork: usdtProfile?.label ?? map.get('usdt_network') ?? null,
    usdcAutoVerifyReady: hasProfiles ? profileReady('usdc') : evmReady('usdc'),
    usdtAutoVerifyReady: hasProfiles ? profileReady('usdt') : (usdtMode === 'tron' ? tronReady() : evmReady('usdt')),
  };
}
export async function setFeatureEnabled(db: D1Database, key: FeatureKey, enabled: boolean): Promise<void> { await setSetting(db, key, enabled ? null : '0'); }
export async function setPaymentMethodDisabled(db: D1Database, method: string, disabled: boolean): Promise<void> {
  if (method === 'demo') return;
  const current = (await getSetting(db, 'payment_methods_disabled')) ?? '';
  const set = new Set(current.split(',').map((s) => s.trim()).filter((s) => s && s !== 'demo'));
  if (disabled) set.add(method); else set.delete(method);
  await setSetting(db, 'payment_methods_disabled', [...set].join(','));
}
