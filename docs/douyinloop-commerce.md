# DouyinLoop commerce handoff

This adds `/software/douyinloop` and `/admin/douyinloop`. The physical store and
WeTask remain unchanged. The original Douyin purchase page redirects to the new
store; its generic new-checkout endpoint returns 410 before accessing storage or
the payment provider. The original `paid=1` page retains historical-payment
guidance. Existing Douyin cards, created payments, webhooks, subscription renewals
and refund handling keep their original handlers. No production payment, email,
card issue or deployment is performed by the local validation suite.

## Ownership and payment boundaries

Customer invitations are optional by default. An absent code means direct
ownership by the main backend; an invalid supplied code fails instead of falling
back to direct ownership. The backend validates the code and saves the agent in
an immutable checkout intent. A customer invitation cannot grant an agent role.

Every form carries an independent random merchant order ID. An atomic local
checkout claim prevents concurrent or repeated form submissions from creating
another provider session. Changed purchase fields conflict. Unknown create or
bind outcomes stay `uncertain`, requiring review rather than an automatic retry.
The pending table is separate from the store's paid-only `orders` table.

The fixed HMAC-authenticated merchant endpoint is
`https://douyin.mingshop123.com/api/apps/douyinloop/merchant` (protocol version 1).
The backend issues `dl_<32 hex>` as both `intent_id` and
`orderMerchantExternalId`. The Waffo SDK's actual `sessionId` is then bound by
`bind-payment`; checkout creation does not return a provider order ID. The signed
payment event supplies the real order ID, which the backend binds once to the
saved intent. Neither browser form fields nor webhook `agent_id` values decide
ownership. Before creating a checkout, the existing SDK queries the store's real
one-time/subscription product lists. A unique active product, explicit
`billing_type`, exact currency price and any configured billing period must match
the intent. Unknown or conflicting provider data holds payment creation.

`/api/webhook/douyinloop` verifies the original bytes with the official Waffo SDK,
requires the configured production store, and forwards those identical bytes
and proof to the backend for a second verification. Old order references are
ignored. Only a backend-persisted paid/review result is acknowledged; transient
failure returns 503. A persisted queued delivery belongs to the backend outbox,
so the store never sends a duplicate email or generates another card.

Customer purchases issue customer licenses without spending an agent's manual
issuance quota. `agent_quota` products require an independently authenticated
agent account and password, credit only that verified agent, and do not create
customer cards. There is no commission, withdrawal or money-transfer feature.
Renewal charges retain the provider order reference and are deduplicated by the
backend payment ID. Refunds enter the backend review flow; this store does not
initiate financial refunds.

Pending receipt credentials, provider checkout URLs and short-lived agent
authorizations are AES-GCM encrypted with the existing server vault. Browser
cookies are Secure, HttpOnly and SameSite=Lax. No password, card or authorization
credential is rendered into a form, returned by the public status endpoint or
written to logs. Same-origin form checks and existing rate-limit bindings apply.

## Issued cards on MingShop orders

Deploy the compatible licensing service first, then apply
`0055_douyinloop_card_orders.sql` and deploy the shop. The shop asks for an
order card receipt on the existing signed payment-event call. For a paid
customer card it acknowledges the webhook after saving the encrypted receipt
against the matching local checkout. Replaying the same payment keeps the
original card. Each paid renewal adds its own entry under the same order.
Refund reviews and quota credits have no card to archive.

In Admin → Orders → DouyinLoop orders, opening an order shows the issue time,
product and payment reference for each card. Viewing an individual code requires
a same-origin authenticated POST. The archive does not issue cards or send mail.
For historical fulfilments, a signed-in administrator can import a short-lived
encrypted receipt from the licensing service. The shop checks the original
payment, order, currency and amount against its verified merchant ledger and
binds the original card to its existing checkout using the same archive.

## Deployment dependencies (names only)

- Existing Worker: `mingshop`; existing D1 binding/database: `DB` / `minshop-db`.
  Reuse the current deployment identity and bindings; do not provision a second
  store or replace existing D1/R2 resources.
- Apply additive migration `0050_douyinloop_checkout.sql` after existing migrations.
- Apply `0051_douyinloop_provider_drafts.sql` for the administrator's product
  preparation journal. Do not drop or replace the existing checkout tables.
