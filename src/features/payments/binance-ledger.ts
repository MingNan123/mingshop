import type { D1Database } from '@cloudflare/workers-types';
import schema from '../../../migrations/0053_binance_account_ledger.sql?raw';
import merchantOnlySchema from '../../../migrations/0054_binance_merchant_receipts_only.sql?raw';
import { BinanceApiError, createBinanceClient, type BinanceCredentials, type BinanceDeposit } from './binance-api';
import { ensurePendingStablecoinSchema } from './lightning/pending';
import { ensureBinanceSchema } from './binance-reconciliation';

export type BinanceLedgerCoin = 'USDC' | 'USDT';
export interface BinanceLedgerRow {
  depositId: string;
  coin: BinanceLedgerCoin;
  network: string;
  amount: string;
  address: string;
  txId: string;
  status: number;
  travelRuleStatus: number | null;
  insertTime: number;
  completeTime: number | null;
  orderId: number | null;
  orderPublicId: string | null;
  orderAmountMinor: number | null;
  orderCurrency: string | null;
  pendingPublicId: string | null;
  matchStatus: 'merchant' | 'pending_order' | 'unmatched';
}
export interface BinanceLedgerSummary {
  confirmedAmount: string;
  merchantAmount: string;
  unmatchedAmount: string;
  confirmedCount: number;
  merchantCount: number;
  unmatchedCount: number;
  lockedCount: number;
  pendingCount: number;
  reviewCount: number;
}
export interface BinanceLedgerResult {
  rows: BinanceLedgerRow[];
  count: number;
  summary: Record<BinanceLedgerCoin, BinanceLedgerSummary>;
  lastSuccessAt: string | null;
  lastError: string | null;
  windowStart: number | null;
  windowEnd: number | null;
}

type ErrorCode = 'credentials' | 'timeout' | 'upstream' | 'invalid_response' | 'incomplete_history' | 'lease_lost' | 'storage_failed';
const ERROR_LABELS: Record<ErrorCode, string> = {
  credentials: '币安只读密钥未正确配置，请检查运行时 Secret。',
  timeout: '币安充币记录同步超时，上次完整记录已保留。',
  upstream: '币安充币记录接口暂不可用，上次完整记录已保留。',
  invalid_response: '币安充币记录校验未通过，上次完整记录已保留。',
  incomplete_history: '本次未能完整读取币安充币记录，上次完整记录已保留。',
  lease_lost: '本次同步已过期或由另一任务接管，请稍后重试。',
  storage_failed: '币安充币记录未能完整保存，上次完整记录已保留。',
};
export class BinanceLedgerError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode) {
    super(ERROR_LABELS[code]);
    this.name = 'BinanceLedgerError';
    this.code = code;
  }
}

const WINDOW_MS = 89 * 24 * 60 * 60 * 1000;
const RETRY_INTERVAL_MS = 5 * 60 * 1000;
const LEASE_MS = 120_000;
const FETCH_BUDGET_MS = 90_000;
const PAGE_SIZE = 1000;
const MAX_PAGES = 10;
const INSERT_CHUNK_SIZE = 1000;
const MAX_PAYLOAD_CHUNKS = 20;
const MAX_PAYLOAD_BYTES = 1024 * 1024;
const AMOUNT_SCALE = 30;
const AMOUNT_FACTOR = 10n ** BigInt(AMOUNT_SCALE);
const ensured = new WeakSet<D1Database>();

type LedgerDeposit = Omit<BinanceLedgerRow,
  'orderId' | 'orderPublicId' | 'orderAmountMinor' | 'orderCurrency' | 'pendingPublicId' | 'matchStatus'>;
type ReadClient = Pick<ReturnType<typeof createBinanceClient>, 'getDeposits'>;
type SyncOptions = { force?: boolean; client?: ReadClient; now?: () => number };
type ListOptions = { coin?: BinanceLedgerCoin; status?: 'credited' | 'all'; limit?: number; offset?: number };
type EligibleClaim = { depositId: string; coin: BinanceLedgerCoin; network: string; txId: string };

const merchantGuardStatements = merchantOnlySchema.replace(/--[^\r\n]*/g, '')
  .match(/\s*CREATE\s+TRIGGER[\s\S]*?\bEND\s*;|[^;]+;/gi)?.map(sql => sql.trim()).filter(Boolean) ?? [];
const MERCHANT_CACHE_CLEANUP = merchantGuardStatements[0];

