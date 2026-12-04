/** Waffo's GraphQL JSON scalar can be serialized as a JSON string. */
import { ProviderDraftError } from './douyinloop-provider-drafts';

export const PRODUCT_METADATA_MAX_BYTES = 32 * 1024;
function plainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}
export function decodeProductMetadata(value: unknown): Record<string, unknown> {
  // Unrelated store products may have no metadata. Empty correlation still
  // cannot satisfy any known draft's required keys or nonce.
  if (value === null || value === undefined) return {};
  try {
    if (typeof value !== 'string' && !plainObject(value)) throw new Error();
    const raw = typeof value === 'string' ? value : JSON.stringify(value);
    if (typeof raw !== 'string' || new TextEncoder().encode(raw).byteLength > PRODUCT_METADATA_MAX_BYTES)
      throw new Error();
    const decoded: unknown = JSON.parse(raw);
    if (!plainObject(decoded)) throw new Error();
    return decoded;
  } catch {
    // Never include the provider value, nonce or decoder message in an error.
    throw new ProviderDraftError('provider_unconfirmed');
  }
}
