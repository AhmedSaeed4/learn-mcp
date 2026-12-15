# Step 21 Security & Threat Model — Stockroom Inventory

This threat model documents protected assets, trust boundaries, concrete mitigations mapped to implemented tests, and remaining unverified or residual risks for **Stockroom Inventory** (`learn-mcp-step-21` / `learn-mcp-step-21-staging`).

## 1. Protected Assets

1. **Tenant & company boundary (`org_id`):** Two or more wholesale distributors sharing one Postgres database per hosted environment (`stockroom-part-4` `neondb`).
2. **Stock & financial ledger (`warehouse_stock`, `stock_movements`, `purchase_orders`, `transfers`, `stock_correction_requests`):** Trustworthy stock counts, immutable history, and approval records.
3. **Supplier pricing & company financials (`supplier_products.agreed_unit_price_pkr`, PO totals, stock valuation):** Confidential to authorized company **Supervisors** (assigned warehouses) and **Managers** (company-wide); hidden from **Staff**.
4. **Access & authority state (`member`, `inventory_user_roles`, `warehouse_access`, temporary 24h–7d grants):** Live membership, role, warehouse scope, and single-use HMAC confirmation tokens.
5. **Runtime credentials & connection boundaries:** `neondb_owner` (migrations/seed CLI only), restricted `stockroom_app` (`NOBYPASSRLS`, Hyperdrive runtime only), `BETTER_AUTH_SECRET`, `REQUEST_STATE_HMAC_SECRET`, OAuth access tokens, and user-uploaded CSV contents.

## 2. Trust Boundaries & Untrusted Inputs

| Boundary | Untrusted Input | Authoritative Source |
| --- | --- | --- |
| **MCP Client -> Worker (`/mcp`)** | Tool arguments (`orgId`, `role`, prices, `qtyBefore`, row arrays), widget UI events, `DPoP` vs `Bearer` headers | Verified OAuth JWT (`sub`, `org_id`, `sid`, `aud`, `scope`), D1 `member` table, Neon `inventory_user_roles` & `warehouse_access` |
| **Widget (`ui://`) <-> Host Chat** | Widget state, user form edits, reloaded drafts | Server-side Zod validation, server pricing lookup, explicit sealed HMAC confirmation (`requestState` / native elicitation) |
| **CSV Upload -> Queue (`*-csv-imports`)** | Raw CSV headers, formula-shaped strings (`=`, `+`, `@`, `\t`), huge files, duplicate SKUs, supervisor-supplied prices | `parseInventoryCsv`, server `inventory_csv_previews` SHA-256 & expiry, Queue consumer live recheck of D1/Neon access |
| **Database Layer (Hyperdrive -> Neon)** | Missing `WHERE org_id` clause, SQL concatenation, stale balance/price during confirmation | Parameterized SQL + transaction `set_config('app.tenant_id', org_id, true)` + forced RLS + `SELECT ... FOR UPDATE` |
| **Workflow Runtime (`StockroomLifecycleWorkflow`)** | Timeouts, early signals, duplicate deliveries | Authoritative Neon status (`purchase_orders`, `transfers`, `stock_correction_requests`) reconciled on every read/signal; zero secrets or tokens in Workflow state |

## 3. Threat -> Mitigation -> Implemented Test Evidence