const ELIGIBLE_CLAIMS_SELECT = `SELECT c.deposit_id AS depositId, upper(o.payment_method) AS coin,
  c.network, lower(c.tx_id) AS txId
  FROM binance_deposit_claims c INNER JOIN orders o ON o.public_id = c.pending_public_id
    AND o.provider_payment_id = 'binance:' || c.deposit_id
    AND o.payment_method IN ('usdc', 'usdt')
  WHERE length(trim(c.tx_id)) > 0 AND length(trim(c.network)) > 0`;

// Every persistence statement rechecks the authoritative association. Neither
// a browser value nor a coincidental amount/address/time can qualify a receipt.
const JSON_MERCHANT_EXISTS = `EXISTS (SELECT 1 FROM binance_deposit_claims c
  INNER JOIN orders o ON o.public_id = c.pending_public_id
    AND o.provider_payment_id = 'binance:' || c.deposit_id
    AND o.payment_method = lower(json_extract(j.value, '$.coin'))
  WHERE c.deposit_id = json_extract(j.value, '$.depositId')
    AND c.network = json_extract(j.value, '$.network')
    AND length(trim(json_extract(j.value, '$.txId'))) > 0
    AND c.tx_id = lower(json_extract(j.value, '$.txId')))`;

export async function ensureBinanceLedgerSchema(db: D1Database): Promise<void> {
  if (ensured.has(db)) {
    // Associations can be removed by an administrator after an earlier sync.
    // Clean every generation; merely hiding unrelated rows is insufficient.
    await db.prepare(MERCHANT_CACHE_CLEANUP).run();
    return;
  }
  await ensurePendingStablecoinSchema(db);
  await ensureBinanceSchema(db);
  const statements = schema.replace(/--[^\r\n]*/g, '').split(';').map(sql => sql.trim()).filter(Boolean);
  await db.batch(statements.map(sql => db.prepare(sql)));
  if (merchantGuardStatements.length !== 3 || !MERCHANT_CACHE_CLEANUP?.startsWith('DELETE')) {
    throw new BinanceLedgerError('storage_failed');
  }
  await db.batch(merchantGuardStatements.map(sql => db.prepare(sql)));
  ensured.add(db);
}

function amountUnits(amount: string): bigint {
  if (!/^\d{1,60}(?:\.\d{1,30})?$/.test(amount)) throw new BinanceLedgerError('invalid_response');
  const [whole, fraction = ''] = amount.split('.');
  return BigInt(whole) * AMOUNT_FACTOR + BigInt(fraction.padEnd(AMOUNT_SCALE, '0') || '0');
}
function decimalAmount(units: bigint): string {
  const fraction = (units % AMOUNT_FACTOR).toString().padStart(AMOUNT_SCALE, '0').replace(/0+$/, '');
  return `${units / AMOUNT_FACTOR}${fraction ? `.${fraction}` : ''}`;
}
function validText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
}
function normalizeDeposit(row: BinanceDeposit, coin: BinanceLedgerCoin, start: number, end: number): LedgerDeposit {
  if (!row || row.coin !== coin || !validText(row.id, 256) || !validText(row.network, 80)
    || !validText(row.address, 2048)
    || typeof row.txId !== 'string' || row.txId.length > 2048 || /[\u0000-\u001f\u007f]/.test(row.txId)
    || typeof row.amount !== 'string' || !Number.isSafeInteger(row.status) || row.status < 0
    || !Number.isSafeInteger(row.insertTime) || row.insertTime < start || row.insertTime > end
    || (row.travelRuleStatus !== undefined && (!Number.isSafeInteger(row.travelRuleStatus) || row.travelRuleStatus < 0))
    || (row.completeTime !== undefined && (!Number.isSafeInteger(row.completeTime) || row.completeTime < 0))) {
    throw new BinanceLedgerError('invalid_response');
  }
  amountUnits(row.amount);
  return {
    depositId: row.id, coin, network: row.network, amount: decimalAmount(amountUnits(row.amount)),
    address: /^0x[0-9a-f]{40}$/i.test(row.address) ? row.address.toLowerCase() : row.address,
    txId: /^(?:0x)?[0-9a-f]{64}$/i.test(row.txId) ? row.txId.toLowerCase() : row.txId,
    status: row.status, travelRuleStatus: row.travelRuleStatus ?? null,
    insertTime: row.insertTime, completeTime: row.completeTime && row.completeTime > 0 ? row.completeTime : null,
  };
}
function safeError(error: unknown): BinanceLedgerError {
  if (error instanceof BinanceLedgerError) return error;
  if (error instanceof BinanceApiError) {
    if (error.reason === 'credentials') return new BinanceLedgerError('credentials');
    if (error.reason === 'timeout') return new BinanceLedgerError('timeout');
    if (error.reason === 'response') return new BinanceLedgerError('invalid_response');
    return new BinanceLedgerError('upstream');
  }
  return new BinanceLedgerError('storage_failed');
}

