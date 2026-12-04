/** Temporary customer purchase capability; never an administrator credential. */
import type { D1Database } from '@cloudflare/workers-types';
import { env } from 'cloudflare:workers';
import { decryptSecret, encryptSecret } from '../secrets/crypto';
import { DouyinLoopCommerceError } from './douyinloop';
import { canonical, DRAFT_NAMESPACE, hash } from './douyinloop-provider-drafts';
import type { DraftRow } from './douyinloop-provider-drafts';
import { providerRows, readProviderManifest } from './douyinloop-provider-drafts-db';

export const CUSTOMER_LAUNCH_KEY = 'maintenance:douyinloop-customer-launch:v1';
export const CUSTOMER_INPUT_PREFIX = 'maintenance:douyinloop-customer-launch:input:v1:';
export const CUSTOMER_ARTIFACT_PREFIX = 'maintenance:douyinloop-customer-launch:artifact:v1:';
export const ACCEPTANCE_PERMIT_KEY = 'private:douyinloop-customer-acceptance:v1';
export const ACCEPTANCE_COOKIE = '__Host-douyinloop_acceptance';
export const ACCEPTANCE_PRODUCT = 'dl26_customer_day';
export interface ArtifactJob { request_id: string; source_sha256: string; manifest_sha256: string; }
export interface ResolvedAcceptance {
  request_id: string; product_id: 'dl26_customer_day'; merchant_order_id: string;
  buyer_email: string; buyer_email_sha256: string; source_sha256: string; manifest_sha256: string;
  issued_at: number; expires_at: number;
  /** Internal DB generation fence; never include in any shopper DTO. */
  storage_fence: string;
}
interface PermitRecord extends Omit<ResolvedAcceptance, 'buyer_email' | 'storage_fence'> {
  version: 1; state: 'open' | 'closed'; token_sha256: string; buyer_email_secret: string;
  rows_sha256: string; artifact_key: string;
}
function fail(): never { throw new DouyinLoopCommerceError('invalid_acceptance', 403); }
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail();
  return value as Record<string, unknown>;
}
export function normalizedBuyerEmail(value: unknown): string {
  if (typeof value !== 'string') fail();
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(email)) fail();
  return email;
}
export async function textSHA256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
export async function customerRowsFingerprint(rows: DraftRow[]): Promise<string> {
  return hash(rows.map(row => ({ offer_id: row.offer_id, state: row.state,
    provider_id: row.provider_id, create_nonce: row.create_nonce }))
    .sort((a, b) => a.offer_id < b.offer_id ? -1 : a.offer_id > b.offer_id ? 1 : 0));
}
function kek(): string {
  if (!env.SECRETS_KEK || env.SECRETS_KEK.length < 32) throw new DouyinLoopCommerceError('shop_credentials_unavailable');
  return env.SECRETS_KEK;
}
export async function buildPrivateArtifact(job: ArtifactJob, kind: 'provider_mapping_v2' | 'launch_evidence_v1' | 'acceptance_permit',
    payload: unknown, createdAt: number, expiresAt: number) {
  if (!/^[a-f0-9]{32}$/.test(job.request_id)) fail();
  const digest = await hash(payload), key = CUSTOMER_ARTIFACT_PREFIX + job.request_id;
  return { key, digest, value: canonical({ version: 1, kind, request_id: job.request_id,
    source_sha256: job.source_sha256, manifest_sha256: job.manifest_sha256,
    created_at: createdAt, expires_at: expiresAt, payload_sha256: digest, payload }) };
}
export async function savePrivateArtifact(db: D1Database, artifact: { key: string; value: string }) {
  const changed = await db.prepare('INSERT INTO settings(key,value) VALUES(?,?) RETURNING key').bind(artifact.key, artifact.value).first();
  if (!changed) fail();
}
export async function openAcceptancePermit(db: D1Database, job: ArtifactJob & { acceptance_email_sha256: string; rows_sha256: string },
    runningJob: string, at = Math.floor(Date.now() / 1000)) {
  if (await db.prepare('SELECT value FROM settings WHERE key=?').bind(ACCEPTANCE_PERMIT_KEY).first())
    throw new DouyinLoopCommerceError('acceptance_already_issued', 409);
  const inputKey = CUSTOMER_INPUT_PREFIX + job.request_id;
  const input = await db.prepare('SELECT value FROM settings WHERE key=?').bind(inputKey).first<{ value: string }>();
  if (!input || input.value.length > 2048) fail();
  const body = record(JSON.parse(input.value));
  if (Object.keys(body).sort().join(',') !== 'buyer_email,request_id,version' || body.version !== 1 || body.request_id !== job.request_id) fail();
  const email = normalizedBuyerEmail(body.buyer_email);
  if (await textSHA256(email) !== job.acceptance_email_sha256) fail();
  const token = [...crypto.getRandomValues(new Uint8Array(32))].map(byte => byte.toString(16).padStart(2, '0')).join('');
  const expires = at + 3600, merchant = crypto.randomUUID().replaceAll('-', '');
  const payload = { url: 'https://mingshop123.com/software/douyinloop?acceptance=' + token,
    expires_at: expires, merchant_order_id: merchant, buyer_email_sha256: job.acceptance_email_sha256 };
  const artifact = await buildPrivateArtifact(job, 'acceptance_permit', payload, at, expires);
  const permit: PermitRecord = { version: 1, state: 'open', request_id: job.request_id, token_sha256: await textSHA256(token),
    product_id: ACCEPTANCE_PRODUCT, merchant_order_id: merchant,
    buyer_email_secret: await encryptSecret(kek(), email), buyer_email_sha256: job.acceptance_email_sha256,
    source_sha256: job.source_sha256, manifest_sha256: job.manifest_sha256, rows_sha256: job.rows_sha256,
    issued_at: at, expires_at: expires, artifact_key: artifact.key };
  // All three statements share the reviewed input and running-job CAS guards.
  // No raw email is copied to the permit, terminal job, artifact or console.
  const guard = 'EXISTS(SELECT 1 FROM settings WHERE key=? AND value=?) AND EXISTS(SELECT 1 FROM settings WHERE key=? AND value=?)';
  const args = [inputKey, input.value, CUSTOMER_LAUNCH_KEY, runningJob];
  const results = await db.batch([
    db.prepare('INSERT INTO settings(key,value) SELECT ?,? WHERE ' + guard).bind(ACCEPTANCE_PERMIT_KEY, canonical(permit), ...args),
    db.prepare('INSERT INTO settings(key,value) SELECT ?,? WHERE ' + guard).bind(artifact.key, artifact.value, ...args),
    db.prepare('DELETE FROM settings WHERE key=? AND value=? AND EXISTS(SELECT 1 FROM settings WHERE key=? AND value=?)')
      .bind(inputKey, input.value, CUSTOMER_LAUNCH_KEY, runningJob),
  ]);
  if (results.some(result => result.meta.changes !== 1)) fail();
  return artifact;
}
/** Rotate only an expired, never-submitted capability for the same order. */
export async function renewAcceptancePermit(db: D1Database,
    job: ArtifactJob & { acceptance_email_sha256: string; rows_sha256: string }, runningJob: string,
    at = Math.floor(Date.now() / 1000)) {
  const current = await db.prepare('SELECT value FROM settings WHERE key=?').bind(ACCEPTANCE_PERMIT_KEY).first<{ value: string }>();
  if (!current || current.value.length > 8192) fail();
  const prior = record(JSON.parse(current.value)) as unknown as PermitRecord;
  if (prior.version !== 1 || prior.state !== 'open' || prior.product_id !== ACCEPTANCE_PRODUCT ||
      !/^[a-f0-9]{32}$/.test(prior.request_id) || !/^[a-f0-9]{32}$/.test(prior.merchant_order_id) ||
      prior.request_id === job.request_id || prior.artifact_key !== CUSTOMER_ARTIFACT_PREFIX + prior.request_id ||
      !/^[a-f0-9]{64}$/.test(prior.token_sha256) || !equalDigest(job.acceptance_email_sha256, prior.buyer_email_sha256) ||
      prior.source_sha256 !== job.source_sha256 || prior.manifest_sha256 !== job.manifest_sha256 || prior.rows_sha256 !== job.rows_sha256 ||
      !Number.isSafeInteger(at) || !Number.isSafeInteger(prior.issued_at) || !Number.isSafeInteger(prior.expires_at) ||
      prior.issued_at <= 0 || prior.expires_at <= prior.issued_at || prior.expires_at > prior.issued_at + 3600 || prior.expires_at > at ||
      typeof prior.buyer_email_secret !== 'string' || prior.buyer_email_secret.length > 4096) fail();
  if (await db.prepare('SELECT 1 FROM douyinloop_checkout_sessions WHERE merchant_order_id=?').bind(prior.merchant_order_id).first()) fail();
  const email = normalizedBuyerEmail(await decryptSecret(kek(), prior.buyer_email_secret));
  if (!equalDigest(await textSHA256(email), prior.buyer_email_sha256)) fail();
  const token = [...crypto.getRandomValues(new Uint8Array(32))].map(byte => byte.toString(16).padStart(2, '0')).join('');
  const expires = at + 3600;
  const payload = { url: 'https://mingshop123.com/software/douyinloop?acceptance=' + token,
    expires_at: expires, merchant_order_id: prior.merchant_order_id, buyer_email_sha256: prior.buyer_email_sha256 };
  const artifact = await buildPrivateArtifact(job, 'acceptance_permit', payload, at, expires);
  const renewed: PermitRecord = { ...prior, request_id: job.request_id, token_sha256: await textSHA256(token),
    issued_at: at, expires_at: expires, artifact_key: artifact.key };
  // Insert the immutable artifact first: both statements can use the unchanged
  // old-record/job/no-checkout guard. A duplicate key is an SQL rollback, not a retry.
  const guard = 'EXISTS(SELECT 1 FROM settings WHERE key=? AND value=?) AND EXISTS(SELECT 1 FROM settings WHERE key=? AND value=?) ' +
    'AND NOT EXISTS(SELECT 1 FROM douyinloop_checkout_sessions WHERE merchant_order_id=?)';
  const args = [ACCEPTANCE_PERMIT_KEY, current.value, CUSTOMER_LAUNCH_KEY, runningJob, prior.merchant_order_id];
  const results = await db.batch([
    db.prepare('INSERT INTO settings(key,value) SELECT ?,? WHERE ' + guard).bind(artifact.key, artifact.value, ...args),
    db.prepare('UPDATE settings SET value=?,updated_at=datetime(\'now\') WHERE key=? AND value=? AND ' + guard)
      .bind(canonical(renewed), ACCEPTANCE_PERMIT_KEY, current.value, ...args),
  ]);
  if (results.some(result => result.meta.changes !== 1)) fail();
  return artifact;
}
export async function closeAcceptancePermit(db: D1Database, at = Math.floor(Date.now() / 1000)): Promise<void> {
  const current = await db.prepare('SELECT value FROM settings WHERE key=?').bind(ACCEPTANCE_PERMIT_KEY).first<{ value: string }>();
  if (!current) return;
  const value = record(JSON.parse(current.value));
  if (value.version !== 1 || !['open', 'closed'].includes(String(value.state))) fail();
  if (value.state === 'closed') return;
  const changed = await db.prepare('UPDATE settings SET value=?,updated_at=datetime(\'now\') WHERE key=? AND value=? RETURNING key')
    .bind(canonical({ ...value, state: 'closed', closed_at: at }), ACCEPTANCE_PERMIT_KEY, current.value).first();
  if (!changed) fail();
}
function cookieToken(request: Request): string | null {
  const entry = request.headers.get('Cookie')?.split(';').map(value => value.trim()).find(value => value.startsWith(ACCEPTANCE_COOKIE + '='));
  if (!entry) return null;
  try { return decodeURIComponent(entry.slice(ACCEPTANCE_COOKIE.length + 1)); } catch { return null; }
}
function equalDigest(left: string, right: unknown): boolean {
  if (!/^[a-f0-9]{64}$/.test(left) || typeof right !== 'string' || !/^[a-f0-9]{64}$/.test(right)) return false;
  let difference = 0;
  for (let index = 0; index < 64; index++) difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return difference === 0;
}
async function permitForToken(token: unknown, at: number): Promise<ResolvedAcceptance | null> {
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return null;
  try {
    const stored = await env.DB.prepare('SELECT value FROM settings WHERE key=?').bind(ACCEPTANCE_PERMIT_KEY).first<{ value: string }>();
    if (!stored || stored.value.length > 8192) return null;
    const value = record(JSON.parse(stored.value)) as unknown as PermitRecord;
    if (value.version !== 1 || value.state !== 'open' || value.product_id !== ACCEPTANCE_PRODUCT ||
        !/^[a-f0-9]{32}$/.test(value.request_id) || !/^[a-f0-9]{32}$/.test(value.merchant_order_id) ||
        !/^[a-f0-9]{64}$/.test(value.buyer_email_sha256) || !equalDigest(await textSHA256(token), value.token_sha256) ||
        !Number.isSafeInteger(value.issued_at) || !Number.isSafeInteger(value.expires_at) || value.issued_at > at + 60 ||
        value.expires_at <= at || value.expires_at > value.issued_at + 3600) return null;
    const manifest = await readProviderManifest(env.DB, DRAFT_NAMESPACE);
    if (!manifest || manifest.source_sha256 !== value.source_sha256 || await hash(manifest) !== value.manifest_sha256 ||
        await customerRowsFingerprint(await providerRows(env.DB, DRAFT_NAMESPACE)) !== value.rows_sha256) return null;
    const raw = await decryptSecret(kek(), value.buyer_email_secret), email = normalizedBuyerEmail(raw);
    if (await textSHA256(email) !== value.buyer_email_sha256) return null;
    return { request_id: value.request_id, product_id: ACCEPTANCE_PRODUCT, merchant_order_id: value.merchant_order_id,
      buyer_email: email, buyer_email_sha256: value.buyer_email_sha256, source_sha256: value.source_sha256,
      manifest_sha256: value.manifest_sha256, issued_at: value.issued_at, expires_at: value.expires_at, storage_fence: stored.value };
  } catch { return null; }
}
export async function resolveAcceptancePermit(request: Request, at = Math.floor(Date.now() / 1000)) {
  return permitForToken(cookieToken(request), at);
}
export function assertAcceptancePurchase(permit: ResolvedAcceptance,
    fields: { product_id: string; merchant_order_id: string; buyer_email: string }): void {
  if (fields.product_id !== ACCEPTANCE_PRODUCT || fields.product_id !== permit.product_id ||
      fields.merchant_order_id !== permit.merchant_order_id || normalizedBuyerEmail(fields.buyer_email) !== permit.buyer_email) fail();
}
export async function acceptanceExchange(request: Request, at = Math.floor(Date.now() / 1000)): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.searchParams.has('acceptance')) return null;
  const token = url.searchParams.get('acceptance'), permit = await permitForToken(token, at);
  const target = new URL('/software/douyinloop', url.origin), invite = url.searchParams.get('invite_code');
  if (invite && /^[A-Za-z0-9_-]{1,64}$/.test(invite)) target.searchParams.set('invite_code', invite);
  return new Response(null, { status: 303, headers: { Location: target.href, 'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow',
    'Set-Cookie': `${ACCEPTANCE_COOKIE}=${permit ? token : ''}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${permit ? Math.min(3600, permit.expires_at - at) : 0}` } });
}
