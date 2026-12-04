import type { ProductFields } from './db';
import { purchaseUrl } from './purchaseLink';
import { toMinorUnits } from '../../money';
import { toGrams, type WeightUnit } from '../shipping/weight';
import { productTranslationsFromForm } from './translations';

export interface ProductFormOptions {
  /** Admin's display unit. Storage is always grams. */
  unit?: WeightUnit;
  /**
   * True when at least one enabled zone prices by weight with no flat fallback —
   * i.e. when a missing weight would make this product unsellable. The merchant is
   * told at the field rather than discovering it as lost checkouts.
   */
  requireWeight?: boolean;
}

/**
 * Parse + validate the scalar product form fields. Prices arrive in major units
 * (e.g. dollars) and are stored as integer minor units, scaled by the product's
 * currency (×100 for USD, ×1 for JPY). Weight arrives in the store's display unit
 * and is stored as integer grams. The image upload is handled by the endpoint, not
 * here. Returns either the clean fields or a user-facing error.
 */
export function parseProductForm(
  form: FormData,
  options: ProductFormOptions = {},
): { data: ProductFields } | { error: string } {
  const { unit = 'g', requireWeight = false } = options;

  const name = String(form.get('name') ?? '').trim();
  if (!name) return { error: 'Name is required.' };

  const price = Number(String(form.get('price') ?? '').trim());
  if (!Number.isFinite(price) || price < 0) {
    return { error: 'Price must be a non-negative number.' };
  }

  const stock = Number(String(form.get('stock') ?? '0').trim());
  if (!Number.isInteger(stock) || stock < 0) {
    return { error: 'Stock must be a non-negative whole number.' };
  }
  const display_stock = Number(String(form.get('display_stock') ?? '0').trim());
  const display_sold = Number(String(form.get('display_sold') ?? '0').trim());
  if (!Number.isInteger(display_stock) || display_stock < 0 || !Number.isInteger(display_sold) || display_sold < 0) {
    return { error: 'Storefront stock and sold counts must be non-negative whole numbers.' };
  }

  const currency = String(form.get('currency') ?? 'usd').trim().toLowerCase() || 'usd';
  // Scale by the chosen currency's minor units (so 1000 JPY stores as 1000, not 100000).
  const price_cents = toMinorUnits(price, currency);
  const description = String(form.get('description') ?? '').trim() || null;
  const requestedPurchaseUrl = String(form.get('purchase_url') ?? '').trim();
  const purchase_url = purchaseUrl(requestedPurchaseUrl);
  if (requestedPurchaseUrl && !purchase_url) return { error: '购买链接须为 HTTPS 地址或站内路径，不能包含账号、密码或空白字符。' };
  const translations_json = productTranslationsFromForm(form);
  // Unchecked checkboxes submit nothing, so absence means inactive.
  const active = form.get('active') != null ? 1 : 0;
  const requires_shipping = form.get('requires_shipping') != null ? 1 : 0;
  const collect_email = form.get('collect_email') != null ? 1 : 0;
  const collect_name = form.get('collect_name') != null ? 1 : 0;
  const collect_virtual_region = form.get('collect_virtual_region') != null ? 1 : 0;

  const parsedWeight = toGrams(String(form.get('weight') ?? ''), unit);
  let weight_grams: number | null = null;
  if (parsedWeight.status === 'ok') {
    weight_grams = parsedWeight.grams;
  } else if (parsedWeight.status === 'error') {
    return { error: weightFieldError(parsedWeight.reason, unit) };
  } else if (requireWeight && requires_shipping === 1 && active === 1) {
    return {
      error:
        'This product needs a shipping weight: every shipping zone prices by weight, ' +
        'so without one it cannot be purchased.',
    };
  }

  return {
    data: { name, description, purchase_url, translations_json, price_cents, currency, stock, display_stock, display_sold, active, weight_grams, requires_shipping, collect_email, collect_name, collect_virtual_region },
  };
}

function weightFieldError(
  reason: 'not_number' | 'negative' | 'precision' | 'over_limit',
  unit: WeightUnit,
): string {
  switch (reason) {
    case 'negative':
      return 'Weight cannot be negative.';
    case 'precision':
      return `Weight has too many decimal places for ${unit}.`;
    case 'over_limit':
      return 'Weight is too heavy for parcel shipping.';
    default:
      return 'Weight must be a number.';
  }
}