function payloadChunks(entries: LedgerDeposit[]): string[] {
  const chunks: string[] = [];
  const encoder = new TextEncoder();
  let items: string[] = [];
  let bytes = 2;
  for (const entry of entries) {
    const json = JSON.stringify(entry);
    const size = encoder.encode(json).byteLength;
    if (size + 2 > MAX_PAYLOAD_BYTES) throw new BinanceLedgerError('invalid_response');
    if (items.length && (items.length >= INSERT_CHUNK_SIZE || bytes + size + 1 > MAX_PAYLOAD_BYTES)) {
      chunks.push(`[${items.join(',')}]`);
      items = []; bytes = 2;
    }
    bytes += size + (items.length ? 1 : 0);
    items.push(json);
  }
  if (items.length) chunks.push(`[${items.join(',')}]`);
  if (chunks.length > MAX_PAYLOAD_CHUNKS) throw new BinanceLedgerError('incomplete_history');
  return chunks;
}

/**
 * Fetches receipts for existing shop orders only. Other account deposits are
 * discarded before normalization and are never persisted or reported. Neither
 * this function nor its batch writes orders, claims, inventory or email.
 */
export async function syncBinanceLedger(
  db: D1Database,
  credentials: BinanceCredentials,
  options: SyncOptions = {},
): Promise<{ synced: number; skipped: boolean }> {
  await ensureBinanceLedgerSchema(db);
  const clock = options.now ?? Date.now;
  const started = clock();
  if (!Number.isSafeInteger(started) || started < WINDOW_MS) throw new BinanceLedgerError('invalid_response');
  const lease = crypto.randomUUID();
  const claim = await db.prepare(
    `UPDATE binance_ledger_sync_state
       SET lease_token = ?, lease_until = ?, last_attempt_at = ?
     WHERE id = 1 AND (lease_until IS NULL OR lease_until <= ?)
       AND (? = 1 OR last_attempt_at IS NULL OR last_attempt_at <= ?)
     RETURNING id`,
  ).bind(lease, started + LEASE_MS, started, started, options.force === true ? 1 : 0, started - RETRY_INTERVAL_MS).first();
  if (!claim) return { synced: 0, skipped: true };

  const start = started - WINDOW_MS;
  const end = started;
  const checkBudget = () => {
    if (clock() - started >= FETCH_BUDGET_MS) throw new BinanceLedgerError('timeout');
  };
  try {
    const claims = await db.prepare(ELIGIBLE_CLAIMS_SELECT).all<EligibleClaim>();
    const eligible = new Map((claims.results ?? []).map(row => [row.depositId, row]));
    const neededCoins = new Set([...eligible.values()].map(row => row.coin));
    // No paid-shop-order association means no reason to read account history.
    const client = eligible.size ? options.client ?? createBinanceClient(credentials) : null;
    const deposits = new Map<string, LedgerDeposit>();
    for (const coin of ['USDC', 'USDT'] as const) {
      if (!neededCoins.has(coin)) continue;
      let complete = false;
      for (let page = 0; page < MAX_PAGES; page++) {
        checkBudget();
        const rows = await client!.getDeposits(coin, start, end, page * PAGE_SIZE, PAGE_SIZE);
        checkBudget();
        if (!Array.isArray(rows) || rows.length > PAGE_SIZE) throw new BinanceLedgerError('invalid_response');
        for (const row of rows) {
          const association = eligible.get(row?.id);
          if (!association) continue;
          const normalized = normalizeDeposit(row, coin, start, end);
          if (normalized.coin !== association.coin || normalized.network !== association.network
            || normalized.txId.toLowerCase() !== association.txId || !normalized.txId.trim()) {
            throw new BinanceLedgerError('invalid_response');
          }
          const previous = deposits.get(normalized.depositId);
          if (previous && JSON.stringify(previous) !== JSON.stringify(normalized)) throw new BinanceLedgerError('invalid_response');
          deposits.set(normalized.depositId, normalized);
        }
        if (rows.length < PAGE_SIZE) { complete = true; break; }
      }
      if (!complete) throw new BinanceLedgerError('incomplete_history');
    }

    // All required pages must finish before any receipt is written. The only
    // publishable rows have an existing, still-authoritative paid order.
    checkBudget();
    const committedAt = clock();
    if (!Number.isSafeInteger(committedAt) || committedAt < started || committedAt >= started + LEASE_MS) {
      throw new BinanceLedgerError('lease_lost');
    }
    const syncedAt = new Date(committedAt).toISOString();
    const entries = [...deposits.values()];
    const payloads = payloadChunks(entries);
    const statements = [];
    for (const payload of payloads) {
      // The singleton's CHECK(id=1) supplies a transactional assertion. A reused
      // deposit ID with different immutable identity aborts BEFORE any ledger
      // row changes, even if a conflicting write raced an earlier page read.
      statements.push(db.prepare(
        `INSERT INTO binance_ledger_sync_state(id)
         SELECT 0 WHERE EXISTS (
           SELECT 1 FROM json_each(?) j LEFT JOIN binance_deposit_ledger l
             ON l.deposit_id = json_extract(j.value, '$.depositId')
           WHERE (l.deposit_id IS NOT NULL AND (l.coin IS NOT json_extract(j.value, '$.coin')
             OR l.network IS NOT json_extract(j.value, '$.network')
             OR l.amount IS NOT json_extract(j.value, '$.amount')
             OR l.address IS NOT json_extract(j.value, '$.address')
             OR l.tx_id IS NOT json_extract(j.value, '$.txId')
             OR l.insert_time IS NOT json_extract(j.value, '$.insertTime')))
             OR NOT ${JSON_MERCHANT_EXISTS}
         ) AND EXISTS (SELECT 1 FROM binance_ledger_sync_state
           WHERE id = 1 AND lease_token = ? AND lease_until > ?)`,
      ).bind(payload, lease, committedAt));
    }
    for (const payload of payloads) {
      statements.push(db.prepare(
        `INSERT INTO binance_deposit_ledger
          (deposit_id, coin, network, amount, address, tx_id, status, travel_rule_status,
           insert_time, complete_time, generation, synced_at)
         SELECT json_extract(j.value, '$.depositId'), json_extract(j.value, '$.coin'),
           json_extract(j.value, '$.network'), json_extract(j.value, '$.amount'),
           json_extract(j.value, '$.address'), json_extract(j.value, '$.txId'),
           json_extract(j.value, '$.status'), json_extract(j.value, '$.travelRuleStatus'),
           json_extract(j.value, '$.insertTime'), json_extract(j.value, '$.completeTime'), ?, ?
          FROM json_each(?) j
         WHERE EXISTS (SELECT 1 FROM binance_ledger_sync_state
           WHERE id = 1 AND lease_token = ? AND lease_until > ?)
           AND ${JSON_MERCHANT_EXISTS}
         ON CONFLICT(deposit_id) DO UPDATE SET
           coin = excluded.coin, network = excluded.network, amount = excluded.amount,
           address = excluded.address, tx_id = excluded.tx_id, status = excluded.status,
           travel_rule_status = excluded.travel_rule_status, insert_time = excluded.insert_time,
           complete_time = excluded.complete_time, generation = excluded.generation, synced_at = excluded.synced_at`,
      ).bind(lease, syncedAt, payload, lease, committedAt));
    }
    statements.push(db.prepare(
      `UPDATE binance_ledger_sync_state SET last_success_at = ?, last_error_code = NULL,
         last_generation = ?, window_start = ?, window_end = ?, lease_token = NULL, lease_until = NULL
       WHERE id = 1 AND lease_token = ? AND lease_until > ? RETURNING id`,
    ).bind(syncedAt, lease, start, end, lease, committedAt));
    const results = await db.batch(statements);
    if (!results.at(-1)?.results?.length) throw new BinanceLedgerError('lease_lost');
    return { synced: entries.length, skipped: false };
  } catch (error) {
    const failure = safeError(error);
    // Fixed error codes only. Never retain raw provider/DB messages or signed
    // URLs; a stale worker cannot clear a successor's lease or error state.
    try {
      await db.prepare(
        `UPDATE binance_ledger_sync_state SET last_error_code = ?, lease_token = NULL, lease_until = NULL
         WHERE id = 1 AND lease_token = ?`,
      ).bind(failure.code, lease).run();
    } catch { /* A storage outage must not expose its raw error to callers. */ }
    throw failure;
  }
}

