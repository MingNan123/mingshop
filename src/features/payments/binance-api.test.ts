import { afterEach, describe, expect, it, vi } from 'vitest';
import { BinanceApiError, createBinanceClient } from './binance-api';

const credentials = { apiKey: 'test-api-key', apiSecret: 'test-secret-key' };
const now = 1_800_000_000_000;
const deposit = {
  id: '769800519366885376', coin: 'USDC', network: 'BASE', amount: '123.000001',
  status: 1, address: '0x1111111111111111111111111111111111111111',
  addressTag: '', txId: `0x${'a'.repeat(64)}`, insertTime: now - 100_000,
  completeTime: now - 50_000, travelRuleStatus: 0, transferType: 0,
};

function fixture(body: unknown, status = 200, headers: Record<string, string> = {}) {
  const fetcher = vi.fn(async () => new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json', ...headers },
  }));
  return { fetcher, client: createBinanceClient(credentials, { fetch: fetcher as typeof fetch, now: () => now }) };
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('Binance read-only signed client', () => {
  it('signs the exact URL query and sends the API key only in the header', async () => {
    const { client, fetcher } = fixture([deposit]);
    expect(await client.getDeposits('USDC', now - 1000, now, 12, 100)).toEqual([deposit]);
    const [input, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    const url = new URL(input);
    const signature = url.searchParams.get('signature');
    url.searchParams.delete('signature');
    // Independently computed using Node's HMAC implementation, not this client's Web Crypto code.
    expect(signature).toBe('921e16b3608a8291bffa1d5e823b9d6a09c1a16da47e41a70554ced4d81ced69');
    expect(url.origin).toBe('https://api-gcp.binance.com');
    expect(url.pathname).toBe('/sapi/v1/capital/deposit/hisrec');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      coin: 'USDC', startTime: String(now - 1000), endTime: String(now),
      offset: '12', limit: '100', recvWindow: '5000', timestamp: String(now),
    });
    expect(url.searchParams.has('status')).toBe(false);
    expect(input).not.toContain(credentials.apiKey);
    expect(input).not.toContain(credentials.apiSecret);
    expect(init).toMatchObject({ method: 'GET', redirect: 'manual', headers: { 'X-MBX-APIKEY': credentials.apiKey } });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('preserves decimal strings and the large deposit ID without floating point conversion', async () => {
    const { client } = fixture([{ ...deposit, amount: '9007199254740993.123456789012345678' }]);
    const [result] = await client.getDeposits('USDC', now - 1000, now);
    expect(result.amount).toBe('9007199254740993.123456789012345678');
    expect(result.id).toBe('769800519366885376');
  });

  it('trims clipboard whitespace around both credentials before authenticating and signing', async () => {
    const fetcher = vi.fn(async () => new Response('[]'));
    const client = createBinanceClient({ apiKey: ` \r\n${credentials.apiKey}\t`, apiSecret: `\n${credentials.apiSecret} \r\n` }, {
      fetch: fetcher as typeof fetch, now: () => now,
    });
    await client.getDeposits('USDC', now - 1, now);
    const [input, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.headers).toMatchObject({ 'X-MBX-APIKEY': credentials.apiKey });
    expect(new URL(input).searchParams.get('signature')).toBe('56bd7f149043310b5db15a536816ee078da6f244e9c7935beca11ca2abd06ff9');
    expect(() => createBinanceClient({ ...credentials, apiKey: ' \n\t' })).toThrow('credentials are not configured');
    expect(() => createBinanceClient({ ...credentials, apiSecret: 'secret inside key' })).toThrow('credentials are not configured');
  });

  it.each([0, 1, 2, 6, 7, 8, 99])('retains integer status %s for the caller to classify', async (status) => {
    const { client } = fixture([{ ...deposit, status }]);
    expect((await client.getDeposits('USDC', now - 1000, now))[0].status).toBe(status);
  });

  it.each([
    { amount: 123.01 }, { amount: '1e2' }, { amount: '-1' }, { amount: 'NaN' },
    { status: '1' }, { status: -1 }, { status: 1.5 }, { coin: 'usdc' },
    { insertTime: Number.MAX_SAFE_INTEGER + 1 }, { insertTime: null },
    { travelRuleStatus: '0' }, { completeTime: -1 }, { id: 7698005 },
    { address: '' }, { network: '' },
  ])('rejects malformed settlement data %j', async (patch) => {
    const { client } = fixture([{ ...deposit, ...patch }]);
    await expect(client.getDeposits('USDC', now - 1000, now)).rejects.toThrow('Binance returned an invalid response.');
  });

  it('does not invent successful settlement fields when optional fields are missing', async () => {
    const { client } = fixture([{ ...deposit, travelRuleStatus: undefined, completeTime: undefined, txId: '' }]);
    const [result] = await client.getDeposits('USDC', now - 1000, now);
    expect(result.travelRuleStatus).toBeUndefined();
    expect(result.completeTime).toBeUndefined();
    expect(result.txId).toBe('');
  });

  it('fails the whole page on a malformed row rather than silently dropping a deposit', async () => {
    const { client } = fixture([deposit, { ...deposit, status: 'success' }]);
    await expect(client.getDeposits('USDC', now - 1000, now)).rejects.toBeInstanceOf(BinanceApiError);
  });

  it('rejects non-array and oversized history responses', async () => {
    await expect(fixture({ code: 0 }).client.getDeposits('USDC', now - 1000, now)).rejects.toThrow('invalid response');
    await expect(fixture([deposit, deposit]).client.getDeposits('USDC', now - 1000, now, 0, 1)).rejects.toThrow('invalid response');
  });

  it.each([
    [now, now - 1, 0, 1000], [-1, now, 0, 1000], [0, 90 * 86400000, 0, 1000],
    [now - 1, now, -1, 1000], [now - 1, now, 0, 1001],
    [now - 1, now, 0, 0], [now - 1, now, 0.5, 1000],
  ])('validates the time window and page bounds before sending a request', async (start, end, offset, limit) => {
    const { client, fetcher } = fixture([]);
    await expect(client.getDeposits('USDC', start, end, offset, limit)).rejects.toThrow('range or pagination');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('reads coin network availability and minimums without coercing types', async () => {
    const coins = [{ coin: 'USDT', depositAllEnable: true, networkList: [{
      network: 'TRX', name: 'Tron (TRC20)', depositEnable: true, depositDust: '0.01',
      contractAddress: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', minConfirm: 20, unLockConfirm: 20,
      resetAddressStatus: false, sameAddress: false,
    }] }];
    const { client, fetcher } = fixture(coins);
    expect(await client.getCoins()).toEqual(coins);
    expect(new URL((fetcher.mock.calls[0] as unknown as [string])[0]).pathname).toBe('/sapi/v1/capital/config/getall');
    const invalid = fixture([{ ...coins[0], networkList: [{ ...coins[0].networkList[0], depositEnable: 'true' }] }]);
    await expect(invalid.client.getCoins()).rejects.toThrow('invalid response');
  });

  it('filters unrelated Unicode/unsupported assets before validating the two merchant coins', async () => {
    const usdc = { coin: 'USDC', depositAllEnable: true, networkList: [{ network: 'BASE', name: 'Base', depositEnable: true }] };
    const usdt = { coin: 'USDT', networkList: [{ network: 'TRX', name: 'Tron', depositEnable: true }] };
    const response = [
      { coin: '\u4e2d\u6587MEME', networkList: null },
      { coin: 'UNRELATED', networkList: [{ depositEnable: 'not-a-boolean' }] },
      null, usdc, usdt,
    ];
    expect(await fixture(response).client.getCoins(['USDC', 'USDT'])).toEqual([usdc, usdt]);
    await expect(fixture(response).client.getCoins()).rejects.toMatchObject({ reason: 'response', operation: 'networks' });
    // Filtering cannot hide bad data for an explicitly requested coin.
    await expect(fixture([{ ...usdc, networkList: [{ ...usdc.networkList[0], depositEnable: 'true' }] }])
      .client.getCoins(['USDC', 'USDT'])).rejects.toMatchObject({ reason: 'response', operation: 'networks' });
  });

  it('validates the coin filter before requesting account data', async () => {
    const { client, fetcher } = fixture([]);
    await expect(client.getCoins(['usdc'])).rejects.toMatchObject({ reason: 'parameter', operation: 'networks' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('requests a specific coin and network and rejects an unrelated coin address', async () => {
    const address = { coin: 'USDC', address: deposit.address, tag: '', url: 'https://example.invalid/address' };
    const { client, fetcher } = fixture(address);
    expect(await client.getDepositAddress('USDC', 'BASE')).toEqual(address);
    const url = new URL((fetcher.mock.calls[0] as unknown as [string])[0]);
    expect(url.pathname).toBe('/sapi/v1/capital/deposit/address');
    expect(url.searchParams.get('coin')).toBe('USDC');
    expect(url.searchParams.get('network')).toBe('BASE');
    await expect(fixture(address).client.getDepositAddress('USDT', 'BASE')).rejects.toThrow('invalid response');
  });

  it('retains new boolean permission flags so the caller can reject broadened permissions', async () => {
    const permissions = { enableReading: true, enableWithdrawals: false, enableSpotAndMarginTrading: false,
      permitsUniversalTransfer: false, enableFutureNewPermission: true, ipRestrict: false, createTime: now - 1 };
    const { client, fetcher } = fixture(permissions);
    expect(await client.getApiRestrictions()).toEqual(permissions);
    expect(new URL((fetcher.mock.calls[0] as unknown as [string])[0]).pathname).toBe('/sapi/v1/account/apiRestrictions');
    await expect(fixture({ enableReading: true, enableWithdrawals: 'false' }).client.getApiRestrictions()).rejects.toThrow('invalid response');
  });

  it('rejects malformed credentials and request symbols without echoing the input', async () => {
    expect(() => createBinanceClient({ ...credentials, apiKey: 'key\nsecret' })).toThrow('credentials are not configured');
    const { client, fetcher } = fixture({});
    await expect(client.getDepositAddress('USDC', 'BASE\r\nsecret')).rejects.toThrow('Invalid Binance network parameter.');
    await expect(client.getDepositAddress('https://evil.invalid', 'BASE')).rejects.toThrow('Invalid Binance coin parameter.');
    expect(fetcher).not.toHaveBeenCalled();
    const error = (() => { try { createBinanceClient({ ...credentials, apiSecret: '' }); } catch (value) { return value; } })();
    expect(error).toMatchObject({ reason: 'credentials' });
    expect(error).not.toHaveProperty('operation', expect.any(String));
  });

  it('copies credentials instead of switching accounts when the input object is changed', async () => {
    const mutable = { ...credentials };
    const fetcher = vi.fn(async () => new Response('[]'));
    const client = createBinanceClient(mutable, { fetch: fetcher as typeof fetch, now: () => now });
    mutable.apiKey = 'other-api-key';
    mutable.apiSecret = 'other-secret';
    await client.getDeposits('USDC', now - 1, now);
    const [input, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.headers).toMatchObject({ 'X-MBX-APIKEY': credentials.apiKey });
    const url = new URL(input);
    const signature = url.searchParams.get('signature');
    url.searchParams.delete('signature');
    expect(signature).toBe('56bd7f149043310b5db15a536816ee078da6f244e9c7935beca11ca2abd06ff9');
  });

  it('exposes only numeric provider error codes and retry metadata, never response text', async () => {
    const { client } = fixture({ code: -2015, msg: `${credentials.apiKey} ${credentials.apiSecret} signature=private` }, 429, { 'retry-after': '12' });
    const error = await client.getDeposits('USDC', now - 1, now).catch((value) => value) as BinanceApiError;
    expect(error).toMatchObject({ reason: 'upstream', operation: 'history', code: -2015, httpStatus: 429, retryAfterSeconds: 12 });
    expect(error.message).toBe('Binance read request failed (HTTP 429, code -2015).');
    expect(error.stack).not.toContain(credentials.apiSecret);
    expect(error.stack).not.toContain(credentials.apiKey);
    expect(error).not.toHaveProperty('cause');
    const errorWithStringCode = await fixture({ code: 'signature=private' }, 403).client.getCoins().catch((value) => value);
    expect(errorWithStringCode.code).toBeUndefined();
  });

  it('rejects a third-party redirect without following it or inspecting its location/body', async () => {
    const response = new Response(JSON.stringify({ code: -2015, msg: credentials.apiSecret }), {
      status: 302,
      headers: { location: `https://third-party.invalid/?key=${credentials.apiKey}&signature=private`, 'retry-after': '99' },
    });
    const readBody = vi.spyOn(response, 'json');
    const readHeader = vi.spyOn(response.headers, 'get');
    const fetcher = vi.fn(async () => response);
    const client = createBinanceClient(credentials, { fetch: fetcher as typeof fetch, now: () => now });
    const error = await client.getApiRestrictions().catch((value) => value) as BinanceApiError;
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [input, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(new URL(input).origin).toBe('https://api-gcp.binance.com');
    expect(init.redirect).toBe('manual');
    expect(readBody).not.toHaveBeenCalled();
    expect(readHeader).not.toHaveBeenCalled();
    expect(error).toMatchObject({ reason: 'upstream', operation: 'permissions', httpStatus: 302 });
    expect(error.code).toBeUndefined();
    expect(error.retryAfterSeconds).toBeUndefined();
    expect(error.message).toBe('Binance read request failed (HTTP 302).');
    expect(JSON.stringify(error)).not.toContain('third-party.invalid');
    expect(JSON.stringify(error)).not.toContain(credentials.apiKey);
    expect(JSON.stringify(error)).not.toContain(credentials.apiSecret);
    expect(JSON.stringify(error)).not.toContain('signature');
  });

  it('redacts network and JSON errors which might include signed URLs', async () => {
    const fetcher = vi.fn(async () => { throw new Error(`${credentials.apiSecret} https://api-gcp.binance.com/?signature=private`); });
    const client = createBinanceClient(credentials, { fetch: fetcher as typeof fetch, now: () => now });
    await expect(client.getCoins()).rejects.toThrow('Binance read request could not be completed.');
    await expect(client.getApiRestrictions()).rejects.toMatchObject({ reason: 'transport', operation: 'permissions' });
    const invalidJson = vi.fn(async () => new Response(`not-json-${credentials.apiSecret}`));
    await expect(createBinanceClient(credentials, { fetch: invalidJson as typeof fetch, now: () => now }).getCoins()).rejects.toThrow('invalid response');
  });

  it('labels parser failures with their allowlisted operation without exposing response contents', async () => {
    const operations = [
      { operation: 'permissions', call: () => fixture({ enableReading: credentials.apiSecret }).client.getApiRestrictions() },
      { operation: 'networks', call: () => fixture({ msg: credentials.apiSecret }).client.getCoins(['USDC', 'USDT']) },
      { operation: 'address', call: () => fixture({ coin: 'USDC', address: '', tag: '' }).client.getDepositAddress('USDC', 'BASE') },
      { operation: 'history', call: () => fixture([{ ...deposit, status: credentials.apiSecret }]).client.getDeposits('USDC', now - 1, now) },
    ];
    for (const { operation, call } of operations) {
      const error = await call().catch((value) => value) as BinanceApiError;
      expect(error).toMatchObject({ reason: 'response', operation });
      expect(error.httpStatus).toBeUndefined();
      expect(error.code).toBeUndefined();
      expect(error.message).toBe('Binance returned an invalid response.');
      expect(JSON.stringify(error)).not.toContain(credentials.apiSecret);
    }
  });

  it('distinguishes clock and signing failures without sending a request', async () => {
    const fetcher = vi.fn();
    const clockClient = createBinanceClient(credentials, { fetch: fetcher as typeof fetch, now: () => NaN });
    await expect(clockClient.getApiRestrictions()).rejects.toMatchObject({ reason: 'clock', operation: 'permissions' });
    vi.spyOn(crypto.subtle, 'sign').mockRejectedValue(new Error(`private ${credentials.apiSecret}`));
    const signingClient = createBinanceClient(credentials, { fetch: fetcher as typeof fetch, now: () => now });
    const error = await signingClient.getCoins().catch((value) => value) as BinanceApiError;
    expect(error).toMatchObject({ reason: 'signing', operation: 'networks' });
    expect(error.message).toBe('Binance request signing failed.');
    expect(JSON.stringify(error)).not.toContain(credentials.apiSecret);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('aborts a slow request after ten seconds and emits only a safe timeout error', async () => {
    vi.useFakeTimers();
    let started!: () => void;
    const hasStarted = new Promise<void>((resolve) => { started = resolve; });
    const fetcher = vi.fn((_input: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(new Error('private signed URL')), { once: true });
      started();
    }));
    const client = createBinanceClient(credentials, { fetch: fetcher as typeof fetch, now: () => now });
    const result = client.getCoins().catch((error) => error);
    await hasStarted;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await result).toMatchObject({ message: 'Binance read request timed out.', reason: 'timeout', operation: 'networks' });
  });
});
