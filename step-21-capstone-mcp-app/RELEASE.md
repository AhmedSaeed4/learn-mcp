# Step 21 Release & Deployment Guide (Stockroom Inventory)

Use this checklist when promoting **Stockroom Inventory** through CI, staging, manual approval, and production on **Cloudflare Account #4 (`foodninja2069`)**. Nothing in this document deploys or touches live infrastructure automatically.

## 1. Planned environments and local binding declarations

| Environment | Worker Name | MCP Endpoint | D1 Auth DB | Shared Hyperdrive | Queues (Main + DLQ) | Workflow | Neon Branch (`stockroom-part-4`) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Staging | `learn-mcp-step-21-staging` | `https://learn-mcp-step-21-staging.foodninja2069.workers.dev/mcp` (verified on 1cc7efc) | `555d00e8-284a-44b4-b31c-efce4db8326c` | `dc1cfc4541974b2eaf1d73dbc66135db` | `learn-mcp-step-21-staging-csv-imports` / `-dlq` | `learn-mcp-step-21-staging-lifecycle` | `br-divine-dream-av27m9wo` (`ep-rapid-lab-avry6l1h.c-11.us-east-1.aws.neon.tech`) |
| Production | `learn-mcp-step-21` | `https://learn-mcp-step-21.foodninja2069.workers.dev/mcp` (planned) | `d09385bd-4afc-4174-b753-28c1b106ce92` | `cb254bcd05704ea89fa95451d3f2dcb3` | `learn-mcp-step-21-csv-imports` / `-dlq` | `learn-mcp-step-21-lifecycle` | `br-delicate-dawn-avtrpoo5` (`ep-lucky-smoke-avhchyeg.c-11.us-east-1.aws.neon.tech`) |
| Test (CI) | `learn-mcp-step-21-test` | Local Miniflare only | Local Vitest D1 | Synthetic local test driver | Local runtime batch test | Local workflow logic | `br-floral-pond-avbnqimo` (`ep-old-river-avfyofuk.c-11.us-east-1.aws.neon.tech`) |
| Development | `learn-mcp-step-21-dev` | `http://localhost:8787/mcp` | Local dev D1 | Local `.dev.vars` override | Local dev bindings | Local dev bindings | `br-small-silence-av9zzgej` (`ep-dry-voice-aviqzedh.c-11.us-east-1.aws.neon.tech`) |

## 2. GitHub Environments & Secrets (Human Setup Required Before Live CI)

Create three isolated GitHub Environments with **main-branch deployment rules** and configure only the named variables/secrets below (never commit secret values):

### Repository / Shared Variables
- `STOCKROOM_WORKERS_DEV_SUBDOMAIN`: `foodninja2069`
- `CLOUDFLARE_ACCOUNT_ID`: Cloudflare Account #4 ID (per environment or repository variable)
- `TEST_FORBIDDEN_DEV_HOSTS`: comma-separated non-test endpoints (`ep-dry-voice-aviqzedh.c-11.us-east-1.aws.neon.tech,ep-rapid-lab-avry6l1h.c-11.us-east-1.aws.neon.tech,ep-lucky-smoke-avhchyeg.c-11.us-east-1.aws.neon.tech`)

### `step-21-test` Environment Secrets (never exposed to fork PRs)
- `TEST_OWNER_DATABASE_URL`: direct `neondb_owner` URL for Neon `test` branch (`br-floral-pond-avbnqimo`, `neondb`).
- `TEST_CONNECTOR_DATABASE_URL`: restricted `stockroom_app` URL for Neon `test` branch (`neondb`).

### `step-21-staging` & `step-21-production` Environment Secrets
Set separate, non-reused values in each environment (and enable **Required reviewers** on `step-21-production` so production never deploys without explicit human sign-off):
- `CLOUDFLARE_API_TOKEN`: Account #4 environment-scoped deployment token. Staging permissions are detailed below.
- `STAGING_OWNER_DATABASE_URL` (in `step-21-staging`) / `PRODUCTION_OWNER_DATABASE_URL` (in `step-21-production`): direct `neondb_owner` URL for that branch only.
- `STOCKROOM_SMOKE_EMAIL` & `STOCKROOM_SMOKE_PASSWORD`: dedicated least-privilege **staff** (read-only) user account created inside that environment's own D1 + Better Auth issuer.
- Pin STOCKROOM_SMOKE_ORG and STOCKROOM_SMOKE_WAREHOUSE as environment variables from the synthetic company record and active assigned warehouse code. The reader must be a D1 member with staff inventory role.