const LEDGER_SELECT = `SELECT l.deposit_id AS depositId, l.coin, l.network, l.amount,
  l.address, l.tx_id AS txId, l.status, l.travel_rule_status AS travelRuleStatus,
  l.insert_time AS insertTime, l.complete_time AS completeTime,
  o.id AS orderId, o.public_id AS orderPublicId, o.amount_total_cents AS orderAmountMinor,
  o.currency AS orderCurrency, c.pending_public_id AS pendingPublicId,
  'merchant' AS matchStatus
  FROM binance_deposit_ledger l
  INNER JOIN binance_deposit_claims c ON c.deposit_id = l.deposit_id
    AND c.network = l.network AND length(l.tx_id) > 0 AND c.tx_id = lower(l.tx_id)
  INNER JOIN orders o ON o.public_id = c.pending_public_id AND o.provider_payment_id = 'binance:' || l.deposit_id
    AND o.payment_method = lower(l.coin)
  WHERE l.generation = (SELECT last_generation FROM binance_ledger_sync_state WHERE id = 1)
    AND l.insert_time >= (SELECT window_start FROM binance_ledger_sync_state WHERE id = 1)
    AND l.insert_time <= (SELECT window_end FROM binance_ledger_sync_state WHERE id = 1)`;

function emptySummary(): BinanceLedgerSummary {
  return {
    confirmedAmount: '0', merchantAmount: '0', unmatchedAmount: '0',
    confirmedCount: 0, merchantCount: 0, unmatchedCount: 0, lockedCount: 0, pendingCount: 0, reviewCount: 0,
  };
}
function summarize(rows: BinanceLedgerRow[]): Record<BinanceLedgerCoin, BinanceLedgerSummary> {
  const result = { USDC: emptySummary(), USDT: emptySummary() };
  const amounts = { USDC: { confirmed: 0n, merchant: 0n, unmatched: 0n }, USDT: { confirmed: 0n, merchant: 0n, unmatched: 0n } };
  for (const row of rows) {
    const total = result[row.coin];
    if (!total) throw new BinanceLedgerError('invalid_response');
    if (row.status === 1 && row.travelRuleStatus === 0) {
      const units = amountUnits(row.amount);
      total.confirmedCount++;
      amounts[row.coin].confirmed += units;
      total.merchantCount++; amounts[row.coin].merchant += units;
    } else if (row.status === 6) total.lockedCount++;
    else if (row.status === 0 && row.travelRuleStatus !== 1) total.pendingCount++;
    else total.reviewCount++;
  }
  for (const coin of ['USDC', 'USDT'] as const) {
    result[coin].confirmedAmount = decimalAmount(amounts[coin].confirmed);
    result[coin].merchantAmount = decimalAmount(amounts[coin].merchant);
    result[coin].unmatchedAmount = decimalAmount(amounts[coin].unmatched);
  }
  return result;
}

