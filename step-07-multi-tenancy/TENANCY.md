# Multi-Tenancy Architecture Decision Record (`TENANCY.md`)

**Client:** Stockroom  
**Server:** `learn-mcp-step-07`  
**Status:** Decided and verified (`npm run typecheck` and `npm test` passing against the Neon `test` branch)

---

## 1. Context

Stockroom serves two distinct customer segments from a single Cloudflare Workers deployment:

1. **Standard small distributors (`shared` tier):** Many low-to-medium volume companies that need strong tenant isolation at low marginal infrastructure cost.
2. **Enterprise retailers (`enterprise` tier):** Large customers with contractual, regulatory, or noisy-neighbour requirements that insist on a dedicated Postgres database for their business data.

Regardless of tier, no tenant may ever read, infer, mutate, or leak another tenant's business data, settings, cache entries, or logs, and no MCP tool may accept an `orgId` or `userId` parameter from the model.

---

## 2. Isolation Model Comparison

| Dimension | Shared Schema + Forced RLS (Pool) | Schema per Tenant (Bridge) | Database / Neon Project per Tenant (Silo) |
| --- | --- | --- | --- |
| **Isolation** | Logical isolation inside shared tables (`org_id` column + PostgreSQL `ENABLE` and `FORCE ROW LEVEL SECURITY` using transaction-local `set_config('app.tenant_id', $1, true)` and a `NOBYPASSRLS` connector role). Relies on transaction discipline and RLS policies on every table. | Namespace isolation per tenant (`tenant_a.orders`, `tenant_b.orders`) within one database. Shared Postgres roles/catalog; relies on `search_path` or explicit schema qualification—any unqualified query or pooled `search_path` leak crosses tenants. | Physical/logical database boundary (`stockroom_enterprise` database, or a separate Neon project) with its own connection pool and Hyperdrive config. Cross-tenant SQL joins across databases are impossible from a single connection. |
| **Cost** | Lowest marginal cost per tenant. One Neon database and one Hyperdrive connection pool serve hundreds or thousands of companies. | Low compute cost, but PostgreSQL catalog bloat (`pg_class`, `pg_attribute`, plan caches) grows linearly with tenant count x table count. | Higher fixed/marginal cost: one Hyperdrive config and separate connection pool per dedicated database (and separate Neon compute/storage if using a project per tenant). |
| **Migrations** | Run once per database. Zero per-tenant fan-out; schema stays uniform across all shared tenants. | Must iterate over every tenant schema (`N` runs per migration), creating partial-failure and schema-drift risks as `N` grows. | Must run numbered migrations across every tenant database (`neondb` + each dedicated database) via one automated migration script (`npm run db:migrate:all`) to prevent drift. |
| **Noisy Neighbours** | Shared CPU, I/O, buffer cache, and connection pool. One tenant's heavy query or bulk import can degrade latency for others unless bounded by per-tenant limits and pagination. | Same underlying Postgres instance, buffer cache, and connection pool; noisy neighbours still affect peers. | Dedicated database (and dedicated Hyperdrive pool; or separate Neon compute if promoted to a Neon project) isolates connection pools, buffer usage, and workload contention. |
| **Backups & Restore** | Database-wide snapshots and PITR. Restoring one company's deleted data requires branching/restoring to a temporary branch and extracting rows by `org_id`. | Still a single database for PITR; extracting one schema requires `pg_restore`/table-level copy from a branched restore. | Clean per-database backup/restore boundary (especially strong when combined with a dedicated Neon project or database-level restore). |
| **Compliance** | Meets standard SaaS isolation requirements, but does not satisfy enterprise contracts requiring physical/database-level separation or single-tenant data residency. | Rarely satisfies strict "dedicated database" compliance clauses because all tenants share one Postgres database catalog and WAL stream. | Satisfies enterprise compliance, audit, and data-separation clauses ("own database" / single-tenant DB boundary). |

---

## 3. Architecture Decision

### 3.1 Hybrid Tiered Model Behind One Tenant Router

