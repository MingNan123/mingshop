import { DatabaseSync } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import { describe, expect, it, vi } from 'vitest';
import type { PendingPayment } from './lightning/pending';
import type { BinanceDeposit } from './binance-api';
import type { StablecoinNetworkProfile } from './stablecoin-networks';
import schema from '../../../migrations/0052_binance_deposit_verification.sql?raw';
import {
  binanceAmountUnits, binanceDepositState, ensureBinanceSchema,
  getBinancePaymentState, matchesBinanceDeposit, observeBinanceChainTransfer,
  reconcileBinancePayments,
} from './binance-reconciliation';

const NOW = Date.parse('2026-12-04T06:00:00Z');
const profile = {
  id: 'usdc-base-binance', token: 'usdc', label: 'Base', kind: 'evm', enabled: true,
  receiveAddress: '0x1111111111111111111111111111111111111111',
  endpoint: 'https://base-rpc.example', tokenAddress: '0x2222222222222222222222222222222222222222',
  decimals: 6, confirmations: 12, verification: 'binance', binanceNetwork: 'BASE',
} as const;
function payment(id = 'ord_invoice1'): PendingPayment {
  return {
    id: 1, public_id: id, payment_hash: `hash_${id}`, backend: 'usdc', bolt11: null, amount_sat: null,
    amount_total_cents: 1000, currency: 'usd', email: 'buyer@example.test', items: '[]', shipping_cents: 0,
    shipping_label: null, shipping_weight_grams: null, delivery_method: null, ship_address: null,
    reservation_id: null, stablecoin_network_id: profile.id, stablecoin_network_snapshot: JSON.stringify(profile),
    stablecoin_network_selected_at: '2026-12-04 05:00:00', status: 'pending',
    expires_at: '2026-12-04 05:30:00', created_at: '2026-12-04 04:59:00',
  };
}
function deposit(patch: Partial<BinanceDeposit> = {}): BinanceDeposit {
  return {
    id: '18446744073709551617', coin: 'USDC', network: 'BASE', amount: '10.00000000', status: 1,
    address: profile.receiveAddress, txId: `0x${'a'.repeat(64)}`, insertTime: NOW - 45 * 60_000,
    completeTime: NOW, travelRuleStatus: 0, ...patch,
  };
}

// Use actual SQLite constraints/SQL instead of an object fake that reimplements
// claim semantics. No provider, real credentials, network, or Worker env is used.
function fixture(rows: PendingPayment[] = [payment()]) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`CREATE TABLE pending_payments (
    id INTEGER, public_id TEXT UNIQUE, payment_hash TEXT, backend TEXT, bolt11 TEXT, amount_sat INTEGER,
    amount_total_cents INTEGER, currency TEXT, email TEXT, items TEXT, shipping_cents INTEGER,
    shipping_label TEXT, shipping_weight_grams INTEGER, delivery_method TEXT, ship_address TEXT,
    reservation_id TEXT, stablecoin_network_id TEXT, stablecoin_network_snapshot TEXT,
    stablecoin_network_selected_at TEXT, status TEXT, expires_at TEXT, created_at TEXT
  ); CREATE TABLE orders (public_id TEXT UNIQUE, provider_session_id TEXT UNIQUE, provider_payment_id TEXT);`);
  for (const row of rows) {
    const names = Object.keys(row);
    sqlite.prepare(`INSERT INTO pending_payments (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`)
      .run(...Object.values(row));
  }
  function prepare(sql: string) {
    let values: (string | number | null)[] = [];
    const statement = {
      bind(...args: (string | number | null)[]) { values = args; return statement; },
      async all() { return { results: sqlite.prepare(sql).all(...values), success: true }; },
      async first() { return sqlite.prepare(sql).get(...values) ?? null; },
      async run() { return { meta: sqlite.prepare(sql).run(...values), results: [], success: true }; },
    };
    return statement;
  }
  const db = {
    prepare,
    async batch(statements: ReturnType<typeof prepare>[]) {
      sqlite.exec('BEGIN');
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) { sqlite.exec('ROLLBACK'); throw error; }
    },
  } as unknown as D1Database;
  let settlementEffects = 0;
  const settle = vi.fn(async (pending: PendingPayment, paid: BinanceDeposit) => {
    const result = sqlite.prepare(`INSERT INTO orders (public_id,provider_session_id,provider_payment_id)
      VALUES (?,?,?) ON CONFLICT(provider_session_id) DO NOTHING`)
      .run(pending.public_id, pending.payment_hash, `binance:${paid.id}`);
    if (result.changes) settlementEffects++;
    sqlite.prepare(`UPDATE pending_payments SET status='settled' WHERE public_id=?`).run(pending.public_id);
  });
  return { sqlite, db, settle, effects: () => settlementEffects };
}
const credentials = { apiKey: 'test-only-key', apiSecret: 'test-only-secret' };
const clientWith = (rows: BinanceDeposit[]) => ({ getDeposits: vi.fn(async () => rows) });

