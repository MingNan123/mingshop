import type { D1Database } from '@cloudflare/workers-types';

export type StablecoinToken = 'usdc' | 'usdt';
export type StablecoinNetworkKind = 'evm' | 'tron' | 'binance';

export interface StablecoinNetworkProfile {
  id: string;
  token: StablecoinToken;
  label: string;
  kind: StablecoinNetworkKind;
  enabled: boolean;
  receiveAddress: string;
  endpoint: string;
  tokenAddress: string;
  decimals: number;
  confirmations: number;
  verification?: 'binance';
  binanceNetwork?: string;
  minimumDeposit?: string;
}

const MAX_PROFILES = 12;
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const EVM_RE = /^0x[0-9a-fA-F]{40}$/;
const TRON_RE = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;

function clean(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeProfile(raw: unknown): StablecoinNetworkProfile | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = clean(r.id).toLowerCase();
  const token = r.token === 'usdc' || r.token === 'usdt' ? r.token : null;
  const label = clean(r.label).slice(0, 80);
  const kind = r.kind === 'evm' || r.kind === 'tron' || r.kind === 'binance' ? r.kind : null;
  const receiveAddress = clean(r.receiveAddress);
  const endpoint = clean(r.endpoint).replace(/\/+$/, '');
  const tokenAddress = clean(r.tokenAddress);
  const decimals = Number(r.decimals ?? 6);
  const confirmations = Number(r.confirmations ?? 12);
  const enabled = r.enabled === true;
  const verification = r.verification === 'binance' ? 'binance' as const : undefined;
  const binanceNetwork = clean(r.binanceNetwork).toUpperCase();
  const minimumDeposit = clean(r.minimumDeposit);

  if (!token || !kind || !ID_RE.test(id) || !label) return null;
  // Never downgrade a malformed exchange snapshot to chain-only settlement.
  if (r.verification != null && r.verification !== 'binance') return null;
  if (binanceNetwork && !verification) return null;
  if (verification && !/^[A-Z0-9_-]{1,32}$/.test(binanceNetwork)) return null;
  if (kind === 'binance' && !verification) return null;
  if (kind === 'binance' && (binanceNetwork === 'TRX'
    ? token !== 'usdt' || !TRON_RE.test(receiveAddress)
    : !EVM_RE.test(receiveAddress))) return null;
  if (minimumDeposit && !/^\d+(?:\.\d{1,18})?$/.test(minimumDeposit)) return null;
  if (kind === 'tron' && token !== 'usdt') return null;
  if (kind !== 'binance' && !/^https:\/\//i.test(endpoint)) return null;
  if (!Number.isInteger(decimals) || decimals < 2 || decimals > 18) return null;
  if (!Number.isInteger(confirmations) || confirmations < 1 || confirmations > 200) return null;
  if (kind === 'evm' && (!EVM_RE.test(receiveAddress) || !EVM_RE.test(tokenAddress))) return null;
  if (kind === 'tron' && (!TRON_RE.test(receiveAddress) || !TRON_RE.test(tokenAddress))) return null;

  return { id, token, label, kind, enabled, receiveAddress, endpoint, tokenAddress, decimals, confirmations,
    ...(verification ? { verification, binanceNetwork } : {}),
    ...(minimumDeposit ? { minimumDeposit } : {}),
  };
}

export function parseStablecoinProfiles(raw: string | null | undefined): StablecoinNetworkProfile[] {
  if (!raw) return [];
  try {
    const value = JSON.parse(raw) as unknown;
    if (!Array.isArray(value)) return [];
    const out: StablecoinNetworkProfile[] = [];
    const ids = new Set<string>();
    for (const item of value.slice(0, MAX_PROFILES)) {
      const profile = normalizeProfile(item);
      if (!profile || ids.has(profile.id)) continue;
      ids.add(profile.id);
      out.push(profile);
    }
    return out;
  } catch {
    return [];
  }
}

export function enabledStablecoinProfiles(
  profiles: StablecoinNetworkProfile[],
  token?: StablecoinToken,
): StablecoinNetworkProfile[] {
  return profiles.filter((p) => p.enabled && (!token || p.token === token));
}

/** Binance labels this threshold as deposit dust; equality is not accepted. */
export function stablecoinAmountAllowed(profile: StablecoinNetworkProfile, amountCents: number): boolean {
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) return false;
  if (!profile.minimumDeposit) return true;
  const [whole, fraction = ''] = profile.minimumDeposit.split('.');
  const minimum = BigInt(whole) * 10n ** 18n + BigInt(fraction.padEnd(18, '0'));
  return BigInt(amountCents) * 10n ** 16n > minimum;
}

