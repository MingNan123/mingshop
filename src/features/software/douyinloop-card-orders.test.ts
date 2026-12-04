import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Miniflare } from 'miniflare';
import type { D1Database } from '@cloudflare/workers-types';
import { encryptSecret } from '../secrets/crypto';
import { WAFFO_STORE_ID } from './catalog';
import { importArchivedCard } from './douyinloop-card-import';
import { archiveCardOrder, countCardOrders, getCardOrder, listCardOrders, revealCardCode, type CardOrderReceipt } from './douyinloop-card-orders';

const kek = 'fixture-only-archive-key'.repeat(2);
const receipt: CardOrderReceipt = {
  intent_id: 'fixture-intent', provider_session_id: 'fixture-session', provider_order_id: 'fixture-order',
  payment_id: 'fixture-payment', currency: 'USD', amount_minor: 147,
  product_name: 'Fixture plan', license_id: 'fixture-license', card_code: 'fixture-card-1', issued_at: 1770000000,
};
const renewal = { ...receipt, payment_id: 'renewal-payment', card_code: 'fixture-card-2',
  license_id: 'renewal-license', issued_at: receipt.issued_at + 1 };

describe('DouyinLoop per-payment card archive', () => {
  let mf: Miniflare, db: D1Database;
  beforeAll(async () => {
    mf = new Miniflare({ modules: true, script: 'export default {fetch(){return new Response("fixture")}}',
      compatibilityDate: '2026-08-01', d1Databases: ['DB'] });
    db = await mf.getD1Database('DB') as unknown as D1Database;
    await db.exec('CREATE TABLE orders (id INTEGER PRIMARY KEY)');
    for (const name of ['0046_waffo_payment_ledger', '0050_douyinloop_checkout', '0055_douyinloop_card_orders']) {
      const sql = readFileSync(new URL(`../../../migrations/${name}.sql`, import.meta.url), 'utf8');
      await db.exec(sql.replace(/--[^\n]*/g, '').replace(/\s+/g, ' '));
    }
  });
  afterAll(async () => { await mf?.dispose(); });
  beforeEach(async () => {
    await db.batch([
      db.prepare('DELETE FROM waffo_payment_ledger'),
      db.prepare('DELETE FROM douyinloop_card_orders'), db.prepare('DELETE FROM douyinloop_checkout_sessions'),
      db.prepare(`INSERT INTO douyinloop_checkout_sessions
        (merchant_order_id,request_hash,intent_id,provider_session_id,state,created_at,expires_at)
        VALUES ('fixture-local-order','fixture-hash',?,?,'ready',1,2)`).bind(receipt.intent_id, receipt.provider_session_id),
    ]);
  });

  it('recovers an issued card only from an authenticated, current receipt for the verified merchant payment', async () => {
    const bridge = 'fixture-only-merchant-bridge'.repeat(2);
    const now = Math.floor(Date.now() / 1000);
    async function envelope(exp = now + 300, card = receipt): Promise<string> {
      const encrypted = await encryptSecret('mingshop/douyinloop/card-import/v1\n' + bridge,
        JSON.stringify({ purpose: 'douyinloop-card-import-v1', exp, card_order: card }));
      const [, iv, ciphertext] = encrypted.split('$');
      return ['v1', iv, ciphertext].map(s => s.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')).join('.');
    }
    const sealed = await envelope();
    const recover = (value: string, secret = bridge) => importArchivedCard(db, kek, secret, value);
    await expect(recover(sealed)).rejects.toThrow('payment');
    await db.prepare(`INSERT INTO waffo_payment_ledger
      (payment_id,store_id,provider_order_id,external_id,status,currency,amount_minor,order_currency,order_amount_minor,match_status,paid_at)
      VALUES (?,?,?,?,'succeeded','CNY',1029,?,?,'unmatched','2026-11-01')`)
      .bind(receipt.payment_id, WAFFO_STORE_ID, receipt.provider_order_id, receipt.intent_id, receipt.currency, receipt.amount_minor).run();
    await expect(recover(sealed, bridge + 'incorrect')).rejects.toThrow();
    await expect(recover(await envelope(now - 1))).rejects.toThrow('window');
    await expect(recover(await envelope(now + 1800))).rejects.toThrow('window');
    await expect(recover(await envelope(now + 300, { ...receipt, amount_minor: 1029 }))).rejects.toThrow('payment');
    await expect(recover(await envelope(now + 300, { ...receipt, provider_order_id: 'wrong-order' }))).rejects.toThrow('payment');
    await db.prepare('UPDATE waffo_payment_ledger SET refunded_minor=100').run();
    await expect(recover(sealed)).rejects.toThrow('payment');
    expect(await countCardOrders(db)).toBe(0);
    await db.prepare('UPDATE waffo_payment_ledger SET refunded_minor=0').run();
    await recover(sealed);
    await recover(sealed);
    expect((await getCardOrder(db, receipt.intent_id))?.entries).toHaveLength(1);
    expect(await revealCardCode(db, kek, receipt.intent_id, receipt.payment_id)).toBe(receipt.card_code);
  });

  it('deduplicates concurrent deliveries and keeps individual renewable cards on the originating order', async () => {
    await Promise.all([receipt, renewal, receipt, renewal].map(row => archiveCardOrder(db, kek, row)));
    expect(await countCardOrders(db)).toBe(1);
    const summary = await listCardOrders(db, 30, 0), detail = await getCardOrder(db, receipt.intent_id);
    expect(summary[0]).toMatchObject({ card_count: 2, merchant_order_id: 'fixture-local-order', last_issued_at: renewal.issued_at });
    expect(await listCardOrders(db, 1, 1)).toEqual([]);
    expect(detail?.entries.map(x => x.payment_id)).toEqual([renewal.payment_id, receipt.payment_id]);
    for (const row of [receipt, renewal]) {
      expect(JSON.stringify([summary, detail])).not.toContain(row.card_code);
      expect(JSON.stringify(detail)).not.toContain('card_secret');
      expect(await revealCardCode(db, kek, row.intent_id, row.payment_id)).toBe(row.card_code);
      expect(await revealCardCode(db, kek, 'some-other-order', row.payment_id)).toBeNull();
    }
    const raw = (await db.prepare('SELECT * FROM douyinloop_card_orders').all()).results;
    expect(JSON.stringify(raw)).not.toContain('fixture-card-');
  });

  it('rejects an unbound session, a conflicting replay and a reused license', async () => {
    await expect(archiveCardOrder(db, kek, { ...receipt, provider_session_id: 'other-session' })).rejects.toThrow('bound order');
    await db.prepare("UPDATE douyinloop_checkout_sessions SET state='uncertain'").run();
    await expect(archiveCardOrder(db, kek, receipt)).rejects.toThrow('bound order');
    expect(await getCardOrder(db, receipt.intent_id)).toBeNull();
    await db.prepare("UPDATE douyinloop_checkout_sessions SET state='ready'").run();
    await archiveCardOrder(db, kek, receipt);
    for (const changed of [{ amount_minor: 999 }, { card_code: 'different-card' },
      { payment_id: 'other-payment' }, { provider_order_id: 'other-provider-order' }]) {
      await expect(archiveCardOrder(db, kek, { ...receipt, ...changed })).rejects.toThrow('archived payment');
    }
    expect(await revealCardCode(db, kek, receipt.intent_id, receipt.payment_id)).toBe(receipt.card_code);
  });

  it('checks the sealed identity against the selected row before revealing its card', async () => {
    await archiveCardOrder(db, kek, receipt);
    await archiveCardOrder(db, kek, renewal);
    await db.prepare('UPDATE douyinloop_card_orders SET card_secret = (SELECT card_secret FROM douyinloop_card_orders WHERE payment_id = ?) WHERE payment_id = ?')
      .bind(renewal.payment_id, receipt.payment_id).run();
    await expect(revealCardCode(db, kek, receipt.intent_id, receipt.payment_id)).rejects.toThrow('integrity');
    await expect(revealCardCode(db, kek + 'wrong', renewal.intent_id, renewal.payment_id)).rejects.toThrow('integrity');
  });
});