- Existing server vault secret: `SECRETS_KEK`.
- Merchant HMAC: prefer `DOUYINLOOP_BRIDGE_SECRET`; if absent, the existing
  `DOUYIN_BRIDGE_SECRET` is reused. Its value must match the backend's merchant
  credential. Only the operator configures values; none belongs in the client.
- Existing Waffo client settings: `WAFFO_MERCHANT_ID`, `WAFFO_PRIVATE_KEY`,
  `WAFFO_PRODUCT_ID`, `WAFFO_TAX_CATEGORY`. The current client factory checks these
  names; selected DouyinLoop checkout product IDs still come from its backend.
- Existing rate limits: `AUTH_RATE_LIMITER` and `CHECKOUT_RATE_LIMITER`.
- Deploy the matching backend merchant protocol, invitation validation, immutable
  intent/order binding, payment ledger and durable delivery outbox first. Confirm
  its mail configuration and consumer are ready before enabling customer sales.
- Configure separate DouyinLoop customer and agent-quota products in the backend,
  including their real published provider product IDs, integer minor-unit prices,
  currencies, license plans/quantities, explicit `billing_type` (`one_time` or
  `subscription`) and enabled state. Empty or unavailable
  mappings do not open payment. Keep invitation-required off unless changed by
  the owner. Customer products also require the backend's existing verified SMTP
  configuration and `DY_EMAIL_WORKER=1`; `DY_PAYMENTS_ENABLED` and
  `DY_WAFFO_STORE_ID`/the existing configured store must be ready. The backend's
  existing purchase-delivery worker consumes its new outbox; no mail credential
  is copied to the store or desktop client.
- Register the dedicated notification endpoint through the authenticated
  `/admin/douyinloop` action, or verify its existing Waffo registration manually:
  `https://mingshop123.com/api/webhook/douyinloop`, events `order.completed`,
  `subscription.payment_succeeded`, `refund.succeeded`, production mode. An
  uncertain registration is not recreated automatically.
- Backend renewal links point to `https://mingshop123.com/software/douyinloop`.
  Product/navigation links can use the same public page after acceptance.

Backend login remains a normal password login; the new admin page does not use
the old product's SSO link. Customer software account login and Douyin QR login
remain distinct from commerce authorization.

## Runtime product preparation and controlled opening

The administrator imports the backend's runtime draft JSON through the normal
shop administrator session. Prices are not embedded in application code. The
new imported batch is immutable, contains six disabled customer offers, and has
no payment product IDs. A historical twelve-offer batch is retained as audit
data; an identical v2 customer projection neither replaces it nor changes any
existing ID, nonce, row state or original source hash. All mutations require the real administrator cookie, the same
Origin, and a short-lived CSRF token bound to that session. Cloudflare Access
alone does not authorize these actions.

Preparation first reads complete active and inactive inventories for both
one-time and subscription products. A durable compare-and-set claim stores the
previous IDs and a random creation nonce before exactly one SDK create call.
The returned ID and full product response are checked, the ID is recorded, and
the product is immediately made inactive. A fresh read must confirm its store,
name, integer price, currency, type, period and batch metadata, including the
nonce. Lost or ambiguous responses remain uncertain and never trigger another
create. Read-only reconciliation can recover only a uniquely matching new
product with that claim's nonce; it cannot adopt an older product.

Sequential preparation starts only after an explicit button click. Stop prevents
the next item while letting the current item finish its inactive hold. Loading
the page does not create or activate products. A signed mapping export requires
all six customer items to be freshly verified inactive. Its version 2
`selection: customer_only` canonical UTF-8 payload has a domain-separated HMAC,
a fifteen-minute expiry, and six distinct creation
nonces. The existing backend maintenance helper verifies the proof and unchanged
runtime draft data before mapping IDs; mapped offers stay disabled. No new
owner-privileged merchant bridge operation is introduced.

Opening sales is a separate, deliberate sequence: reconcile or register the
dedicated production webhook, explicitly activate only a product created by
this batch, then separately enable its matching backend offer. Administrator
activation rechecks the full product identity and does not enable backend sales.
Begin with the owner's chosen single day offer and a separately authorized test
payment; do not open all six for validation. Checkout remains closed until
the dedicated webhook has a confirmed local ready record and the existing
backend, delivery and product gates also pass. Existing payment callbacks remain
available while new sales are closed.

