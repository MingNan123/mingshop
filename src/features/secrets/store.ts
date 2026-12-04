import { env } from 'cloudflare:workers';
import type { D1Database } from '@cloudflare/workers-types';
import { getSetting, settingStatement } from '../settings/db';
import { decryptSecret, encryptSecret } from './crypto';

/**
 * Provider-key vault. Every sensitive provider key is set in the admin dashboard
 * and stored as an `enc:<name>` settings row in D1, AES-256-GCM-encrypted under
 * the SECRETS_KEK Worker secret (see ./crypto). There is NO env-var path — a
 * clone is reconfigured entirely from the dashboard. A D1 leak alone yields only
 * ciphertext (you need the KEK too). Keys are write-only from the UI: stored,
 * never rendered back.
 */
export type SecretName =
  | 'stripe_secret_key'
  | 'stripe_webhook_secret'
  | 'opennode_api_key'
  | 'shippo_api_key'
  | 'resend_api_key'
  | 'turnstile_secret_key'
  | 'lnbits_api_key'
  | 'phoenixd_password'
  | 'trongrid_api_key';

export const SECRET_NAMES: readonly SecretName[] = [
  'stripe_secret_key',
  'stripe_webhook_secret',
  'opennode_api_key',
  'shippo_api_key',
  'resend_api_key',
  'turnstile_secret_key',
  'lnbits_api_key',
  'phoenixd_password',
  'trongrid_api_key',
];

/** D1 settings-row key holding the encrypted blob for a secret. */
const encKey = (name: SecretName) => `enc:${name}` as const;

const nonEmpty = (v: string | undefined | null): string | null => (v && v.length > 0 ? v : null);

/** The KEK (Worker secret), or null when the vault is dormant. */
function kek(): string | null {
  return nonEmpty(env.SECRETS_KEK);
}

/** Whether the encrypted-secret vault is usable (a SECRETS_KEK is configured). */
export function vaultReady(): boolean {
  return kek() !== null;
}

/** Resolve a secret's plaintext value from the encrypted D1 vault. */
export async function getSecret(db: D1Database, name: SecretName): Promise<string | null> {
  const k = kek();
  if (!k) return null;
  const blob = await getSetting(db, encKey(name));
  if (!blob) return null;
  return decryptSecret(k, blob);
}

/** Prepare vault changes so keys can be committed with their settings. */
export async function secretStatement(db: D1Database, name: SecretName, plaintext: string | null | undefined) {
  const k = kek();
  if (!k) throw new Error('请先配置密钥存储，再保存密钥。');
  return settingStatement(db, encKey(name), plaintext ? await encryptSecret(k, plaintext.trim()) : null);
}

export async function setSecret(db: D1Database, name: SecretName, plaintext: string | null | undefined): Promise<void> {
  await (await secretStatement(db, name, plaintext)).run();
}
