export interface BinanceCredentials {
  apiKey: string;
  apiSecret: string;
}

export interface BinanceDeposit {
  id: string;
  coin: string;
  network: string;
  amount: string;
  status: number;
  address: string;
  addressTag?: string;
  txId: string;
  insertTime: number;
  completeTime?: number;
  travelRuleStatus?: number;
  transferType?: number;
}

export interface BinanceNetwork {
  network: string;
  name: string;
  depositEnable: boolean;
  depositDust?: string;
  contractAddress?: string;
  minConfirm?: number;
  unLockConfirm?: number;
  resetAddressStatus?: boolean;
  sameAddress?: boolean;
}

export interface BinanceCoin {
  coin: string;
  depositAllEnable?: boolean;
  networkList: BinanceNetwork[];
}

export interface BinanceDepositAddress {
  coin: string;
  address: string;
  tag: string;
  url?: string;
}

export interface BinanceApiRestrictions {
  enableReading: boolean;
  ipRestrict?: boolean;
  createTime?: number;
  enableWithdrawals?: boolean;
  enableInternalTransfer?: boolean;
  enableMargin?: boolean;
  enableFutures?: boolean;
  permitsUniversalTransfer?: boolean;
  enableVanillaOptions?: boolean;
  enableFixApiTrade?: boolean;
  enableFixReadOnly?: boolean;
  enableSpotAndMarginTrading?: boolean;
  enablePortfolioMarginTrading?: boolean;
  [permission: string]: boolean | number | undefined;
}

export type BinanceApiErrorReason = 'credentials' | 'clock' | 'signing' | 'response' | 'transport' | 'timeout' | 'upstream' | 'parameter';
export type BinanceApiOperation = 'permissions' | 'networks' | 'address' | 'history';

/** Only safe metadata is retained: provider bodies and signed URLs may contain secrets. */
export class BinanceApiError extends Error {
  readonly reason: BinanceApiErrorReason;
  readonly operation?: BinanceApiOperation;
  readonly code?: number;
  readonly httpStatus?: number;
  readonly retryAfterSeconds?: number;

  constructor(message: string, details: {
    reason?: BinanceApiErrorReason; operation?: BinanceApiOperation;
    code?: number; httpStatus?: number; retryAfterSeconds?: number;
  } = {}) {
    super(message);
    this.name = 'BinanceApiError';
    this.reason = details.reason ?? 'response';
    this.operation = details.operation;
    this.code = details.code;
    this.httpStatus = details.httpStatus;
    this.retryAfterSeconds = details.retryAfterSeconds;
  }
}

type ReadPath =
  | '/sapi/v1/capital/deposit/hisrec'
  | '/sapi/v1/capital/config/getall'
  | '/sapi/v1/capital/deposit/address'
  | '/sapi/v1/account/apiRestrictions';

const READ_OPERATIONS: Record<ReadPath, BinanceApiOperation> = {
  '/sapi/v1/capital/deposit/hisrec': 'history',
  '/sapi/v1/capital/config/getall': 'networks',
  '/sapi/v1/capital/deposit/address': 'address',
  '/sapi/v1/account/apiRestrictions': 'permissions',
};

// Binance documents this official base for /sapi requests. Keep it fixed:
// callers cannot select a host, and blocked responses do not trigger failover.
const BASE_URL = 'https://api-gcp.binance.com';
const TIMEOUT_MS = 10_000;
const MAX_HISTORY_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;
const SYMBOL_RE = /^[A-Z0-9][A-Z0-9_-]{0,39}$/;
const DECIMAL_RE = /^\d{1,60}(?:\.\d{1,30})?$/;
const encoder = new TextEncoder();

function invalidResponse(): never {
  throw new BinanceApiError('Binance returned an invalid response.', { reason: 'response' });
}

async function withOperation<T>(operation: BinanceApiOperation, action: () => Promise<T>): Promise<T> {
  try { return await action(); }
  catch (error) {
    if (error instanceof BinanceApiError) {
      if (error.operation) throw error;
      throw new BinanceApiError(error.message, {
        reason: error.reason, operation, code: error.code,
        httpStatus: error.httpStatus, retryAfterSeconds: error.retryAfterSeconds,
      });
    }
    // An unexpected parser/runtime error must not expose data from the response.
    throw new BinanceApiError('Binance returned an invalid response.', { reason: 'response', operation });
  }
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalidResponse();
  return value as Record<string, unknown>;
}

function string(value: unknown, allowEmpty = false, maxLength = 1024): string {
  if (typeof value !== 'string' || value.length > maxLength || (!allowEmpty && !value) || /[\u0000-\u001f\u007f]/.test(value)) invalidResponse();
  return value;
}

function integer(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalidResponse();
  return value;
}

function decimal(value: unknown): string {
  if (typeof value !== 'string' || !DECIMAL_RE.test(value)) invalidResponse();
  return value;
}

