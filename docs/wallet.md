# Universal wallet

`GET /api/v1/me/wallet` accepts a personal Network bearer token and returns all three balances, their currency and purpose, available checkout offers (each provider with the hosts its hosted checkout may use, so the sheet follows only a named host), the latest five Billing/Network events with source sites, current-month AI usage and both the Billing freeze and Live’s owner money_writes_frozen switch. Available Balance is denominated in USD at nano-USD precision; there is no invented FX conversion. OpenCoins remains on Network's ledger: Billing forwards the verified person's bearer only to configured Network read endpoints, without cookies or redirects. Upstream errors are failures, never zero balances. First-party origins receive bearer CORS; hosting tenants do not.

`POST /api/v1/me/vibes/buy` takes `{provider,vibes,idempotency_key}`. `POST /api/v1/me/wallet/topups` takes `{provider,amount_cents,idempotency_key}`. Both fix the buyer to the token, compute prices/fees server-side, respect the freeze, and return the existing hosted checkout URL. The sheet navigates in the same tab. A durable claim is saved before contacting the provider; completed requests replay the original checkout and changed payloads fail. An uncertain provider result stays pending and requires confirmation before another payment is started. Existing provider webhooks settle the original intent.

`POST /api/v1/me/store/spend` takes only `{purchase_id}`. Billing obtains the immutable order from configured Inventory with the person's bearer. Vibes spending and its receipt commit atomically, with funds and freeze checks. OpenCoins debits go to Network with Billing's service token and a deterministic order key; an uncertain reply is recovered by replaying that key. Inventory grants only after matching the confirmed payment. Ledger writes stay in their current authoritative service; Inventory has no balance copy.

PayPal returns to Billing, which captures the approved server-owned order with a stable provider request key and settles through the existing receipt path. Reloading a completed return does not capture again. Other providers settle through their verified webhooks. A failed return asks the buyer to check the same payment, never to create another one.

## Payments closed (the owner's `payments_open`, off by default)

While payments are closed (server/ops/payments-open.js) the paused status is data, never an outage, and every answer a
wallet reads carries the same words: `checkout.payments` here, `payments` on `GET /api/me/vibes`, `/api/v1/rates`,
`/api/v1/plans` and `/policy.json` (`{ open: false, title, message, note }`, or `{ open: true }`). Every refusal is
`409 billing.payments_closed` with those words in `details.payments`, so a relay forwards it as it is. Checkout
providers are not offered (`checkout.providers` is empty, every `rates.providers` value is false) — a sheet shows
`payments.title` and `payments.message` in place of its form, not "checkout is unavailable". Consumers still to follow:
Network's `/api/wallet` keeps only some fields of `/api/v1/rates` (server/wallet/routes.js `rates()`), so it must keep
`payments` too and its Add money dialog show it; the Shared wallet sheet (ov-wallet.js `checkout()`) must read
`checkout.payments` before it says checkout is not available. Payments stay closed until both have shipped.

A retry with the key of a checkout opened before the close answers from that checkout, never "nothing was charged": paid,
the intent as settled; not confirmed, `409 billing.payments_closed` saying it is credited if the provider confirms it. A
key refused because payments closed before any provider was contacted stays free. A PayPal return is not captured while
closed; an order an earlier return already captured is booked. Checkouts already open are withdrawn at the provider and
Stripe's renewals paused (server/ops/payments-drain.js, hourly and `POST /api/v1/admin/payments/drain`).

The owner switch is read from LIVE_URL (default https://openvibe.live) at /api/payments/wallet-state. If that read fails, balances remain readable and wallet writes pause.

Rollout prerequisites: `INVENTORY_URL` defaults to Inventory's public origin. Network must grant Billing `network.coins.debit` for audience `openvibe.network`, scoped to app `billing`, before OpenCoins purchases work. The existing owner settings must enable and configure checkout providers and top-ups. Consuming sites must allow `https://billing.openvibe.network` and `https://inventory.openvibe.network` in connect-src when pinning the Shared wallet release. Nothing here changes production grants, prices, settings or deployment.