/** Lists only authoritative shop-order receipts, never account-wide deposits. */
export async function loadBinanceLedger(db: D1Database, options: ListOptions = {}): Promise<BinanceLedgerResult> {
  await ensureBinanceLedgerSchema(db);
  if (options.coin !== undefined && options.coin !== 'USDC' && options.coin !== 'USDT') throw new Error('Invalid Binance ledger coin filter.');
  if (options.status !== undefined && options.status !== 'credited' && options.status !== 'all') throw new Error('Invalid Binance ledger status filter.');
  const limit = options.limit ?? 50;
  const offset = options.offset ?? 0;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) {
    throw new Error('Invalid Binance ledger pagination.');
  }
  const filters = `${options.coin ? ' AND l.coin = ?' : ''}${options.status === 'all' ? '' : ' AND l.status = 1 AND l.travel_rule_status = 0'}`;
  const values = options.coin ? [options.coin] : [];
  // One read batch keeps rows, count, totals and window metadata on the same
  // published generation if a sync completes while the dashboard is loading.
  const [rows, counts, allRows, states] = await db.batch([
    db.prepare(`${LEDGER_SELECT}${filters} ORDER BY l.insert_time DESC, l.deposit_id DESC LIMIT ? OFFSET ?`).bind(...values, limit, offset),
    db.prepare(`SELECT COUNT(*) AS n FROM (${LEDGER_SELECT}${filters})`).bind(...values),
    db.prepare(LEDGER_SELECT),
    db.prepare('SELECT last_success_at, last_error_code, window_start, window_end FROM binance_ledger_sync_state WHERE id = 1'),
  ]);
  const state = states.results[0] as { last_success_at: string | null; last_error_code: string | null; window_start: number | null; window_end: number | null } | undefined;
  const errorCode = state?.last_error_code as ErrorCode | null | undefined;
  return {
    rows: rows.results as unknown as BinanceLedgerRow[],
    count: Number((counts.results[0] as { n: number } | undefined)?.n ?? 0),
    summary: summarize(allRows.results as unknown as BinanceLedgerRow[]),
    lastSuccessAt: state?.last_success_at ?? null,
    lastError: errorCode ? ERROR_LABELS[errorCode] ?? ERROR_LABELS.storage_failed : null,
    windowStart: state?.window_start ?? null,
    windowEnd: state?.window_end ?? null,
  };
}
