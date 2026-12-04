import type { D1Database } from '@cloudflare/workers-types';
import { createBinanceClient, type BinanceCredentials, type BinanceApiRestrictions } from './binance-api';
import { parseStablecoinProfiles, type StablecoinNetworkProfile } from './stablecoin-networks';

const CANDIDATES = [
  { token: 'usdc', network: 'BASE', aliases: ['BASE'], label: 'Base' },
  { token: 'usdc', network: 'ARBITRUM', aliases: ['ARBITRUM'], label: 'Arbitrum One' },
  { token: 'usdc', network: 'POL', aliases: ['POL', 'MATIC', 'POLYGON'], label: 'Polygon PoS' },
  { token: 'usdc', network: 'ETH', aliases: ['ETH'], label: 'Ethereum (ERC20)' },
  { token: 'usdt', network: 'TRX', aliases: ['TRX'], label: 'TRON (TRC20)' },
  { token: 'usdt', network: 'BSC', aliases: ['BSC'], label: 'BNB Smart Chain (BEP20)' },
  { token: 'usdt', network: 'ETH', aliases: ['ETH'], label: 'Ethereum (ERC20)' },
] as const;

export interface PreparedBinanceNetworks {
  profiles: StablecoinNetworkProfile[];
  unavailable: Array<{ token: string; network: string; reason: string }>;
  readingOnly: true;
}

export function isReadingOnlyBinanceKey(permissions: BinanceApiRestrictions): boolean {
  if (permissions.enableReading !== true) return false;
  const dangerous = ['enableWithdrawals', 'enableInternalTransfer', 'enableMargin',
    'enableFutures', 'permitsUniversalTransfer', 'enableVanillaOptions', 'enableSpotAndMarginTrading'];
  if (dangerous.some((key) => permissions[key] !== false)) return false;
  // Account metadata (IP restriction, creation date) is not a permission.
  // Unknown enabled permissions fail closed until explicitly reviewed.
  return Object.entries(permissions).every(([key, value]) =>
    !/^(?:enable|permit)/i.test(key) || key === 'enableReading' || key === 'enableFixReadOnly' || value === false,
  );
}

export async function prepareBinanceNetworks(
  credentials: BinanceCredentials,
  client = createBinanceClient(credentials),
): Promise<PreparedBinanceNetworks> {
  if (!isReadingOnlyBinanceKey(await client.getApiRestrictions())) {
    throw new Error('Binance key must have reading permission only.');
  }
  // A preview must prove that the settlement endpoint is readable too, even
  // when there are no shop invoices. Do not retain or display account history.
  const probeEnd = Date.now();
  for (const coin of ['USDC', 'USDT']) {
    await client.getDeposits(coin, probeEnd - 24 * 60 * 60 * 1000, probeEnd, 0, 1);
  }
  const coins = await client.getCoins(['USDC', 'USDT']);
  const prepared: PreparedBinanceNetworks = { profiles: [], unavailable: [], readingOnly: true };
  for (const candidate of CANDIDATES) {
    const coin = coins.find((row) => row.coin === candidate.token.toUpperCase());
    const network = coin?.networkList.find((row) => row.depositEnable && (candidate.aliases as readonly string[]).includes(row.network));
    if (!network || !network.depositEnable || coin?.depositAllEnable === false) {
      prepared.unavailable.push({ token: candidate.token.toUpperCase(), network: candidate.label, reason: '当前账户未开放此网络充值' });
      continue;
    }
    // Do not publish an untested address or replace it with another chain's
    // address when Binance rejects a query. The whole preparation must succeed.
    const address = await client.getDepositAddress(coin!.coin, network.network);
    if (address.tag) {
      prepared.unavailable.push({ token: coin!.coin, network: candidate.label, reason: '该地址需要额外标签，暂不自动接入' });
      continue;
    }
    const profile: StablecoinNetworkProfile = {
      id: `binance-${candidate.token}-${network.network.toLowerCase()}`,
      token: candidate.token,
      label: candidate.label,
      kind: 'binance', enabled: true,
      receiveAddress: address.address,
      endpoint: '', tokenAddress: '', decimals: 6, confirmations: 1,
      verification: 'binance', binanceNetwork: network.network,
      ...(network.depositDust ? { minimumDeposit: network.depositDust } : {}),
    };
    const valid = parseStablecoinProfiles(JSON.stringify([profile]));
    if (valid.length !== 1) throw new Error('Binance returned an unsupported deposit configuration.');
    prepared.profiles.push(valid[0]);
  }
  return prepared;
}

export async function applyBinanceNetworks(db: D1Database, prepared: PreparedBinanceNetworks): Promise<void> {
  const profiles = parseStablecoinProfiles(JSON.stringify(prepared.profiles));
  if (prepared.readingOnly !== true || profiles.length !== prepared.profiles.length || !profiles.length ||
    profiles.some((p) => p.verification !== 'binance' || p.kind !== 'binance')) {
    throw new Error('No verified Binance deposit configurations are available.');
  }
  // Replace options for NEW checkout only. Existing pending orders keep their
  // immutable address/provider snapshot, including the former chain addresses.
  const entries: Array<[string, string]> = [['stablecoin_networks_json', JSON.stringify(profiles)]];
  for (const token of ['usdc', 'usdt'] as const) {
    const first = profiles.find((p) => p.token === token);
    entries.push([`${token}_address`, first?.receiveAddress ?? ''], [`${token}_network`, first?.label ?? '']);
  }
  await db.batch(entries.map(([key, value]) => db.prepare(
    `INSERT INTO settings (key,value) VALUES (?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=datetime('now')`,
  ).bind(key, value)));
}
