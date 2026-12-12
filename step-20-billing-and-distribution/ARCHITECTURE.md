# Stockroom architecture

The Worker authenticates each MCP request, rechecks company membership in D1, then resolves the active tenant and tier. Stateless tool and extension handlers use that context. Background work carries the same tenant envelope and rechecks authority before consequential actions. Shared Neon tables use forced row-level security. Enterprise customers route to a dedicated Neon database through the same tenant API.

| Rule | Boundary and allowed exceptions |
| --- | --- |
| **A1** | Only `src/db/client.ts` imports the runtime Postgres driver, creates connections, opens runtime Neon transactions, and sets transaction-local `app.tenant_id`. `src/tenant/router.ts` alone calls `forTenant` and selects the Hyperdrive binding. Query modules receive the existing transaction. The CLI may use the direct client from `scripts/`; `src/db/migrate.ts`, `src/db/seed.ts`, and test fixtures can issue administrative transactions. D1 and Durable Object SQLite have their own storage APIs. |
| **A2** | `src/tenant/helpers.ts` constructs company-qualified keys and names. Settings tools use `tenantKey` for direct and locally aliased KV calls. `src/durable-objects/user-state.ts` and `src/durable-objects/company-events.ts` resolve their own stubs using tenant helpers. DO SQLite table names stay internal. |
| **A3** | `src/auth/better-auth.ts` reads `BETTER_AUTH_SECRET` and `src/security/confirmations.ts` reads `REQUEST_STATE_HMAC_SECRET`. The Neon client reads Hyperdrive connection strings and the tenant router may check that its binding is present. The embedder uses the AI binding. Config and type declarations declare names. CLI scripts own local owner URLs and API credentials. Webhook delivery and its subscription storage handle per-subscription signing secrets. |
| **A4** | `src/index.ts` and `src/server.ts` wire request and background entrypoints. Tools and resources may import auth, tenant-aware services, query helpers, database types or sanitizers, and UI registration metadata. Auth, database, and tenant modules cannot import the Worker or MCP entrypoints, tool registrations, or server-side widget code. Durable Objects, Queues, Workflows, telemetry, and embeddings cannot import the Worker or MCP entrypoints or server-side widget code. This applies to .ts, .tsx, .mts, and .mjs sources. Runtime modules cannot reach CLI, seed, migration, test, or browser source. Browser `widgets/` can import shared browser code, React, and MCP Apps APIs. Existing pure event, task state, and report domain edges remain allowed. |
| **A5** | Tool input schemas cannot accept a caller's org, organization, tenant, or user ID, including company IDs, plural and compound names such as targetUserId or orgIds, and nested properties. The verified token, live D1 membership, and revalidated tenant envelope supply authority. Outputs may carry IDs. A target email for membership actions is permitted. |

Run `bash scripts/check-architecture.sh` in Git Bash or Ubuntu with the step dependencies installed. It reports a rule, file, and source line. The checker can see literal imports, source properties, and local object schemas. Computed imports, indirect schema construction, runtime DB privileges, and authorization need separate verification.

The discovery tests inspect the advertised input schemas. `test/tenancy/cross-tenant.test.ts` and the offline authenticated isolation suite exercise tenant boundaries. The confirmation and token suites cover role, scope, nonce, and authority checks. The Queue, Workflow, and Events suites exercise retries, demotion, membership removal, and delivery behavior. Review changes to these architecture rules separately from code they govern.

## Dashboard wire validation

`src/widgets/dashboard-contract.ts` defines the Zod schemas for the server. The widget build bundles the same runtime validator as `widgets/dashboard/validation.js`, a generated file the browser can load without importing Worker code. `DashboardWireCompatibility` in `scripts/build-widgets.ts` checks assignability in both directions between the server result and browser types during `npm run typecheck`.

`npm run check:dashboard` replays prepared calls against fixture-backed reads and does not save results by default. Set `STOCKROOM_WRITE_PRACTICE_RESULTS=1` for that command to generate `evals/dashboard-practice-results.json` explicitly. The live client pass measures independent tool and widget selection.

## Billing boundaries

A2 permits only src/durable-objects/credits.ts to resolve the company credit stub through the tenant helper. A3 confines both Stripe keys to src/billing/stripe.ts. A1 still requires the tenant router for the webhook lookup and all subsequent tenant transactions. Every registered tool passes through the cost registry after SDK validation. Webhooks derive authority from verified provider references and never from metadata.

## Step 20 recovery boundaries

- The company credit object stages dispatch data before Neon commits the matching receipt. A recovery alarm resolves the current route, checks the receipt and authorizes the original user again before replay. Workflow IDs and import row identities survive retries. Dispatch payloads are deleted at settlement.
- Verified webhooks reconcile canonical subscription and invoice lines under a tenant account lock. The environment-scoped event ledger also claims each paid invoice once. No portal redirect grants access.
- Expiration changes the effective allowance. A separate, monotonic authorization generation prevents previously revoked work from resuming on a later account recovery.
- See [billing operations](BILLING.md) for operational budgets, recovery windows, sandbox configuration and acceptance checks.