describe('Binance deposit matching and settlement policy', () => {
  it('uses exact decimal integer units and rejects rounding/exponents', () => {
    expect(binanceAmountUnits('10.000000000', 6)).toBe(10_000_000n);
    expect(binanceAmountUnits('10.0000001', 6)).toBeNull();
    expect(binanceAmountUnits('1e1', 6)).toBeNull();
    expect(binanceAmountUnits('-10', 6)).toBeNull();
    expect(binanceAmountUnits('9007199254740993.01', 6)).toBe(9007199254740993010000n);
  });

  it('matches transfer time, not the later exchange completion time', () => {
    expect(matchesBinanceDeposit(payment(), profile, deposit())).toBe(true);
    expect(matchesBinanceDeposit(payment(), profile, deposit({ insertTime: NOW }))).toBe(false);
    expect(matchesBinanceDeposit(payment(), profile, deposit({ insertTime: NOW - 62 * 60_000 - 1 }))).toBe(false);
  });

  it('never accepts a deposit made before the network was selected, including within the query overlap', () => {
    const selectedAt = Date.parse('2026-12-04T05:00:00Z');
    expect(matchesBinanceDeposit(payment(), profile, deposit({ insertTime: selectedAt - 1 }))).toBe(false);
    expect(matchesBinanceDeposit(payment(), profile, deposit({ insertTime: selectedAt - 120_000 }))).toBe(false);
    expect(matchesBinanceDeposit(payment(), profile, deposit({ insertTime: selectedAt }))).toBe(true);
  });

  it('requires the exact coin/network/destination/amount and no memo', () => {
    for (const patch of [
      { coin: 'USDT' }, { network: 'ETH' }, { amount: '9.999999' },
      { address: '0x3333333333333333333333333333333333333333' }, { addressTag: 'unexpected' },
    ]) expect(matchesBinanceDeposit(payment(), profile, deposit(patch))).toBe(false);
    const evm = { ...profile, receiveAddress: `0x${'a'.repeat(40)}` };
    expect(matchesBinanceDeposit(payment(), evm, deposit({ address: `0x${'A'.repeat(40)}` }))).toBe(true);
    const tron = { ...profile, token: 'usdt', kind: 'tron', binanceNetwork: 'TRX', receiveAddress: 'TJRabPrwbZy45sbavfcjinPJC18kjpRTv8' } as unknown as StablecoinNetworkProfile & { verification: 'binance'; binanceNetwork: string };
    expect(matchesBinanceDeposit({ ...payment(), backend: 'usdt' }, tron,
      deposit({ coin: 'USDT', network: 'TRX', address: tron.receiveAddress.toLowerCase() }))).toBe(false);
  });

  it('only approves success with no outstanding Travel Rule information', () => {
    expect(binanceDepositState(deposit())).toBe('paid');
    expect(binanceDepositState(deposit({ status: 6 }))).toBe('credited_locked');
    expect(binanceDepositState(deposit({ status: 8 }))).toBe('needs_information');
    expect(binanceDepositState(deposit({ travelRuleStatus: 1 }))).toBe('needs_information');
    expect(binanceDepositState(deposit({ travelRuleStatus: undefined }))).toBe('review');
    expect(binanceDepositState(deposit({ status: 0 }))).toBe('waiting_binance');
    expect(binanceDepositState(deposit({ status: 2 }))).toBe('review');
    expect(binanceDepositState(deposit({ status: 999 }))).toBe('review');
  });
});