function boolean(value: unknown): boolean {
  if (typeof value !== 'boolean') invalidResponse();
  return value;
}

function symbol(value: unknown): string {
  if (typeof value !== 'string' || !SYMBOL_RE.test(value)) invalidResponse();
  return value;
}

function parseDeposit(value: unknown): BinanceDeposit {
  const row = object(value);
  const deposit: BinanceDeposit = {
    id: string(row.id, false, 128),
    coin: symbol(row.coin),
    network: string(row.network, false, 64),
    amount: decimal(row.amount),
    status: integer(row.status),
    address: string(row.address),
    // Internal transfers can have no blockchain TxID; their deposit ID remains authoritative.
    txId: string(row.txId, true),
    insertTime: integer(row.insertTime),
  };
  if (row.addressTag !== undefined) deposit.addressTag = string(row.addressTag, true);
  if (row.completeTime !== undefined) deposit.completeTime = integer(row.completeTime);
  if (row.travelRuleStatus !== undefined) deposit.travelRuleStatus = integer(row.travelRuleStatus);
  if (row.transferType !== undefined) deposit.transferType = integer(row.transferType);
  return deposit;
}

function parseNetwork(value: unknown): BinanceNetwork {
  const row = object(value);
  const network: BinanceNetwork = {
    network: string(row.network, false, 64),
    name: string(row.name, false, 128),
    depositEnable: boolean(row.depositEnable),
  };
  if (row.depositDust !== undefined) network.depositDust = decimal(row.depositDust);
  if (row.contractAddress !== undefined) network.contractAddress = string(row.contractAddress, true);
  if (row.minConfirm !== undefined) network.minConfirm = integer(row.minConfirm);
  if (row.unLockConfirm !== undefined) network.unLockConfirm = integer(row.unLockConfirm);
  if (row.resetAddressStatus !== undefined) network.resetAddressStatus = boolean(row.resetAddressStatus);
  if (row.sameAddress !== undefined) network.sameAddress = boolean(row.sameAddress);
  return network;
}

function parseCoin(value: unknown): BinanceCoin {
  const row = object(value);
  if (!Array.isArray(row.networkList)) invalidResponse();
  const coin: BinanceCoin = { coin: symbol(row.coin), networkList: row.networkList.map(parseNetwork) };
  if (row.depositAllEnable !== undefined) coin.depositAllEnable = boolean(row.depositAllEnable);
  return coin;
}

function validateCoin(value: string): void {
  if (typeof value !== 'string' || !SYMBOL_RE.test(value)) throw new BinanceApiError('Invalid Binance coin parameter.', { reason: 'parameter' });
}

function validateNetwork(value: string): void {
  if (typeof value !== 'string' || !value || value.length > 64 || /[\u0000-\u0020\u007f]/.test(value)) {
    throw new BinanceApiError('Invalid Binance network parameter.', { reason: 'parameter' });
  }
}

