https://learn-mcp-step-21.foodninja2069.workers.dev/mcp

# Step 21 | Stockroom Inventory

**Live in production** · [Verified release 78fb5b9](https://github.com/AhmedSaeed4/learn-mcp/actions/runs/50394041549) · [Pilot proposal](CLIENT.md) · [Security](SECURITY.md) · [Release guide](RELEASE.md) · [Architecture](ARCHITECTURE.md)

A Manager signed in and opened Stockroom in both Claude and ChatGPT on production. The production test warehouse had no stock lines. The screenshots and three-minute demo use a separate staging environment with sample inventory.

Stockroom helps a distributor decide whether to move stock, wait for a delivery or buy more. It runs inside Claude and ChatGPT. A warehouse can have zero bags available even when ten are on the road. The dashboard keeps those quantities separate.

## Staging evidence

On [staging build 1cc7efc](https://github.com/AhmedSaeed4/learn-mcp/actions/runs/49795676298), the manager reviewed synthetic inventory across Lahore North, Lahore South and a separate test warehouse on 16 December 2026. Both clients showed **PKR 743,612** in stock and **32 of 39 stock lines healthy (82%)**. Seven lines were at or below minimum, including one at zero. Each stock line represents one product at one warehouse.

| Screen | Claude | ChatGPT |
| --- | --- | --- |
| Inventory overview | ![Claude dashboard showing valuation and stock health](claude.png) | ![ChatGPT inventory review request and dashboard](chatgpt.png) |
| Warehouse stock | ![Claude stock table filtered to seven lines](claude-2.png) | ![ChatGPT low stock and minimums](chatgpt-2.png) |
| Purchase order | ![Claude partial flour receipt with ten bags outstanding](claude-3.png) | ![ChatGPT order awaiting manager approval](chatgpt-3.png) |

The two order cards show different stages. **PO-B0741C43** is waiting for approval at PKR 52,300. **PO-62A10C61** records 18 usable and two damaged bags of flour, with ten still due. This leaves PKR 24,500 outstanding. The reorder form also opened in both clients and suggested checking transfers before purchasing.

## 1. Product Choice & Architecture

**Stockroom Inventory** serves small wholesale distributors (modeled on a **simulated Lahore grocery distributor** with ~350 products, 24 suppliers, 2 warehouses, and 8 users — unvalidated until tested by a real business or classmate). Every request separates three independent checks:

1. **Company access:** OAuth 2.1 JWT (`org_id`, `sid`, exact audience) -> live D1 `member` check -> Neon forced Row-Level Security (`app.tenant_id`).
2. **Warehouse access:** Permanent or temporary grants (`warehouse_access`: 24h default, max 7 days, explicit write flag) bound to the caller's live `membershipId`.
3. **Approval & price privacy:** Server-side guard (`src/access/rules.ts` / `guard.ts`) rechecks authority **after** sealed HMAC confirmation (`UserState` DO single-use nonces). Purchase prices stay hidden from Staff in tools, widgets, text replies, logs, and errors.

**Sign-in on Cloudflare Workers Free.** Password hashing and verification could exceed the CPU budget of an HTTP request. Stockroom keeps Better Auth, OAuth 2.1 and the existing D1 account records. [Better Auth’s password hooks](src/auth/password-rpc.ts) send the computation to one of two private [PasswordKdf Durable Objects](src/durable-objects/password-kdf.ts). Each handles one operation at a time and stores no credentials. If both are busy or the 1.5-second deadline expires, sign-in returns a temporary error. A timed-out operation keeps its slot until it finishes.

```mermaid
flowchart LR
  Clients["Claude web / Desktop / ChatGPT<br/>(MCP + 4 ui:// Widgets)"]
  Worker["Cloudflare Worker<br/>learn-mcp-step-21(-staging)<br/>/mcp + OAuth 2.1 + Audit"]
  D1["Cloudflare D1<br/>Better Auth + Orgs"]
  KDF["PasswordKdf<br/>Two private Durable Objects"]
  State["UserState<br/>Confirmations and quotas"]
  HD["Hyperdrive (1 per env)<br/>Caching OFF"]
  Neon["Neon stockroom-part-4<br/>Shared Tables + Forced RLS (0001-0008)"]
  Queue["Cloudflare Queues<br/>csv-imports + DLQ"]
  WF["Cloudflare Workflows<br/>Approvals & Working-Day Reminders"]

  Clients -->|"Bearer JWT + HMAC confirmation"| Worker
  Worker -->|"Verify org & role"| D1
  Worker -->|"Hash or verify a password"| KDF
  Worker -->|"Check confirmation and quota"| State
  Worker -->|"withTenantDb + warehouse_access"| HD --> Neon
  Worker -->|"25-row batches (no raw CSV)"| Queue -->|"Recheck access + SAVEPOINT"| Neon
  Worker -->|"Wait/signal PO & Transfers"| WF -->|"Reconcile deadline/status"| Neon
```

---

## 2. Core + Two Selected Extras

Two features address the time it takes to import stock and the delay between dispatch and receipt.

1. **Background work — Cloudflare Queues (`csv-imports` + DLQ):** Onboarding ~350 products/opening counts via `preview_inventory_csv` -> explicit confirmation -> `start_inventory_csv_import` -> `get_import_status`. Prevents timeouts, rejects duplicate/existing/previously-zeroed balances, keeps supplier prices Manager-only, and re-verifies live membership per 25-row batch.
2. **Multi-step durable waiting — Cloudflare Workflows (`StockroomLifecycleWorkflow` + `get_workflow_status`):** Tracks POs (`> PKR 50,000` Manager limit, due dates), stock corrections (`<= 10 units AND <= PKR 10,000` Supervisor limit using live active price, missing active prices escalate to a manager), and inter-warehouse transfers (**6:00 PM `Asia/Karachi` next working day**, Mon–Sat excluding configured holidays unless a later date is agreed). Distinguishes missing, partial, and disputed receipts without auto-approving or mutating stock on timeout.

Live tools cover stock queries without static Resources or reusable Prompts. SSO awaits a corporate identity provider. Shared RLS covers the pilot without dedicated databases. Exact SKU lookup suffices without pgvector. KV caching risks stale stock. No company playbooks require Skills. Reorders fit one form. The tenant-scoped `UserState` Durable Object handles confirmations and quotas separately from password checks. Import status covers progress without Tasks. Polling covers reminders without Events. The service is invoiced outside the app. Directory publication awaits acceptance.

Use the numbered paper voucher as idempotencyKey. A manager checks the original and confirms authorizeOnly=true. Within 24 hours a different warehouse writer confirms identical details with authorizeOnly=false. Only supervisors or managers record receipts. Staff may dispatch. Use request_stock_correction for adjustments or losses. Paper review adds a second person and cannot detect collusion. No sales system is connected.

Service-owned Workflows update internal reminder flags only. The company and entity must match the wake-up event. Reads report persisted state. Missed signals can delay visibility until the next scheduled check. Supplier handoff is manual. No automated supplier transmission or external reminder delivery is claimed.

---

## 3. Setup and verification

Use the Step 21 directory and the repository's Node and npm versions. Run these checks before connecting a database.

```bash
npm ci
npm run check:architecture
npm run evals:validate
npm run typecheck
npm run test:unit
npm run test:tenancy-unit
```

For local development, use the example configuration and the development database only. Run `npm run dev` and connect an MCP client to `http://localhost:8787/mcp`. For integration tests, follow [the release guide](RELEASE.md) to configure the separate Neon test branch and marker before running `npm test`. The test branch holds synthetic fixtures. Staging and production have separate D1 databases, Hyperdrives, queues and workflows.

**Connect to production.** In Claude or ChatGPT, add the MCP URL on the first line as a remote connector. Choose OAuth, sign in with a verified Stockroom account and select your assigned company. Ask “What needs my attention across my warehouses today? Show the dashboard and low-stock table without changing anything.” A manager can see stock valuation. If the client cannot display a widget, ask for the same records in text.

**Run the sample demo.** Create a separate connector for `https://learn-mcp-step-21-staging.foodninja2069.workers.dev/mcp` and sign in with a staging manager account. Use this connector for the [three-minute demo](#7-three-minute-demo-script).

## 4. Permissions, Known Limits, Outages & Data Export

- **Roles:** Staff (assigned-warehouse reads/dispatches/correction requests/PO drafts; **no purchase prices**), Supervisor (assigned-warehouse prices, minimums, PO approvals `<= PKR 50,000`, corrections `<= 10 units` AND `<= PKR 10,000` with active price, CSV import without supplier prices, receipt confirmations), Manager (both warehouses in own company, temporary 24h–7d grants, POs `> PKR 50,000`, escalated corrections, supplier catalog, and full `export_inventory_snapshot`).
- **Known limits:** No automatic sales sync; manual supplier handoff (PO approval does not email/EDI suppliers); CSV inline cap is 256 KB / 500 rows per import (split large files if either limit is exceeded); live queue latency and multi-day reminder scheduling still need measurement.
- During outages, number paper slips and check for committed movements before entering missing ones. CSV import is for opening balances only. The manager snapshot covers current balances and the latest 100 POs, excluding ledger history.
- For an interrupted import, check `get_import_status`. If dispatch is unconfirmed, the original authorized user can confirm `start_inventory_csv_import` again with the same warehouse, consumed preview and key (omit the key if originally omitted). Expiry still blocks unused previews. Each attempt sends only pending batches, at most 20. Stop and inspect the DLQ if acknowledged work stalls.
- For reminder launch errors, check `get_workflow_status`. Reconfirm the original unchanged keyed request to recover the deterministic instance. Never resubmit an unkeyed write on an uncertain outcome. Inspect its business record and reconcile manually. After a missed cutoff the Workflow waits for a signal or a daily check. At 450 rounds it fails explicitly. Check the record and inspect the status tool and arrange operator recovery if this happens.
- For a new client, confirm the warehouse list, working days, holidays and supplier prices. Follow [release setup](RELEASE.md), create the company, invite members, assign roles and warehouse grants, then preview and confirm opening balances. Compare the manager export against the signed count before opening access. Rehearse the [five acceptance scenarios](CLIENT.md) with separate staff and approver accounts.

## 5. Pricing and running costs

The pilot includes up to **3 named users** at one warehouse. Full implementation includes up to **10 named users** in total across both warehouses. These are commercial terms managed during onboarding. The app does not automatically enforce these limits.

The [international proposal](CLIENT.md#2-international-service-pricing-usd) starts with a free demonstration. The first three companies qualify for founding-client pricing. Both offers cover the same 30-day pilot with up to 50 products. We credit the full pilot fee toward implementation and start monthly billing after rollout. All fees are in USD. Inventory values and approval thresholds remain in PKR.

| Offer | Pilot | Implementation including pilot | Due at rollout | Monthly per company | Implementation + 12 months |
| --- | ---: | ---: | ---: | ---: | ---: |
| Founding client | $500 | $2,000 | $1,500 | $199 | **$4,388** |
| Standard | $750 | $3,000 | $2,250 | $299 | **$6,588** |

**Pricing assumptions.** Budget 10 hours for the pilot and 40 hours for implementation including the pilot. At that workload, the effective rate is $50 per hour for founding clients and $75 at standard pricing. Confirm the spreadsheet quality before quoting. For comparison, [inFlow](https://www.inflowinventory.com/software-pricing-inflow-2026) lists guided onboarding at $499, onboarding with training at $999 and implementation from $2,999. [Cin7 Core](https://www.cin7.com/pricing/) starts at $349 per month. These products differ in scope. The proposed fees need testing with international distributors.

**Monthly cost example.** The [Cloudflare Workers paid plan](https://developers.cloudflare.com/workers/platform/pricing/) starts at $5. At [Neon Launch rates](https://neon.com/pricing), 100 compute-unit hours at $0.106 plus 1 GB-month at $0.35 cost $10.95. That gives a hosting estimate of **$15.95**. Budgeting two hours of support at $75 per hour leaves **$33.05** of the $199 founding fee or **$133.05** of the $299 standard fee for maintenance, email, backups, extra usage, taxes and margin. These are planning assumptions. Track actual usage and support time during the pilot.

A 350-row import needs 14 batches of 25 rows. Budget for queue writes, reads, deletes and retries. Waiting for an approval inside a chat request would fail when the conversation ends. Workflows store that waiting state and chargeable work depends on steps, retries and storage. Measure actual usage against [Cloudflare Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/) and [Workflows pricing](https://developers.cloudflare.com/workflows/reference/pricing/). Check Neon compute and storage alongside the time spent on support.

## 6. Evaluation results

| Check | Evidence |
| --- | --- |
| Release `78fb5b9` | **346 tests passed** in the [release run](https://github.com/AhmedSaeed4/learn-mcp/actions/runs/50394041549). The 323 offline tests comprised 244 Node and browser tests and 79 Workers tests. Another 23 ran against an isolated Neon branch. |
| Deployment and authentication | Staging and production passed. The private Staff check exited successfully before production migrations. GitHub verified the deployed version and both Durable Object namespaces before and after a fresh read-only OAuth check of `/mcp`. The public health endpoint returned 200 and an unauthenticated MCP request returned 401. |
| Staging walkthrough | Both clients displayed the dashboard, stock table, reorder form and a purchase order. Claude displayed two separate orders. ChatGPT explained both pending corrections and both receipt discrepancies. |
| Production walkthrough | In Claude and ChatGPT, a Manager opened the dashboard, warehouse stock table and reorder form for `WH-PROD-SMOKE`. Both dashboards showed one warehouse, zero stock lines and PKR 0. The forms reported no active suppliers. Purchase order cards were verified on staging. |
| Supplier warning | The production walkthrough covered the empty catalog. Retesting the agreement warning with active suppliers and no selection remains pending. |
| Prompt coverage | All 25 case definitions passed schema validation. They cover 18 of 33 tools and all four screens. The combined walkthroughs did not test each prompt individually. The [per-client evaluation matrix](evals/manual-results.md) remains pending. |

CI obtains a fresh, short-lived read-only token for each environment's checks. Production has a separate approval gate.

## 7. Three-minute demo script

Use **staging** with the synthetic Lahore inventory shown in the [screenshots](#staging-evidence). Keep the walkthrough read-only.

| Time | What to show |
| --- | --- |
| 0:00–0:40 | Ask which products need attention. Explain the stock health ring and open the low-stock table. Compare sunflower oil at zero with ghee exactly at its minimum. |
| 0:40–1:20 | Open Lahore North's reorder form. Explain why it recommends transferring two bags of sugar and three packs of chickpeas. The overdue sugar delivery is excluded. |
| 1:20–2:05 | Compare the pending PKR 52,300 order with the partially received flour order. Explain why the creator cannot self-approve and why damaged bags do not increase available stock. |
| 2:05–3:00 | Review transfer TR-10C4AA50. Show eight usable and two missing. Explain how a supervisor investigates the discrepancy and how a manager exports balances. |

## 8. First service to sell

I would first offer small grocery distributors a **30-day inventory management pilot at $500 per successfully onboarded warehouse**. The pilot would cover up to 50 products and three users. The expected result would be a working inventory system with verified opening stock, configured user permissions, trained staff and a dashboard showing stock levels and shortages.

At the end of the pilot, the client would review the results and decide whether to continue with full implementation. If they proceed, the entire $500 pilot fee would be credited toward the implementation cost. I would validate this pricing with potential clients before entering any agreement.

## Reflection

- I learned that stock on the road and stock available to sell need separate counts. Our ten-bag sugar transfer made that clear when only eight arrived.
- The hardest part was seeing transfer details on the dashboard while Claude could only report totals. We added the same permitted details to the text response and checked both clients again.
- Next I want to measure how long a full warehouse import takes and test how the team recovers from an interrupted batch.
