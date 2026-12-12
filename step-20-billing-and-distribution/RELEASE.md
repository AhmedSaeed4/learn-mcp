# Step 20 release

Account #4 targets below are planned. Neon project stockroom-part-3 (curly-glade-72326120) has separate step-20-dev, step-20-test, step-20-staging and step-20-production branches.

| Mode | Worker | MCP endpoint or data boundary |
| --- | --- | --- |
| development | learn-mcp-step-20-dev | Local D1, KV and Durable Objects, Project #3 dev branch |
| test | learn-mcp-step-20-test | Test runtime, Project #3 test branch only |
| staging | learn-mcp-step-20-staging | https://learn-mcp-step-20-staging.foodninja2069.workers.dev/mcp |
| production | learn-mcp-step-20 | https://learn-mcp-step-20.foodninja2069.workers.dev/mcp |

Each public mode pins its own OAuth origin and uses separate D1, KV, shared and enterprise Hyperdrives, Durable Objects, four queues and a sales-report Workflow. Check the binding IDs against `cloudflare.config.ts`. Always verify Account #4 before release or recovery.

## Setup and release controls

- Keep `step-20-staging` and `step-20-production` restricted to main. Retain production required review and disable bypass where available. Protect changes to the workflow, release scripts and main branch.
- In step-20-test set environment secrets `STEP20_TEST_CONNECTOR_DATABASE_URL`, `STEP20_TEST_OWNER_DATABASE_URL`, `STEP20_TEST_ENTERPRISE_CONNECTOR_DATABASE_URL` and `STEP20_TEST_ENTERPRISE_OWNER_DATABASE_URL`. In the same environment variable `STEP20_TEST_FORBIDDEN_DEV_HOSTS`, include the direct Neon hosts for dev, staging and production, including enterprise and legacy endpoints. Keep that list a superset of the existing protections. The integration job checks URL pairings, distinct databases and test markers before fixture writes. It serializes Step 20 test runs. Avoid simultaneous local fixture runs.
- Both `step-20-staging` and `step-20-production` need environment-scoped `STEP20_CLOUDFLARE_ACCOUNT_ID`, `STEP20_CLOUDFLARE_API_TOKEN` and `STEP20_STOCKROOM_SMOKE_TOKEN` secrets, plus `STEP20_STOCKROOM_WORKERS_DEV_SUBDOMAIN` set to the Account #4 label. Keep the staging credential inaccessible to production jobs and vice versa. Account-wide Worker edit permission can reach both Workers, so restrict resource access as far as the provider allows. Use separate least-privilege deployment credentials restricted to Account #4 for Worker releases, consumer and Workflow updates and deployment history. Keep database owner credentials out of release jobs.
- Set the non-secret GitHub Environment variable STEP20_PORTAL_CONFIGURATION to the approved sandbox bpc_ configuration ID for each environment. Verify the configuration as described in BILLING.md. Missing configuration disables hosted upgrades.
- Confirm workers.dev routing, Workers AI access, the two database routes and all queue names per mode. Verify both D1 migrations and all 17 Neon migrations in each environment and tenant database. Baseline 0001-0015 must be followed by 0016_billing.sql and 0017_billing_lookup.sql. Verify checksums, forced RLS and restricted lookup grants before release. Hyperdrive caching is reported disabled. Verify the ledgers and targets during handoff. CI does not migrate, seed or auto-provision missing bindings.
- For an existing Worker, configure `BETTER_AUTH_SECRET`, `REQUEST_STATE_HMAC_SECRET`, `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` using the [sandbox instructions](BILLING.md). Use environment-specific values for each Worker through the private Cloudflare secret flow. For a new Worker follow the first-release instructions below. Verify the active account first and set `STOCKROOM_WORKERS_DEV_SUBDOMAIN` to `foodninja2069` in your shell. Use the corresponding mode and Worker name, once per secret. Keep values out of commands, logs, Git and chat.

```bash
npx cf workers secrets update BETTER_AUTH_SECRET --mode staging --worker learn-mcp-step-20-staging --type secret_text
npx cf workers secrets update REQUEST_STATE_HMAC_SECRET --mode staging --worker learn-mcp-step-20-staging --type secret_text
npx cf workers secrets update BETTER_AUTH_SECRET --mode production --worker learn-mcp-step-20 --type secret_text
npx cf workers secrets update REQUEST_STATE_HMAC_SECRET --mode production --worker learn-mcp-step-20 --type secret_text
```

