# Binance deposit verification

The Worker reads Binance account deposit history using a dedicated reading-only
HMAC key. Store `BINANCE_API_KEY` and `BINANCE_API_SECRET` as Worker runtime
Secrets. No key is accepted by a browser form, saved in D1, or logged.

Requests use Binance's documented `https://api-gcp.binance.com` API base for
wallet `/sapi` reads. The host and read paths are fixed; redirects are returned
with `manual` handling and rejected without contacting another destination.
This also supports the Worker's existing compatibility date, which does not
support `redirect: 'error'`. HTTP failures never change verification rules.

## Configure

After normal project verification and deployment, open the Binance tab under
Transaction reconciliation (`/admin/payments?tab=binance`) using an administrator
session. The former `/admin/binance` URL redirects to this tab. Check the
connection, review each address, and apply
the verified networks. Every apply queries Binance again; addresses supplied
by the browser are never trusted. The allowed pairs are USDC on Base, Arbitrum
One, Polygon PoS and Ethereum, and USDT on TRON, BNB Smart Chain and Ethereum.
Account-disabled networks and addresses requiring an additional tag are omitted.

This page manages Binance destinations separately from the legacy chain-only
wallet editor. Saving the latter retains Binance settings. New order snapshots
freeze the exact verification provider, coin, network and address. Existing
snapshots retain their original receiver and verification rules.

## Receipt list

The Binance tab shows a merchant-only receipt ledger. A manual sync and the
five-minute reporting refresh first find authoritative deposit claims joined to
existing MingShop orders. With no eligible orders, no account-history request
is made. Otherwise only needed coins are queried over an 89-day window, and
unrelated deposits are discarded before persistence. Pagination completes
before any receipt data is committed.
The last complete window and last successful sync are shown in the admin.
Failures retain the previous complete result. Amounts remain exact coin-unit
decimal strings; USDC and USDT are never added together or converted to fiat.

This reporting ledger stores only order-associated receipts. It does not store
unrelated account deposits, credentials, sender details or address memos,
create orders, claim a deposit, or fulfil an order. A merchant match requires
an existing deposit claim and its order's exact `binance:<deposit-id>` payment
reference, coin, network and transaction hash. Pending or unmatched receipts
are excluded. Migration 0054 removes unrelated rows from the local reporting
cache and prevents older Worker code from writing them back. Original Binance
history and all merchant orders/payment claims remain unchanged. Configuration
controls are collapsed below the list.

## Settlement rules

Binance snapshots use the authenticated deposit history as the final authority;
they do not use the chain RPC watcher. An independently observed chain status
is therefore not promised for these destinations. Binance status 6 displays
credited but locked. Automatic fulfilment requires status 1 and
`travelRuleStatus === 0`, an exact amount/address/coin/network match, and a
deposit timestamp within the order's payment window. Missing or unknown
statuses fail closed. An API outage never enables chain-only fallback.

Binance checks run every minute. Existing inventory, email, software and AI
maintenance retains its five-minute cadence. The additive migration creates
payment-status records and one-to-one deposit claims. A globally unique
normalized transaction hash arbitrates between legacy chain and Binance
verification, including concurrent checks and interrupted settlement. Existing
order/outbox idempotency handles fulfilment and notification retries.

## Matching limitation

Fixed shared addresses and catalog amounts cannot establish payer identity.
Multiple eligible invoices are held for review. A personal deposit with the
same exact amount during a single invoice's payment window can still resemble
a customer payment. Use a dedicated merchant receiving account, manual review,
or a separately designed unique invoice amount/address scheme when stronger
attribution is needed. This change does not alter prices or introduce a
payment suffix.

## Validation and release status

API signing/response validation, exact amounts, permission checks, unavailable
networks, state handling, delayed credits, pagination, retroactive claims,
SQLite uniqueness and cross-provider replay have targeted tests. Run
`npm run verify` under the repository's supported Node 22 before deployment.
Astro diagnostics, the production build and the complete GitHub verification
gate passed before the compatibility follow-up. The authenticated admin check
must also succeed against the live account before applying receiving networks;
a successful build alone does not establish API connectivity. A funded payment
has not been performed as part of these checks.
