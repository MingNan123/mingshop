import { describe, expect, it } from 'vitest';
import { purchaseUrl } from './purchaseLink';
import { parseProductForm } from './form';
import { buildProductCard } from '../storefront/productCard';
import type { Product } from './db';

describe('dedicated product purchase links', () => {
  it('accepts package pages and normal HTTPS destinations', () => {
    expect(purchaseUrl('/software/example')).toBe('/software/example');
    expect(purchaseUrl('https://shop.example/software/example')).toBe('https://shop.example/software/example');
  });
  it('rejects executable schemes, credentials and protocol-relative destinations', () => {
    for (const input of ['javascript:alert(1)','data:text/html,test','http://shop.example/','//other.example/','/\\other.example','https://user:password@other.example','https://shop.example/\npath']) {
      expect(purchaseUrl(input)).toBeNull();
    }
  });
  it('validates the admin form without silently converting a link product to normal checkout', () => {
    const form = new FormData();
    form.set('name','Package entry'); form.set('price','1'); form.set('stock','0');
    form.set('purchase_url','javascript:alert(1)');
    expect('error' in parseProductForm(form)).toBe(true);
    form.set('purchase_url','/software/example');
    const parsed = parseProductForm(form);
    expect('data' in parsed && parsed.data.purchase_url).toBe('/software/example');
  });
  it('shows a package starting price without reporting a link entry as sold out', () => {
    const product = { id:1,public_id:'prod_0123456789',name:'Package entry',slug:'package-entry',description:null,price_cents:100,stock:0,image_key:null,purchase_url:'/software/example' } as Product;
    const card = buildProductCard(product,{currency:'usd'});
    expect(card.inStock).toBe(true);
    expect(card.formattedPrice).toBe('$1.00 起');
    expect(card.href).toBe('/products/package-entry');
  });
});
