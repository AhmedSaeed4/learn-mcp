# Step 21: Stockroom Inventory — Architecture & Build Notes

> **Status:** Local build and offline checks only (**33 tools**, **4 `ui://` React screens**, **8 Neon migrations**, **Cloudflare Queues CSV bulk import**, **Cloudflare Workflows approvals & reminders**, CI/smoke release flow, `SECURITY.md`, `CLIENT.md`, `RELEASE.md`, and 25-prompt `evals/prompts.json`). Hosted Neon tests (`npm test`), live Staging/Production deploys, and real Claude/ChatGPT checks have **not** run yet.
>
> **Planned MCP Endpoints (not deployed yet — keep production URL first once verified):**
> - **Production (planned):** `https://learn-mcp-step-21.foodninja2069.workers.dev/mcp`
> - **Staging (planned):** `https://learn-mcp-step-21-staging.foodninja2069.workers.dev/mcp`

Supporting docs: [SECURITY.md](SECURITY.md) · [CLIENT.md](CLIENT.md) · [RELEASE.md](RELEASE.md) · [evals/RUNNING.md](evals/RUNNING.md) · [ARCHITECTURE.md](ARCHITECTURE.md)

---

## 1. Product Choice & Architecture

**Stockroom Inventory** serves small wholesale distributors (modeled on a **simulated Lahore grocery distributor** with ~350 products, 24 suppliers, 2 warehouses, and 8 users — unvalidated until tested by a real business or classmate). Every request separates three independent checks:

1. **Company access:** OAuth 2.1 JWT (`org_id`, `sid`, exact audience) -> live D1 `member` check -> Neon forced Row-Level Security (`app.tenant_id`).
2. **Warehouse access:** Permanent or temporary grants (`warehouse_access`: 24h default, max 7 days, explicit write flag) bound to the caller's live `membershipId`.
3. **Approval & price privacy:** Server-side guard (`src/access/rules.ts` / `guard.ts`) rechecks authority **after** sealed HMAC confirmation (`UserState` DO single-use nonces). Purchase prices stay hidden from Staff in tools, widgets, text replies, logs, and errors.

```mermaid
flowchart LR
  Clients["Claude web / Desktop / ChatGPT<br/>(MCP + 4 ui:// Widgets)"]
  Worker["Cloudflare Worker<br/>learn-mcp-step-21(-staging)<br/>/mcp + OAuth 2.1 + Audit"]
  D1["Cloudflare D1<br/>Better Auth + Orgs"]
  HD["Hyperdrive (1 per env)<br/>Caching OFF"]
  Neon["Neon stockroom-part-4<br/>Shared Tables + Forced RLS (0001-0008)"]
  Queue["Cloudflare Queues<br/>csv-imports + DLQ"]
  WF["Cloudflare Workflows<br/>Approvals & Working-Day Reminders"]

  Clients -->|"Bearer JWT + HMAC confirmation"| Worker
  Worker -->|"Verify org & role"| D1
  Worker -->|"withTenantDb + warehouse_access"| HD --> Neon
  Worker -->|"25-row batches (no raw CSV)"| Queue -->|"Recheck access + SAVEPOINT"| Neon
  Worker -->|"Wait/signal PO & Transfers"| WF -->|"Reconcile deadline/status"| Neon
```

---

## 2. Core + Two Selected Extras

All **9 Core** rows from `README.md` are implemented locally. Two extras match real distributor needs:

1. **Background work — Cloudflare Queues (`csv-imports` + DLQ):** Onboarding ~350 products/opening counts via `preview_inventory_csv` -> explicit confirmation -> `start_inventory_csv_import` -> `get_import_status`. Prevents timeouts, rejects duplicate/existing/previously-zeroed balances, keeps supplier prices Manager-only, and re-verifies live membership per 25-row batch.
2. **Multi-step durable waiting — Cloudflare Workflows (`StockroomLifecycleWorkflow` + `get_workflow_status`):** Tracks POs (`> PKR 50,000` Manager limit, due dates), stock corrections (`<= 10 units AND <= PKR 10,000` Supervisor limit using live active price, missing active prices escalate to a manager), and inter-warehouse transfers (**6:00 PM `Asia/Karachi` next working day**, Mon–Sat excluding configured holidays unless a later date is agreed). Distinguishes missing, partial, and disputed receipts without auto-approving or mutating stock on timeout.

