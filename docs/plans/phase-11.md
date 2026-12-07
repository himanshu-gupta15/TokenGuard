# Phase 11 – Paid plans and billing (done)

Free, Team and Enterprise plans; Team is paid with Razorpay Subscriptions (test mode until live
keys are added). Also in this phase: custom PII detectors (Team), plan-based usage retention, SSO
behind a feature flag, and an Enterprise contact form.

Everything a plan allows is decided on the gateway. The web app only shows it.

## Plans: one config file

`src/billing/plans.ts` holds every limit and price. Prices are in paise, as integers.

| | Free | Team | Enterprise |
| --- | --- | --- | --- |
| Price | ₹0 | ₹1,499/month or ₹14,990/year | Custom ("Contact sales") |
| Members | 5 | Unlimited | Unlimited |
| Usage log retention | 7 days | 90 days | 365 days |
| PII detectors | Built-in only | Built-in + up to 20 custom | Built-in + up to 20 custom |
| Email support | – | Yes | Yes |
| SSO | – | Yes (when `SSO_ENABLED`) | Yes (when `SSO_ENABLED`) |

- **Price overrides.** `PLAN_TEAM_MONTHLY_PAISE` and `PLAN_TEAM_YEARLY_PAISE` change the prices without a code change.
- **Razorpay plans.** Razorpay plans are fixed once created, so a new price also needs a new Razorpay plan: `npm run billing:plans` creates both from the config and prints their ids.
- **Price check before every checkout.** Subscribing reads the Razorpay plan (cached for 10 minutes) and refuses to start a checkout if its amount differs from the config. A customer is never shown one price and charged another.
- **Enterprise.** A super admin sets it from `/admin/orgs` (`planOverride`). Billing never changes an Enterprise org.

`GET /api/plans` is public and serves the plans, the prices and whether billing is configured. The pricing page reads it, so the prices live in one place.

## Data model (Postgres, migration `20261208090000_billing`)

- **`Tenant` (new fields):**
  - `billingPlan` (FREE | TEAM): what billing grants.
  - `planOverride` (nullable; Enterprise or a manual plan).
  - `retentionKeepDays` and `retentionKeepUntil`: the longer retention kept during the 7-day warning after a downgrade.
- **`Subscription`:**
  - Razorpay subscription id (unique), plan id, interval, status, current period start and end.
  - `cancelAtPeriodEnd`, `pendingInterval` (a monthly↔yearly change scheduled for the next cycle), `graceUntil`, `lastEventAt`.
  - **One live subscription per org:** a partial unique index on `tenantId` where the status is not cancelled, completed or expired.
- **`BillingEvent`:** the Razorpay event id (unique, for idempotency), type, event time and outcome.
- **`Payment`:**
  - Razorpay payment id (unique), amount in paise, currency, status, period.
  - Our own sequential invoice number (`TG-<year>-<seq>`).
- **`CustomPiiDetector`:** name (unique per org), pattern, flags, should-match and should-not-match examples, enabled.
- **`SsoDomain`** (a domain verified for exactly one org; partial unique index on verified domains) and **`SsoConnection`** (one per org: the Identity Platform provider id and type).
- **`ContactRequest`:** the form fields, a hashed IP, status (new or handled).

The memory stores implement the same interfaces, and a shared contract suite runs against both.

## Billing flow (Razorpay Subscriptions)

1. **Upgrade (owner only).**
   - `POST /api/app/orgs/:id/billing/subscribe {interval}`.
   - Inside one transaction with the org row locked:
     - refuse if a paid subscription is live;
     - reuse a recent unpaid `created` subscription for the same interval;
     - otherwise insert a `creating` placeholder row. The partial unique index makes a second concurrent request fail here, so two Razorpay subscriptions can never exist.
   - Then call Razorpay `POST /subscriptions` (notes carry the tenant id) and fill in the row. If Razorpay fails, delete the placeholder.
   - Double clicks therefore return the same subscription, and the button is disabled while the request runs.
2. **Checkout.** The browser opens Razorpay Checkout with the subscription id. Its success callback only switches the page to "Confirming payment…" and polls the billing state. **The plan is never activated from the browser.**
3. **Webhook.** `POST /api/billing/razorpay/webhook`:
   - **Signature:** `X-Razorpay-Signature` must equal HMAC-SHA256 of the raw body with the webhook secret, compared with `timingSafeEqual` on equal-length buffers. A missing or invalid signature gets 400, before anything is parsed or stored.
   - **One transaction per event:**
     1. Insert the event id; a duplicate returns 200 and changes nothing.
     2. Lock the subscription row.
     3. Apply the event with the ordering rules below.
     4. Upsert the payment.
     5. Recompute the org's plan.
     6. Write the AuditLog row.
   - **After the commit:** invalidate the key cache and send emails.
   - **Unknown subscriptions or event types:** recorded and answered with 200, so Razorpay stops retrying.
   - **Failures:** a database error gets 500 and Razorpay retries. The event id was not stored, so the retry is processed.
