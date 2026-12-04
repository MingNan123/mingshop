import { DatabaseSync } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import { describe, expect, it, vi } from 'vitest';
import { BinanceApiError, type BinanceDeposit } from './binance-api';
import { BinanceLedgerError, ensureBinanceLedgerSchema, loadBinanceLedger, syncBinanceLedger } from './binance-ledger';

const NOW = Date.parse('2026-12-04T09:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const credentials = { apiKey: 'fixture-key-only', apiSecret: 'fixture-secret-only' };

function receipt(patch: Partial<BinanceDeposit> = {}): BinanceDeposit {
  return {
    id: '18446744073709551617', coin: 'USDC', network: 'BASE', amount: '10.00000000',
    address: `0x${'a'.repeat(40)}`, txId: `0x${'b'.repeat(64)}`, status: 1, travelRuleStatus: 0,
    insertTime: NOW - 60_000, completeTime: NOW - 30_000, ...patch,
  };
}
function clientFor(receipts: BinanceDeposit[]) {
  return { getDeposits: vi.fn(async (coin: string, _start: number, _end: number, offset = 0, limit = 1000) =>
    receipts.filter(row => row.coin === coin).slice(offset, offset + limit)) };
}

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`CREATE TABLE pending_payments (
    public_id TEXT UNIQUE, backend TEXT, status TEXT, created_at TEXT,
    stablecoin_network_id TEXT, stablecoin_network_snapshot TEXT, stablecoin_network_selected_at TEXT
  ); CREATE TABLE orders (
    id INTEGER PRIMARY KEY, public_id TEXT UNIQUE, provider_payment_id TEXT,
    amount_total_cents INTEGER, currency TEXT, payment_method TEXT, status TEXT
  );`);
  const calls: { sql: string; values: unknown[] }[] = [];
  const control = { failBatchSql: undefined as ((sql: string) => boolean) | undefined };
  function prepare(sql: string) {
    let values: (string | number | null)[] = [];
    const execute = () => {
      calls.push({ sql, values });
      const results = sqlite.prepare(sql).all(...values);
      const changes = Number(sqlite.prepare('SELECT changes() AS n').get()?.n ?? 0);
      return { results, meta: { changes }, success: true };
    };
    const statement = {
      sql,
      bind(...args: (string | number | null)[]) { values = args; return statement; },
      execute,
      async all() { return execute(); },
      async first() { return execute().results[0] ?? null; },
      async run() { return execute(); },
    };
    return statement;
  }
  const db = {
    prepare,
    async batch(statements: ReturnType<typeof prepare>[]) {
      sqlite.exec('BEGIN');
      try {
        const result = statements.map(statement => {
          if (control.failBatchSql?.(statement.sql)) throw new Error('fixture raw DB failure containing private-value');
          return statement.execute();
        });
        sqlite.exec('COMMIT');
        return result;
      } catch (error) { sqlite.exec('ROLLBACK'); throw error; }
    },
  } as unknown as D1Database;
  function order(deposit: BinanceDeposit, patch: { id?: number; publicId?: string; providerPaymentId?: string; method?: string; status?: string; cents?: number } = {}) {
    const id = patch.id ?? 1;
    const publicId = patch.publicId ?? `ord_fixture_${id}`;
    sqlite.prepare('INSERT INTO orders (id,public_id,provider_payment_id,amount_total_cents,currency,payment_method,status) VALUES (?,?,?,?,?,?,?)')
      .run(id, publicId, patch.providerPaymentId ?? `binance:${deposit.id}`, patch.cents ?? 1000, 'usd', patch.method ?? deposit.coin.toLowerCase(), patch.status ?? 'paid');
    return publicId;
  }
  function claim(deposit: BinanceDeposit, publicId = 'ord_fixture_1', patch: { network?: string; txId?: string } = {}) {
    sqlite.prepare('INSERT INTO binance_deposit_claims (deposit_id,pending_public_id,network,tx_id) VALUES (?,?,?,?)')
      .run(deposit.id, publicId, patch.network ?? deposit.network, patch.txId ?? deposit.txId.toLowerCase());
  }
  return { db, sqlite, calls, control, order, claim };
}