describe('Binance reconciliation using in-memory SQLite', () => {
  it('creates the complete additive schema even when a SQL comment contains a semicolon', async () => {
    expect(schema).toContain('Secrets; unrelated');
    const { db, sqlite } = fixture();
    await ensureBinanceSchema(db);
    expect(sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'binance_%' ORDER BY name").all())
      .toEqual([{ name: 'binance_deposit_claims' }, { name: 'binance_payment_checks' }]);
    expect(sqlite.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_binance_checks_state'").get()?.name)
      .toBe('idx_binance_checks_state');
  });

  it('does not retrospectively claim a recent account deposit after the customer creates an invoice', async () => {
    const { db, sqlite, settle } = fixture();
    const recentDeposit = deposit({ insertTime: Date.parse('2026-12-04T04:59:59.999Z') });
    const api = clientWith([recentDeposit]);
    await reconcileBinancePayments(db, 'https://shop.example', credentials, { now: () => NOW, client: api, settle });
    const queryArguments = api.getDeposits.mock.calls[0] as unknown as [string, number];
    expect(queryArguments[1]).toBe(Date.parse('2026-12-04T04:58:00Z'));
    expect(settle).not.toHaveBeenCalled();
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM binance_deposit_claims').get()?.n).toBe(0);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM binance_payment_checks').get()?.n).toBe(0);
  });

  it('keeps chain evidence separate and never downgrades a credited status', async () => {
    const { db, sqlite, settle } = fixture();
    await observeBinanceChainTransfer(db, payment().public_id, deposit().txId);
    expect(await getBinancePaymentState(db, payment().public_id)).toMatchObject({ state: 'chain_confirmed' });
    await reconcileBinancePayments(db, 'https://shop.example', credentials, { now: () => NOW, client: clientWith([deposit({ status: 6 })]), settle });
    expect(await getBinancePaymentState(db, payment().public_id)).toMatchObject({ state: 'credited_locked' });
    await observeBinanceChainTransfer(db, payment().public_id, deposit().txId);
    expect(await getBinancePaymentState(db, payment().public_id)).toMatchObject({ state: 'credited_locked' });
    expect(settle).not.toHaveBeenCalled();
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM orders').get()?.n).toBe(0);
  });

  it('settles a transfer made on time even when Binance credits after expiry', async () => {
    const { db, sqlite, settle, effects } = fixture([{ ...payment(), status: 'expired' }]);
    const summary = await reconcileBinancePayments(db, 'https://shop.example', credentials, { now: () => NOW, client: clientWith([deposit()]), settle });
    expect(summary.settled).toBe(1);
    expect(effects()).toBe(1);
    expect(sqlite.prepare('SELECT deposit_id FROM binance_deposit_claims').get()?.deposit_id).toBe(deposit().id);
    expect(await getBinancePaymentState(db, payment().public_id)).toMatchObject({ state: 'paid' });
    await reconcileBinancePayments(db, 'https://shop.example', credentials, { now: () => NOW, client: clientWith([deposit()]), settle });
    expect(effects()).toBe(1);
  });

  it('does not guess between two same-amount orders', async () => {
    const { db, sqlite, settle } = fixture([payment(), { ...payment('ord_invoice2'), id: 2 }]);
    await reconcileBinancePayments(db, 'https://shop.example', credentials, { now: () => NOW, client: clientWith([deposit()]), settle });
    expect(settle).not.toHaveBeenCalled();
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM binance_deposit_claims').get()?.n).toBe(0);
    expect(await getBinancePaymentState(db, payment().public_id)).toMatchObject({ state: 'review' });
    expect(await getBinancePaymentState(db, 'ord_invoice2')).toMatchObject({ state: 'review' });
  });

  it('does not truncate candidate search before a later conflicting order', async () => {
    const rows = Array.from({ length: 251 }, (_, index) => ({ ...payment(`ord_${index}`), id: index + 1 }));
    const { db, settle } = fixture(rows);
    await reconcileBinancePayments(db, 'https://shop.example', credentials, { now: () => NOW, client: clientWith([deposit()]), settle });
    expect(settle).not.toHaveBeenCalled();
    expect(await getBinancePaymentState(db, 'ord_250')).toMatchObject({ state: 'review' });
  });

  it('routes a wrong amount to review without persisting unrelated deposit details', async () => {
    const { db, sqlite, settle } = fixture();
    await reconcileBinancePayments(db, 'https://shop.example', credentials, { now: () => NOW, client: clientWith([deposit({ amount: '9.999999' })]), settle });
    expect(settle).not.toHaveBeenCalled();
    expect(await getBinancePaymentState(db, payment().public_id)).toMatchObject({ state: 'review' });
    expect(sqlite.prepare('SELECT deposit_id FROM binance_payment_checks').get()?.deposit_id).toBeNull();
  });

  it('does not settle pending, locked, rejected, wrong or information-required deposits', async () => {
    for (const patch of [{ status: 0 }, { status: 2 }, { status: 6 }, { status: 7 }, { status: 8 }, { travelRuleStatus: 1 }, { travelRuleStatus: undefined }]) {
      const { db, settle } = fixture();
      await reconcileBinancePayments(db, 'https://shop.example', credentials, { now: () => NOW, client: clientWith([deposit(patch)]), settle });
      expect(settle).not.toHaveBeenCalled();
    }
  });

  it('fails closed if pagination fails before all records are fetched', async () => {
    const { db, sqlite, settle } = fixture();
    const getDeposits = vi.fn().mockResolvedValueOnce(Array.from({ length: 1000 }, (_, i) => deposit({ id: String(i) }))).mockRejectedValueOnce(new Error('safe provider failure'));
    await expect(reconcileBinancePayments(db, 'https://shop.example', credentials, { now: () => NOW, client: { getDeposits }, settle })).rejects.toThrow('safe provider failure');
    expect(settle).not.toHaveBeenCalled();
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM binance_deposit_claims').get()?.n).toBe(0);
    expect(getDeposits.mock.calls[1][3]).toBe(1000);
  });

  it('retains a claim when settlement fails and recovers it exactly once', async () => {
    const { db, sqlite, settle, effects } = fixture();
    const options = { now: () => NOW, client: clientWith([deposit()]), settle };
    await expect(reconcileBinancePayments(db, 'https://shop.example', credentials, {
      ...options, settle: async () => { throw new Error('interrupted order transaction'); },
    })).rejects.toThrow('interrupted');
    expect(await getBinancePaymentState(db, payment().public_id)).not.toMatchObject({ state: 'paid' });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM binance_deposit_claims').get()?.n).toBe(1);
    await reconcileBinancePayments(db, 'https://shop.example', credentials, options);
    expect(effects()).toBe(1);
  });

  it('cannot reuse a deposit ID, transaction or pending order across claims', async () => {
    const { db, sqlite, settle } = fixture();
    await ensureBinanceSchema(db);
    sqlite.prepare('INSERT INTO binance_deposit_claims (deposit_id,pending_public_id,network,tx_id) VALUES (?,?,?,?)')
      .run('older-record', 'ord_other', deposit().network, deposit().txId.toLowerCase());
    await reconcileBinancePayments(db, 'https://shop.example', credentials, { now: () => NOW, client: clientWith([deposit()]), settle });
    expect(settle).not.toHaveBeenCalled();
    expect(await getBinancePaymentState(db, payment().public_id)).toMatchObject({ state: 'review' });
    expect(() => sqlite.prepare('INSERT INTO binance_deposit_claims (deposit_id,pending_public_id,network,tx_id) VALUES (?,?,?,?)')
      .run('another', 'ord_other', 'BASE', 'different-hash')).toThrow();
  });

  it('does not reuse a transaction that a legacy order already consumed', async () => {
    const { db, sqlite, settle } = fixture();
    sqlite.prepare('INSERT INTO orders (public_id,provider_session_id,provider_payment_id) VALUES (?,?,?)')
      .run('ord_legacy', 'legacy-session', deposit().txId);
    await reconcileBinancePayments(db, 'https://shop.example', credentials, { now: () => NOW, client: clientWith([deposit()]), settle });
    expect(settle).not.toHaveBeenCalled();
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM binance_deposit_claims').get()?.n).toBe(0);
  });

  it('cannot claim a transfer already claimed by a legacy chain watcher under a different network label', async () => {
    const { db, sqlite, settle } = fixture();
    await ensureBinanceSchema(db);
    const transfer = deposit({ txId: `0x${'A'.repeat(64)}` });
    const lowerHash = transfer.txId.toLowerCase();
    // Simulate the chain watcher winning the atomic claim before it commits
    // its paid order. The provider labels deliberately differ (legacy vs BASE).
    sqlite.prepare('INSERT INTO binance_deposit_claims (deposit_id,pending_public_id,network,tx_id) VALUES (?,?,?,?)')
      .run(`chain:${lowerHash}`, 'ord_legacy', 'usdc-base-legacy', lowerHash);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM orders').get()?.n).toBe(0);

    await reconcileBinancePayments(db, 'https://shop.example', credentials, {
      now: () => NOW, client: clientWith([transfer]), settle,
    });

    expect(settle).not.toHaveBeenCalled();
    expect(await getBinancePaymentState(db, payment().public_id)).toMatchObject({ state: 'review' });
    expect(sqlite.prepare('SELECT deposit_id,pending_public_id,network,tx_id FROM binance_deposit_claims').all())
      .toEqual([{ deposit_id: `chain:${lowerHash}`, pending_public_id: 'ord_legacy', network: 'usdc-base-legacy', tx_id: lowerHash }]);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM orders').get()?.n).toBe(0);
  });

  it('ignores old chain snapshots and never persists unrelated account deposits', async () => {
    const legacy = { ...profile } as Record<string, unknown>;
    delete legacy.verification; delete legacy.binanceNetwork;
    const { db, sqlite, settle } = fixture([{ ...payment(), stablecoin_network_snapshot: JSON.stringify(legacy) }]);
    const client = clientWith([deposit()]);
    await reconcileBinancePayments(db, 'https://shop.example', credentials, { now: () => NOW, client, settle });
    expect(client.getDeposits).not.toHaveBeenCalled();
    const other = fixture();
    await reconcileBinancePayments(other.db, 'https://shop.example', credentials, { now: () => NOW,
      client: clientWith([deposit({ address: '0x9999999999999999999999999999999999999999' })]), settle: other.settle });
    expect(other.sqlite.prepare('SELECT COUNT(*) AS n FROM binance_payment_checks').get()?.n).toBe(0);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM binance_deposit_claims').get()?.n).toBe(0);
  });
});
