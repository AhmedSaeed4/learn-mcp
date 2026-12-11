# Step 18 release checklist

Use `learn-mcp-step-18-staging.<account-subdomain>.workers.dev` for staging and `learn-mcp-step-18.<account-subdomain>.workers.dev` for production. Each serves MCP at `/mcp`. D1, KV, both Hyperdrives, Queues and DLQs, the Workflow, Durable Object namespaces, OAuth audiences and Worker secrets are specific to each environment.

## Configure the GitHub release gate

- [ ] Create the `staging` and `production` GitHub Environments. Require production reviewers, restrict eligible deployments to `main`, and disable bypass where available. Enable **Prevent self-review** only if a second collaborator can review. Leave it off on a solo fork so you can approve your own release. Confirm the production job waits for review. It also checks that GitHub recorded an approval for the production environment before building, so an unprotected environment cannot silently release.
- [ ] Set the repository variable `STOCKROOM_WORKERS_DEV_SUBDOMAIN` to Account #3's single workers.dev subdomain label. CI derives the two OAuth origins from it. Set `CLOUDFLARE_ACCOUNT_ID` and a scoped `CLOUDFLARE_API_TOKEN` in each GitHub Environment. Set each Worker's `BETTER_AUTH_SECRET` and `REQUEST_STATE_HMAC_SECRET` through the Worker secret-entry flow.
- [ ] Set `STOCKROOM_SMOKE_TOKEN` in the production Environment. The staging token is optional. Use separate disposable identities and JWTs with the respective `/mcp` audiences and only the `stockroom:read` Stockroom scope. Smoke and eval JWTs expire after one hour. Refresh the staging smoke and eval tokens immediately before the staging job, including for a staging rerun. Refresh the production smoke token immediately before approving production, unless the initial bootstrap below is in use. For a first release with no live OAuth issuer, set the production Environment variable `STOCKROOM_BOOTSTRAP_RELEASE=true` only for the approved initial deployment. The public smoke checks still run and the summary marks the authenticated read pending. After the issuer is live, configure its read-only token, remove the bootstrap variable, and run the authenticated smoke check before completing release verification.
- [ ] Configure the four isolated `TEST_*_DATABASE_URL` repository secrets and `TEST_FORBIDDEN_DEV_HOSTS` variable. Include the Neon hosts for development, staging and production in the forbidden list. The suite checks the endpoint pairs and database branch markers before writes and cleanup.
- [ ] For paid evals, set `ANTHROPIC_API_KEY`, `STOCKROOM_EVAL_READ_TOKEN` and `STOCKROOM_EVAL_READ_TOKEN_B` in the staging Environment. Set `STOCKROOM_EVAL_MODEL`, `STOCKROOM_EVAL_IMPORT_ID` and `STOCKROOM_EVAL_REPORT_ID` as staging variables. The copied runner requires 30/30 tool-choice and 8/8 connector cases. When the API key is unset, CI emits a warning and the release reviewer checks recorded manual staging eval evidence. Set `STOCKROOM_REQUIRE_PAID_EVALS=true` in GitHub variables to make a missing API key block the staging gate.

