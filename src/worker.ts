import { handle } from '@astrojs/cloudflare/handler';
import { env } from 'cloudflare:workers';
import { sweepStaleNotifications } from './features/email/outbox';
import {
  releaseExpiredReservations,
  releaseInventoryReservation,
} from './features/orders/reservations';
import { getSetting } from './features/settings/db';
import { sweepStablecoinPayments } from './features/payments/stablecoin-watcher';
import { reconcileBinancePayments } from './features/payments/binance-reconciliation';
import { syncBinanceLedger } from './features/payments/binance-ledger';
import { scheduledOrigin } from './features/http/origin';
import { processProductTranslation } from './features/products/autoTranslate';
import { purgeCacheTags } from './features/cache/purge';
import { CACHE_TAG } from './features/cache/tags';
import { syncWaffoPayments } from './features/payments/waffoSync';
import { runAgentMaintenance } from './features/software/douyinloop-agent-maintenance';
import { runCustomerLaunch } from './features/software/douyinloop-customer-launch';

async function releaseExpiredUsdtReservations(): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT public_id FROM checkout_reservations
     WHERE payment_method = 'usdt' AND status = 'active'
       AND expires_at <= datetime('now')
     ORDER BY expires_at LIMIT 50`,
  ).all<{ public_id: string }>();
  for (const row of results ?? []) {
    await releaseInventoryReservation(env.DB, row.public_id);
  }
}

async function runBinanceOnly(): Promise<void> {
  if (!env.BINANCE_API_KEY || !env.BINANCE_API_SECRET) return;
  const origin = scheduledOrigin(env.CANONICAL_ORIGIN, await getSetting(env.DB, 'store_url'));
  if (!origin) return;
  try {
    await reconcileBinancePayments(env.DB, origin, { apiKey: env.BINANCE_API_KEY, apiSecret: env.BINANCE_API_SECRET });
  } catch {
    console.error('Scheduled Binance deposit verification deferred');
  }
}

async function runScheduledSweeps(): Promise<void> {
  const db = env.DB;
  const origin = scheduledOrigin(env.CANONICAL_ORIGIN, await getSetting(db, 'store_url'));

  // Verify chain payments before releasing expired inventory. A transfer that
  // landed near the end of a reservation window must get a chance to settle first.
  if (origin) {
    await runBinanceOnly();
    try {
      await sweepStablecoinPayments(db, origin);
    } catch (err) {
      console.error('Scheduled stablecoin sweep failed:', err);
    }
  }

  try {
    await releaseExpiredUsdtReservations();
    await releaseExpiredReservations(db, 50);
  } catch (err) {
    console.error('Scheduled reservation sweep failed:', err);
  }

  try {
    if (origin) await sweepStaleNotifications(db, origin);
  } catch (err) {
    console.error('Scheduled notification sweep failed:', err);
  }
  try {
    await syncWaffoPayments();
  } catch {
    // The dashboard retains the actionable provider error and last good data.
    console.error('Scheduled Waffo payment reconciliation failed');
  }
  if (env.BINANCE_API_KEY && env.BINANCE_API_SECRET) {
    try {
      // This reporting refresh never creates orders or changes settlement.
      await syncBinanceLedger(db, { apiKey: env.BINANCE_API_KEY, apiSecret: env.BINANCE_API_SECRET });
    } catch {
      console.error('Scheduled Binance receipt list refresh deferred');
    }
  }
  try {
    await runAgentMaintenance(db);
  } catch {
    console.error('Scheduled DouyinLoop operator maintenance unconfirmed');
  }
  try {
    await runCustomerLaunch(db);
  } catch {
    console.error('Scheduled DouyinLoop customer launch unconfirmed');
  }
  // Translation work follows payment/inventory sweeps so inference latency
  // cannot postpone payment confirmation or reservation cleanup.
  if (env.AI) {
    try {
      if (await processProductTranslation(db, env.AI)) await purgeCacheTags([CACHE_TAG.catalog]);
    } catch (error) {
      console.error('Scheduled product translation failed', error);
    }
  }
}

export default {
  fetch: handle,
  scheduled(controller, _env, ctx) {
    // Account receipt verification runs each minute. Existing inventory/email,
    // software maintenance and AI jobs retain their five-minute cadence.
    ctx.waitUntil(Math.floor(controller.scheduledTime / 60_000) % 5 === 0
      ? runScheduledSweeps() : runBinanceOnly());
  },
} satisfies ExportedHandler<Cloudflare.Env>;
