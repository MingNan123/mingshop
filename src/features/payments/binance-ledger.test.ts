import { DatabaseSync } from 'node:sqlite';
import claimsSchema from '../../../migrations/0052_binance_deposit_verification.sql?raw';
import legacySchema from '../../../migrations/0053_binance_account_ledger.sql?raw';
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
  sqlite.exec(claimsSchema);
  sqlite.exec(legacySchema);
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


function merchant(f: ReturnType<typeof fixture>, row: BinanceDeposit, id = 1) {
  const publicId = f.order(row, { id });
  f.claim(row, publicId);
}
function seedCache(f: ReturnType<typeof fixture>, row: BinanceDeposit, generation = 'legacy') {
  f.sqlite.prepare('INSERT INTO binance_deposit_ledger (deposit_id,coin,network,amount,address,tx_id,status,travel_rule_status,insert_time,complete_time,generation,synced_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(row.id,row.coin,row.network,row.amount,row.address,row.txId.toLowerCase(),row.status,row.travelRuleStatus ?? null,row.insertTime,row.completeTime ?? null,generation,'2026-12-04T09:00:00Z');
}

describe('Binance shop-order receipts only', () => {
  it('purges four unrelated cached generations and makes no history request without eligible paid orders', async () => {
    const f=fixture();
    for(let i=0;i<4;i++) seedCache(f,receipt({id:'personal-'+i}),'old-'+i);
    const client=clientFor([receipt()]);
    expect(await syncBinanceLedger(f.db,credentials,{now:()=>NOW,client})).toEqual({synced:0,skipped:false});
    expect(client.getDeposits).not.toHaveBeenCalled();
    expect(f.sqlite.prepare('SELECT COUNT(*) AS n FROM binance_deposit_ledger').get()?.n).toBe(0);
    const view=await loadBinanceLedger(f.db);
    expect(view.rows).toEqual([]);
    expect(view.summary.USDC.merchantAmount).toBe('0');
    expect(view.windowStart).toBe(NOW-89*DAY);
    expect(f.sqlite.prepare('SELECT COUNT(*) AS n FROM orders').get()?.n).toBe(0);
    expect(f.sqlite.prepare('SELECT COUNT(*) AS n FROM binance_deposit_claims').get()?.n).toBe(0);
  });

  it('drops unrelated malformed rows before normalization and queries only needed coins', async()=>{
    const f=fixture(), row=receipt(); merchant(f,row);
    const personal={...receipt({id:'personal'}),amount:'not-an-amount',txId:null} as unknown as BinanceDeposit;
    const client={getDeposits:vi.fn(async(_coin:string)=>[personal,row])};
    await syncBinanceLedger(f.db,credentials,{now:()=>NOW,client});
    expect(client.getDeposits).toHaveBeenCalledTimes(1);
    expect(client.getDeposits.mock.calls[0][0]).toBe('USDC');
    const view=await loadBinanceLedger(f.db);
    expect(view.rows.map(r=>r.depositId)).toEqual([row.id]);
    expect(view.rows[0]).toMatchObject({matchStatus:'merchant',orderPublicId:'ord_fixture_1'});
    expect(JSON.stringify(f.calls.filter(c=>/INSERT INTO binance_deposit_ledger/.test(c.sql)).map(c=>c.values))).not.toContain('personal');
    expect(f.sqlite.prepare('SELECT COUNT(*) AS n FROM orders').get()?.n).toBe(1);
    expect(f.sqlite.prepare('SELECT COUNT(*) AS n FROM binance_deposit_claims').get()?.n).toBe(1);
  });

  it('preserves cached merchant records but purges unrelated cache including older generations',async()=>{
    const f=fixture(),row=receipt(); merchant(f,row);
    seedCache(f,row,'old-merchant');seedCache(f,receipt({id:'personal'}),'old-account');
    await ensureBinanceLedgerSchema(f.db);
    expect(f.sqlite.prepare('SELECT deposit_id FROM binance_deposit_ledger').all().map(r=>r.deposit_id)).toEqual([row.id]);
    expect(f.sqlite.prepare('SELECT COUNT(*) AS n FROM orders').get()?.n).toBe(1);
    expect(f.sqlite.prepare('SELECT COUNT(*) AS n FROM binance_deposit_claims').get()?.n).toBe(1);
  });

  it('excludes pending-only claims, bare provider IDs, wrong methods and blank hashes',async()=>{
    const f=fixture();
    const pending=receipt({id:'pending',txId:'0x'+'1'.repeat(64)}),bare=receipt({id:'bare',txId:'0x'+'2'.repeat(64)});
    const wrong=receipt({id:'wrong',txId:'0x'+'3'.repeat(64)}),blank=receipt({id:'internal',txId:''});
    f.claim(pending,'ord_pending');f.order(bare,{id:1});
    f.order(wrong,{id:2,method:'waffo'});f.claim(wrong,'ord_fixture_2');f.order(blank,{id:3});f.claim(blank,'ord_fixture_3');
    const client=clientFor([pending,bare,wrong,blank]);
    await syncBinanceLedger(f.db,credentials,{now:()=>NOW,client});
    expect(client.getDeposits).not.toHaveBeenCalled();
    expect((await loadBinanceLedger(f.db,{status:'all'})).count).toBe(0);
  });

  it('rejects incompatible identity for an eligible deposit ID',async()=>{
    for(const patch of [{coin:'USDT'},{network:'ETH'},{txId:'0x'+'f'.repeat(64)}]){
      const f=fixture();merchant(f,receipt());
      await expect(syncBinanceLedger(f.db,credentials,{now:()=>NOW,client:{getDeposits:vi.fn(async()=>[receipt(patch)])}})).rejects.toMatchObject({code:'invalid_response'});
      expect(f.sqlite.prepare('SELECT COUNT(*) AS n FROM binance_deposit_ledger').get()?.n).toBe(0);
    }
  });

  it('prevents stale insert, replace and update code from reintroducing personal records',async()=>{
    const f=fixture();merchant(f,receipt());
    await syncBinanceLedger(f.db,credentials,{now:()=>NOW,client:clientFor([receipt()])});
    expect(()=>seedCache(f,receipt({id:'stale-personal'}))).toThrow('Merchant receipt association required');
    expect(()=>f.sqlite.prepare("INSERT OR REPLACE INTO binance_deposit_ledger SELECT 'stale-replacement',coin,network,amount,address,tx_id,status,travel_rule_status,insert_time,complete_time,generation,synced_at FROM binance_deposit_ledger LIMIT 1").run()).toThrow('Merchant receipt association required');
    expect(()=>f.sqlite.prepare('UPDATE binance_deposit_ledger SET tx_id=?').run('unrelated-tx')).toThrow('Merchant receipt association required');
    await syncBinanceLedger(f.db,credentials,{force:true,now:()=>NOW+1,client:clientFor([receipt(),receipt({id:'personal-rerun'})])});
    expect(f.sqlite.prepare('SELECT COUNT(*) AS n FROM binance_deposit_ledger').get()?.n).toBe(1);
  });

  it('rechecks eligibility at commit and cleans an invalidated association on subsequent reads',async()=>{
    const f=fixture();merchant(f,receipt());
    const client={getDeposits:vi.fn(async()=>{f.sqlite.prepare('DELETE FROM orders WHERE id=1').run();return[receipt()];})};
    await expect(syncBinanceLedger(f.db,credentials,{now:()=>NOW,client})).rejects.toBeInstanceOf(BinanceLedgerError);
    expect(f.sqlite.prepare('SELECT COUNT(*) AS n FROM binance_deposit_ledger').get()?.n).toBe(0);
    const g=fixture();merchant(g,receipt());
    await syncBinanceLedger(g.db,credentials,{now:()=>NOW,client:clientFor([receipt()])});
    g.sqlite.prepare('DELETE FROM orders WHERE id=1').run(); // Disposable concurrent-administrator fixture only.
    expect((await loadBinanceLedger(g.db)).count).toBe(0);
    expect(g.sqlite.prepare('SELECT COUNT(*) AS n FROM binance_deposit_ledger').get()?.n).toBe(0);
    expect(g.sqlite.prepare('SELECT COUNT(*) AS n FROM binance_deposit_claims').get()?.n).toBe(1);
  });

  it('summarizes exact merchant gross credits separately by coin, retaining refunded order links',async()=>{
    const f=fixture(),rows=[receipt({id:'a',amount:'0.1',txId:'0x'+'1'.repeat(64)}),receipt({id:'b',amount:'0.2',txId:'0x'+'2'.repeat(64)}),
      receipt({id:'usdt',coin:'USDT',network:'BSC',amount:'2.5',txId:'0x'+'3'.repeat(64)}),receipt({id:'locked',status:6,txId:'0x'+'4'.repeat(64)}),
      receipt({id:'pending',status:0,txId:'0x'+'5'.repeat(64)}),receipt({id:'review',travelRuleStatus:undefined,txId:'0x'+'6'.repeat(64)})];
    rows.forEach((r,i)=>merchant(f,r,i+1));f.sqlite.prepare("UPDATE orders SET status='refunded' WHERE id=1").run();
    await syncBinanceLedger(f.db,credentials,{now:()=>NOW,client:clientFor([...rows,receipt({id:'personal'})])});
    const view=await loadBinanceLedger(f.db);
    expect(view.count).toBe(3);
    expect(view.summary.USDC).toEqual({confirmedAmount:'0.3',merchantAmount:'0.3',unmatchedAmount:'0',confirmedCount:2,merchantCount:2,unmatchedCount:0,lockedCount:1,pendingCount:1,reviewCount:1});
    expect(view.summary.USDT.merchantAmount).toBe('2.5');expect(view.rows.find(r=>r.depositId==='a')?.orderPublicId).toBe('ord_fixture_1');
    expect((await loadBinanceLedger(f.db,{coin:'USDC',status:'all'})).count).toBe(5);
    expect(f.sqlite.prepare('SELECT COUNT(*) AS n FROM orders').get()?.n).toBe(6);
    expect(f.sqlite.prepare('SELECT COUNT(*) AS n FROM binance_deposit_claims').get()?.n).toBe(6);
  });

  it('finishes a full1000-row page before publication and bounds bulk payload size',async()=>{
    const f=fixture(),rows=Array.from({length:1000},(_,i)=>receipt({id:'merchant-'+i,txId:'0x'+(i+1).toString(16).padStart(64,'0'),insertTime:NOW-i-1}));
    rows.forEach((r,i)=>merchant(f,r,i+1));const client=clientFor(rows);
    expect(await syncBinanceLedger(f.db,credentials,{now:()=>NOW,client})).toEqual({synced:1000,skipped:false});
    expect(client.getDeposits.mock.calls.map(c=>[c[0],c[3]])).toEqual([['USDC',0],['USDC',1000]]);
    expect((await loadBinanceLedger(f.db,{limit:3,offset:2})).rows.map(r=>r.depositId)).toEqual(['merchant-2','merchant-3','merchant-4']);
    const writes=f.calls.filter(c=>/INSERT INTO binance_deposit_ledger/.test(c.sql));expect(writes).toHaveLength(1);
    expect(new TextEncoder().encode(writes[0].values[2] as string).byteLength).toBeLessThanOrEqual(1024*1024);
  });

  it('keeps the last complete snapshot on needed-coin failure and stores only safe error codes',async()=>{
    const f=fixture(),a=receipt(),b=receipt({id:'needed-usdt',coin:'USDT',network:'BSC',txId:'0x'+'2'.repeat(64)});merchant(f,a);merchant(f,b,2);
    await syncBinanceLedger(f.db,credentials,{now:()=>NOW,client:clientFor([a,b])});const previous=await loadBinanceLedger(f.db);
    const client={getDeposits:vi.fn(async(coin:string)=>{if(coin==='USDT')throw new BinanceApiError('RAW private-value signed-url secret=never-store',{reason:'upstream'});return[a];})};
    await expect(syncBinanceLedger(f.db,credentials,{force:true,now:()=>NOW+1,client})).rejects.toBeInstanceOf(BinanceLedgerError);
    const view=await loadBinanceLedger(f.db);expect(view.rows).toEqual(previous.rows);expect(view.lastSuccessAt).toBe(previous.lastSuccessAt);
    expect(JSON.stringify(f.sqlite.prepare('SELECT * FROM binance_ledger_sync_state').all())).not.toMatch(/private-value|signed-url|never-store/);
  });

  it('rolls back failed persistence and changed immutable receipt identities',async()=>{
    const f=fixture();merchant(f,receipt());await syncBinanceLedger(f.db,credentials,{now:()=>NOW,client:clientFor([receipt()])});const previous=await loadBinanceLedger(f.db);
    f.control.failBatchSql=sql=>/UPDATE binance_ledger_sync_state SET last_success_at/.test(sql);
    await expect(syncBinanceLedger(f.db,credentials,{force:true,now:()=>NOW+1,client:clientFor([receipt({status:6})])})).rejects.toBeInstanceOf(BinanceLedgerError);
    f.control.failBatchSql=undefined;expect((await loadBinanceLedger(f.db)).rows).toEqual(previous.rows);
    for(const patch of [{amount:'11'},{address:'0x'+'c'.repeat(40)},{insertTime:NOW-90_000}]){
      await expect(syncBinanceLedger(f.db,credentials,{force:true,now:()=>NOW+2,client:clientFor([receipt(patch)])})).rejects.toBeInstanceOf(BinanceLedgerError);
      expect((await loadBinanceLedger(f.db)).rows).toEqual(previous.rows);
    }
  });

  it('throttles automatic failures and never lets force bypass another lease',async()=>{
    const f=fixture();merchant(f,receipt());
    const bad={getDeposits:vi.fn(async()=>{throw new BinanceApiError('fixture failure',{reason:'transport'});})};
    await expect(syncBinanceLedger(f.db,credentials,{now:()=>NOW,client:bad})).rejects.toBeInstanceOf(BinanceLedgerError);
    const client=clientFor([receipt()]);expect(await syncBinanceLedger(f.db,credentials,{now:()=>NOW+60_000,client})).toEqual({synced:0,skipped:true});expect(client.getDeposits).not.toHaveBeenCalled();
    expect(await syncBinanceLedger(f.db,credentials,{force:true,now:()=>NOW+60_000,client})).toMatchObject({synced:1});
    f.sqlite.prepare('UPDATE binance_ledger_sync_state SET lease_token=?,lease_until=? WHERE id=1').run('other-worker',NOW+600_000);client.getDeposits.mockClear();
    expect(await syncBinanceLedger(f.db,credentials,{force:true,now:()=>NOW+120_000,client})).toEqual({synced:0,skipped:true});expect(client.getDeposits).not.toHaveBeenCalled();
  });

  it('fences stale workers without clearing successor state',async()=>{
    const f=fixture();merchant(f,receipt());const client={getDeposits:vi.fn(async()=>{f.sqlite.prepare('UPDATE binance_ledger_sync_state SET lease_token=?,lease_until=? WHERE id=1').run('successor',NOW+600_000);return[receipt()];})};
    await expect(syncBinanceLedger(f.db,credentials,{now:()=>NOW,client})).rejects.toMatchObject({code:'lease_lost'});
    expect(f.sqlite.prepare('SELECT COUNT(*) AS n FROM binance_deposit_ledger').get()?.n).toBe(0);
    expect(f.sqlite.prepare('SELECT lease_token,last_error_code FROM binance_ledger_sync_state').get()).toMatchObject({lease_token:'successor',last_error_code:null});
  });

  it('rejects an exhausted full terminal page even when its records are unrelated',async()=>{
    const f=fixture();merchant(f,receipt());const page=Array.from({length:1000},()=>receipt({id:'personal'}));const client={getDeposits:vi.fn(async()=>page)};
    await expect(syncBinanceLedger(f.db,credentials,{now:()=>NOW,client})).rejects.toMatchObject({code:'incomplete_history'});expect(client.getDeposits).toHaveBeenCalledTimes(10);
    expect(f.sqlite.prepare('SELECT COUNT(*) AS n FROM binance_deposit_ledger').get()?.n).toBe(0);
  });

  it('deduplicates equivalent decimals and keeps historical merchant receipts outside the visible window',async()=>{
    const f=fixture();merchant(f,receipt());await syncBinanceLedger(f.db,credentials,{now:()=>NOW,client:clientFor([receipt(),receipt({amount:'10.0'})])});
    await syncBinanceLedger(f.db,credentials,{force:true,now:()=>NOW+1,client:clientFor([receipt({amount:'010.000',status:6})])});
    expect((await loadBinanceLedger(f.db,{status:'all'})).rows[0]).toMatchObject({amount:'10',status:6});
    await syncBinanceLedger(f.db,credentials,{now:()=>NOW+90*DAY,client:clientFor([])});expect((await loadBinanceLedger(f.db)).count).toBe(0);
    expect(f.sqlite.prepare('SELECT COUNT(*) AS n FROM binance_deposit_ledger').get()?.n).toBe(1);
  });

  it('rejects unsafe filters rather than interpolating reporting input',async()=>{
    const f=fixture();await expect(loadBinanceLedger(f.db,{coin:"USDC' OR 1=1" as 'USDC'})).rejects.toThrow('coin filter');
    await expect(loadBinanceLedger(f.db,{status:'invalid' as 'all'})).rejects.toThrow('status filter');await expect(loadBinanceLedger(f.db,{limit:1001})).rejects.toThrow('pagination');
    await expect(loadBinanceLedger(f.db,{offset:-1})).rejects.toThrow('pagination');
  });
});
