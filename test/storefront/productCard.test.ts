import { describe, expect, it } from 'vitest';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import ProductCard from '#theme/ProductCard.astro';
import AltProductCard from './fixtures/product-card/AltProductCard.astro';
import {
  buildProductCard,
  type ProductCardOptions,
} from '../../src/features/storefront/productCard';
import type { Product } from '../../src/features/products/db';

const product = (overrides: Partial<Product> = {}): Product => ({
  id: 42,
  public_id: 'prod_k7m2qx8vn6',
  name: 'Sample Tee',
  slug: 'sample-tee',
  description: null,
  price_cents: 2400,
  currency: 'usd',
  image_key: 'media/sample-tee.jpg',
  file_key: null,
  file_name: null,
  file_mime: null,
  file_size_bytes: null,
  stock: 7,
  active: 1,
  variant_label: null,
  weight_grams: null,
  requires_shipping: 1,
  related_ids: null,
  created_at: '2026-01-01T00:00:00Z',
  ...overrides,
});

/** Currency is a required option: the builder is pure, so it cannot read the
 *  store config to guess one. Tests state it once here. */
const cardFor = (p: Product, options: Partial<ProductCardOptions> = {}) =>
  buildProductCard(p, { currency: 'usd', ...options });

const render = async (component: unknown, model: unknown) => {
  const container = await AstroContainer.create();
  // No request, no locals. If either template or StoreImage ever needs them,
  // this call is where the contract breaks.
  return container.renderToString(component as never, { props: { card: model } });
};

describe('buildProductCard', () => {
  it('exposes the public ID, never the row ID', () => {
    const card = cardFor(product());

    expect(card.id).toBe('prod_k7m2qx8vn6');
    expect(JSON.stringify(card)).not.toContain('42');
  });

  it('exposes localized storefront copy without replacing the Chinese fallback', () => {
    const card = cardFor(product({
      description: '中文简介',
      translations_json: JSON.stringify({ en: { name: 'Sample product', description: 'English summary' } }),
    }));
    expect(card.name).toBe('Sample Tee');
    expect(card.description).toBe('中文简介');
    expect(card.translations?.name.en).toBe('Sample product');
    expect(card.translations?.description.en).toBe('English summary');
  });

  it('uses only the opening paragraph when requested, including in translations', () => {
    const software = product({
      description: '\r\n**首页简介**。\r\n \r\n下载版本与安装说明。',
      translations_json: JSON.stringify({ en: { description: 'English introduction.\\n\\nInstallation details.' } }),
    });
    const intro = cardFor(software, { introductionOnly: true });
    expect(intro.description).toBe('首页简介。');
    expect(intro.translations?.description.en).toBe('English introduction.');

    const regular = cardFor(software);
    expect(regular.description).toBe('首页简介。 下载版本与安装说明。');
    expect(regular.translations?.description.en).toBe('English introduction. Installation details.');
  });

  it('refuses a row without a public ID rather than leaking the row ID', () => {
    expect(() => cardFor(product({ public_id: null }))).toThrow(/no public_id/);
  });

  it('reports availability together with stock and paid sales counts', () => {
    expect(cardFor(product({ stock: 7 })).inStock).toBe(true);
    expect(cardFor(product({ stock: 3 })).inStock).toBe(true); // low, still purchasable
    expect(cardFor(product({ stock: 0 })).inStock).toBe(false);

    const card = cardFor(product({ stock: 7, sold: 12, display_stock: 88, display_sold: 25 }));
    expect(card.displayStock).toBe(88);
    expect(card.displaySold).toBe(25);
  });

  it('resolves original delivery to a plain URL with no ladder', () => {
    const { image } = cardFor(product(), { delivery: 'original' });

    expect(image.src).toBe('/images/media/sample-tee.jpg');
    expect(image.srcset).toBeUndefined();
  });

  it('resolves cloudflare delivery into a real srcset', () => {
    const { image } = cardFor(product(), {
      delivery: 'cloudflare',
      baseUrl: 'https://img.example.com',
      sizes: '(min-width: 1024px) 352px, 50vw',
    });

    expect(image.srcset).toContain('/cdn-cgi/image/');
    expect(image.srcset).toContain('384w');
    expect(image.sizes).toBe('(min-width: 1024px) 352px, 50vw');
    // The key itself must not survive into the model.
    expect(image.src).not.toBe('media/sample-tee.jpg');
  });

  it('falls back to the placeholder when a product has no image', () => {
    expect(cardFor(product({ image_key: null })).image.src).toBe('/placeholder.png');
  });

  it('gives the priority image the wider fallback candidate', () => {
    const options = { delivery: 'cloudflare' as const, baseUrl: 'https://img.example.com' };
    const lazy = cardFor(product(), options).image;
    const lcp = cardFor(product(), { ...options, priority: true }).image;

    expect(lazy.src).toContain('width=384');
    expect(lcp.src).toContain('width=768');
    expect(lcp.priority).toBe(true);
  });
});

describe('the store-owned product card', () => {
  it('renders from props alone', async () => {
    const html = await render(ProductCard, cardFor(product()));

    expect(html).toContain('href="/products/sample-tee"');
    expect(html).toContain('Sample Tee');
    expect(html).toContain('$24.00');
  });

  it('renders translation data for the global language switcher', async () => {
    const html = await render(ProductCard, cardFor(product({
      translations_json: JSON.stringify({ ja: { name: 'サンプル商品' } }),
    })));
    expect(html).toContain('data-product-i18n=');
    expect(html).toContain('サンプル商品');
    expect(html).toContain('data-product-default="Sample Tee"');
  });

  it('shows stock and paid sales counts', async () => {
    const soldOut = await render(ProductCard, cardFor(product({ stock: 0 })));
    const inStock = await render(ProductCard, cardFor(product({ stock: 7, sold: 12, display_stock: 88, display_sold: 25 })));

    expect(inStock).toContain('库存');
    expect(inStock).toContain('>88<');
    expect(inStock).toContain('已售');
    expect(inStock).toContain('>25<');
    expect(soldOut).not.toBe(inStock);
  });

  it('emits eager/high only for the LCP card', async () => {
    const lazy = await render(ProductCard, cardFor(product()));
    const lcp = await render(ProductCard, cardFor(product(), { priority: true }));

    expect(lazy).toContain('loading="lazy"');
    expect(lazy).toContain('fetchpriority="auto"');
    expect(lcp).toContain('loading="eager"');
    expect(lcp).toContain('fetchpriority="high"');
  });

  it('never fades the LCP image', async () => {
    // An opacity:0 element is not a valid LCP candidate, so fading a priority
    // image would undo the head start `priority` just bought.
    const lcp = await render(ProductCard, cardFor(product(), { priority: true }));

    expect(lcp).not.toContain('data-image-fade');
  });
});

describe('an independently authored card', () => {
  it('satisfies the same contract with different anatomy', async () => {
    const html = await render(AltProductCard, cardFor(product({ stock: 0 })));

    expect(html).toContain('<figure>');
    expect(html).toContain('Sold out');
    expect(html).toContain('href="/products/sample-tee"');
    // Structurally different from the default, which is the point.
    expect(html).not.toContain('reveal group');
  });
});