[GitHub deployment environments](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments) · [Cloudflare CI](https://developers.cloudflare.com/cf/ci/) · [Eval settings](evals/RUNNING.md)

### Cloudflare token and Worker secrets

Give each CI Environment its own account API token restricted to Account #3 with **Workers Scripts Write** (the dashboard's **Workers Scripts → Edit** permission). This permission covers Worker version upload and deployment, workers.dev routing, Workflow updates, and Queue consumer lookups and updates. The pipeline uses pre-provisioned binding IDs and `--no-provision`. It needs no Zone, D1, KV, Hyperdrive, or Workers AI permissions. [Worker deployments](https://developers.cloudflare.com/api/workers/deployments/methods/create/) · [workers.dev routing](https://developers.cloudflare.com/api/workers/legacy/scripts/subdomain/methods/create/) · [Workflow updates](https://developers.cloudflare.com/api/workflows/methods/update/) · [Queue consumer updates](https://developers.cloudflare.com/api/queues/consumers/methods/replace/)

Use the secret prompt in your own terminal with each environment's separate values. Select commands for the Worker and secret you intend to update.

```bash
npx cf workers secrets update BETTER_AUTH_SECRET --mode staging --worker learn-mcp-step-18-staging --type secret_text
npx cf workers secrets update REQUEST_STATE_HMAC_SECRET --mode staging --worker learn-mcp-step-18-staging --type secret_text
npx cf workers secrets update BETTER_AUTH_SECRET --mode production --worker learn-mcp-step-18 --type secret_text
npx cf workers secrets update REQUEST_STATE_HMAC_SECRET --mode production --worker learn-mcp-step-18 --type secret_text
```

Local Worker development uses the development binding set and locally migrated auth DB. The test mode is run by Vitest with isolated test database bindings and fresh local runtime state.

Set `STOCKROOM_WORKERS_DEV_SUBDOMAIN` in your shell before staging or production builds. Keep `STOCKROOM_ALLOW_UNPINNED_BUILD=1` limited to disposable dry checks. For an authorized direct release, use the corresponding named build followed by `npm run deploy:staging` or `npm run deploy:production`. The default `npm run deploy` refuses an ungated release unless invoked as `npm run deploy -- --allow-ungated`. Use the GitHub gate for routine releases.

## Prepare, stage and approve

- [ ] Choose a semantic version and write the changelog. Include client-visible tool, widget and OAuth changes, DB or binding changes, and any transition steps. Record the candidate Git SHA and last known-good Worker version and deployment IDs.
- [ ] Verify staging and production's own migration ledgers. Apply future schema changes in expand, deploy and contract phases. Keep both live Worker versions compatible with the same D1 and Neon schemas. Check Queue message format and Workflow step compatibility for work already in flight. Delay destructive migrations until the rollback window closes.
- [ ] Confirm the offline and guarded Neon jobs passed for the candidate SHA. CI builds staging once, deploys its matching Build Output and runs health, OAuth discovery and MCP authentication checks. Review the eval gate, staging smoke result and [cross-client checklist](CROSS_CLIENT_TEST_PLAN.md).
- [ ] For a bootstrap or full release, approve the `production` job for that SHA. CI builds once, deploys with `cf deploy --prebuilt --mode production` and records the smoke outcomes. Capture the actual Worker version and deployment ID from the deployment output or dashboard, next to the changelog.

## Roll out gradually

An ordinary `cf deploy` starts a 100% rollout of the new version. When a traffic split is active, Cloudflare prompts interactively or refuses in CI unless `--force` is supplied. Keep the full deploy job paused during a gradual rollout and use version uploads and explicit traffic allocations.

Use the full-deploy flow for first deployment and releases that change routes, Queue consumers, Workflow bindings or Durable Object lifecycle. For an approved, compatible code-only candidate, choose the gradual path before allowing the full production job to run. Rehearse against staging with its Worker name, mode and version IDs. Run the commands in Git Bash from this step folder with the approved account subdomain and `RELEASE_TAG` set to the semantic version.

```bash
npm run build:production
npx cf workers versions create --prebuilt --mode production --tag "$RELEASE_TAG"
npx cf workers deployments list --worker learn-mcp-step-18 --per-page 1
```

Set `PREVIOUS_VERSION` and `CANDIDATE_VERSION` to the recorded Worker version UUIDs. Run each command after the previous allocation passes the smoke and telemetry checks. Check the active deployment after each shift.

```bash
npx cf workers deployments create --worker learn-mcp-step-18 --strategy percentage \
  --versions "[{\"version_id\":\"$PREVIOUS_VERSION\",\"percentage\":90},{\"version_id\":\"$CANDIDATE_VERSION\",\"percentage\":10}]"

npx cf workers deployments create --worker learn-mcp-step-18 --strategy percentage \
  --versions "[{\"version_id\":\"$PREVIOUS_VERSION\",\"percentage\":50},{\"version_id\":\"$CANDIDATE_VERSION\",\"percentage\":50}]"

npx cf workers deployments create --worker learn-mcp-step-18 --strategy percentage \
  --versions "[{\"version_id\":\"$CANDIDATE_VERSION\",\"percentage\":100}]"
```

## Check telemetry and roll back

- [ ] Run the smoke script with the environment's settings and repeat the representative read-only client checks. Compare version-filtered request rate, 5xx rate, CPU, p95 latency and MCP application errors over comparable windows. Agree on acceptable thresholds from staging before shifting traffic.
- [ ] Filter `mcp_tool_call` by request ID, tool and version, including failure outcomes on HTTP 200. Inspect `stockroom.neon.connect` and `stockroom.neon.transaction`, Queue send and consume spans, retries and DLQ counts, and Workflow start and approval transitions. Check that query strings and raw invocation logs stay out of telemetry. [Observability guide](OBSERVABILITY.md)
- [ ] Roll back on a smoke failure, any tenant isolation failure, or a sustained regression over the threshold. Return all traffic to the last known-good version and re-run the smoke and telemetry checks. Record the incident window, deployment ID and recovery outcome. Rehearse this process in staging before production.

```bash
npx cf workers deployments create --worker learn-mcp-step-18 --strategy percentage \
  --versions "[{\"version_id\":\"$PREVIOUS_VERSION\",\"percentage\":100}]"
npx cf workers deployments list --worker learn-mcp-step-18 --per-page 1
npm run smoke -- production
```

A version rollback changes serving code and traffic. Handle schema or secret recovery, Queue and Workflow backlogs and trigger changes separately. If Cloudflare blocks rollback after an incompatible resource or Durable Object lifecycle change, restore compatible bindings or put a forward fix through the same release gate.

[Cloudflare version uploads](https://developers.cloudflare.com/cf/projects/#upload-a-version) · [Gradual deployments](https://developers.cloudflare.com/workers/versions-and-deployments/gradual-deployments/) · [Rollbacks](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)
