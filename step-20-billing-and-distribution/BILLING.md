# Billing operations and sandbox handoff

## First deployment

Supply four temporary GitHub Environment secrets in the selected environment only. Map STEP20_STOCKROOM_BOOTSTRAP_AUTH_SECRET to BETTER_AUTH_SECRET, STEP20_STOCKROOM_BOOTSTRAP_HMAC_SECRET to REQUEST_STATE_HMAC_SECRET, STEP20_STOCKROOM_BOOTSTRAP_STRIPE_SECRET_KEY to STRIPE_SECRET_KEY and STEP20_STOCKROOM_BOOTSTRAP_STRIPE_WEBHOOK_SECRET to STRIPE_WEBHOOK_SECRET. Generate distinct random authentication and HMAC values of at least 32 characters. Use only the sandbox API key and this environment's destination signing secret. The first-attempt manual bootstrap writes a private temporary file outside the checkout for cf deploy --secrets-file and removes it even on failure. Remove all four temporary GitHub values immediately afterward. Never upload the file, echo values or reuse bootstrap for routine releases.

## Approved monthly catalogue

| Company plan | USD | Shared credits | Stripe product | Monthly test price |
| --- | ---: | ---: | --- | --- |
| Free | 0 | 100 | prod_VnVHGXYWXXCAhA | price_1UluGgGRdVxIxW2cktCfxtlr |
| Pro | 19 | 2,000 | prod_VnVH0b0wBJUd7A | price_1UluGmGRdVxIxW2cUprwbOID |
| Team | 49 | 10,000 | prod_VnVH9MiVvlzpgR | price_1UluGqGRdVxIxW2cLqCw28cu |

Every plan has the same capabilities. Existing OAuth permissions, membership and database tier apply independently. Free is the local default and requires no Checkout. The existing Better Auth organization creator has the admin role. The application has no separate owner account type.

| Credits | Tools |
| ---: | --- |
| 0 | who_am_i, list_my_companies, get_company_settings, update_company_settings, update_company_playbook, list_company_members, invite_member, remove_member |
| 0 | list_recent_events, open_order_form, add_to_draft, view_draft, clear_draft, list_my_imports, get_import_status, get_report_status, approve_report, get_my_plan, manage_subscription |
| 1 | list_orders, find_products, search_sales_policy |
| 2 | get_sales_summary, create_order, submit_draft, add_policy_document |
| 3 | open_sales_dashboard, including its constituent panels |
| 10 per year | start_sales_report, generate_sales_report |
| 5 per started 100 committed rows | bulk_import_orders |

### Counting conventions

- All balances belong to the authenticated company. One reservation transaction checks the active period, revision, prior operation, used and reserved credits. Free resets at 00:00 UTC on the first. Paid periods follow Stripe item timestamps. The first verified paid subscription starts a fresh cycle with 2,000 Pro or 10,000 Team credits regardless of prior Free spend. Free holds remain in the original cycle and still settle there. Existing authorized jobs can finish. Pro to Team preserves paid spending and holds. Cancellation and resubscription do not trigger another first-purchase reset. Never refill on an unpaid invoice. Grace lasts 72 hours from the paid end only when a signed notification leads to a past-due or unpaid subscription with an attempted, unpaid cycle invoice for that boundary. Missing evidence means Free at the boundary. End-of-term cancellation skips grace. On mid-month fallback to Free the lower cap applies to existing spend until the next calendar reset. Old reservations settle against their original period. No rollover.
- Imports reserve against the parsed row count up to 1,000 rows. The header is excluded. A terminal job uses 5 × ceil(rows_done / 100) once, including cancellation. Zero saved rows cost zero. A 120-row job holds 10 and spends 5 if stopped after 50 saves. A report reserves 10 per calendar year and settles at terminal status. A saved, readable draft is committed work, even if publication is later refused. Reports stopped before producing a draft cost zero. The existing large Tasks report prompt handles a separate workflow decision. Publication still requires manager approval.
- Both report entry points and every import quote before work. These are the only current operations that can reach 10% of the smallest plan. Other sensitive writes retain their approval prompts. Cost, period, subscription revision, intent and identity are bound to the sealed confirmation. Nonce reuse fails. Preview, declined and validation responses cost zero.
- Each deliberate read page, search and data refresh is a new action. Local rendering and panel composition incur no additional charge. A dashboard with only unavailable panels releases its reservation. Policy documents are limited to 16,000 characters, 100 passages and 2,000 characters per passage.
- For reliable transport retries send a unique stable `_meta["stockroom.dev/idempotency-key"]` of 1–128 characters per intent. A pending, repeated or conflicting request returns a status error instead of executing twice. Check the existing job, order or balance. As a fallback, repeated reads with the same caller, arguments and RPC ID are recognized for 60 seconds. Clients that regenerate all identifiers cannot reliably distinguish a retry from a new intentional read. Never automatically retry a mutation with a fresh confirmation after an ambiguous result.
- Guard zero-cost operations using the inherited per-user controls and a company limit of 300 regular requests per minute. Recovery has its own 60 requests per minute. Avoid heavy polling. Use dedicated smoke companies because each authenticated release smoke dashboard consumes 3 credits.