4. **Ordering.**
   - **Terminal states are final:** cancelled, completed and expired are never left.
   - **Event time:** an event older than `lastEventAt` does not change the state. Payments are still recorded, and the period end only moves forward.
   - **Same-second ties:** Razorpay times are in seconds, so ties are decided by lifecycle rank: created < authenticated < active < pending < halted < paused < cancelled < completed.
5. **Statuses → plan** (`entitlement()`, a pure function):
   - **active:** Team.
   - **pending, halted** (payment failed): Team until `graceUntil`, which is 7 days after the first failure. Then Free.
   - **cancelled, completed, paused:** Team until the end of the paid period, then Free.
   - **created, authenticated** (not paid yet): Free.
6. **Reconcile job** (hourly, one instance at a time through a Redis lock). It applies the changes that are due to time passing: grace ended, paid period ended. It also sends the downgrade and retention-warning emails.
7. **Cancel:** Razorpay cancel at cycle end. The org stays on Team until `currentEnd`, then the job moves it to Free. An unpaid or failed subscription is cancelled immediately.
8. **Monthly ↔ yearly:** Razorpay `PATCH /subscriptions/:id {plan_id, schedule_change_at: "cycle_end"}`.
   - The change takes effect at the next cycle; it is recorded as `pendingInterval` and cleared when Razorpay reports the new plan.
   - Switching back before then calls `cancel_scheduled_changes`.
   - Razorpay refuses plan changes for UPI mandates; that becomes 409 `plan_change_unavailable` with "cancel and subscribe again".
9. **Payment failed:**
   - Grace starts at the first failure: a banner in the app and one email to the owner.
   - A later successful charge clears it.
   - After 7 days the org moves to Free.
10. **Downgrade over limits.** Nothing is deleted:
    - invites, and accepting invites, are refused while the org has 5 or more members (checked with the org row locked, so concurrent accepts cannot pass 5);
    - custom detectors stay stored but are not applied;
    - SSO sign-in is refused;
    - retention keeps 90 days for 7 more days (with a banner and an email), then 7 days applies.
11. **Invoices:**
    - one per captured payment, numbered by us in sequence;
    - downloadable as a PDF (a small built-in PDF writer, text only);
    - shows the GST note: GSTIN and an 18% inclusive breakup when `BILLING_GSTIN` is set, otherwise "not registered under GST".
12. **Audit:** every billing change is written to AuditLog (`billing.*`): subscribe, activate, charge, payment failure, grace, cancel, interval change, downgrade, override.

## Custom PII detectors (Team, Enterprise)

- `re2` (linear-time matching).
- **Validation:**
  - name `^[A-Z][A-Z0-9_]{0,31}$`;
  - the pattern is at most 500 characters and must compile in RE2 (lookarounds and backreferences are refused);
  - it must not match the empty string;
  - 1–10 should-match and 0–10 should-not-match examples, each at most 200 characters;
  - every example must behave as declared;
  - at most 20 per org, counted with the org row locked.
- **Matching:**
  - they run after the built-in detectors;
  - a custom match that overlaps a built-in match is dropped;
  - among custom detectors, the older one wins.
- **Placeholders:** `[[PII_CUSTOM_<NAME>_<n>]]`. Restoring them (including in streams, where the held tail limit grows to fit the longer placeholders) works the same way as for the built-in types.
- **Usage events** count them under one `custom` key, so detector names (org configuration) do not leak into platform statistics.
- **Live test:** `POST /api/app/orgs/:id/pii-detectors/test` runs the same RE2 code the gateway uses. The UI calls it as you type (debounced), so the preview matches production exactly.
- **Freshness:** compiled detectors are cached per tenant in process memory for 30 seconds, and dropped on change in the instance that made it.

## Usage retention

- **Choice: a scheduled delete, not a ClickHouse TTL.** Retention depends on each org's plan, which changes over time; a TTL is fixed per table.
- **Daily job** (Redis lock):
  1. Roll up each whole day it is about to delete into `usage_spend_daily`, a ReplacingMergeTree keyed by (tenant, key, day); re-running it gives the same rows.
  2. Lightweight `DELETE` the events older than the org's retention, aligned to whole UTC days.
