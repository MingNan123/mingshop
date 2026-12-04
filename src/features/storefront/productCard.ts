import type { Product } from '../products/db';
import { purchaseUrl } from '../products/purchaseLink';
import { productImageSources, type ImageDelivery } from '../products/image';
import { requirePublicId } from '../catalog/serialize';
import { stockState } from '../products/stock';
import { markdownExcerpt } from '../pages/markdown';
import { formatMoney } from '../../money';
import type { ProductCardModel, StorefrontImage } from './models';
import { parseProductTranslations } from '../products/translations';

export interface StorefrontImageOptions {
  baseUrl?: string;
  delivery?: ImageDelivery;
  sizes?: string;
  priority?: boolean;
}

export function buildStorefrontImage(imageKey: string | null, alt: string, options: StorefrontImageOptions = {}): StorefrontImage {
  const priority = options.priority ?? false;
  const sources = productImageSources(imageKey, { baseUrl: options.baseUrl, delivery: options.delivery, usage: priority ? 'detail' : 'card', sizes: options.sizes });
  return { src: sources.src, ...(sources.srcset ? { srcset: sources.srcset } : {}), ...(sources.sizes ? { sizes: sources.sizes } : {}), alt, priority };
}

export interface ProductCardOptions extends StorefrontImageOptions {
  currency: string;
  introductionOnly?: boolean;
}

export function buildProductCard(product: Product, options: ProductCardOptions): ProductCardModel {
  const translations = parseProductTranslations(product.translations_json);
  const linked = Boolean(purchaseUrl(product.purchase_url));
  function cardDescription(markdown: string): string {
    const text = markdown.replace(/\\n\\n/g, '\n\n');
    const preview = options.introductionOnly ? text.trim().split(/\r?\n[ \t]*\r?\n/, 1)[0] : text;
    return markdownExcerpt(preview, 160);
  }
  return {
    id: requirePublicId(product.public_id, product.id, 'product'),
    ...(linked ? { linkedPurchase: true } : {}),
    name: product.name,
    description: product.description == null ? null : cardDescription(product.description),
    translations: {
      name: Object.fromEntries(Object.entries(translations).flatMap(([locale, value]) => value.name ? [[locale, value.name]] : [])),
      description: Object.fromEntries(Object.entries(translations).flatMap(([locale, value]) => value.description ? [[locale, cardDescription(value.description)]] : [])),
    },
    href: `/products/${product.slug}`,
    image: buildStorefrontImage(product.image_key, product.name, options),
    formattedPrice: formatMoney(product.price_cents, options.currency) + (linked ? ' 起' : ''),
    inStock: linked || stockState(product.stock) !== 'out',
    displayStock: product.display_stock ?? product.stock,
    displaySold: product.display_sold ?? product.sold ?? 0,
    billingInterval: product.billing_interval ?? null,
  };
}
