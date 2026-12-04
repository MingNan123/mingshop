import { describe, expect, it } from 'vitest';
import { SOFTWARE_OFFERS } from './catalog';
import { WETASK_OFFERS, wetaskOffer, paymentForWetask } from './wetask';
import { parseWetaskDelivery, wetaskCardEmail } from './wetask-delivery';

describe('independent WeTask sales', () => {
  it('uses the existing five price and renewal schedules without Douyin fulfillment', () => {
    expect(WETASK_OFFERS.map(row => [row.plan, row.cents, row.period])).toEqual(SOFTWARE_OFFERS.map(row => [row.plan, row.cents, row.period]));
    expect(wetaskOffer('douyin_month')).toBeNull();
    expect(paymentForWetask({ orderMetadata: { license_sku: 'wetask_month' } })).toBe(false);
    expect(paymentForWetask({ productMetadata: { license_sku: 'douyin_month' } })).toBe(false);
    expect(paymentForWetask({ productMetadata: { license_sku: 'wetask_month' } })).toBe(true);
  });
  const delivery = { id: 'delivery-fixture', token: 'test-only-lease-token-0123456789', to: 'buyer@example.invalid',
    code: 'WT-M-0123-4567-89AB-CDEF-0123-4567-89AB-CDEF', plan: 'month', label: '微任务月卡', attempt: 1 };
  it('binds the actual signed payment buyer and plan before emailing a card', () => {
    expect(parseWetaskDelivery(delivery, 'wetask_month', 'buyer@example.invalid').plan).toBe('month');
    expect(() => parseWetaskDelivery(delivery, 'wetask_year', 'buyer@example.invalid')).toThrow();
    expect(() => parseWetaskDelivery(delivery, 'wetask_month', 'other@example.invalid')).toThrow();
    expect(() => parseWetaskDelivery({ ...delivery, code: '<script>bad</script>' }, 'wetask_month', delivery.to)).toThrow();
  });
  it('keeps the email idempotency key stable across delivery lease retries', () => {
    const first = wetaskCardEmail(parseWetaskDelivery(delivery, 'wetask_month', delivery.to));
    const retried = wetaskCardEmail(parseWetaskDelivery({ ...delivery, token: 'another-test-only-lease-token' }, 'wetask_month', delivery.to));
    expect(first.idempotencyKey).toBe(retried.idempotencyKey);
    expect(first.text).toContain('https://license.mingshop123.com/login');
    expect(first.text).not.toContain('douyin');
  });
});