export function createBinanceClient(
  credentials: BinanceCredentials,
  options: { fetch?: typeof fetch; now?: () => number } = {},
) {
  // Clipboard copies can include a trailing newline; whitespace is never part
  // of a valid Binance key. Internal whitespace still fails validation.
  const apiKey = typeof credentials?.apiKey === 'string' ? credentials.apiKey.trim() : '';
  const apiSecret = typeof credentials?.apiSecret === 'string' ? credentials.apiSecret.trim() : '';
  if (!/^[\x21-\x7e]{1,512}$/.test(apiKey) || !/^[\x21-\x7e]{1,512}$/.test(apiSecret)) {
    throw new BinanceApiError('Binance read-only credentials are not configured.', { reason: 'credentials' });
  }
  // The copied values cannot switch accounts if the caller mutates its object.
  const requestFetch = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  let signingKey: Promise<CryptoKey> | undefined;

  async function read(path: ReadPath, values: Record<string, string | number> = {}): Promise<unknown> {
    const operation = READ_OPERATIONS[path];
    let timestamp: number;
    try { timestamp = now(); }
    catch { throw new BinanceApiError('Binance request clock is invalid.', { reason: 'clock', operation }); }
    if (!Number.isSafeInteger(timestamp) || timestamp <= 0) throw new BinanceApiError('Binance request clock is invalid.', { reason: 'clock', operation });
    const parameters = new URLSearchParams();
    for (const [key, value] of Object.entries(values)) parameters.set(key, String(value));
    parameters.set('recvWindow', '5000');
    parameters.set('timestamp', String(timestamp));
    let signature: string;
    try {
      signingKey ??= crypto.subtle.importKey('raw', encoder.encode(apiSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const signed = await crypto.subtle.sign('HMAC', await signingKey, encoder.encode(parameters.toString()));
      signature = Array.from(new Uint8Array(signed), (byte) => byte.toString(16).padStart(2, '0')).join('');
    } catch {
      throw new BinanceApiError('Binance request signing failed.', { reason: 'signing', operation });
    }
    parameters.set('signature', signature);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const response = await requestFetch(`${BASE_URL}${path}?${parameters}`, {
        method: 'GET',
        headers: { 'X-MBX-APIKEY': apiKey, accept: 'application/json' },
        // Older Worker compatibility dates do not support redirect:'error'.
        // Manual mode exposes the response without forwarding authentication.
        redirect: 'manual',
        signal: controller.signal,
      });
      if (!response.ok) {
        const redirected = response.status >= 300 && response.status < 400;
        let code: number | undefined;
        if (!redirected) {
          try {
            const body = await response.json() as { code?: unknown };
            if (typeof body?.code === 'number' && Number.isSafeInteger(body.code) && Math.abs(body.code) < 100_000) code = body.code;
          } catch { /* Discard upstream errors and response bodies. */ }
        }
        const retryHeader = redirected ? null : response.headers.get('retry-after');
        const retry = retryHeader && /^\d{1,7}$/.test(retryHeader) ? Number(retryHeader) : undefined;
        throw new BinanceApiError(`Binance read request failed (HTTP ${response.status}${code === undefined ? '' : `, code ${code}`}).`, {
          reason: 'upstream', operation, code, httpStatus: response.status, retryAfterSeconds: retry,
        });
      }
      try { return await response.json(); }
      catch {
        if (controller.signal.aborted) throw new BinanceApiError('Binance read request timed out.', { reason: 'timeout', operation });
        return invalidResponse();
      }
    } catch (error) {
      if (error instanceof BinanceApiError) throw error;
      throw new BinanceApiError(controller.signal.aborted ? 'Binance read request timed out.' : 'Binance read request could not be completed.', {
        reason: controller.signal.aborted ? 'timeout' : 'transport', operation,
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  return {
    async getDeposits(coin: string, startTime: number, endTime: number, offset = 0, limit = 1000): Promise<BinanceDeposit[]> {
      return withOperation('history', async () => {
        validateCoin(coin);
        if (![startTime, endTime, offset, limit].every(Number.isSafeInteger) || startTime < 0 || endTime < startTime ||
            endTime - startTime >= MAX_HISTORY_WINDOW_MS || offset < 0 || limit < 1 || limit > 1000) {
          throw new BinanceApiError('Invalid Binance deposit-history range or pagination.', { reason: 'parameter' });
        }
        const response = await read('/sapi/v1/capital/deposit/hisrec', { coin, startTime, endTime, offset, limit });
        if (!Array.isArray(response) || response.length > limit) invalidResponse();
        return response.map(parseDeposit);
      });
    },

    async getCoins(coins?: readonly string[]): Promise<BinanceCoin[]> {
      return withOperation('networks', async () => {
        if (coins !== undefined && !Array.isArray(coins)) throw new BinanceApiError('Invalid Binance coin filter.', { reason: 'parameter' });
        if (coins) for (const coin of coins) validateCoin(coin);
        const response = await read('/sapi/v1/capital/config/getall');
        if (!Array.isArray(response)) invalidResponse();
        const requested = coins ? new Set(coins) : null;
        // The endpoint also returns unrelated assets with other naming/schema
        // conventions. Validate only requested assets before publishing them.
        const selected = requested ? response.filter((row: unknown) => row && typeof row === 'object' && !Array.isArray(row)
          && typeof (row as Record<string, unknown>).coin === 'string'
          && requested.has((row as Record<string, unknown>).coin as string)) : response;
        return selected.map(parseCoin);
      });
    },

    async getDepositAddress(coin: string, network: string): Promise<BinanceDepositAddress> {
      return withOperation('address', async () => {
        validateCoin(coin);
        validateNetwork(network);
        const response = object(await read('/sapi/v1/capital/deposit/address', { coin, network }));
        const address: BinanceDepositAddress = {
          coin: symbol(response.coin), address: string(response.address), tag: string(response.tag, true),
        };
        if (address.coin !== coin) invalidResponse();
        if (response.url !== undefined) address.url = string(response.url, true);
        return address;
      });
    },

    async getApiRestrictions(): Promise<BinanceApiRestrictions> {
      return withOperation('permissions', async () => {
        const response = object(await read('/sapi/v1/account/apiRestrictions'));
        const restrictions: BinanceApiRestrictions = { enableReading: boolean(response.enableReading) };
        // Retain future boolean permissions too so callers can detect newly granted access.
        for (const [key, value] of Object.entries(response)) {
          if (key === 'createTime') restrictions.createTime = integer(value);
          else if (key === 'ipRestrict' || key.startsWith('enable') || key.startsWith('permit')) restrictions[key] = boolean(value);
        }
        return restrictions;
      });
    },
  };
}
