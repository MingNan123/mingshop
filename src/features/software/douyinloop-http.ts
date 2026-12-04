import { limitedText } from './signing';
import { commerceMessage, DouyinLoopCommerceError, DOUYINLOOP_RETURN, merchantEnvelope } from './douyinloop';
import type { MerchantRequest } from './douyinloop-commerce';
import { minorAmount } from '../payments/waffoLedger';
import { parseCardReceipt } from './douyinloop-card-receipt';
import type { CardOrderReceipt } from './douyinloop-card-orders';

export function sameOrigin(request: Request): boolean {
  return request.headers.get('Origin') === new URL(request.url).origin;
}
export async function purchaseForm(request: Request): Promise<URLSearchParams> {
  if (!sameOrigin(request)) throw new DouyinLoopCommerceError('invalid_origin', 403);
  if (!request.headers.get('Content-Type')?.toLowerCase().startsWith('application/x-www-form-urlencoded'))
    throw new DouyinLoopCommerceError('invalid_content_type', 415);
  try { return new URLSearchParams(await limitedText(request, 8192)); }
  catch { throw new DouyinLoopCommerceError('invalid_purchase', 413); }
}
export function commerceFailure(error: unknown): Response {
  return new Response(commerceMessage(error), { status: error instanceof DouyinLoopCommerceError ? error.status : 503,
    headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' } });
}
async function rawBytes(request: Request, maximum: number): Promise<Uint8Array> {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  for (;;) {
    const { done, value } = await reader.read(); if (done) break;
    size += value.byteLength;
    if (size > maximum) { await reader.cancel(); throw new DouyinLoopCommerceError('payload_too_large', 413); }
    chunks.push(value);
  }
  const output = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.byteLength; }
  return output;
}
export function bytesBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 16384) binary += String.fromCharCode(...bytes.subarray(index, index + 16384));
  return btoa(binary);
}
export interface WebhookDependencies {
  storeId: string;
  verify: (raw: string, proof: string) => { storeId: string; mode: string; eventType: string; data: unknown };
  merchant: MerchantRequest;
  archive: (receipt: CardOrderReceipt) => Promise<void>;
}

export async function receiveDouyinLoopPayment(request: Request, deps: WebhookDependencies): Promise<Response> {
  let bytes: Uint8Array;
  try { bytes = await rawBytes(request, 128000); }
  catch { return new Response('Payload too large', { status: 413 }); }
  const proof = request.headers.get('X-Waffo-Signature') ?? '';
  let data: Record<string, unknown>;
  let eventType: string;
  try {
    // Preserve all signed bytes; do not reserialize the event or use posted
    // agent IDs as ownership. The backend verifies the same bytes again.
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const event = deps.verify(raw, proof);
    eventType = event.eventType;
    if (event.storeId !== deps.storeId || event.mode !== 'prod') return new Response('Wrong store or environment', { status: 403 });
    data = event.data && typeof event.data === 'object' ? event.data as Record<string, unknown> : {};
  } catch { return new Response('Invalid payment signature', { status: 401 }); }
  if (typeof data.orderMerchantExternalId !== 'string' || !/^dl_[a-f0-9]{32}$/.test(data.orderMerchantExternalId))
    return new Response('Unrelated order ignored', { headers: { 'Cache-Control': 'no-store' } });
  try {
    const result = merchantEnvelope(await deps.merchant('payment-event', {
      raw_event_b64: bytesBase64(bytes), waffo_signature: proof, order_card_receipt: true,
    }));
    if (result.ok !== true || !['paid', 'refund_review', 'payment_review'].includes(String(result.status))
        || !['queued', 'sent', 'not_required', 'held'].includes(String(result.delivery_status)))
      throw new DouyinLoopCommerceError('payment_not_persisted');
    if (result.status === 'paid' && result.delivery_status !== 'not_required') {
      if (!['order.completed', 'subscription.payment_succeeded'].includes(eventType) ||
          !['queued', 'sent'].includes(String(result.delivery_status)) || result.intent_id !== data.orderMerchantExternalId)
        throw new DouyinLoopCommerceError('invalid_card_payment');
      // Acknowledge only once the same issued card is durably attached to this payment.
      const card = parseCardReceipt(result.card_order);
      if (card.intent_id !== data.orderMerchantExternalId || card.payment_id !== data.paymentId ||
          card.provider_order_id !== data.orderId || card.currency !== data.currency ||
          card.amount_minor !== minorAmount(data.chargedAmount ?? data.amount, card.currency))
        throw new DouyinLoopCommerceError('card_payment_mismatch');
      await deps.archive(card);
    }
    // Queued means the backend's durable outbox owns delivery; a retry must not
    // mint a second card. This route never sends mail or creates access itself.
    return new Response('OK', { headers: { 'Cache-Control': 'no-store' } });
  } catch { return new Response('Payment delivery pending; retry required', { status: 503 }); }
}
export function returnToShop(cookie?: string): Response {
  return new Response(null, { status: 303, headers: { Location: DOUYINLOOP_RETURN, 'Cache-Control': 'no-store',
    ...(cookie ? { 'Set-Cookie': cookie } : {}) } });
}