Live tools cover stock queries without static Resources or reusable Prompts. SSO awaits a corporate identity provider. Shared RLS covers the pilot without dedicated databases. Exact SKU lookup suffices without pgvector. KV caching risks stale stock. No company playbooks require Skills. Reorders fit one form, so the Durable Object only handles confirmations and quotas. Import status covers progress without Tasks. Polling covers reminders without Events. Stripe awaits pricing validation. Directory publication awaits acceptance.

Use the numbered paper voucher as idempotencyKey. A manager checks the original and confirms authorizeOnly=true. Within 24 hours a different warehouse writer confirms identical details with authorizeOnly=false. Only supervisors or managers record receipts. Staff may dispatch. Use request_stock_correction for adjustments or losses. Paper review adds a second person and cannot detect collusion. No sales system is connected.

Service-owned Workflows update internal reminder flags only. The company and entity must match the wake-up event. Reads report persisted state. Missed signals can delay visibility until the next scheduled check. Supplier handoff is manual. No automated supplier transmission or external reminder delivery is claimed.

---

## 3. Configured Cloud Bindings & Local Setup

- **Cloudflare Account `#4` (`foodninja2069`):** `cf` 1.0 config in `cloudflare.config.ts` (verify caching is disabled on both Hyperdrives before release; no Enterprise DB, Stripe, or KV).
  - Staging (`learn-mcp-step-21-staging`): D1 `555d00e8-284a-44b4-b31c-efce4db8326c`, Hyperdrive `dc1cfc4541974b2eaf1d73dbc66135db`, Queues `learn-mcp-step-21-staging-csv-imports` / `-dlq`, Workflow `learn-mcp-step-21-staging-lifecycle`.
  - Production (`learn-mcp-step-21`): D1 `d09385bd-4afc-4174-b753-28c1b106ce92`, Hyperdrive `cb254bcd05704ea89fa95451d3f2dcb3`, Queues `learn-mcp-step-21-csv-imports` / `-dlq`, Workflow `learn-mcp-step-21-lifecycle`.
- **Neon Project `stockroom-part-4` (`small-hall-05859873`, Postgres 17, `neondb`):** Isolated branches `development` (`br-small-silence-av9zzgej`), `test` (`br-floral-pond-avbnqimo`, requires `test_guard.branch_marker`), `staging` (`br-divine-dream-av27m9wo`), and `production` (`br-delicate-dawn-avtrpoo5`). Migrations `0001`–`0008` are ready locally and **not yet applied** to hosted branches.

### Run Locally (Development / Offline Checks)
```bash
npm ci
node scripts/check-architecture.mjs
npm run evals:validate
npm run typecheck
npm run test:unit
npm run test:tenancy-unit
```

---

## 4. Permissions, Known Limits, Outages & Data Export

- **Roles:** Staff (assigned-warehouse reads/dispatches/correction requests/PO drafts; **no purchase prices**), Supervisor (assigned-warehouse prices, minimums, PO approvals `<= PKR 50,000`, corrections `<= 10 units` AND `<= PKR 10,000` with active price, CSV import without supplier prices, receipt confirmations), Manager (both warehouses in own company, temporary 24h–7d grants, POs `> PKR 50,000`, escalated corrections, supplier catalog, and full `export_inventory_snapshot`).
- **Known limits:** No automatic sales sync; manual supplier handoff (PO approval does not email/EDI suppliers); CSV inline cap is 256 KB / 500 rows per import (split large files if either limit is exceeded); Neon integration + live Queue/Workflow delivery await hosted deployment.
- During outages, number paper slips and check for committed movements before entering missing ones. CSV import is for opening balances only. The manager snapshot covers current balances and the latest 100 POs, excluding ledger history.
- For an interrupted import, check `get_import_status`. If dispatch is unconfirmed, the original authorized user can confirm `start_inventory_csv_import` again with the same warehouse, consumed preview and key (omit the key if originally omitted). Expiry still blocks unused previews. Each attempt sends only pending batches, at most 20. Stop and inspect the DLQ if acknowledged work stalls.
- For reminder launch errors, check `get_workflow_status`. Reconfirm the original unchanged keyed request to recover the deterministic instance. Never resubmit an unkeyed write on an uncertain outcome. Inspect its business record and reconcile manually. After a missed cutoff the Workflow waits for a signal or a daily check. At 450 rounds it fails explicitly. Check the record and inspect the status tool and arrange operator recovery if this happens.
- For a new client, confirm the warehouse list, working days, holidays and supplier prices. Follow [release setup](RELEASE.md), create the company, invite members, assign roles and warehouse grants, then preview and confirm opening balances. Compare the manager export against the signed count before opening access. Rehearse the [five acceptance scenarios](CLIENT.md) with separate staff and approver accounts.
- Local simulations cover recovery, display and role checks. Outstanding evidence includes real branch isolation, delivery timing, both host clients, a human interview and demo, observed acceptance results, the demo and defence links, the reading response and reflection.