The fixed Cloudflare-owner maintenance queue can perform the same guarded
preparation when the interactive administrator browser is unavailable. It is
consumed by the existing scheduled handler and has no HTTP enqueue endpoint.
Jobs pin the original manifest and all twelve original row states, IDs and
nonces. Preparation changes only the six reviewed customer rows; ambiguous
creation stops the job and cannot recreate a product. Signed mapping and launch
proofs go to private artifacts, while ordinary status reports contain safe
counts and static errors. The original agent-maintenance queue is unchanged.
When the account's per-invocation D1 budget is Free or unconfirmed, use
`prepare_one` and `activate_one`. Each terminal job changes at most one fixed
customer SKU. A later invocation with every item ready produces the complete
mapping or launch proof without repeating creation. An unresolved item holds
the sequence. The original five-minute schedule and business sweeps remain in
place. Batch preparation requires a separately confirmed adequate runtime budget.

Before public opening, the backend supports a controlled acceptance mode for
the six reviewed customer offers. Its private, expiring purchase link opens
only the day offer for the operator-selected mailbox and one merchant order ID.
Link exchange sets an HttpOnly cookie and redirects to remove the query token;
it never creates an order. The normal checkout POST, encrypted receipt cookie
and payment return remain in use. Only a server-validated permit adds the
acceptance marker to the authenticated merchant request. Browser form fields
cannot supply that authority. The five other new offers and the ordinary public
new-product forms remain closed. Existing legacy renewal offers retain their
own readiness and purchase path. A closed or expired permit is not permission
to create another checkout.

Acceptance requires a real signed paid record with exact subtotal, tax and
charged amount, one payment and one corresponding card, a sent durable outbox
entry, actual receipt by the buyer, account binding and online validation. An
SMTP acknowledgement or successful return URL alone is insufficient. Only then
may the owner activate the remaining five provider products, enable the six
reviewed offer/plan pairs, and close the private permit. Existing card rights,
source-specific renewals and completed payment delivery remain independent of
the new-sales mode. Local BiliGo cleanup has its separate complete-function and
backup prerequisites.

Agent recharge offers cannot be created, activated or exported. Unattempted old
agent rows are absent from the product list; an existing attempted product is
kept only in a collapsed inactive-audit section. An unresolved attempt blocks
customer preparation and export until its identity and inactive state are
confirmed. The original nonce and ID are never reset. The locked SDK and the
[official product endpoint list](https://docs.waffo.ai/api-reference/endpoints/onetime-products/overview)
expose activation/deactivation, not product hard deletion. Inactive products are
hidden from checkout while existing orders remain valid; do not describe this
provider operation as a hard delete.

Catalog source/purpose metadata now distinguishes `legacy_dy` /
`legacy_renewal` from `douyinloop` / `suite_license` and `agent_quota`.
Legacy renewal cards are visibly labeled for the original Douyin scope and its
original local AI draft meter; they do not grant other platforms and cannot
cross-renew a DYL suite license. Existing orders/cards retain their own source.
The merchant request has a fixed identifying User-Agent. Failure diagnostics
contain only the operation, phase, HTTP status, an allowlisted MIME type and a
known-safe error code, never body/headers, signatures, credentials or input data.

## Validation and SDK evidence

Use the existing Node 22 toolchain and dependencies; no npm package was added.
Run `npm run verify` with Git Bash available on PATH on Windows. Pure tests cover
server ownership, invite rejection, role separation, encrypted capabilities,
concurrent checkout claims, ambiguous provider outcomes, strict status output,
real RSA fixture signatures, unchanged raw event bytes and the additive schema.
Astro render tests use synthetic catalog data and no network. Offline headless
desktop/mobile checks use the rendered administrator page, built CSS and actual
component listener. Screenshots and geometry/stop/uncertain reports are retained
in the private local validation directory; they are not a claim of production
provider acceptance or a manual human UI review.

Installed SDK 0.21.0 returns `{sessionId, checkoutUrl, expiresAt}`. Its specialized
webhook docs describe display-amount decimal strings, while newer official
releases distinguish actual transaction amounts from list-price snapshots.
The backend must use the matching per-family monetary fields and precise decimal
conversion; discounts/proration or uncertain amounts require review. See the
[official SDK changelog](https://github.com/waffo-com/waffo-pancake-sdk-ts/blob/main/CHANGELOG.md)
and [webhook guide](https://github.com/waffo-com/waffo-pancake-sdk-ts/blob/main/docs/webhook-guide.md).
