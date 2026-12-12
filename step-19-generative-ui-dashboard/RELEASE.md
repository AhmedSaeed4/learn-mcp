# Step 19 release and account migration

Account #3 remains the live service until an approved cutover. The following Account #4 endpoints are planned. No release has been verified there.

| Mode | Worker | MCP endpoint or data boundary |
| --- | --- | --- |
| development | learn-mcp-step-19-dev | Local D1, KV and Durable Objects, Project #2 dev branch |
| test | learn-mcp-step-19-test | Test runtime, Project #2 test branch only |
| staging | learn-mcp-step-19-staging | https://learn-mcp-step-19-staging.foodninja2069.workers.dev/mcp |
| production | learn-mcp-step-19 | https://learn-mcp-step-19.foodninja2069.workers.dev/mcp |

Each public mode pins its own OAuth origin and uses separate D1, KV, shared and enterprise Hyperdrives, Durable Objects, four queues and a sales-report Workflow. Check the binding IDs against `cloudflare.config.ts`. The production Worker name also exists in Account #3. Always verify the account before a management operation, including rollback.

## Setup and release controls

- Keep `step-19-staging` and `step-19-production` restricted to main. Retain production required review and disable bypass where available. Protect changes to the workflow, release scripts and main branch.
- Set repository secrets `TEST_CONNECTOR_DATABASE_URL`, `TEST_OWNER_DATABASE_URL`, `TEST_ENTERPRISE_CONNECTOR_DATABASE_URL` and `TEST_ENTERPRISE_OWNER_DATABASE_URL`. In the repository variable `TEST_FORBIDDEN_DEV_HOSTS`, include the direct Neon hosts for dev, staging and production, including enterprise and legacy endpoints. Keep that list a superset of the existing protections. The integration job checks URL pairings, distinct databases and test markers before fixture writes. It serializes with Steps 17 and 18. Avoid simultaneous local fixture runs.
- Both `step-19-staging` and `step-19-production` need environment-scoped `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` and `STOCKROOM_SMOKE_TOKEN` secrets, plus `STOCKROOM_WORKERS_DEV_SUBDOMAIN` set to the Account #4 label. Keep the staging credential inaccessible to production jobs and vice versa. Account-wide Worker edit permission can reach both Workers, so restrict resource access as far as the provider allows. Use separate least-privilege deployment credentials restricted to Account #4 for Worker releases, consumer and Workflow updates and deployment history. Keep database owner credentials out of release jobs.
- Confirm workers.dev routing, Workers AI access, the two database routes and all queue names per mode. Both D1 migrations and all 15 Neon migrations per environment are reported applied. Hyperdrive caching is reported disabled. Verify the ledgers and targets during handoff. CI does not migrate, seed or auto-provision missing bindings.
- For an existing Worker, set independent `BETTER_AUTH_SECRET` and `REQUEST_STATE_HMAC_SECRET` values for each Worker through the private Cloudflare secret flow. For a new Worker follow the first-release instructions below. Verify the active account first and set `STOCKROOM_WORKERS_DEV_SUBDOMAIN` to `foodninja2069` in your shell. Use the corresponding mode and Worker name, once per secret. Keep values out of commands, logs, Git and chat.

```bash
npx cf workers secrets update BETTER_AUTH_SECRET --mode staging --worker learn-mcp-step-19-staging --type secret_text
npx cf workers secrets update REQUEST_STATE_HMAC_SECRET --mode staging --worker learn-mcp-step-19-staging --type secret_text
npx cf workers secrets update BETTER_AUTH_SECRET --mode production --worker learn-mcp-step-19 --type secret_text
npx cf workers secrets update REQUEST_STATE_HMAC_SECRET --mode production --worker learn-mcp-step-19 --type secret_text
```

## First release and OAuth bootstrap