We adopt a **hybrid model** (`shared` + `enterprise`) hidden behind a single tenant router so tool, resource, and prompt handlers never know which tier a company uses:

- **Default (`shared` tier — `neondb` via `HYPERDRIVE`):**  
  All standard companies live in `neondb` with `org_id` on every business row, `FORCE ROW LEVEL SECURITY`, `NOBYPASSRLS` (`stockroom_app`), Hyperdrive query caching **disabled**, and `set_config('app.tenant_id', orgId, true)` set transaction-locally on every request.
- **Enterprise (`enterprise` tier — `stockroom_enterprise` via `HYPERDRIVE_ENTERPRISE`):**  
  Enterprise companies route through a dedicated Hyperdrive config (`HYPERDRIVE_ENTERPRISE`, query caching disabled) to the dedicated `stockroom_enterprise` Neon database. The exact same numbered SQL migrations (including `FORCE ROW LEVEL SECURITY` and `stockroom_app` least-privilege grants as defense-in-depth) are applied to both `neondb` and `stockroom_enterprise` via one script.

### 3.2 Request-Scoped Tenant Context & Membership Verification

- Every `/mcp` request resolves a single immutable `TenantContext` (`{ orgId, userId, name, email, orgName, role, tier }`) once from:
  1. The verified OAuth access token claims (`sub` -> `userId`, `org_id` -> `orgId`, `sid` -> active session check).
  2. Live D1 lookup on `member`, `user`, `organization`, and `tenants` (`org_id`, `tier`, `db_binding`) on every request—closing the JWT window immediately when a user is removed or demoted.
- **No company switching via tools:** Tokens speak for one company for their entire lifetime. `list_my_companies` lists the user's companies and instructs them to reconnect through OAuth to choose another company.
- **No tenant IDs in tool inputs:** No tool, resource, or prompt accepts `orgId`, `organizationId`, or `userId` as an input parameter.

### 3.3 Tenant-Scoped Naming & Caching

- All Workers KV keys (`TENANT_KV`), future Durable Object names, and structured log fields are constructed via shared helpers in `src/tenant/`:
  - `tenantKey(ctx, ...parts)` -> `org:<orgId>:<part1>:<part2>...`
  - `tenantObjectName(ctx, scope?)` -> `org:<orgId>:user:<userId>` (or `org:<orgId>:<scope>`)
  - `TenantEnvelope` (`{ orgId, userId, requestId }`) for downstream Queues, Workflows, Tasks, and Events.
- Company settings (`currency`, `fiscalYearStartMonth`, `salesAlertThreshold`) live in Neon (`company_settings` table with `FORCE RLS`) and are cached in `TENANT_KV` under `tenantKey(ctx, "settings")`, with cache invalidation on `update_company_settings`.

### 3.4 Invitations, Email Limit, and SSO Scope

- **No outbound email:** This server sends **no email**. `invite_member` (admin-only) creates a Better Auth organization invitation record in D1 through Better Auth's adapter and returns the invitation details / acceptance path.
- **Signed-in invitation acceptance with verified-email matching:** Invitations are accepted on a signed-in server page (e.g. `/invitations`) that verifies:
  1. The caller has an active authenticated session,
  2. The invitation is `pending` and unexpired, and
  3. The signed-in user's **verified** email matches the invitation's email (case-insensitively). Unverified accounts or mismatched emails cannot accept an invitation.
- **Per-company SSO skipped:** Optional per-company OIDC/SAML SSO (`@better-auth/sso`) is intentionally **skipped** in this step; all tenants authenticate through Better Auth email + password and OAuth 2.1 (CIMD + DCR) with organization selection on `/consent`.

---

## 4. Cross-Tenant Isolation Test Results

Executed `npm run typecheck` (`wrangler types && tsc`) and `npm test` (`vitest run`) inside `step-07-multi-tenancy/` inside the Cloudflare Workers runtime (`@cloudflare/vitest-plugin`) against the isolated Neon `test` branch (`neondb` and `stockroom_enterprise`, both verified via `test_guard.branch_marker`), real D1 (`AUTH_DB`), and real Workers KV (`TENANT_KV`):