## First release and OAuth bootstrap

1. Prepare independent disposable staging companies and roles. If staging Neon was cloned, inspect it for inherited jobs and sensitive production data before staging access. Quarantine inherited pending work and use approved staging fixtures. Keep production identities separate.
2. Normal smoke requires a fresh read-only bearer JWT issued for the exact environment's `/mcp` audience, with only `stockroom:read` among Stockroom scopes. Refresh staging before its job and production just before approval. Allow for the one-hour lifetime and time spent waiting on tests.
3. For the initial issuer deployment, dispatch the workflow from main and choose the target in the `bootstrap` input. Start with staging. Choose production on a later dispatch only after authenticated staging and the release checks. Leave the selected environment's smoke secret unset. Pushes, reruns and the default `none` selection always require authenticated checks. The workflow derives `STOCKROOM_BOOTSTRAP_RELEASE` internally. Remove any legacy variable of that name.
   - Supply four temporary GitHub Environment secrets in the selected environment only. Map STEP20_STOCKROOM_BOOTSTRAP_AUTH_SECRET to BETTER_AUTH_SECRET, STEP20_STOCKROOM_BOOTSTRAP_HMAC_SECRET to REQUEST_STATE_HMAC_SECRET, STEP20_STOCKROOM_BOOTSTRAP_STRIPE_SECRET_KEY to STRIPE_SECRET_KEY and STEP20_STOCKROOM_BOOTSTRAP_STRIPE_WEBHOOK_SECRET to STRIPE_WEBHOOK_SECRET. Generate distinct random authentication and HMAC values of at least 32 characters. Use only the sandbox API key and this environment's destination signing secret. The first-attempt manual bootstrap writes a private temporary file outside the checkout for cf deploy --secrets-file and removes it even on failure. Remove all four temporary GitHub values immediately afterward. Never upload the file, echo values or reuse bootstrap for routine releases.
   - Existing Workers with all four secrets should use the normal authenticated release with bootstrap set to none. Keep the temporary secrets unset. Never put them at repository scope.

   Public checks still run. A staging bootstrap without authenticated smoke **blocks production**. Production bootstrap still requires approval and the setup checks above. Treat a public-only result as incomplete.
4. Once that issuer is available, sign in with an authorized test identity, configure the environment's short-lived smoke secret, select the default authenticated mode and repeat verification. Dispatch the workflow from current main for authenticated staging. For production, run `npm run smoke -- production` with securely supplied environment settings before reopening access, or repeat the approved workflow. Use only grants from the target issuer.
5. Paid evaluations are off by default even if a key exists. To opt in, set staging variable `STEP20_STOCKROOM_REQUIRE_PAID_EVALS` to `true`, variables `STEP20_STOCKROOM_EVAL_MODEL`, `STEP20_STOCKROOM_EVAL_IMPORT_ID`, `STEP20_STOCKROOM_EVAL_REPORT_ID` and staging secrets `STEP20_ANTHROPIC_API_KEY`, `STEP20_STOCKROOM_EVAL_READ_TOKEN`, `STEP20_STOCKROOM_EVAL_READ_TOKEN_B`. Use distinct disposable companies with prepared policies and catalog fixtures. The staging smoke output supplies the only accepted endpoint. Missing settings or fewer than 30/30 choices and 8/8 connector passes block promotion when enabled. Only sanitized results are retained.

## Routine CI and approval

The [Step 20 workflow](../.github/workflows/step-20-ci.yml) checks step and workflow changes on pushes and pull requests. Fork PRs receive offline checks only. Trusted runs also use guarded Neon integration tests. Offline coverage includes architecture, typechecking, unit and tenancy tests, local retrieval, prepared dashboard cases and both public build dry runs. A main push or main dispatch promotes only after both jobs succeed.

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
npx cf workers deployments list --mode production --worker learn-mcp-step-20 --per-page 2
npx cf workers deployments create --mode production --worker learn-mcp-step-20 --strategy percentage \
  --versions "[{\"version_id\":\"$PREVIOUS_VERSION\",\"percentage\":100}]"
npx cf workers deployments list --mode production --worker learn-mcp-step-20 --per-page 1
npm run smoke -- production
```

A version rollback changes serving code. Reconcile secrets, schema, triggers and in-flight work separately. For a first release without a known good version, halt promotion and prepare a compatible forward fix.
