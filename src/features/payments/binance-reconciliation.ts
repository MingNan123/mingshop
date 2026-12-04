import type { D1Database } from '@cloudflare/workers-types';
import schema from '../../../migrations/0052_binance_deposit_verification.sql?raw';
import { createBinanceClient, type BinanceCredentials, type BinanceDeposit } from './binance-api';
import { ensurePendingStablecoinSchema, pendingToPaidOrder, type PendingPayment } from './lightning/pending';
import { parseStablecoinSnapshot, type StablecoinNetworkProfile } from './stablecoin-networks';

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_LOOKBACK_MS = 89 * DAY_MS;
const HISTORY_OVERLAP_MS = 120_000;
const PAGE_SIZE = 1000;
const MAX_PAGES = 100;
const ensured = new WeakSet<D1Database>();

export type BinancePaymentState =
  | 'waiting_binance' | 'chain_confirmed' | 'credited_locked'
  | 'needs_information' | 'review' | 'paid';

export interface BinancePaymentDisplay {
  state: BinancePaymentState;
  updatedAt?: string;
}

type BinanceProfile = StablecoinNetworkProfile & {
  verification?: 'binance';
  binanceNetwork?: string;
};
type Candidate = { pending: PendingPayment; profile: BinanceProfile };
type Claim = { deposit_id: string; pending_public_id: string; network: string; tx_id: string };
type Client = Pick<ReturnType<typeof createBinanceClient>, 'getDeposits'>;
type ReconciliationOptions = {
  client?: Client;
  now?: () => number;
  settle?: (pending: PendingPayment, deposit: BinanceDeposit, origin: string) => Promise<void>;
};

export async function ensureBinanceSchema(db: D1Database): Promise<void> {
  if (ensured.has(db)) return;
  const statements = schema.replace(/--[^\r\n]*/g, '').split(';').map((part) => part.trim()).filter(Boolean);
  await db.batch(statements.map((sql) => db.prepare(sql)));
  ensured.add(db);
}

function dateMs(value: string | null): number {
  if (!value) return NaN;
  // SQLite's datetime strings are UTC, including on developer machines using
  // another local timezone.
  return Date.parse(/(?:Z|[+-]\d\d:\d\d)$/i.test(value) ? value : `${value.replace(' ', 'T')}Z`);
}

function selectedMs(pending: PendingPayment): number {
  return dateMs(pending.stablecoin_network_selected_at || pending.created_at);
}

/** Exact decimal conversion: no float rounding and no acceptance of exponents. */
export function binanceAmountUnits(value: string, decimals: number): bigint | null {
  if (!Number.isInteger(decimals) || decimals < 2 || decimals > 18) return null;
  if (!/^\d{1,60}(?:\.\d{1,30})?$/.test(value)) return null;
  const [whole, rawFraction = ''] = value.split('.');
  const fraction = rawFraction.replace(/0+$/, '');
  if (fraction.length > decimals) return null;
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, '0') || '0');
}