### Provider and recovery boundaries

Use card-only hosted Checkout in the sandbox. Repeat the same selection to resume an open session. A confirmed different selection expires the old session first. An already expired session gets a new attempt key. A completed session waits for verified reconciliation. Private usage errors link to instructions. A payment URL is generated only after an authorized request and sealed confirmation. Never generate Checkout automatically on a read.

The [pinned Stripe version](https://github.com/stripe/stripe-node/blob/v18.3.0/src/apiVersion.ts) applies to both REST calls and snapshot events. Invoice routing uses the subscription_details parent discriminator. Paid period timestamps come from subscription items. A paid subscription_update can change the allowance in place. After the first purchase, only a paid subscription_cycle advancing the period replenishes the paid balance. A failed or pending upgrade never starts renewal grace.

### First purchase and existing accounts

The first verified subscription_create invoice with no prior entitlement claim for this company and environment marks the first paid cycle. The event ledger retains the claims after cancellation. The company object applies the marker once under its revision guard. Older paid accounts keep their current balance until verified renewal because historical usage can mix Free and paid spend. No manual adjustment or schema migration is required. Existing invoice records, operation receipts and ledger retention rules remain intact.

### Recovery

The ledger uses the Worker-specific CompanyCredits namespace, named by the verified company. Neon records business writes with their unique receipt in the same transaction. Each attempt has its own receipt, distinct from the stable client retry key. A late settlement for a previous attempt cannot release a newer hold. A missing receipt is reconciled by inserting a unique zero-cost record that prevents a delayed write from committing. Check get_my_plan for stale reservations. For queued jobs reconcile status first. Never blindly clear a running reservation. Investigate stalled jobs, DLQs and partial batches before replay. Treat a lost DO namespace as a recovery incident. Preserve it across releases.

## Advisor checklist for later release

No setup below is authorized as part of local testing. Keep [release procedures](RELEASE.md) for account, main-only environments, approval, smoke and rollback.

1. In Neon project **stockroom-part-3** (curly-glade-72326120) verify the exact branch and both database names. For staging use step-20-staging and for production use step-20-production. Check baseline migrations 0001–0015, backups and the two uncached Hyperdrive mappings. Never reuse test or development owner URLs. After separate approval, supply only that environment's owner connections privately to the existing migration command as OWNER_DATABASE_URL and OWNER_ENTERPRISE_DATABASE_URL. Confirm both variables are populated so the local fallback cannot be used. Run `npm run db:migrate:all` inside Step 20 once for staging, later for production after review. Keep owners out of the Worker. Verify 0016_billing.sql and 0017_billing_lookup.sql on neondb and stockroom_enterprise. Check forced RLS, tenant-denied cross reads, restricted function grants, immutable prices and migration checksums. Never run fixture tests or seed production. Preserve both migrations on code rollback.
2. Keep the private release Workers on Account #4. Each needs its own CompanyCredits SQLite export and binding, existing auth and confirmation secrets, D1, KV, queues, Workflow and Hyperdrives. Confirm the cf deployment preview against these bindings. Do not enable auto-provisioning. With the release mode selected, arrange first-release secret provisioning in the approved process. Do not expose a payment-enabled Worker until its own signing secret is installed.
3. In the **existing Stripe sandbox** verify the catalogue above, monthly USD quantity one, test cards and the webhook API version **2025-06-30.basil**. Create two separate snapshot event destinations after authorization. Each has its own signing secret. The same sandbox sends both environments' events. Unmapped references are ignored. Inspect delivery failures in the sandbox and replay unresolved events after fixing configuration.
4. Use the following routes. The return page never changes the subscription.

| Mode | POST destination | Browser return |
| --- | --- | --- |
| staging | https://learn-mcp-step-20-staging.foodninja2069.workers.dev/billing/webhook | https://learn-mcp-step-20-staging.foodninja2069.workers.dev/billing/return |
| production | https://learn-mcp-step-20.foodninja2069.workers.dev/billing/webhook | https://learn-mcp-step-20.foodninja2069.workers.dev/billing/return |

Select exactly these events on both destinations.

- checkout.session.completed
- checkout.session.expired
- checkout.session.async_payment_succeeded
- customer.subscription.updated
- customer.subscription.deleted
- invoice.paid
- invoice.payment_failed

The learner enters values privately when prompted. Use a test secret key for the correct sandbox and the matching endpoint signing secret. Set the subdomain label foodninja2069 before using the CLI. No values belong in GitHub logs, chat or client URLs.

```sh
npx cf workers secrets update STRIPE_SECRET_KEY --mode staging --worker learn-mcp-step-20-staging --type secret_text
npx cf workers secrets update STRIPE_WEBHOOK_SECRET --mode staging --worker learn-mcp-step-20-staging --type secret_text
npx cf workers secrets update STRIPE_SECRET_KEY --mode production --worker learn-mcp-step-20 --type secret_text
npx cf workers secrets update STRIPE_WEBHOOK_SECRET --mode production --worker learn-mcp-step-20 --type secret_text
```

5. Verify locally in Inspector and later through both private client connections. Follow [distribution checks](DISTRIBUTION.md). Complete Stripe test Checkout and verify the signed event, stored reference and post-payment balance. Test a duplicate delivery, expired Checkout, end-of-term cancellation, immediate revocation during a job, renewal with test clocks, three-day failure and recovery, a prorated Pro to Team invoice and a scheduled Team to Pro downgrade. Confirm the other environment never changes. Recheck issuer, client authorization, webhook logs, DO and Neon state before production approval.
6. Restrict the public directory build to its own separately authorized environment. No directory submission is part of this implementation.

## Hosted upgrade configuration and acceptance

For each private release set the non-secret GitHub Environment variable STEP20_PORTAL_CONFIGURATION to its sandbox portal configuration ID (bpc_ prefix). Use a dedicated active configuration with price updates enabled, only the approved Pro and Team prices, immediate invoicing of prorations (always_invoice), no quantity edits, no promotion codes and no portal cancellation. Disable unrelated features. Confirm that no alternate change route bypasses the company rules. Keep the return URL on that environment's Worker.

Free purchases use card-only Checkout. Checkout intent, target, return origin and attempt number survive a lost response. Stripe sets the default 24-hour expiration from actual session creation. Unlinked attempts replay the saved body and key for up to 23 hours. Older attempts and legacy unlinked requests with absolute expirations are retired under the company lock before issuing a new key. No link is returned before the session binding commits. Always check the linked session at Stripe before reuse or replacement. A new selection first reconciles and closes any open predecessor. Never issue a second link for a completed session awaiting verification.

Pro to Team opens [Stripe's hosted confirmation](https://docs.stripe.com/customer-management/portal-deep-links) for the existing subscription item. Verify the actual credit for unused Pro time, Team debit, currency, taxes and total due on Stripe before approving. Check both a successful saved-card payment and additional authentication. Closing the page must leave Pro unchanged. Confirm URL elicitation and the external fallback. A new selection after an expired update must receive a fresh session. Verify the paid invoice parent, item, price, period, proration and unique invoice claim. Preserve the existing webhook events and pinned snapshot version. Test that an unrecognized price, invalid configuration or reused invoice grants nothing.

## Dispatch, retention and operations

At a delayed renewal the effective cap becomes Free with spent and reserved credits preserved. Existing work keeps its authorization until a real revocation, cancellation boundary or failed renewal grace expiry. Paid replenishment requires verified payment. A later recovery cannot reopen an earlier revoked generation.

Before committing a job the company object persists the dispatch payload. An alarm checks the original tenant route, current starter permissions and matching receipt. It can resubmit the same Workflow ID or replay the same numbered batches. After three unsuccessful attempts the recovery path fences further writes and settles committed results. Check get_import_status for unsavedRows (one-based data rows excluding the header). Never resubmit the original interrupted CSV. After a terminal response correct and submit only unsaved rows. Payloads are removed on settlement. Treat persistent provider outages and routing mismatches as incidents requiring operator investigation.

Operational limits are separate from pricing. Ordinary calls have a company budget of 300 per minute and max(60,000, 100 times allowance) workload units per UTC month. Each import request uses 25 units, report request 20, order form 5 and other calls 1, including previews and failures. The 60 per minute recovery pool for plan, management and existing draft receipts remains available. Monitor billing.operational_usage at 1,000-unit intervals and investigate sustained spikes, stuck dispatches and repeated errors. These starting limits require tuning against pilot measurements.

Settled explicit retry receipts and interrupted CSV guards expire after 90 days, short read deduplication after 60 seconds. Cleanup runs on subsequent activity. Unsettled reservations are protected. Neon payment and business receipts remain audit records under restricted grants. Owner retention and deletion policy still needs approval before commercial release.

## Cost assumptions and operating risks

Illustrative US costs using [Stripe domestic card pricing](https://stripe.com/pricing) of 2.9% plus $0.30 and [Billing](https://stripe.com/billing/pricing) at 0.7%. Pro leaves about $18.02 and Team $46.94 before infrastructure, tax, support and refunds. That is 0.901 and 0.469 cents per credit at full use. Test mode has no revenue. Actual rates depend on the merchant country and contract.

A [$5 Workers subscription](https://developers.cloudflare.com/workers/platform/pricing/) plus 100 [Neon Launch CU-hours](https://neon.com/pricing) at $0.106 costs $15.60 before storage, branches and overages. One Pro leaves $2.42 before those costs. With 10 Pro, 2 Team and 50 Free accounts using 45,000 credits, $258.43 remains before variable costs. Treat that as a scenario, not a profit forecast.

Measure database time, cold starts, AI embedding volume, queue retries, DO operations, Workflow waits, logs, event fan-out and support. A full Team allowance can fund 1,000 annual reports or 200,000 successful import rows. Invalid CSV rows, retries, zero-cost reads, dismissed confirmations and cancelled drafts still use resources. Enforce operational budgets, alert on unusual traffic and validate margin with real usage before charging live customers.