- **`npm run typecheck`:** Passed (`0` errors).
- **`npm test`:** **3 test files passed (3), 13 tests passed (13)** in `107.62s` (`0` failed, `0` skipped):
  - `test/tenancy/unit.test.ts` — **4/4 passed** (`42ms`):
    - `tenantKey`, `tenantObjectName`, `createTenantEnvelope`, and `tenantLogPrefix` formatting + invalid/unsafe segment rejection (`TenantScopeError`).
    - Tier-to-binding routing validation (`shared -> HYPERDRIVE`, `enterprise -> HYPERDRIVE_ENTERPRISE`, fail closed on mismatch).
    - `resolveTenantContext` live D1 lookup: reflects mid-token demotion (`admin -> member`) immediately, returns `null` immediately on member removal, and fails closed if the `tenants` routing row is missing.
    - `withTenantDb` routing and transaction-local `set_config('app.tenant_id', $1, true)` lifecycle.
  - `test/tenancy/cross-tenant.test.ts` — **1/1 passed** (`72,013ms`):
    - Hybrid two-tier isolation: Company A (`shared` in `neondb`), Company C (`shared` peer in `neondb`), and Company B (`enterprise` in `stockroom_enterprise`), verified via owner connections (`0` Company B rows in `neondb`; `0` Company A rows in `stockroom_enterprise`).
    - `/mcp` responses include `Cache-Control: no-store` and `Vary: Authorization`.
    - `list_orders`, `get_sales_summary`, `create_order`, and `who_am_i` return strictly tenant-scoped records across both tiers.
    - `resources/list`, `resources/templates/list`, and `resources/read`: guessed cross-tenant customer/product IDs and guessed `stockroom://orders/{orderId}` resource URIs fail uniformly (`-32602` with `{ uri }` data per MCP 2026-07-28 `ResourceNotFoundError`).
    - Workers KV settings cache (`org:<orgId>:settings`): checked before opening any Neon transaction, 60s TTL, invalidated only after `withTenantDb` commits; Company A (`PKR`) and Company B (`EUR`) cache and invalidate independently with `organizationId` integrity verification; partial updates (`update_company_settings` with `{ currency: "jpy" }`) preserve untouched fields and reject `{}`.
    - Query with omitted `WHERE org_id = ...` inside `withTenantDb`: RLS blocks Company C in `neondb`, and enterprise routing isolates Company B in `stockroom_enterprise`.
    - Extra `orgId`/`org_id`/`userId`/`user_id` tool arguments are strictly rejected (`z.strictObject`).
    - Unowned company switch (`/api/auth/organization/set-active`) and forged `org_id` JWT both fail (`403`).
    - Invitations (`invite_member`, `GET /invitations`, `/invitations/accept`): includes `acceptUrl` and `expiresAt` in text, redirects unauthenticated `GET /invitations` to `/login` (origin-validated redirect), hides details with generic not-found (zero IDOR leak) and returns generic `404` for mismatched email, rejects (`403`) unverified email (`emailVerified = 0`), and commits atomically via D1 `batch` (`200`) for matching verified email.
    - `list_my_companies`, mid-token demotion (`403 Forbidden` across `update_company_settings`, `invite_member`, `remove_member`, `list_company_members`), atomic sole-admin self-removal protection, auto-provisioning of `"tenants"` row on org creation, and immediate `403` on the very next `/mcp` call after `remove_member`.
  - `test/index.test.ts` — **8/8 passed** (`92,841ms`):
    - Health/fail-closed config checks, OAuth 2.1 + CIMD + DCR discovery, mandatory `sid` claim check on MCP JWTs (`401` if missing), 10-tool schema & annotation hygiene, Postgres Lesson 19.10 hardening verified on **both** `neondb` and `stockroom_enterprise` (`NOBYPASSRLS`, `FORCE ROW LEVEL SECURITY` on all 6 tables including `company_settings`, `TRUNCATE` block), and 6-table two-company data matrix + `BYPASSRLS` query verification.