async function readSetting(db: D1Database, key: string): Promise<string | null> {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

async function legacyProfiles(db: D1Database): Promise<StablecoinNetworkProfile[]> {
  const rows = await db.prepare(
    `SELECT key, value FROM settings WHERE key IN (
      'usdc_address','usdc_network','stablecoin_usdc_rpc_url','stablecoin_usdc_token_address','stablecoin_usdc_decimals','stablecoin_usdc_confirmations',
      'usdt_address','usdt_network','stablecoin_usdt_mode','stablecoin_usdt_rpc_url','stablecoin_usdt_token_address','stablecoin_usdt_decimals','stablecoin_usdt_confirmations',
      'stablecoin_usdt_tron_base_url','stablecoin_usdt_tron_token_address'
    )`,
  ).all<{ key: string; value: string }>();
  const map = new Map((rows.results ?? []).map((r) => [r.key, r.value]));
  const candidates: unknown[] = [];

  if (map.get('usdc_address') && map.get('stablecoin_usdc_rpc_url') && map.get('stablecoin_usdc_token_address')) {
    candidates.push({
      id: 'usdc-legacy', token: 'usdc', label: map.get('usdc_network') || 'USDC EVM', kind: 'evm', enabled: true,
      receiveAddress: map.get('usdc_address'), endpoint: map.get('stablecoin_usdc_rpc_url'), tokenAddress: map.get('stablecoin_usdc_token_address'),
      decimals: Number(map.get('stablecoin_usdc_decimals') || 6), confirmations: Number(map.get('stablecoin_usdc_confirmations') || 12),
    });
  }

  if (map.get('usdt_address')) {
    if (map.get('stablecoin_usdt_mode') === 'tron') {
      candidates.push({
        id: 'usdt-tron-legacy', token: 'usdt', label: map.get('usdt_network') || 'TRON (TRC-20)', kind: 'tron', enabled: true,
        receiveAddress: map.get('usdt_address'), endpoint: map.get('stablecoin_usdt_tron_base_url') || 'https://api.trongrid.io',
        tokenAddress: map.get('stablecoin_usdt_tron_token_address') || 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
        decimals: Number(map.get('stablecoin_usdt_decimals') || 6), confirmations: 1,
      });
    } else if (map.get('stablecoin_usdt_rpc_url') && map.get('stablecoin_usdt_token_address')) {
      candidates.push({
        id: 'usdt-legacy', token: 'usdt', label: map.get('usdt_network') || 'USDT EVM', kind: 'evm', enabled: true,
        receiveAddress: map.get('usdt_address'), endpoint: map.get('stablecoin_usdt_rpc_url'), tokenAddress: map.get('stablecoin_usdt_token_address'),
        decimals: Number(map.get('stablecoin_usdt_decimals') || 6), confirmations: Number(map.get('stablecoin_usdt_confirmations') || 12),
      });
    }
  }

  return candidates.map(normalizeProfile).filter((p): p is StablecoinNetworkProfile => p !== null);
}

export async function loadStablecoinProfileState(db: D1Database) {
  const raw = await readSetting(db, 'stablecoin_networks_json');
  return { raw, profiles: raw ? parseStablecoinProfiles(raw) : await legacyProfiles(db) };
}

export async function loadStablecoinProfiles(db: D1Database): Promise<StablecoinNetworkProfile[]> {
  return (await loadStablecoinProfileState(db)).profiles;
}

export async function stablecoinRevision(raw: string | null): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw ?? ''));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function serializeStablecoinProfiles(profiles: StablecoinNetworkProfile[]): string {
  const normalized = profiles.map(normalizeProfile).filter((p): p is StablecoinNetworkProfile => p !== null).slice(0, MAX_PROFILES);
  if (normalized.length !== profiles.length) throw new Error('One or more stablecoin network profiles are invalid.');
  const ids = new Set(normalized.map((p) => p.id));
  if (ids.size !== normalized.length) throw new Error('Stablecoin network profile IDs must be unique.');
  return JSON.stringify(normalized);
}

export async function saveStablecoinProfiles(db: D1Database, profiles: StablecoinNetworkProfile[]): Promise<void> {
  await db.prepare(
    `INSERT INTO settings (key,value) VALUES ('stablecoin_networks_json',?)
     ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=datetime('now')`,
  ).bind(serializeStablecoinProfiles(profiles)).run();
}

export function parseStablecoinSnapshot(raw: string | null | undefined): StablecoinNetworkProfile | null {
  if (!raw) return null;
  try { return normalizeProfile(JSON.parse(raw)); } catch { return null; }
}

export function stablecoinSnapshot(profile: StablecoinNetworkProfile): string {
  return JSON.stringify({ ...profile, enabled: true });
}