### First launch and promotion

PRs run offline checks only. On main, the integration job uses the allowlisted test endpoint and existing branch marker. Its simulated D1 uses fixture signing keys. Before enabling releases, configure required production reviewers and prevent self-review. Each release checks main after checkout. Production also checks the [run approval history](https://docs.github.com/en/rest/actions/workflow-runs#get-the-review-history-for-a-workflow-run) before any migration. Start a new dispatch for a retry so a prior review cannot carry over.

1. CI refuses bootstrap and cannot replace secrets or skip authenticated smoke. First provisioning requires separate operator verification of an absent Worker and traffic isolation including preview and workers.dev routes. Stop if either cannot be proven. Provision distinct secrets, a verified reader and a read-only warehouse grant under isolation. Test denied public traffic and authorized runner access before promotion.
2. Use the staging-only verification procedure below. Delivery remains disabled outside staging.
3. Rehearse delayed approval, wrong company, empty assignment and wrong role. During rollback pause writes and consumers. Test schema compatibility, reconcile pending batches, ledger totals, receipt versions and deterministic Workflow IDs. Prefer a forward fix over reverting to code that bypasses voucher review. These rehearsals are pending.

### Account 4 staging only, before first normal release

Staging was already provisioned for [run 49795676298](https://github.com/AhmedSaeed4/learn-mcp/actions/runs/49795676298). Skip first provisioning for normal updates to this Worker.

Use a trusted single-user workstation, Node 24 and the reviewed lockfile installation of cf 1.0. Run from this step. Hold an exclusive change window across the account, checkout and staging environment. Pause competing builds, deployments, secret changes, remote development sessions and route changes. The CLI upload is not an atomic create-if-absent operation. Stop if you cannot exclude other writers, service bindings from untrusted Workers, email routes, tunnels or other inbound paths. Keep GitHub smoke secrets unset until the private checks pass.

**Inputs and permissions**

- Use a clean process with no alternate CLI profiles, API base overrides, development variables, debug, tracing, command transcription or HTTP body logging. Inject secrets from an approved vault into only the indicated process. Use an encrypted private OS temp directory with user-only ACLs. Never put values in arguments, history, files in the checkout, issues or job logs.
- Set `CLOUDFLARE_ACCOUNT_ID=95ae90a2d695a1b7fb82f1859ab0fc21`, `STOCKROOM_WORKERS_DEV_SUBDOMAIN=foodninja2069` and `STAGING_ZONE_IDS` to the independently verified complete sorted comma-separated set of Account 4 zone IDs, or `none` only after independently confirming zero zones. Missing, filtered or incomplete inventory is a stop. Confirm the staging targets in the table, including Neon project `small-hall-05859873`, database `neondb`, direct host on 5432, connector `stockroom_app`, caching disabled, dedicated unused queues and empty staging D1 on first use. Verify no unrelated data or migrations on either database. Verify the restricted connector login works. Do not change a password or reuse a different environment to make a check pass.
- Supply `CLOUDFLARE_API_TOKEN` scoped to Account 4. For inventory use Workers Scripts Read, D1 Read, Hyperdrive Read, Queues Read and Zone Read plus Workers Routes Read on every account zone. For first provisioning upgrade Scripts and D1 to Edit. For local remote bindings use Scripts Edit with the inventory reads. Use separate short-lived tokens. No DNS edit, route edit, account administration, user keys or Neon API token. For normal staging CI start with Workers Scripts Edit and D1 Edit, with read access to existing queues and Hyperdrive for discovery. Scripts Write authorizes [queue consumers](https://developers.cloudflare.com/api/resources/queues/subresources/consumers/methods/create/) and [workflow updates](https://developers.cloudflare.com/api/resources/workflows/methods/update/). Verify actual grants on this account before release. Stop on missing permissions.
- Provide `OWNER_DATABASE_URL` only to preflight and provisioning. Use a direct staging `neondb_owner` password URL with `sslmode=verify-full` and optional `channel_binding=require`. Never bind it to the app. Preflight uses only GETs and SELECTs. It validates the configured endpoint and checks for the forbidden test marker. The operator must separately confirm the branch-to-endpoint mapping.
- Staging uses [Brevo transactional email](https://developers.brevo.com/reference/sendtransacemail). Check that the sender is active in Brevo and that transactional sending is enabled. Use two distinct controlled test inboxes for the manager and reader. Confirm permission before sending. Disable link tracking and message retention where available. Treat verification links as private. Never log the request, link or response body. Do not bypass mailbox verification.
- Use a dedicated standard Brevo API key with Restricted access. Set Transactional email to All and every other resource to None. This also permits changes to transactional logs and templates. Keep the key out of Git, chat, CLI arguments and production. Rotate it before expiry. Do not convert it to an MCP key.
- For private provisioning only, supply STAGING_MAIL as JSON with exactly sender (lowercase address), apiKey and recipients (the two distinct lowercase addresses). Clear the operator environment after use. Missing or malformed configuration disables delivery. The Worker sends one plain-text message per request to the fixed Brevo endpoint. It rejects redirects and requires HTTP 201 with a messageId. Acceptance by Brevo does not confirm delivery. Complete both mailbox checks before release.

**Create once**

1. Run `npm run typecheck` to generate the widget bundles and check types, then `node scripts/staging-setup.ts preflight`. Require success and account audit evidence that the staging name is unused. Absence requires both an inventory miss and a specific missing-script API response. An arbitrary 404, a workflow attempt number or a failed API call proves nothing.
2. Set `CONFIRM_PRIVATE_SETUP=learn-mcp-step-21-staging` and supply the write token and mail configuration. Run `node scripts/staging-setup.ts provision`. This repeats preflight, builds staging-private without the owner URL or deployment token, applies guarded staging Neon and D1 migrations, checks absence again and validates the private build output. It supplies two independent 48-byte random runtime secrets and the mail configuration together on first upload via the installed CLI's JSON secrets file. It removes the temporary file in a finally block. No automatic provisioning, route, workers.dev, version preview, consumer, workflow, scheduled job or setup endpoint is required. Remove the owner URL and mail configuration from the operator process immediately.
3. Run `node scripts/staging-setup.ts inspect-private`. Match the single active version against the upload record and reviewed source. Set `STAGING_PRIVATE_VERSION` to that version UUID. Confirm no public entrypoints in Cloudflare and independently verify an unauthenticated external request to the staging health URL cannot reach the app. DNS or network errors alone are inconclusive. Check [subdomain and preview flags](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/subdomain/methods/get/) and audit the complete route inventory. Stop on any discrepancy.

**Private onboarding**

Keep the account, subdomain, zone list, confirmation and version pins. Each command rechecks isolation, starts a transient Vite process on 127.0.0.1 port 8791 and calls the staging Worker via an authenticated [remote service binding](https://developers.cloudflare.com/workers/local-development/bindings-per-env/). The process checks private health first and closes on exit. Never publish the operator directory, expose the port or enable a public preview. If remote bindings are unavailable, stop. Use a clean terminal and no browser automation or proxy recording.

Set `STAGING_MANAGER_EMAIL` and `STOCKROOM_SMOKE_EMAIL` to the approved inboxes. Generate independent random passwords of 32 or more characters. Inject only `STAGING_MANAGER_PASSWORD` for manager commands or `STOCKROOM_SMOKE_PASSWORD` for reader commands. Keep the manager in the operator vault only. The reader has a separate personal company from signup. Pin only the manager's synthetic company.

Run each action as `node scripts/staging-onboard.ts ACTION`, one at a time. Proceed only after success. Review every action and type the requested warehouse code or reader address when prompted. Never copy a confirmation token.

| Actions in order | Operator check |
| --- | --- |
| `signup-manager`, `send-manager`, `verify-manager` | Create Step 21 Synthetic Smoke. For verify only, inject the original complete mailbox link as `STAGING_VERIFY_LINK` using hidden input. Clear immediately. Do not open it on the public web. |
| `identify`, `warehouse`, `invite` | Set `STOCKROOM_SMOKE_ORG` from identify before warehouse. Create WH-SMOKE and invite the reader as member. Retain the returned pending ID as `STAGING_INVITATION_ID` privately. |
| `signup-reader`, `send-reader`, `verify-reader` | Repeat with the reader's own inbox and password. Use a new link for that mailbox only. |
| `accept` | Reader reviews the pinned pending invitation and accepts through the normal verified membership endpoint. |
| `staff`, `grant` | Manager assigns Staff and one permanent WH-SMOKE grant with writes disabled. |
| `check` | Reader signs in again, selects the company before consent and verifies member, Staff and exactly one active permanent read-only warehouse with fresh OAuth. |

**Verification and retries**

During isolation, use the matching send action again after five minutes if needed. A provider success means accepted for delivery. Verify receipt independently within 15 minutes. Treat a 502 as uncertain delivery, 429 as cooldown and 503 as disabled. Check sender approval, allowlist, key and provider status without printing payloads. After normal staging release, an admin shares the normal invite URL privately. The invitation itself sends no mail. Sign in with the invited address, open `/invitations`, choose Send verification link, then open the original link in the same signed-in browser. Return to that page to resend. Review the company and role before accepting. Expired invitations require a fresh invitation. Delivery is limited to allowlisted synthetic accounts. Never set verification or acceptance fields directly.

If interrupted, first stop every writer. Check the private temp directory for an abandoned `step21-private-*/initial.json`, secure and remove only that exact file and incident-review any exposure. With confirmed absence, reconcile migration ledgers against the reviewed files and repeat preflight and provision. Already recorded migrations are skipped. Never drop tables or replay partial SQL blindly. With an existing Worker, provision refuses to run. Inspect privately, correlate the version and audit history, check secret names, integrations, denial of public access and app health. Resume only the first incomplete action with the original identities and pins. Check pending invites in the verified reader's invitation list, manager membership and warehouse records before repeating any mutation. Recover a lost invitation ID from the specific pending record under authorized read-only inspection. Do not recreate accounts, rotate working secrets or issue duplicate grants. If the version, isolation, migrations or secret completeness are uncertain, quarantine staging and obtain separate recovery approval. Never use normal CI to repair a partial first upload.

**First release and rollback**

After private check, close the relay and revoke operator access. Configure only the main-only `step-21-staging` environment with the normal account and subdomain variables, `STOCKROOM_SMOKE_ORG` from identify and `STOCKROOM_SMOKE_WAREHOUSE=WH-SMOKE`. Store only the reader email and password as smoke secrets alongside the separate CI token and staging migration secret above. Run `npm run smoke -- staging --check-config` with those smoke inputs locally. No manager, setup, provider or signing credentials belong in GitHub. Use the normal reviewed main workflow. Existing isolated tests, smoke validation, Worker binding check, migrations, build, deployment, public discovery, unauthenticated challenge and fresh authenticated MCP checks must all pass. This first normal staging deployment enables workers.dev and queue consumers. Keep previews off. Record version, SHA and redacted outcomes. Stop before production approval. The installed Better Auth adds a UserInfo audience with openid. Both smoke clients omit that scope to keep the MCP audience exclusive.

If publication or smoke fails, withhold approval and stop writes. Disable staging workers.dev, previews and any unexpected routes, pause consumers and reconcile running jobs. With separate operator approval restore only a known compatible staging version. Version rollback alone does not revert routes, consumers, secrets or schemas. Recheck isolation and private access before recovery. If there is no known good version, keep staging inaccessible. Never reset data or change production.

## 3. Fresh smoke credentials

In Step 20, a single static `STOCKROOM_SMOKE_TOKEN` stored in GitHub secrets expired if a maintainer approved `production` hours after `staging` ran. Step 21 eliminates static access tokens:
1. `scripts/smoke-auth.ts` (`mintReadOnlySmokeToken`) performs a fresh OAuth 2.1 Dynamic Client Registration + PKCE S256 login against the target environment's `/api/auth` endpoints immediately before MCP calls.
2. Staging and production each request **only** `stockroom:read` with `resource=${origin}/mcp`, refusing any token with a different `aud`, unexpected scopes, or DPoP binding.
3. `staging` mints a staging-scoped token before staging smoke; after human approval, `production` mints a brand-new production-scoped token for `learn-mcp-step-21/mcp`. Tokens stay in memory only and are never printed to logs or uploaded as artifacts.

## 4. Schema Migration Order

Always apply D1 and Neon migrations **before** deploying Worker code that queries newly added tables or columns:

1. **D1 Auth Database** (`migrations/` — Better Auth + Organization plugin + OAuth provider):
   - `0001_better_auth.sql`
   - `0002_tenants.sql`
   ```bash
   npx cf d1 migrations apply 555d00e8-284a-44b4-b31c-efce4db8326c --dir migrations --mode staging
   npx cf d1 migrations apply d09385bd-4afc-4174-b753-28c1b106ce92 --dir migrations --mode production
   ```
2. **Neon Postgres Business Database** (`db/migrations/` — `neondb_owner` direct connection only):
   - `0001_inventory_access_foundation.sql` (warehouses, access grants, roles, company settings, company holidays)
   - `0002_connector_role_and_grants.sql` (`stockroom_app` privileges and restricted sequence/table grants)
   - `0003_rls_and_hardening.sql` (forced `tenant_isolation` RLS policies + `BEFORE TRUNCATE` guards)
   - `0004_inventory_schema.sql` (units, categories, products, suppliers, supplier_products, balances, append-only ledger, POs, transfers, receipts, corrections)
   - `0005_inventory_grants_and_rls.sql` (grants and forced RLS for Prompt 4 business tables)
   - `0006_inventory_async_schema.sql` (`csv_import` movement kind, CSV previews/jobs/batches/failures, durable `inventory_workflows`)
   - `0007_inventory_async_grants_and_rls.sql` (grants, append-only failure log protection, and forced RLS for Prompt 6 tables)
   - 0008_inventory_integrity.sql (holiday label grant, immutable units and tenant-scoped vouchers)
   ```bash
   npm run db:migrate -- --staging --confirm-endpoint ep-rapid-lab-avry6l1h.c-11.us-east-1.aws.neon.tech
   npm run db:migrate -- --production --confirm-endpoint ep-lucky-smoke-avhchyeg.c-11.us-east-1.aws.neon.tech
   ```

## 5. Worker Secrets & Hyperdrive Connector Password (Run Locally Before First Traffic)

1. Staging uses the private first upload above. Never reinitialize its secrets during release. The following production instructions remain separate.
   ```bash
   npx cf workers secrets update BETTER_AUTH_SECRET --mode production --worker learn-mcp-step-21 --type secret_text
   npx cf workers secrets update REQUEST_STATE_HMAC_SECRET --mode production --worker learn-mcp-step-21 --type secret_text
   ```
2. Ensure Hyperdrives (`dc1cfc45...` staging, `cb254bcd...` production) use the restricted `stockroom_app` Postgres role (with caching disabled) and never `neondb_owner`.

## 6. Safe Promotion, Queues/Workflows Compatibility & Rollback

1. **Pre-deploy checks:** All offline checks (`check:architecture`, `evals:validate`, `typecheck`, `test:unit`, `test:tenancy-unit`, staging/prod dry-runs) and isolated Neon tests (`test` branch) pass on the exact candidate SHA before `staging`.
2. **In-flight compatibility:** Before promotion, run the [client matrix](evals/RUNNING.md) in staging and review observed results for this SHA. Keep Worker changes expand-only while Queue messages (`version: 1`) or Workflow instances (`StockroomLifecycleWorkflow`) are running. Delay dropping columns until active jobs complete.
3. **Health checks after deploy:** Confirm `GET /health` returns `{ ok: true, service: "learn-mcp-step-21", worker: "<expected>" }`, `GET /login` renders, OAuth PRM/AS metadata matches the Worker origin, unauthenticated `/mcp` returns `401` with `resource_metadata`, and authenticated read-only `tools/list`, `who_am_i`, and `list_my_warehouses` pass.
4. **Gradual traffic / instant Worker rollback:**
   ```bash
   npx cf workers deployments list --worker learn-mcp-step-21 --per-page 5
   npx cf workers deployments create --worker learn-mcp-step-21 --strategy percentage \
     --versions "[{\"version_id\":\"$PREVIOUS_VERSION_ID\",\"percentage\":100}]"
   npm run smoke -- production
   ```
5. **Database recovery limits**  A Worker rollback changes the code serving subsequent requests. Check running jobs separately. Database schemas and committed rows are unchanged. Migration 0006 replaces a constraint. Verify schema, queue payload and Workflow compatibility with the previous version before rollback. Rehearse data recovery on isolated copies and reconcile outstanding movements before reopening traffic.

## Existing hosted inventory access

A hosted account can sign in to request verification. Inventory access requires a verified D1 identity even for a company creator. On staging, sign in to the matching account, open /invitations, request verification and use the original link in the same session. If delivery is unavailable, stop and ask the operator to check the staging recipient list and delivery configuration. Sign in again and reconnect after verification. Production has no configured mail delivery in this implementation. Confirm existing verified identities before rollout. New production onboarding remains blocked pending a reviewed delivery path. Never change verification flags manually.

## Receipt and retry checks

Record only units actually handled. Units still expected on a later delivery stay outstanding. Record damaged units and confirmed final shortages separately with a discrepancy note. Neither increases usable stock. Both reduce the remaining balance. A replacement after a final loss needs a separately authorized, documented receipt against a new order or transfer, or the normal reviewed manual receipt voucher with the original reference. Never change the original ledger or receive a final loss twice.

After a lost response retry the identical draft with its original attempt ID. Check any matching open PO by reference before proceeding. Starting a new order clears the draft and cannot authorize a duplicate. A supervisor may approve only within both the original and current limits. A past date is permitted for historical entries after reviewing the company-local warning.