- **Budget fallback.** Month-to-date spend (used when Redis has no budget counter) sums the events plus rollups for days that have no events left, so deleting old events never makes budgets too permissive.
- **API ranges.** The stats and usage-log APIs clamp the range to the plan's retention and return `retention_days`.

## SSO (`SSO_ENABLED`, default off)

- Identity Platform (Firebase Auth upgraded) OIDC or SAML providers, created with the Admin SDK (`createProviderConfig`).
- **Domain verification.**
  - The owner adds a domain and publishes `tokenguard-verification=<token>` as a TXT record at `_tokenguard-verification.<domain>`.
  - The gateway checks it with `dns.resolveTxt`.
  - A domain can be verified by one org only.
- **Sign-in.**
  - `GET /api/auth/sso?email=` returns the provider for a verified domain of a Team org.
  - The web app signs in with that provider.
  - On session creation, an SSO sign-in whose email domain is verified for that org joins it as a member, within plan limits.
- **Documented:** it needs the Identity Platform upgrade (billing account). The Auth Emulator does not run real IdPs, so tests use the fake identity.

## Enterprise contact form

- **Fields:** name, work email, company, team size, expected monthly requests, message.
- **Validation:** zod, length limits, and an Origin check against `WEB_ORIGINS`.
- **Rate limit:** 3 per hour and 10 per day per IP (fails closed).
- **Honeypot:** a filled `website` field gets the normal 201 but nothing is stored or sent.
- Stored in `ContactRequest`. You are emailed at `SALES_NOTIFY_EMAIL`. Requests are listed in `/admin/contact`, where they can be marked handled.

## Email

- `Mailer` with a Resend implementation (`RESEND_API_KEY`, `EMAIL_FROM`) and a memory implementation for tests. With no key, mail is skipped and logged without the recipient.
- **Sends:**
  - payment failed, downgraded and retention warning, to the org owners;
  - contact requests, to you;
  - invites (which removes the Phase 8 limitation when Resend is set).
- Email never blocks or fails a request: errors are logged and the action goes ahead.

## Web

- **Pricing:**
  - monthly/yearly toggle with the yearly saving;
  - Team with "Upgrade to Team" (signed out: to sign-in, then to billing);
  - Enterprise with "Contact sales";
  - the "Coming soon" labels are gone; the line saying provider usage is billed on your own keys stays.
- **`/app/upgrade`** picks the org you own (or asks which one) and opens its billing page.
- **`/app/[org]/billing`:**
  - plan, status, renewal date, scheduled changes;
  - payment history, invoices (PDF), upgrade, interval switch, cancel;
  - a test-mode badge with `rzp_test_` keys;
  - non-owners see who can manage billing.
- **Banners:** grace period, retention warning, over the member limit.
- **Settings:** custom detectors with a live test against the examples; an SSO section when the flag is on.
- **`/contact`:** the Enterprise form.
- **Super admin:** `/admin/contact`, and plan override on `/admin/orgs`.
- **CSP:** Razorpay Checkout needs `frame-src` and `connect-src` for `api.razorpay.com` and `checkout.razorpay.com`. Its script is loaded by our nonce'd code, which `'strict-dynamic'` allows.

## Tests

- **Unit:** entitlement for every status and time edge; event ordering; plans config; RE2 validation; custom redaction and restoring (streams included); PDF; signature checks.
- **Integration (memory):**
  - **Mocked Razorpay API and webhooks:** an in-process mock Razorpay API, and webhooks signed with the test secret.
  - **Webhook rules:** invalid or missing signature; tampered body; duplicate event; out-of-order events; terminal states.
  - **Payment problems:** payment failure → grace → downgrade, with emails and banners; cancel at period end.
  - **Checkout rules:** interval switch next cycle; double-click subscribe; non-owner refused; price mismatch refused.
  - **Plan limits:** member limits under concurrency; custom detectors applied only on Team; retention job; contact form (honeypot, rate limit, validation); SSO domain verification and sign-in.
- **db:**
  - the contract suite against Postgres;
  - concurrency: parallel subscribe creates one row; the same webhook event delivered concurrently applies once; parallel accepts at the member limit;
  - the ClickHouse retention and rollup against real ClickHouse.
- **Web:** unit tests for pricing math and the detector form; e2e for the pricing toggle, upgrade with a stubbed Checkout and a signed webhook, the contact form, and the custom detector live test.

## Needs from you (asked at the end; nothing here needs them to build or test)

- Razorpay test key id, key secret and webhook secret, for a manual test-mode run.
- A Resend API key and a verified sender domain.
- Before anything switches to live keys.
