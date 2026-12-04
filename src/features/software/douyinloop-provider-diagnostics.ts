/** Safe owner diagnostics only: never returns raw provider metadata or mutates state. */
import { minorAmount } from '../payments/waffoLedger';
import { correlation } from './douyinloop-provider-drafts';
import type { DraftManifest, DraftOffer, DraftRow } from './douyinloop-provider-drafts';
import { decodeProductMetadata } from './douyinloop-provider-metadata';

const object = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const wireType = (value: unknown) => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
export function diagnosticProduct(value: unknown, manifest: DraftManifest, offer: DraftOffer, row: DraftRow, storeId: string) {
  const product = object(value);
  if (!product) return { found: false, wire_type: wireType(value) };
  const expected = { ...correlation(manifest, offer), create_nonce: row.create_nonce };
  const rawMetadata = object(product.metadata);
  let metadata: Record<string, unknown> | null = null;
  try { metadata = decodeProductMetadata(product.metadata); } catch { /* Keep invalid wire data unconfirmed. */ }
  const matches = (candidate: Record<string, unknown> | null) => !!candidate && Object.entries(expected).every(([key, value]) => candidate[key] === value);
  const prices = Array.isArray(product.prices) ? product.prices : [];
  const usd = prices.map(object).filter(price => price?.currency === 'USD');
  const amount = usd.length === 1 ? object(usd[0]?.priceInfo)?.amount : undefined;
  let priceMatches = false;
  try { priceMatches = minorAmount(amount, 'USD') === offer.amount; } catch { /* No raw amount in output. */ }
  return { found: true, id_matches: product.id === row.provider_id,
    store_matches: object(product.store)?.id === storeId, name_matches: product.name === offer.name,
    status: product.status === 'active' || product.status === 'inactive' ? product.status : 'other',
    status_wire_type: wireType(product.status), metadata_wire_type: wireType(product.metadata),
    metadata_decode_valid: !!metadata, metadata_raw_object_keys_match: matches(rawMetadata),
    metadata_required_keys_match: matches(metadata), metadata_json_object_keys_match: typeof product.metadata === 'string' && matches(metadata),
    metadata_nonce_matches: metadata?.create_nonce === row.create_nonce,
    price_wire_type: wireType(product.prices), price_currency_count: prices.length,
    usd_price_count: usd.length, amount_wire_type: wireType(amount), price_matches: priceMatches,
    created_at_valid: typeof product.createdAt === 'string' && Number.isFinite(Date.parse(product.createdAt)) };
}
export function diagnosticInventory(value: unknown, manifest: DraftManifest, offer: DraftOffer, row: DraftRow, storeId: string) {
  const response = object(value), data = object(response?.data);
  const onetime = Array.isArray(data?.onetimeProducts) ? data.onetimeProducts : [];
  const subscriptions = Array.isArray(data?.subscriptionProducts) ? data.subscriptionProducts : [];
  const matching = onetime.filter(item => object(item)?.id === row.provider_id);
  return { graphql_error_count: Array.isArray(response?.errors) ? response.errors.length : 0,
    data_present: !!data, onetime_list_wire_type: wireType(data?.onetimeProducts),
    subscription_list_wire_type: wireType(data?.subscriptionProducts),
    onetime_count_matches_length: Number.isSafeInteger(data?.onetimeProductsCount) && data?.onetimeProductsCount === onetime.length,
    subscription_count_matches_length: Number.isSafeInteger(data?.subscriptionProductsCount) && data?.subscriptionProductsCount === subscriptions.length,
    existing_id_occurrences: matching.length,
    product: diagnosticProduct(matching.length === 1 ? matching[0] : null, manifest, offer, row, storeId) };
}
export function diagnosticFailure(error: unknown) {
  const row = object(error);
  return { failed: true, kind: row?.name === 'TimeoutError' || row?.name === 'AbortError' ? 'timeout' :
    row?.name === 'WaffoPancakeError' ? 'sdk_error' : 'provider_unconfirmed',
    http_status: Number.isInteger(row?.status) && Number(row?.status) >= 100 && Number(row?.status) <= 599 ? Number(row?.status) : null };
}
