import { describe, expect, it } from 'vitest';
import { SOFTWARE_OFFERS, softwareOffer, paymentForSoftware } from './catalog';
import { signature, verifyBridge } from './signing';
describe('software pricing and payment classification', () => {
  it('keeps approved USD prices in integer cents', () => expect(SOFTWARE_OFFERS.map(row => row.cents)).toEqual([100,2000,5000,10000,60000]));
  it('only recurring plans use a billing period', () => expect(SOFTWARE_OFFERS.filter(row => row.period).map(row => row.period)).toEqual(['monthly','quarterly','yearly']));
  it('does not trust a name, customer metadata or unknown SKU', () => {
    expect(paymentForSoftware({ productName: '抖音任务台', orderMetadata: { license_sku: 'douyin_month' } })).toBe(false);
    expect(paymentForSoftware({ productMetadata: { license_sku: 'other' } })).toBe(false);
    expect(paymentForSoftware({ productMetadata: { license_sku: 'douyin_month' } })).toBe(true);
    expect(softwareOffer('unknown')).toBeNull();
  });
});
describe('license service authentication', () => {
  it('binds exact body, time and key', async () => {
    const secret = 'test-only-service-secret-01234567890123456789';
    const timestamp = Math.floor(Date.now()/1000), raw = '{"operation":"sso"}';
    const proof = await signature(secret,timestamp,raw);
    expect(await verifyBridge(secret,raw,String(timestamp),proof)).toBe(true);
    expect(await verifyBridge(secret,raw+' ',String(timestamp),proof)).toBe(false);
    expect(await verifyBridge(secret,raw,String(timestamp),proof,Date.now()+120000)).toBe(false);
    expect(await verifyBridge('wrong',raw,String(timestamp),proof)).toBe(false);
  });
});
