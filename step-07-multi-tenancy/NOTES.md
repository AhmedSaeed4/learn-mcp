Live `/mcp` URL: https://learn-mcp-step-07.ahmedsaeed20026.workers.dev/mcp

# Step 07: Multi-Tenant MCP Servers and Databases

- **Done when:** One deployed server handles both normal shared companies and a dedicated enterprise company safely, checks membership on every request, keeps KV caches separated per company, and passes cross-tenant tests and live checks in Claude and ChatGPT.
- **By the end I want to understand:** How one server decides which company a call belongs to from the verified login token, routes shared vs. dedicated databases behind the scenes, and stops leaks across caches, invites, and removed members.

## What I Built
- Cloned my Step 06 Neon branch into a new `step-07` branch, added a second separate Postgres database (`stockroom_enterprise`) for enterprise customers, and wired fresh Cloudflare D1 (`learn-mcp-step-07-auth`), Workers KV (`learn-mcp-step-07-kv`), and two Hyperdrive configs with caching turned off.
- Added `TENANCY.md` comparing shared tables with Row-Level Security, schema per tenant, and database per tenant, and documented our choice (shared + RLS for normal companies, dedicated database for enterprise).
- Built one `tenant` module that checks the verified token and live company membership/role on every call, plus shared helpers (`tenantKey`, `tenantObjectName`, `TenantEnvelope`) and a tenant router so tools never need to know which database they hit.
- Added 5 company and admin tools (`list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member`, `remove_member`), a signed-in `/invitations` accept page, and a tenant-scoped order resource (`stockroom://orders/{orderId}`).

## Checks & Live Testing
- Added unit tests and a real cross-tenant test suite (`test/tenancy/`) covering both a shared company and an enterprise company — all `13 / 13` tests across 3 test files passed against the Neon `test` branch.
- Ran both a self-review polish pass and a blind second-AI security audit, fixing edge cases like invitation page details leaking before email checks, login redirect validation, and reading KV before opening a Postgres transaction.
- Tested live in **Claude** and **ChatGPT** with two separate companies (`saeed444` on `shared` and `Beta Enterprise` on `enterprise`): verified each only sees its own orders (`claude.png`, `chatgpt.png`), updated company currency/settings (`claude-settings.png`), proved a cross-company order URI is refused (`claude-refusal.png`), and invited my Claude user as a `member` to `Beta Enterprise` to test company switching and `403` admin-tool refusal (`claude-member-403.png`).

## Reflection
- **Learned:** Multi-tenancy goes beyond database row locks — the company has to come from the verified token on every call, KV cache keys need `org:<orgId>:...` prefixes, and membership/roles must be re-checked live so removed users are blocked right away.
- **Hard:** Accepting a real browser invitation hit a subtle `Origin: null` + `Referrer-Policy` mismatch and mixed-up browser sessions across my two test accounts, so fixing that header check, redeploying, and signing into the right account made the full invite and company-switch flow work cleanly.
- **Next on my own:** Explore how Step 08 adds `pgvector` semantic search on top of this same tenant context and isolation setup.