1. Prepare independent disposable staging companies and roles. If staging Neon was cloned, inspect it for inherited jobs and sensitive production data before staging access. Quarantine inherited pending work and use approved staging fixtures. Keep production identities separate.
2. Normal smoke requires a fresh read-only bearer JWT issued for the exact environment's `/mcp` audience, with only `stockroom:read` among Stockroom scopes. Refresh staging before its job and production just before approval. Allow for the one-hour lifetime and time spent waiting on tests.
3. For the initial issuer deployment, dispatch the workflow from main and choose the target in the `bootstrap` input. Start with staging. Choose production on a later dispatch only after authenticated staging and the cutover checks. Leave the selected environment's smoke secret unset. Pushes, reruns and the default `none` selection always require authenticated checks. The workflow derives `STOCKROOM_BOOTSTRAP_RELEASE` internally. Remove any legacy variable of that name.
   - If the Worker does not yet have its two secrets, supply **both** temporary GitHub Environment secrets `STOCKROOM_BOOTSTRAP_AUTH_SECRET` and `STOCKROOM_BOOTSTRAP_HMAC_SECRET` in the selected environment. Use independently generated random values of at least 32 characters each. The wrapper passes them as `BETTER_AUTH_SECRET` and `REQUEST_STATE_HMAC_SECRET` through a private temporary JSON file to `cf deploy --secrets-file`, then removes it. Never add the file to the repository or an artifact. Delete the temporary GitHub pair after the first deployment, even if subsequent smoke fails. Reusing this option can replace live keys.
   - If both secrets already exist on the Worker, leave the temporary pair unset. Never put them at repository scope.

   Public checks still run. A staging bootstrap without authenticated smoke **blocks production**. Production bootstrap still requires approval and the migration checklist below. Treat a public-only result as incomplete.
4. Once that issuer is available, sign in with an authorized test identity, configure the environment's short-lived smoke secret, select the default authenticated mode and repeat verification. Dispatch the workflow from current main for authenticated staging. For production, run `npm run smoke -- production` with securely supplied environment settings before reopening access, or repeat the approved workflow. Never reuse Account #3 grants.
5. Paid evaluations are off by default even if a key exists. To opt in, set staging variable `STOCKROOM_REQUIRE_PAID_EVALS` to `true`, variables `STOCKROOM_EVAL_MODEL`, `STOCKROOM_EVAL_IMPORT_ID`, `STOCKROOM_EVAL_REPORT_ID` and staging secrets `ANTHROPIC_API_KEY`, `STOCKROOM_EVAL_READ_TOKEN`, `STOCKROOM_EVAL_READ_TOKEN_B`. Use distinct disposable companies with prepared policies and catalog fixtures. The staging smoke output supplies the only accepted endpoint. Missing settings or fewer than 30/30 choices and 8/8 connector passes block promotion when enabled. Only sanitized results are retained.

## Account #3 to #4 production cutover

**Hold production approval until one operator has confirmed every item.** Account #4 production points at the existing Step 19 Neon branch. The two production sites must never operate as concurrent writers.

- [ ] Record the current Worker deployment, version, queue depths, DLQ contents, outstanding imports, Workflow instances, event outbox backlog and recovery point. Arrange a maintenance window and protected D1 and Neon backups with an authorized operator. Rehearse identity restoration and rollback in isolation.
- [ ] Freeze new sign-ups, membership edits, writes and report starts on #3. Handle the pending sales report **on #3** while its original Workflow, D1 membership and user identities remain available. Obtain a real manager decision with the normal confirmation. If publication is unwarranted, use authorized task cancellation where supported or allow the seven-day approval wait to expire. Verify terminal status in both the original Workflow and Neon. Record the report ID and outcome privately. A Neon row cannot transfer a running Workflow. Do not reapprove, recreate or manually mark it published on #4. If a replacement is needed, start it only after reconciliation and fresh approval.
- [ ] Stop clients, event polling, webhooks and any external schedulers. This code declares no cron trigger. Order writes and event reads can sweep the same Neon outbox. Separate account queues and Durable Object deduplication cannot ensure exactly-once delivery between accounts. Drain #3 imports, retries, events and both DLQs, reconcile unsent rows and confirm no active Workflow remains. Stop the old consumers and ingress before switching. Check for independently configured triggers in both accounts. Local Durable Object alarms also manage expiring state.
- [ ] Migrate the final production identity data privately to the migrated, empty #4 D1. Preserve original `organization.id` matching Neon `org_id`, user IDs, verified account links, `member` relationships and current roles, and `tenants.org_id`, tier and database binding pairs. Use an authorized protected transfer or verified account recovery. Keep sessions, signing keys, OAuth grants and pending confirmations out of the transfer. Re-register clients, reauthenticate and re-consent at the new origin. Recreating a company by display name generates a new ID. Never reassign Neon rows to compensate.
- [ ] Reconcile tenant KV settings, drafts, subscriptions and event cursors separately. A new Durable Object namespace starts fresh. Have users resolve drafts before the freeze or re-enter them afterward. Invalidate stale confirmations and require a new preview. Before public access, compare counts and ownership for both tiers using the same cutoff. For each original organization, reconcile memberships and roles, order counts and booked totals by currency, import states and report statuses. Stop for a missing tenant binding, orphaned owner or unexplained difference. Keep the reconciliation record private.
- [ ] Verify #3 is quiescent, keep its recovery path intact, and approve only the reviewed SHA for #4. After smoke, verify the expected company, user, role and tier via `who_am_i`, historical orders and aggregates, negative cross-company reads and the pending report's final status. Reconnect clients to #4 and monitor for duplicate work before ending maintenance.