describe('Binance account reporting ledger', () => {
  it('starts empty without reading an account or assuming an unbounded date range', async () => {
    const { db } = fixture();
    const view = await loadBinanceLedger(db);
    expect(view.rows).toEqual([]);
    expect(view.count).toBe(0);
    expect(view.windowStart).toBeNull();
    expect(view.windowEnd).toBeNull();
    expect(view.lastSuccessAt).toBeNull();
    expect(view.summary.USDC.confirmedAmount).toBe('0');
    expect(view.summary.USDT.confirmedAmount).toBe('0');
  });

  it('reports confirmed account receipts separately from authoritative merchant orders', async () => {
    const f = fixture();
    await ensureBinanceLedgerSchema(f.db);
    const merchant = receipt({ id: 'merchant', amount: '0.1', txId: `0x${'1'.repeat(64)}` });
    const unmatched = receipt({ id: 'personal', amount: '0.2', txId: `0x${'2'.repeat(64)}` });
    const precise = receipt({ id: 'precise', amount: '9007199254740993.000000000000000001', txId: `0x${'3'.repeat(64)}` });
    const usdt = receipt({ id: 'usdt', coin: 'USDT', network: 'SOL', amount: '2.50000000', txId: 'solana-fixture-transaction' });
    const locked = receipt({ id: 'locked', amount: '500', status: 6, txId: `0x${'4'.repeat(64)}` });
    const pending = receipt({ id: 'pending', status: 0, completeTime: 0, txId: `0x${'5'.repeat(64)}` });
    const review = receipt({ id: 'review', travelRuleStatus: undefined, txId: `0x${'6'.repeat(64)}` });
    f.order(merchant, { status: 'refunded', cents: 10 });
    f.claim(merchant);
    await syncBinanceLedger(f.db, credentials, { now: () => NOW, client: clientFor([merchant, unmatched, precise, usdt, locked, pending, review]) });
    const view = await loadBinanceLedger(f.db);
    expect(view.count).toBe(4);
    expect(view.rows.find(row => row.depositId === 'merchant')).toMatchObject({
      matchStatus: 'merchant', orderId: 1, orderPublicId: 'ord_fixture_1', orderAmountMinor: 10, orderCurrency: 'usd',
    });
    expect(view.summary.USDC).toEqual({
      confirmedAmount: '9007199254740993.300000000000000001', merchantAmount: '0.1',
      unmatchedAmount: '9007199254740993.200000000000000001', confirmedCount: 3,
      merchantCount: 1, unmatchedCount: 2, lockedCount: 1, pendingCount: 1, reviewCount: 1,
    });
    expect(view.summary.USDT.confirmedAmount).toBe('2.5');
    const allUsdc = await loadBinanceLedger(f.db, { coin: 'USDC', status: 'all' });
    expect(allUsdc.count).toBe(6);
    expect(allUsdc.rows.every(row => row.coin === 'USDC')).toBe(true);
    expect(allUsdc.summary.USDT.confirmedAmount).toBe('2.5');
    expect(allUsdc.rows.find(row => row.depositId === 'pending')?.completeTime).toBeNull();
    expect(f.sqlite.prepare('SELECT COUNT(*) AS n FROM orders').get()?.n).toBe(1);
    expect(f.sqlite.prepare('SELECT COUNT(*) AS n FROM binance_deposit_claims').get()?.n).toBe(1);
  });

  it('never guesses an order from amount, address, TxID or a bare provider ID', async () => {
    const f = fixture();
    await ensureBinanceLedgerSchema(f.db);
    const bareOrder = receipt({ id: 'bare-order', txId: `0x${'1'.repeat(64)}` });
    const pendingOrder = receipt({ id: 'pending-order', txId: `0x${'2'.repeat(64)}` });
    const wrongHash = receipt({ id: 'wrong-hash', txId: `0x${'3'.repeat(64)}` });
    const wrongMethod = receipt({ id: 'wrong-method', txId: `0x${'4'.repeat(64)}` });
    f.order(bareOrder, { id: 1 });
    f.claim(pendingOrder, 'ord_not_settled');
    f.order(wrongHash, { id: 2 });
    f.claim(wrongHash, 'ord_fixture_2', { txId: `0x${'e'.repeat(64)}` });
    f.order(wrongMethod, { id: 3, method: 'usdt' });
    f.claim(wrongMethod, 'ord_fixture_3');
    await syncBinanceLedger(f.db, credentials, { now: () => NOW, client: clientFor([bareOrder, pendingOrder, wrongHash, wrongMethod]) });
    const rows = (await loadBinanceLedger(f.db)).rows;
    expect(rows.find(row => row.depositId === 'bare-order')).toMatchObject({ matchStatus: 'unmatched', orderPublicId: null });
    expect(rows.find(row => row.depositId === 'pending-order')).toMatchObject({ matchStatus: 'pending_order', pendingPublicId: 'ord_not_settled', orderPublicId: null });
    expect(rows.find(row => row.depositId === 'wrong-hash')).toMatchObject({ matchStatus: 'unmatched', orderPublicId: null });
    expect(rows.find(row => row.depositId === 'wrong-method')).toMatchObject({ matchStatus: 'pending_order', orderPublicId: null });
  });

  it('accepts internal account receipts with an empty TxID and never hash-matches them', async () => {
    const f = fixture();
    await ensureBinanceLedgerSchema(f.db);
    const internal = receipt({ id: 'internal-fixture', txId: '', transferType: 1 });
    f.order(internal);
    f.claim(internal);
    await syncBinanceLedger(f.db, credentials, { now: () => NOW, client: clientFor([internal]) });
    expect((await loadBinanceLedger(f.db)).rows[0]).toMatchObject({ depositId: 'internal-fixture', txId: '', matchStatus: 'unmatched', orderPublicId: null });
  });

  it('fully pages a 1000-row response and uses bounded bulk payloads', async () => {
    const f = fixture();
    const receipts = Array.from({ length: 1000 }, (_, index) => receipt({ id: `row-${index}`, insertTime: NOW - index - 1 }));
    const client = clientFor(receipts);
    expect(await syncBinanceLedger(f.db, credentials, { now: () => NOW, client })).toEqual({ synced: 1000, skipped: false });
    expect(client.getDeposits.mock.calls.map(call => [call[0], call[3]])).toEqual([['USDC', 0], ['USDC', 1000], ['USDT', 0]]);
    expect((await loadBinanceLedger(f.db, { limit: 3, offset: 2 })).rows.map(row => row.depositId)).toEqual(['row-2', 'row-3', 'row-4']);
    const inserts = f.calls.filter(call => /INSERT INTO binance_deposit_ledger/.test(call.sql));
    expect(inserts).toHaveLength(1);
    const payload = inserts[0].values[2] as string;
    expect(new TextEncoder().encode(payload).byteLength).toBeLessThanOrEqual(1024 * 1024);
    expect((await loadBinanceLedger(f.db)).count).toBe(1000);
  });

  it('deduplicates identical deposit IDs and treats decimal formatting as the same amount', async () => {
    const f = fixture();
    const first = receipt();
    expect(await syncBinanceLedger(f.db, credentials, { now: () => NOW, client: clientFor([first, { ...first, amount: '10.0' }]) })).toMatchObject({ synced: 1 });
    await syncBinanceLedger(f.db, credentials, { force: true, now: () => NOW + 1, client: clientFor([{ ...first, amount: '010.000', status: 6, completeTime: 0 }]) });
    expect((await loadBinanceLedger(f.db, { status: 'all' })).rows[0]).toMatchObject({ amount: '10', status: 6, completeTime: null });
  });

  it('preserves the last complete snapshot when the second coin fails and stores only safe errors', async () => {
    const f = fixture();
    await syncBinanceLedger(f.db, credentials, { now: () => NOW, client: clientFor([receipt()]) });
    const previous = await loadBinanceLedger(f.db);
    const getDeposits = vi.fn(async (coin: string) => {
      if (coin === 'USDT') throw new BinanceApiError('RAW private-value signed-url secret=do-not-store', { reason: 'upstream', httpStatus: 500 });
      return [receipt({ id: 'must-not-partially-publish' })];
    });
    await expect(syncBinanceLedger(f.db, credentials, { force: true, now: () => NOW + 1, client: { getDeposits } })).rejects.toBeInstanceOf(BinanceLedgerError);
    const view = await loadBinanceLedger(f.db);
    expect(view.rows).toEqual(previous.rows);
    expect(view.lastSuccessAt).toBe(previous.lastSuccessAt);
    expect(view.windowEnd).toBe(previous.windowEnd);
    expect(view.lastError).toContain('上次完整记录已保留');
    expect(JSON.stringify(f.sqlite.prepare('SELECT * FROM binance_ledger_sync_state').all())).not.toMatch(/private-value|signed-url|do-not-store/);
    expect(f.sqlite.prepare('SELECT COUNT(*) AS n FROM binance_deposit_ledger').get()?.n).toBe(1);
  });

  it('rolls the entire persistence batch back if publication fails after inserts', async () => {
    const f = fixture();
    await syncBinanceLedger(f.db, credentials, { now: () => NOW, client: clientFor([receipt()]) });
    const previous = await loadBinanceLedger(f.db);
    f.control.failBatchSql = sql => /UPDATE binance_ledger_sync_state SET last_success_at/.test(sql);
    await expect(syncBinanceLedger(f.db, credentials, { force: true, now: () => NOW + 1, client: clientFor([receipt({ id: 'rollback-new' })]) })).rejects.toBeInstanceOf(BinanceLedgerError);
    f.control.failBatchSql = undefined;
    expect((await loadBinanceLedger(f.db)).rows).toEqual(previous.rows);
    expect(f.sqlite.prepare('SELECT COUNT(*) AS n FROM binance_deposit_ledger').get()?.n).toBe(1);
  });

  it('rejects changed immutable receipt identity before any upsert can publish', async () => {
    for (const patch of [
      { amount: '11' }, { network: 'ETH' }, { address: `0x${'c'.repeat(40)}` },
      { insertTime: NOW - 90_000 }, { txId: `0x${'f'.repeat(64)}` },
    ]) {
      const f = fixture();
      await syncBinanceLedger(f.db, credentials, { now: () => NOW, client: clientFor([receipt()]) });
      const previous = await loadBinanceLedger(f.db);
      await expect(syncBinanceLedger(f.db, credentials, { force: true, now: () => NOW + 1,
        client: clientFor([receipt({ id: 'new-before-conflict' }), receipt(patch)]) })).rejects.toBeInstanceOf(BinanceLedgerError);
      expect((await loadBinanceLedger(f.db)).rows).toEqual(previous.rows);
      expect(f.sqlite.prepare('SELECT COUNT(*) AS n FROM binance_deposit_ledger').get()?.n).toBe(1);
    }
  });

  it('throttles automatic retries after failure but lets force bypass only the interval', async () => {
    const f = fixture();
    const failing = { getDeposits: vi.fn(async () => { throw new BinanceApiError('fixture transport failure', { reason: 'transport' }); }) };
    await expect(syncBinanceLedger(f.db, credentials, { now: () => NOW, client: failing })).rejects.toBeInstanceOf(BinanceLedgerError);
    const next = clientFor([receipt()]);
    expect(await syncBinanceLedger(f.db, credentials, { now: () => NOW + 60_000, client: next })).toEqual({ synced: 0, skipped: true });
    expect(next.getDeposits).not.toHaveBeenCalled();
    expect(await syncBinanceLedger(f.db, credentials, { force: true, now: () => NOW + 60_000, client: next })).toEqual({ synced: 1, skipped: false });
    f.sqlite.prepare('UPDATE binance_ledger_sync_state SET lease_token=?,lease_until=? WHERE id=1').run('other-worker', NOW + 600_000);
    next.getDeposits.mockClear();
    expect(await syncBinanceLedger(f.db, credentials, { force: true, now: () => NOW + 120_000, client: next })).toEqual({ synced: 0, skipped: true });
    expect(next.getDeposits).not.toHaveBeenCalled();
  });

  it('fences a stale worker out of every write without clearing a successor lease', async () => {
    const f = fixture();
    await ensureBinanceLedgerSchema(f.db);
    const client = { getDeposits: vi.fn(async (coin: string) => {
      if (coin === 'USDT') f.sqlite.prepare('UPDATE binance_ledger_sync_state SET lease_token=?,lease_until=? WHERE id=1').run('successor', NOW + 600_000);
      return coin === 'USDC' ? [receipt()] : [];
    }) };
    await expect(syncBinanceLedger(f.db, credentials, { now: () => NOW, client })).rejects.toMatchObject({ code: 'lease_lost' });
    expect(f.sqlite.prepare('SELECT COUNT(*) AS n FROM binance_deposit_ledger').get()?.n).toBe(0);
    expect(f.sqlite.prepare('SELECT lease_token,last_error_code FROM binance_ledger_sync_state').get()).toMatchObject({ lease_token: 'successor', last_error_code: null });
  });

  it('rejects an exhausted full final page instead of publishing a truncated account history', async () => {
    const f = fixture();
    const fullPage = Array.from({ length: 1000 }, () => receipt());
    const client = { getDeposits: vi.fn(async () => fullPage) };
    await expect(syncBinanceLedger(f.db, credentials, { now: () => NOW, client })).rejects.toMatchObject({ code: 'incomplete_history' });
    expect(client.getDeposits).toHaveBeenCalledTimes(10);
    expect(f.sqlite.prepare('SELECT COUNT(*) AS n FROM binance_deposit_ledger').get()?.n).toBe(0);
    expect((await loadBinanceLedger(f.db)).lastSuccessAt).toBeNull();
  });

  it('rejects malformed, conflicting, out-of-window and wrong-coin rows without partial writes', async () => {
    for (const rows of [
      [receipt({ amount: '1e1' })], [receipt({ coin: 'USDT' })],
      [receipt({ insertTime: NOW - 90 * DAY })], [receipt({ status: -1 })],
      [receipt(), receipt({ amount: '11' })],
    ]) {
      const f = fixture();
      await expect(syncBinanceLedger(f.db, credentials, { now: () => NOW,
        client: { getDeposits: vi.fn(async () => rows) } })).rejects.toMatchObject({ code: 'invalid_response' });
      expect(f.sqlite.prepare('SELECT COUNT(*) AS n FROM binance_deposit_ledger').get()?.n).toBe(0);
    }
  });

  it('publishes a new empty account snapshot without mixing or deleting prior receipts', async () => {
    const f = fixture();
    await syncBinanceLedger(f.db, credentials, { now: () => NOW, client: clientFor([receipt()]) });
    await syncBinanceLedger(f.db, { apiKey: 'another-fixture-account', apiSecret: 'another-fixture-secret' },
      { force: true, now: () => NOW + 1, client: clientFor([]) });
    expect((await loadBinanceLedger(f.db)).count).toBe(0);
    expect((await loadBinanceLedger(f.db)).summary.USDC.confirmedAmount).toBe('0');
    expect(f.sqlite.prepare('SELECT COUNT(*) AS n FROM binance_deposit_ledger').get()?.n).toBe(1);
  });

  it('keeps older financial receipts while exposing only the last complete 89-day window', async () => {
    const f = fixture();
    await syncBinanceLedger(f.db, credentials, { now: () => NOW, client: clientFor([receipt()]) });
    const later = NOW + 90 * DAY;
    await syncBinanceLedger(f.db, credentials, { now: () => later,
      client: clientFor([receipt({ id: 'later', insertTime: later - 60_000, completeTime: later - 30_000 })]) });
    const view = await loadBinanceLedger(f.db);
    expect(view.rows.map(row => row.depositId)).toEqual(['later']);
    expect(view.windowStart).toBe(later - 89 * DAY);
    expect(view.windowEnd).toBe(later);
    expect(f.sqlite.prepare('SELECT COUNT(*) AS n FROM binance_deposit_ledger').get()?.n).toBe(2);
  });

  it('allows bounded filters only and never injects user input into reporting SQL', async () => {
    const f = fixture();
    await expect(loadBinanceLedger(f.db, { coin: "USDC' OR 1=1" as 'USDC' })).rejects.toThrow('coin filter');
    await expect(loadBinanceLedger(f.db, { status: 'anything' as 'all' })).rejects.toThrow('status filter');
    await expect(loadBinanceLedger(f.db, { limit: 1001 })).rejects.toThrow('pagination');
    await expect(loadBinanceLedger(f.db, { offset: -1 })).rejects.toThrow('pagination');
  });
});
