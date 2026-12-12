# Step 19 cross-client release checks

All checks below are pending for Account #4. The planned staging endpoint is `https://learn-mcp-step-19-staging.foodninja2069.workers.dev/mcp`. The planned production endpoint is `https://learn-mcp-step-19.foodninja2069.workers.dev/mcp`. Use the [release checklist](RELEASE.md) for bootstrap, approval and cutover. Keep Account #3 evidence separate.

## Run each client independently

- [ ] Claude on the web
- [ ] Claude Desktop
- [ ] ChatGPT web with a custom MCP connection

Use disposable companies A and B in staging, an admin and member, and a separate enterprise fixture where available. Confirm the active environment and company before each test. Start fresh chats for unrelated prompts. Supply only the prompt and required prior context. Let each client select its tools and views without hints. Record its first choice, retries, arguments with sensitive data removed, actual views, fallback and outcome.

Use all 20 prompts from the [practice manifest](test/dashboard/manifest.ts). Adapt fixture dates and references to staging and record substitutions before running. Score tool selection, argument correctness, views, and the business result separately. Prepared calls, mocked actions and static markup checks provide offline practice only. Report host limitations, fallback success, failures and skipped tests separately. Stop immediately for cross-company data, a leaked restricted field or an unconfirmed write.

## Sign-in and isolation

- [ ] Check health, sign-in, OAuth consent, exact MCP audience and tool discovery. Sign out, disconnect and reconnect. Confirm `who_am_i` and `list_my_companies` show the intended identity, role and company.
- [ ] Verify read-only access, insufficient-scope challenge and step-up authorization. Use a second admin to remove or demote a disposable member. Check the next request, an in-flight approval and a new login. Preserve a recovery admin.
- [ ] Switch accounts by reconnecting. Check shared and enterprise routing, policies, drafts, imports and report IDs. Reject company, user and role overrides. Verify member results omit restricted margin targets in structured data and text.
- [ ] Verify the other environment's authorization cannot be reused. Use an authorized protocol test harness for scope, audience and confirmation replay tests. Keep credentials outside chat and screenshots.

## Sales dashboard and standalone views

| Manager request | Expected behavior to check after the attempt |
| --- | --- |
| Compare last quarter with the previous one | Fiscal periods, KPI Card and SalesChart agree with the ledger |
| Show month-to-date sales as a number | One booked KPI in company currency |
| Rank last month's ten highest-revenue SKUs | SalesChart grouped by product, explicit booked basis, limit 10 |
| Find a buyer's pending April orders | OrdersTable scoped to the verified buyer, status and dates |
| Explain a slowdown and show outstanding orders | Comparable trend and pending OrdersTable together |
| Review my saved order | Personal draft in OrderForm, no write |
| Check pending imports and my draft | TaskStatus and the caller's draft together |
| Check a completed import and today's accepted orders | Own job, failure details and a separate confirmed order list |
| Run a year-end report and show the trend | Confirm before starting, then TaskStatus/Report and SalesChart |
| Review a report against targets | Scoped report and KPI, trusted targets only, separate approval |

- [ ] Change a chart period and then page a sibling table. Ask which filters and page are active. Check that initial and refreshed summaries retain other panels and as-of times. Inspect permitted context evidence for names, raw rows, draft lines and confirmations. A failed or superseded refresh must not publish old results.
- [ ] Open an embedded new order alongside another view. Enter multiple lines, refresh the sibling, request confirmation and refresh the sibling again. Check quantities and pending confirmation survive. Decline once. With explicit authorization, confirm one disposable staging order and verify a single saved order and combined context. Repeat standalone form behavior.
- [ ] Verify pending revenue separately from booked sales. Ask for an unsupported forecast or target. Check that unavailable data is explained. Test empty, partial, oversized and multibyte results, inert HTML-like product labels and untrusted imported instructions.
- [ ] Check text-only fallbacks for every view, including a report without Tasks support. Exercise standalone chart, table, form and task tools. Verify currency codes, readable totals and mobile-width layout.
- [ ] Check cited policy answers and abstention, exact product search, draft continuity, import confirmation and event delivery. Use approved staging fixtures only for mutations. Confirm replay cannot duplicate a write and demotion blocks publication.

## Evidence and production follow-up

For every attempt capture UTC time, environment, SHA, deployment and version IDs, client/version, prompt number, company alias, role, observed tools and views, outcome and request ID when available. Correlate with sanitized telemetry. Redact personal data, credentials, query strings and confirmation details. The advisor will update NOTES and screenshots after successful deployment.

After approved production cutover repeat sign-in, discovery, historical data and identity checks, representative read-only widgets and fallback checks. Verify the migrated company's original ID and pending report's recorded resolution. Do not rerun writes or restart the old Workflow as a smoke test. Monitor queues and event delivery on both sides for duplication. Hold acceptance until production authenticated smoke passes.