---

## 5. Pricing, Costs & Verification Summary

**Proposed monthly fee** — PKR 12,000 per company for two warehouses, hosting oversight and basic support (Monday to Saturday, response within one working day). One-time setup and spreadsheet cleanup are unpriced. Review the data and agree those fees in advance. Discovery is simulated and the price has no client approval.

**Pilot estimate** — At an assumed PKR 280 per USD, the fee is about USD 42.86. A small pilot could cost USD 0 in incremental hosting if all accounts stay within their allowances. Measure staging usage first. For 350 rows at 25 rows per batch, 14 small messages normally use about 42 operations for write, read and delete. [Queues](https://developers.cloudflare.com/queues/platform/pricing/) includes 10,000 operations per day on Workers Free. Retries and dead letters add usage. [Free retention](https://developers.cloudflare.com/queues/platform/limits/) is 24 hours.

The local production build is about 5.9 MB of JavaScript, 1.43 MB gzipped across modules, excluding source maps. [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) apply to uncompressed size (64 MiB). Test startup, 10 ms CPU, 50 subrequests per invocation and the shared 100,000 daily request budget under realistic imports and sign-ins. Check [Hyperdrive](https://developers.cloudflare.com/hyperdrive/platform/pricing/) at 100,000 queries/day, [D1](https://developers.cloudflare.com/d1/platform/pricing/) at 5 million rows read and 100,000 written/day, [SQLite Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/) at 100,000 requests/day and 13,000 GB-s/day, and [Workflow usage](https://developers.cloudflare.com/workflows/reference/pricing/) at 3,000 steps/day. Include other Workers, staging, log volume and storage in the check.

**Optional paid example** — [Workers Paid](https://developers.cloudflare.com/workers/platform/pricing/) starts at USD 5/month. [Neon Free](https://neon.com/docs/introduction/plans) includes 100 CU-hours and 1 GB per project. With Neon Free, USD 5 costs PKR 1,400, leaving PKR 10,600. With Neon Launch at 100 CU-hours × USD 0.106 plus 1 GB-month × USD 0.35, the combined example is USD 15.95 or PKR 4,466, leaving PKR 7,534. Both figures precede support time, taxes, extra branches, transfer, backups and overages. Check actual usage, rates and FX before quoting.

- **Evaluation & Release:** 25-prompt matrix (`evals/prompts.json`, 18 distinct target tools checked against the 33-tool catalogue and all four screens, 75 live observations pending; real `claude.ai` / Claude Desktop / ChatGPT checks in `evals/manual-results.md` remain **Pending**). CI fixes Step 20's token expiry by minting fresh per-environment short-lived read-only tokens (`scripts/smoke-auth.ts`) immediately before staging smoke and again after manual production approval.

### 3-Minute Demo Script (For Live Recording After Deployment)
1. **0:00–0:45 (Manager Dashboard & Isolation):** Open `open_inventory_dashboard` -> show zero stock, overdue transfer alert (`6 PM` cutoff), and valuation -> switch to Staff showing price redaction and warehouse boundary refusal.
2. **0:45–1:45 (Transfer-Before-Buy & > PKR 50,000 PO Approval):** Open `open_reorder_form` for rice -> show transfer suggestion -> submit PKR 75,000 PO -> show Staff/Supervisor blocked -> Manager approves cleanly -> view `get_purchase_order` card & `get_workflow_status`.
3. **1:45–2:30 (Mismatch Receipt & Correction Limits):** Confirm partial + damaged receipt (`get_purchase_order` keeps shortage/damage visible) -> Supervisor approves `<= PKR 10,000` & `<= 10` units adjustment -> blocked when either limit exceeded.
4. **2:30–3:00 (CSV Onboarding & Export):** Preview sample CSV via `preview_inventory_csv` showing row error catch, then Manager `export_inventory_snapshot` showing formula-safe CSV return.

---

## 6. Learner Handover Sections (To Be Completed by Ahmed)

### Required Reading Response (*Sell the work, not the software*)
*Pending — to be written by Ahmed after reading [Sell the work, not the software](https://agentfactory.panaversity.org/from-skills-to-income/sell-the-work-not-the-software/) and the three pages following it.*

### Reflection
- *What I learned:* Pending.
- *What was hard and how I got past it:* Pending.
- *What I will learn next on my own:* Pending.
