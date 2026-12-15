# Stockroom Inventory architecture

The Worker authenticates each MCP request, rechecks live company membership in D1, and resolves the active company tenant. Every company shares the Neon Postgres database (`HYPERDRIVE`) under forced row-level security (`app.tenant_id`). There is no dedicated enterprise tier, no Workers KV cache, and no Stripe billing. Warehouse permissions, inventory roles, and temporary warehouse grants are enforced on the server through one shared rule engine (`src/access/`) and rechecked after user confirmation.

| Rule | Boundary and allowed exceptions |
| --- | --- |
| **A1** | Only `src/db/client.ts` imports the runtime Postgres driver, creates connections, opens runtime Neon transactions, and sets transaction-local `app.tenant_id`. `src/tenant/router.ts` alone calls `forTenant` and selects the shared `HYPERDRIVE` binding. Query modules (`src/db/access.ts`, `src/db/queries.ts`) receive the existing transaction. The CLI may use the direct client from `scripts/`; `src/db/migrate.ts`, `src/db/seed.ts`, and test fixtures can issue administrative transactions. D1 and Durable Object SQLite have their own storage APIs. |
| **A2** | `src/tenant/helpers.ts` constructs company-qualified keys and names. `src/durable-objects/user-state.ts` alone resolves its stub using tenant helpers. DO SQLite table names stay internal. Inherited `TENANT_KV` and `HYPERDRIVE_ENTERPRISE` bindings are prohibited. |
| **A3** | `src/auth/better-auth.ts` reads `BETTER_AUTH_SECRET` and `src/security/confirmations.ts` reads `REQUEST_STATE_HMAC_SECRET`. The Neon client reads Hyperdrive connection strings and the tenant router checks that `HYPERDRIVE` is present. Config and type declarations declare names. CLI scripts own local owner URLs and API credentials. |
| **A4** | `src/index.ts` and `src/server.ts` wire request and background entrypoints. Tools may import access guards, auth, tenant-aware services, query helpers, database types or sanitizers, and UI registration metadata. Access, auth, database, and tenant modules (`src/access`, `src/auth`, `src/db`, `src/tenant`) cannot import the Worker or MCP entrypoints, tool registrations, or server-side widget code. Durable Objects, Queues, and telemetry cannot import the Worker or MCP entrypoints or server-side widget code. This applies to `.ts`, `.tsx`, `.mts`, and `.mjs` sources. Runtime modules cannot reach CLI, seed, migration, test, or browser source. Browser `widgets/` can import shared browser code, React, and MCP Apps APIs. |
| **A5** | Tool input schemas cannot accept a caller's org, organization, tenant, or user ID, including company IDs, plural and compound names such as `targetUserId` or `orgIds`, and nested properties. The verified token, live D1 membership, and revalidated tenant envelope supply authority. Outputs may carry IDs. A target email for membership or warehouse access actions is permitted. |

Run `node scripts/check-architecture.mjs` (or `npm run check:architecture`) with step dependencies installed. It reports a rule, file, and source line.

## Retained security boundary (`UserState` Durable Object)

`src/durable-objects/user-state.ts` is retained from the earlier draft-order implementation strictly as a per-user security and rate-limiting primitive:
- `consumeConfirmationJti`: atomic SQLite single-use confirmation nonce tracking (blocks replay inside the 600-second HMAC confirmation window).
- `checkAndConsumeWriteRateLimit` / `checkAndConsumeReadRateLimit`: sliding 60-second per-user rate limiters.
- Inherited draft-order SQLite tables and sales methods were removed so the object holds only rate-limit timestamps and consumed nonces.