function sameAddress(left: string, right: string): boolean {
  return /^0x[0-9a-f]{40}$/i.test(left) && /^0x[0-9a-f]{40}$/i.test(right)
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function hasMatchingDestination(candidate: Candidate, deposit: BinanceDeposit): boolean {
  const { pending, profile } = candidate;
  if (profile.verification !== 'binance' || !profile.binanceNetwork) return false;
  if (pending.backend !== profile.token || pending.currency.toLowerCase() !== 'usd') return false;
  if (deposit.coin !== profile.token.toUpperCase() || deposit.network !== profile.binanceNetwork) return false;
  if (!sameAddress(deposit.address, profile.receiveAddress) || (deposit.addressTag ?? '') !== '') return false;
  return true;
}

function hasMatchingIdentity(candidate: Candidate, deposit: BinanceDeposit): boolean {
  const { pending, profile } = candidate;
  if (!hasMatchingDestination(candidate, deposit)) return false;
  if (!Number.isSafeInteger(pending.amount_total_cents) || pending.amount_total_cents <= 0) return false;
  const units = binanceAmountUnits(deposit.amount, profile.decimals);
  return units !== null && units === BigInt(pending.amount_total_cents) * 10n ** BigInt(profile.decimals - 2);
}

/** Binance credit completion can occur after expiry; the transfer must not. */
export function matchesBinanceDeposit(
  pending: PendingPayment,
  profile: BinanceProfile,
  deposit: BinanceDeposit,
): boolean {
  if (!hasMatchingIdentity({ pending, profile }, deposit)) return false;
  const selectedAt = selectedMs(pending);
  const expiresAt = pending.expires_at ? dateMs(pending.expires_at) : Infinity;
  return Number.isFinite(selectedAt) && !Number.isNaN(expiresAt)
    && Number.isSafeInteger(deposit.insertTime)
    && deposit.insertTime >= selectedAt && deposit.insertTime <= expiresAt;
}

export function binanceDepositState(deposit: BinanceDeposit): BinancePaymentState {
  if (deposit.status === 6) return 'credited_locked';
  if (deposit.status === 8 || deposit.travelRuleStatus === 1) return 'needs_information';
  if (deposit.status === 1 && deposit.travelRuleStatus === 0) return 'paid';
  if (deposit.status === 0) return 'waiting_binance';
  return 'review';
}

export async function getBinancePaymentState(db: D1Database, publicId: string): Promise<BinancePaymentDisplay> {
  await ensureBinanceSchema(db);
  const row = await db.prepare(
    'SELECT state, updated_at FROM binance_payment_checks WHERE pending_public_id = ?',
  ).bind(publicId).first<{ state: BinancePaymentState; updated_at: string }>();
  return row ? { state: row.state, updatedAt: row.updated_at } : { state: 'waiting_binance' };
}

export async function observeBinanceChainTransfer(db: D1Database, publicId: string, txHash: string): Promise<void> {
  await ensureBinanceSchema(db);
  await db.prepare(
    `INSERT INTO binance_payment_checks (pending_public_id, state, tx_id, chain_confirmed_at)
     VALUES (?, 'chain_confirmed', ?, datetime('now'))
     ON CONFLICT(pending_public_id) DO UPDATE SET
       state = CASE WHEN state IN ('waiting_binance','chain_confirmed') THEN 'chain_confirmed' ELSE state END,
       chain_confirmed_at = COALESCE(chain_confirmed_at, datetime('now')),
       updated_at = datetime('now')`,
  ).bind(publicId, txHash).run();
}

async function setCheck(db: D1Database, publicId: string, state: BinancePaymentState, deposit?: BinanceDeposit): Promise<void> {
  await db.prepare(
    `INSERT INTO binance_payment_checks
       (pending_public_id, state, deposit_id, tx_id, binance_status, travel_rule_status)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(pending_public_id) DO UPDATE SET
       state = CASE WHEN state = 'paid' THEN state ELSE excluded.state END,
       deposit_id = COALESCE(excluded.deposit_id, deposit_id),
       tx_id = COALESCE(excluded.tx_id, tx_id),
       binance_status = COALESCE(excluded.binance_status, binance_status),
       travel_rule_status = COALESCE(excluded.travel_rule_status, travel_rule_status),
       updated_at = datetime('now')`,
  ).bind(publicId, state, deposit?.id ?? null, deposit?.txId ?? null, deposit?.status ?? null, deposit?.travelRuleStatus ?? null).run();
}

async function claimDeposit(db: D1Database, candidate: Candidate, deposit: BinanceDeposit): Promise<boolean> {
  const { pending } = candidate;
  const paymentId = `binance:${deposit.id}`;
  // The statement guards both replay and a race with the legacy chain watcher.
  // A lost claim remains recoverable by its original order on the next sweep.
  await db.prepare(
    `INSERT OR IGNORE INTO binance_deposit_claims (deposit_id, pending_public_id, network, tx_id)
     SELECT ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM pending_payments
        WHERE public_id = ? AND status IN ('pending','expired') AND stablecoin_network_snapshot = ?)
      AND NOT EXISTS (SELECT 1 FROM orders
        WHERE (lower(provider_payment_id) = lower(?) OR provider_payment_id = ?)
          AND public_id <> ?)`,
  ).bind(deposit.id, pending.public_id, deposit.network, deposit.txId.toLowerCase(),
    pending.public_id, pending.stablecoin_network_snapshot, deposit.txId, paymentId, pending.public_id).run();
  const claim = await db.prepare(
    'SELECT deposit_id, pending_public_id, network, tx_id FROM binance_deposit_claims WHERE deposit_id = ?',
  ).bind(deposit.id).first<Claim>();
  return claim?.pending_public_id === pending.public_id && claim.network === deposit.network && claim.tx_id === deposit.txId.toLowerCase();
}

async function defaultSettle(pending: PendingPayment, deposit: BinanceDeposit, origin: string): Promise<void> {
  const { recordPaidWebhookOrder } = await import('../orders/recordWebhook');
  await recordPaidWebhookOrder({
    type: `${pending.backend}.binance.deposit_confirmed`,
    order: { ...pendingToPaidOrder(pending), providerPaymentId: `binance:${deposit.id}` },
  }, origin, pending.backend);
}

/**
 * Only Binance-marked order snapshots are eligible. Current settings never
 * redirect an old payment, and provider/API failures never fall back to chain
 * settlement. Same-price collisions are kept for review rather than guessed.
 */
export async function reconcileBinancePayments(
  db: D1Database,
  origin: string,
  credentials: BinanceCredentials,
  options: ReconciliationOptions = {},
): Promise<{ checked: number; settled: number; review: number }> {
  await ensurePendingStablecoinSchema(db);
  await ensureBinanceSchema(db);
  const now = (options.now ?? Date.now)();
  const { results } = await db.prepare(
    `SELECT * FROM pending_payments WHERE backend IN ('usdc','usdt')
      AND status IN ('pending','expired') AND lower(currency) = 'usd'
      AND email IS NOT NULL AND trim(email) <> '' AND stablecoin_network_snapshot IS NOT NULL
      ORDER BY created_at ASC`,
  ).all<PendingPayment>();
  const candidates: Candidate[] = [];
  const summary = { checked: 0, settled: 0, review: 0 };
  for (const pending of results ?? []) {
    const profile = parseStablecoinSnapshot(pending.stablecoin_network_snapshot) as BinanceProfile | null;
    if (!profile || profile.verification !== 'binance' || !profile.binanceNetwork) continue;
    const selectedAt = selectedMs(pending);
    if (!Number.isFinite(selectedAt) || selectedAt < now - MAX_LOOKBACK_MS) {
      await setCheck(db, pending.public_id, 'review');
      summary.review++;
      continue;
    }
    candidates.push({ pending, profile });
  }
  if (!candidates.length) return summary;
  const client = options.client ?? createBinanceClient(credentials);
  const deposits: BinanceDeposit[] = [];
  // Fetch every page before any order can settle. A failed/truncated response
  // must not make two same-amount candidates appear unique.
  for (const coin of ['USDC', 'USDT']) {
    const coinCandidates = candidates.filter(({ profile }) => profile.token.toUpperCase() === coin);
    if (!coinCandidates.length) continue;
    // Query overlap tolerates provider indexing boundaries; it must never
    // authorize a deposit made before this order selected its destination.
    const start = Math.max(now - MAX_LOOKBACK_MS, Math.min(...coinCandidates.map(({ pending }) => selectedMs(pending))) - HISTORY_OVERLAP_MS);
    let offset = 0;
    for (let page = 0; ; page++) {
      if (page >= MAX_PAGES) throw new Error('Binance deposit history is incomplete; reconciliation deferred.');
      const rows = await client.getDeposits(coin, start, now, offset, PAGE_SIZE);
      deposits.push(...rows);
      if (rows.length < PAGE_SIZE) break;
      offset += PAGE_SIZE;
    }
  }
  const seen = new Map<string, BinanceDeposit>();
  for (const deposit of deposits) {
    const prior = seen.get(deposit.id);
    if (prior && JSON.stringify(prior) !== JSON.stringify(deposit)) {
      throw new Error('Binance returned conflicting deposit records; reconciliation deferred.');
    }
    seen.set(deposit.id, deposit);
  }
  const settledThisSweep = new Set<string>();
  for (const deposit of seen.values()) {
    const eligible = candidates.filter(({ pending, profile }) => matchesBinanceDeposit(pending, profile, deposit));
    if (!eligible.length) {
      // An on-account, correct-amount transfer outside the order's payment
      // window needs review. Unrelated account deposits are not stored.
      for (const candidate of candidates.filter((item) => (hasMatchingIdentity(item, deposit)
          && deposit.insertTime >= selectedMs(item.pending))
        || (hasMatchingDestination(item, deposit)
          && deposit.insertTime >= selectedMs(item.pending)
          && deposit.insertTime <= (item.pending.expires_at ? dateMs(item.pending.expires_at) : Infinity)))) {
        await setCheck(db, candidate.pending.public_id, 'review');
        summary.review++;
      }
      continue;
    }
    if (eligible.length !== 1) {
      for (const candidate of eligible) await setCheck(db, candidate.pending.public_id, 'review', deposit);
      summary.review += eligible.length;
      continue;
    }
    const candidate = eligible[0];
    if (settledThisSweep.has(candidate.pending.public_id)) continue;
    summary.checked++;
    const state = binanceDepositState(deposit);
    // "paid" is an application state, so it must only be written AFTER the
    // atomic order/outbox transaction completed successfully.
    await setCheck(db, candidate.pending.public_id, state === 'paid' ? 'waiting_binance' : state, deposit);
    if (state !== 'paid') {
      if (state === 'review') summary.review++;
      continue;
    }
    if (!await claimDeposit(db, candidate, deposit)) {
      await setCheck(db, candidate.pending.public_id, 'review', deposit);
      summary.review++;
      continue;
    }
    await (options.settle ?? defaultSettle)(candidate.pending, deposit, origin);
    await db.prepare('UPDATE binance_deposit_claims SET settled_at = datetime(\'now\') WHERE deposit_id = ? AND pending_public_id = ?')
      .bind(deposit.id, candidate.pending.public_id).run();
    await setCheck(db, candidate.pending.public_id, 'paid', deposit);
    settledThisSweep.add(candidate.pending.public_id);
    summary.settled++;
  }
  return summary;
}