### 3.1 Token Audience, Scope Tiers & Cross-Client Protocol
- **Threat:** Token minted for staging or another resource server is replayed against production; read-only token invokes write/admin tools; `DPoP` header spoofing bypasses scope checks.
- **Mitigation:** OAuth Protected Resource Metadata binds `resource` to the exact `${origin}/mcp`; `buildSdkAuthContext` rejects `DPoP` without sender verification and enforces exact `stockroom:read` / `stockroom:write` / `stockroom:admin` scopes per tool in `src/security/tool-catalogue.ts`.
- **Tests:**
  - `test/security/tokens-scopes.test.ts` — `"rejects a token minted for another audience (401), and expired/tampered tokens"`, `"read-only token: reads pass, writes get a 403 insufficient_scope challenge"`, `"write-only token cannot read (scopes are exact, not hierarchical)"`, `"DPoP-scheme authorization cannot bypass scope checks (H1 regression)"`
  - `test/release-cli.offline.ts` — `"mints a fresh short-lived read-only smoke token via OAuth PKCE and refuses wrong audiences"`, `"survives delayed production approval past staging expiry by minting a fresh production token"`
  - `test/inventory/inventory-tools-offline.test.ts` — `"enforces read/write/admin OAuth scopes at the MCP seam before hitting Neon"`, `"enforces OAuth scopes, schema guards, and readOnlyHint metadata for Prompt 6 queue and workflow tools"`

### 3.2 Company Isolation (Multi-Tenancy & Forced RLS)
- **Threat:** Omitted `org_id` filter, client-supplied `orgId` override, cross-company transfer/PO/import lookup, or elevated DB connector role reading across companies.
- **Mitigation:** Every MCP tool rejects injected `orgId`/`role` keys via Zod `z.strictObject(...)`; `withTenantDb` binds `app.tenant_id` in the transaction; `stockroom_app` uses `NOBYPASSRLS` with forced RLS policies (`0003`, `0005`, `0007`, `0008`) and `BEFORE TRUNCATE` triggers.
- **Tests:**
  - `test/tenancy/authenticated-offline.test.ts` — `"discovers all 33 Stockroom Inventory tools, zero prompts, and no tool inputs accepting caller authority"`, `"isolates authenticated companies on who_am_i and list_my_companies, and ignores client-supplied IDs"`
  - `test/tenancy/unit.test.ts` — `"allows only shared tier -> HYPERDRIVE and rejects unapproved bindings"`, `"routes withTenantDb to shared HYPERDRIVE and binds app.tenant_id per transaction"`
  - `test/tenancy/cross-tenant.test.ts` *(prepared for isolated Neon branch)* — `"enforces strict shared-table RLS, omitted WHERE isolation, warehouse grants, demotion, and removal"`

### 3.3 Warehouse Scope, Role Hierarchy & Revoked Temporary Grants
- **Threat:** Staff accessing an unassigned warehouse, a temporary grant surviving past 7 days or revocation, a destination supervisor peeking at source warehouse stock, or a removed member rejoining and inheriting stale roles/grants.
- **Mitigation:** Single shared permission check (`src/access/rules.ts` + `src/access/guard.ts`) evaluates live `membershipId`, `inventory_user_roles`, and `warehouse_access` (`expires_at <= created_at + 7 days`, `revoked_at IS NULL`) with fixed-clock testability. `warehouse_access` and confirmations bind to `membershipId`, so removing and re-inviting creates a new `membershipId` and leaves old grants/confirmations dead. Transfer suggestions redact unauthorized source stock.
- **Tests:**
  - `test/access/rules.test.ts` — `"keeps role resolution fail-closed and prevents elevation via stored Neon role"`, `"allows valid company/warehouse access and enforces read-only vs write grants"`, `"denies different company (even for managers), unassigned warehouses, inactive sites, and removed roles"`, `"enforces fixed-clock temporary expiry boundaries (24h default, exact 7d allowed, >7d rejected) and revocation"`, `"never revives roles or unexpired warehouse grants when a removed member rejoins with the same userId (new membershipId)"`
  - `test/tenancy/authenticated-offline.test.ts` — `"blocks manager and membership guards immediately in D1 when a user is demoted or removed"`, `"rotates D1 membershipId on removal + re-invite so old unexpired warehouse grants never revive and other companies stay intact"`
  - `test/inventory/domain.unit.test.ts` — `"redacts unauthorized source warehouse details in transfer-before-buy suggestions"`

