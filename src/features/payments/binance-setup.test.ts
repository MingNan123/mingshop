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
    getDeposits: vi.fn(),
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
  it('does not publish networks when coin-wide deposits are disabled', async () => {
    const api = client({ getCoins: vi.fn().mockResolvedValue([{coin:'USDC', depositAllEnable:false,networkList:[{network:'BASE',depositEnable:true}]}]) });
    expect((await prepareBinanceNetworks(credentials, api)).profiles).toEqual([]);
    expect(api.getDepositAddress).not.toHaveBeenCalled();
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
    expect(api.getCoins).not.toHaveBeenCalled();
  });
});