## Routine CI and approval

The [Step 19 workflow](../.github/workflows/step-19-ci.yml) checks step and workflow changes on pushes and pull requests. Fork PRs receive offline checks only. Trusted runs also use guarded Neon integration tests. Offline coverage includes architecture, typechecking, unit and tenancy tests, local retrieval, prepared dashboard cases and both public build dry runs. A main push or main dispatch promotes only after both jobs succeed.

Each release job checks out the candidate SHA, validates smoke configuration, builds once with cf 1.0, dry-runs that exact output with provisioning disabled, rechecks the main head and deploys the matching prebuilt output. The deployment wrapper rejects local ungated calls, arbitrary flags and a mismatched account. A new build replaces the previous local build output. For local verification, run the matching dry run immediately after each build with the Account #4 subdomain label configured.

```bash
npm run build:staging
npx cf deploy --prebuilt --mode staging --dry-run --no-provision
npm run build:production
npx cf deploy --prebuilt --mode production --dry-run --no-provision
```

The preflight checks audience, expiry, read scope and presence of session, company and user claims. The Worker verifies the signature and current membership. Smoke compares the returned user and company with the token claims and checks the requested UTC day and revenue basis. It also verifies Worker identity, the sign-in page, OAuth metadata, a 401 challenge, read-only tool discovery, `who_am_i` and a real single-day booked KPI. It never logs result bodies. Review [cross-client evidence](CROSS_CLIENT_TEST_PLAN.md), smoke results and the evaluation decision before approving production. Production waits for GitHub Environment review and checks the recorded approval for that environment. A superseded SHA requires a new main run.

## Version history and recovery

For each candidate record semantic version and changelog, Git SHA, Actions run, account, mode, Worker, previous known-good deployment and version IDs, new IDs, UTC time, smoke outcome and reviewer. CI attaches the SHA to the Worker version and records the latest two deployments with version allocations in the job summary. Confirm the actual known-good ID independently, especially after failed deployments or traffic splits.

Watch request errors including MCP errors on HTTP 200, tenant isolation, p95 latency, CPU, Neon spans, queue retries, DLQs and Workflow transitions. Stop on smoke failure, any isolation failure or a sustained regression against the staging baseline. Pause further releases and keep writes frozen during recovery. Never force a full rollout over a traffic split. For future compatible code-only releases, rehearse a separately approved gradual rollout in staging before shifting production traffic. Keep migrations backward compatible until the rollback window closes.

For a later release within Account #4, verify the active account and Worker, review the saved version against current bindings, schema and Durable Object lifecycle, and obtain rollback authorization. Rehearse on staging first. For rollback, unset any local bootstrap flag and require a fresh authenticated smoke identity. The following production example assumes `PREVIOUS_VERSION` contains the verified known-good Worker version UUID.

```bash
set -euo pipefail
test "$CLOUDFLARE_ACCOUNT_ID" = "95ae90a2d695a1b7fb82f1859ab0fc21"
test -n "$PREVIOUS_VERSION"
unset STOCKROOM_BOOTSTRAP_RELEASE
npm run smoke -- production --check-config
npx cf workers deployments list --mode production --worker learn-mcp-step-19 --per-page 2
npx cf workers deployments create --mode production --worker learn-mcp-step-19 --strategy percentage \
  --versions "[{\"version_id\":\"$PREVIOUS_VERSION\",\"percentage\":100}]"
npx cf workers deployments list --mode production --worker learn-mcp-step-19 --per-page 1
npm run smoke -- production
```

A version rollback changes serving code. Reconcile secrets, schema, triggers and in-flight work separately. For the **first account switch**, there may be no earlier #4 version. Close #4 ingress, drain and stop its background work, reconcile writes and identity changes since the freeze, then restore #3 alone after operator authorization and compatibility checks. Reconnect clients to the original issuer and rerun equivalent checks with the original account configuration. Never restore a stale database over new orders. If safe reversal is impossible, maintain the freeze and release a compatible forward fix. Record the incident and recovery outcome.