### 3.4 Self-Approval, Price Protection & Confirmation Binding/Replay
- **Threat:** Staff viewing purchase prices via nested fields, totals, dashboard valuations, or errors; user approving their own PO or correction; replaying or tampering with confirmation tokens across users/companies/stock changes; supervisor approving unpriced corrections via stale price fallback or out-of-limit amounts (`> 10` units or `> PKR 10,000`).
- **Mitigation:** Server redacts all price/valuation fields for `staff` before returning structured content, text fallbacks, or errors; widgets never ship prices in static assets (`_meta.ui.csp = {}`, pure React text rendering). `purchase_orders` and `stock_correction_requests` enforce `decided_by <> created_by/requested_by` in both app rules and Postgres `CHECK` constraints. `UserState` Durable Object consumes HMAC confirmation nonces (`jti`) atomically; corrections re-verify locked stock balance and current active supplier price at confirmation commit time without historical fallback when priced rows are deactivated.
- **Tests:**
  - `test/access/rules.test.ts` — `"enforces visibility and approval thresholds (no self-approval, PO 50k limit, correction 10 units AND PKR 10k)"`
  - `test/inventory/domain.unit.test.ts` — `"protects supplier purchase prices from staff while allowing supervisors/managers"`, `"checks exact PKR 50,000 PO limit and 10-unit / PKR 10,000 correction limits"`, `"evaluates current price, keeps 0 distinct from null, and preserves sticky manager escalation"`, `"rejects requestStockCorrectionInDb with zero writes when stock or price changes after confirmation, while preserving idempotent replay"`, `"decideStockCorrectionInDb refuses historical price fallback when active price is deactivated and aborts on mid-confirmation price change"`
  - `test/security/confirmations-offline.test.ts` — `"rejects an old remove_member confirmation across separate requests when target is removed and rejoins, then allows a fresh one"`, `"rejects an old confirmation on a separate request if the caller left and rejoined with a new membershipId"`, `"refuses tampered tokens, changed args, and cross-user / cross-company replay"`, `"a validated confirmation cannot be executed a second time (gate level)"`
  - `test/durable-objects/user-state.test.ts` — `"consumes confirmation nonces atomically and prunes expired nonces on alarm"`
  - `test/widgets/widgets.test.tsx` — `"StockTableView displays low/zero/at-minimum wording, pagination, staff redaction, and stale-response protection"`, `"ReorderFormView handles direct PO creation (elicitation), decline, lost-response timeouts without duplicate prompts, double clicks, and Start New Order"`

### 3.5 CSV Input, Queue Consumers, Workflows & Spreadsheet Exports
- **Threat:** Formula injection (`=CMD`, `+SUM`, `@`, `\t`) in supplier/product strings exported to Excel/Sheets; HTML/XSS in widget text; staff importing CSV opening stock or bypassing stock corrections by re-importing zeroed items; revoked membership executing queued batches; raw CSV data leaking into telemetry logs or queue messages; stale workflow reminders firing after PO/transfer completion.
- **Mitigation:** `exportInventorySnapshotFromDb` strips control characters and prefixes formula triggers (`'`). React renders all strings as text (checked by widget XSS scan, zero `dangerouslySetInnerHTML`/`innerHTML`/`document.write`). CSV queue messages carry only opaque IDs (`importId`, `batchIndex`, `orgId`, `userId`, `membershipId`, `requestId`, trace context) — never CSV rows or prices. Queue consumer rechecks live D1 membership, `membershipId` match, role (`supervisor`/`manager`), and warehouse write access before each batch `SAVEPOINT` transaction, refusing existing/previously-zeroed balances. Workflows store no access tokens or secrets and ignore stale timer wakeups once DB state is terminal.
- **Tests:**
  - `test/security/unit.test.ts` — `"renders all data as React text (no raw HTML injection sinks)"`, `"neutralizes spreadsheet formula-injection prefixes in CSV exports while preserving negative numbers"`, `"emits strictly scrubbed async Queue and Workflow telemetry without PII or raw failure payloads"`
  - `test/inventory/csv-parser.unit.test.ts` — `"blocks supervisor-submitted supplier catalog/price columns and duplicate SKUs"`
  - `test/inventory/csv-queues-offline.test.ts` — `"blocks existing or zero-balance used stock, allows first opening balance in a second warehouse, and prevents duplicate job/replay double counting"`
  - `test/telemetry/queues.test.ts` — `"acks malformed payloads on the main queue and logs redacted failure telemetry"`, `"acks unknown-org messages without retrying and preserves D1 isolation"`, `"acks invalid DLQ messages safely while emitting redacted invalid-DLQ telemetry"`
  - `test/widgets/widgets.test.tsx` — "keeps supplier and PO note instructions inert and out of model context". The guarded integration case in `test/inventory/inventory-neon.test.ts` also checks that supplier and PO text cannot replace confirmation. Real client behavior is pending.
  - `test/inventory/csv-queues-offline.test.ts` — "recovers only the pending batch after broker acceptance and a lost reply without a key"
  - `test/inventory/workflows-offline.test.ts` — "runs eight partial receipts through the entrypoint, flags the deadline and closes on receipt", "recovers an interrupted launch and recognizes a lost create reply by instance ID"
  - `test/inventory/workflows-offline.test.ts` — `"handles PO approval arriving before wait, flags overdue deliveries, and ignores stale reminders after completion"`

