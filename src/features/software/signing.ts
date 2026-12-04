/** Small service-to-service protocol, separate from shopper and Waffo credentials. */
export async function signature(secret: string, timestamp: number, raw: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const bytes = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${timestamp}.${raw}`));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}
export async function verifyBridge(secret: string, raw: string, time: string | null, proof: string | null, clock = Date.now()): Promise<boolean> {
  if (secret.length < 32 || !time || !/^\d{10}$/.test(time) || !proof || !/^[a-f0-9]{64}$/.test(proof) || Math.abs(clock / 1000 - Number(time)) > 60) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const bytes = Uint8Array.from(proof.match(/../g)!, value => parseInt(value, 16));
  return crypto.subtle.verify('HMAC', key, bytes, new TextEncoder().encode(`${time}.${raw}`));
}

/** Bounded buffering for small authenticated JSON and signature-sensitive bodies. */
export async function limitedText(request: Pick<Request, 'body'>, limit = 16384): Promise<string> {
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];let size = 0;
  for (;;) {
    const result = await reader.read();if (result.done) break;
    size += result.value.byteLength;
    if (size > limit) { await reader.cancel();throw new Error('Payload too large'); }
    chunks.push(result.value);
  }
  const body = new Uint8Array(size);let offset = 0;
  for (const part of chunks) { body.set(part,offset);offset += part.byteLength; }
  return new TextDecoder('utf-8',{fatal:true}).decode(body);
}
