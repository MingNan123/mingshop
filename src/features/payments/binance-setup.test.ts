import { describe, expect, it, vi } from 'vitest';
import { isReadingOnlyBinanceKey, prepareBinanceNetworks } from './binance-setup';
import { createBinanceClient } from './binance-api';

const credentials = { apiKey: 'test-key', apiSecret: 'test-secret' };
const readingOnly = { enableReading: true, enableWithdrawals: false, enableInternalTransfer: false,
  enableMargin: false, enableFutures: false, permitsUniversalTransfer: false,
  enableVanillaOptions: false, enableSpotAndMarginTrading: false };
function client(overrides: Partial<ReturnType<typeof createBinanceClient>> = {}) {
  return {
    getApiRestrictions: vi.fn().mockResolvedValue(readingOnly),
    getCoins: vi.fn().mockResolvedValue([
      { coin: 'USDT', networkList: [
        { network: 'TRX', name: 'Tron', depositEnable: true, depositDust: '0.01' },
        { network: 'BSC', name: 'BNB', depositEnable: false },
      ] },
      { coin: 'USDC', networkList: [{ network: 'BASE', name: 'Base', depositEnable: true }] },
    ]),
    getDepositAddress: vi.fn().mockImplementation(async (coin: string, network: string) => ({
      coin, address: network === 'TRX' ? 'TJRabPrwbZy45sbavfcjinPJC18kjpRTv8' : '0x1111111111111111111111111111111111111111', tag: '',
    })),
    getDeposits: vi.fn().mockResolvedValue([]),
    ...overrides,
  } as ReturnType<typeof createBinanceClient>;
}

describe('Binance network setup', () => {
  it('accepts reading only and rejects future unreviewed enabled permissions', () => {
    expect(isReadingOnlyBinanceKey({ ...readingOnly, ipRestrict: true })).toBe(true);
    expect(isReadingOnlyBinanceKey({ enableReading: true })).toBe(false);
    expect(isReadingOnlyBinanceKey({ enableReading: true, enableWithdrawals: true })).toBe(false);
    expect(isReadingOnlyBinanceKey({ enableReading: true, enableNewTradePermission: true })).toBe(false);
    expect(isReadingOnlyBinanceKey({ enableReading: false })).toBe(false);
  });
  it('publishes only explicitly approved enabled coin/network pairs with their own looked-up addresses', async () => {
    const api = client();
    const prepared = await prepareBinanceNetworks(credentials, api);
    expect(prepared.profiles.map((p) => p.id)).toEqual(['binance-usdc-base', 'binance-usdt-trx']);
    expect(prepared.unavailable).toHaveLength(5);
    expect(prepared.profiles.every((p) => p.verification === 'binance' && p.kind === 'binance')).toBe(true);
    expect(prepared.profiles[1].minimumDeposit).toBe('0.01');
    expect(api.getDepositAddress).toHaveBeenCalledTimes(2);
    expect(api.getDepositAddress).not.toHaveBeenCalledWith('USDT', 'BSC');
  });
  it('proves both deposit-history endpoints are readable using a one-record probe without retaining account records', async () => {
    const privateRecord = { id: 'private-account-deposit', amount: '999.123456', txId: 'private-tx' };
    const api = client({ getDeposits: vi.fn().mockResolvedValue([privateRecord]) });
    const prepared = await prepareBinanceNetworks(credentials, api);
    const calls = vi.mocked(api.getDeposits).mock.calls;
    expect(calls.map((args) => args[0])).toEqual(['USDC', 'USDT']);
    for (const args of calls) {
      expect(Number.isSafeInteger(args[1])).toBe(true);
      expect(args[2] - args[1]).toBe(24 * 60 * 60 * 1000);
      expect(args.slice(3)).toEqual([0, 1]);
    }
    expect(calls[0][2]).toBe(calls[1][2]);
    expect(JSON.stringify(prepared)).not.toContain(privateRecord.id);
    expect(JSON.stringify(prepared)).not.toContain(privateRecord.amount);
    expect(JSON.stringify(prepared)).not.toContain(privateRecord.txId);
  });
  it('does not prepare or publish addresses when deposit-history authentication fails', async () => {
    const api = client({ getDeposits: vi.fn().mockRejectedValue(new Error('history unavailable')) });
    await expect(prepareBinanceNetworks(credentials, api)).rejects.toThrow('history unavailable');
    expect(api.getCoins).not.toHaveBeenCalled();
    expect(api.getDepositAddress).not.toHaveBeenCalled();
  });
  it('does not publish networks when coin-wide deposits are disabled', async () => {
    const api = client({ getCoins: vi.fn().mockResolvedValue([{coin:'USDC', depositAllEnable:false,networkList:[{network:'BASE',depositEnable:true}]}]) });
    expect((await prepareBinanceNetworks(credentials, api)).profiles).toEqual([]);
    expect(api.getDepositAddress).not.toHaveBeenCalled();
  });
  it.each(['POL', 'MATIC', 'POLYGON'])('accepts Polygon provider code %s and keeps that exact code for address lookup and deposit history', async (network) => {
    const api = client({ getCoins: vi.fn().mockResolvedValue([
      { coin: 'USDC', depositAllEnable: true, networkList: [{ network, name: 'Polygon PoS', depositEnable: true, depositDust: '0.01' }] },
    ]) });
    const prepared = await prepareBinanceNetworks(credentials, api);
    expect(api.getCoins).toHaveBeenCalledWith(['USDC', 'USDT']);
    expect(api.getDepositAddress).toHaveBeenCalledExactlyOnceWith('USDC', network);
    expect(prepared.profiles).toHaveLength(1);
    expect(prepared.profiles[0]).toMatchObject({
      id: `binance-usdc-${network.toLowerCase()}`, token: 'usdc', label: 'Polygon PoS',
      verification: 'binance', binanceNetwork: network, minimumDeposit: '0.01',
    });
    expect(prepared.unavailable.some((item) => item.network === 'Polygon PoS')).toBe(false);
  });
  it('does not let a disabled legacy Polygon alias hide the enabled POL network', async () => {
    const api = client({ getCoins: vi.fn().mockResolvedValue([
      { coin: 'USDC', networkList: [
        { network: 'MATIC', name: 'Polygon legacy', depositEnable: false },
        { network: 'POL', name: 'Polygon PoS', depositEnable: true },
      ] },
    ]) });
    const prepared = await prepareBinanceNetworks(credentials, api);
    expect(api.getDepositAddress).toHaveBeenCalledExactlyOnceWith('USDC', 'POL');
    expect(prepared.profiles[0].binanceNetwork).toBe('POL');
  });
  it('never swaps in an address from another network when a query fails', async () => {
    await expect(prepareBinanceNetworks(credentials, client({ getDepositAddress: vi.fn().mockRejectedValue(new Error('unavailable')) }))).rejects.toThrow();
  });
  it('leaves tag-required destinations unavailable instead of dropping the tag', async () => {
    const prepared = await prepareBinanceNetworks(credentials, client({ getDepositAddress: vi.fn().mockResolvedValue({coin:'USDC',address:'0x1111111111111111111111111111111111111111',tag:'123'}) }));
    expect(prepared.profiles).toEqual([]);
  });
  it('checks restricted read permissions before reading any address', async () => {
    const api = client({ getApiRestrictions: vi.fn().mockResolvedValue({enableReading:true,enableSpotAndMarginTrading:true}) });
    await expect(prepareBinanceNetworks(credentials, api)).rejects.toThrow('reading permission only');
    expect(api.getDeposits).not.toHaveBeenCalled();
    expect(api.getCoins).not.toHaveBeenCalled();
  });
});