### 3.6 Environment & Migration Isolation Guards
- **Threat:** Running test migrations or demo seeds against `development`, `staging`, or `production` branches, or accidentally referencing Step 20 resource IDs.
- **Mitigation:** Trusted branch-to-endpoint allowlist in `scripts/neon-targets.ts`, mandatory `test_guard.branch_marker` check **before** migrations on `--test`, explicit `--confirm-endpoint` for staging/production, Step 20 binding/placeholder blockers in `scripts/deploy.ts`, and strict `releaseWorkerNames`.
- **Tests:**
  - `test/db-guards.unit.test.ts` — target verification and marker check before writes. See `test/release-cli.offline.ts` for Step 20 and placeholder refusal
  - `test/worker-config.test.ts` — independent verification of staging/production D1/Hyperdrive/Queue/Workflow bindings
  - `test/inventory/inventory-neon.test.ts` & `test/tenancy/cross-tenant.test.ts` *(prepared for hosted `test` branch)*

## 4. Residual Risks & Pending Live Evidence

1. **Hosted Postgres execution pending:** `0001`–`0008` migrations and `npm test` (`inventory-neon.test.ts`, `cross-tenant.test.ts`) have not yet been executed against Neon `stockroom-part-4` (`test` branch). All offline unit and Workers-runtime tests cover mocked/local D1/DO boundaries only and do not substitute for real Postgres RLS verification.
2. **Hosted Workflows & Queues delivery pending:** Local logic for `applyCsvImportBatchInDb`, `worker.queue`, and `reconcileWorkflowAgainstDb` is tested offline; actual Cloudflare Queue delivery latency and multi-day `StockroomLifecycleWorkflow` step scheduling require staging deployment.
3. **Host client variance:** Local checks use jsdom and synthetic Chromium rendering; real visual, elicitation, and auth-redirect flows across `claude.ai`, Claude Desktop, and ChatGPT remain pending.
4. **Authentication factors:** Pilot uses Better Auth email/password without SSO or MFA (`@better-auth/sso` deferred per Decision #10). Compromised staff passwords grant warehouse read/write until password reset and D1 session revocation.

## Invitation and movement safeguards

Verification precedes invitation queries, rendering and acceptance. Only company selection is exposed from the organization HTTP plugin. The offline adapter consumes a link in test memory. Hosted delivery requires explicit configuration in RELEASE.md.

- test/tenancy/authenticated-offline.test.ts — "hides invites until email verification and consumes a matching invitation once"
- test/inventory/inventory-neon.test.ts — "serializes competing orders, opposing transfers and stale partial receipts" (connector execution pending)

A manager checks physical evidence. A different writer consumes the matching voucher under row lock. The manager generation is checked again at consumption. D1 and Neon cannot commit access changes atomically together.
