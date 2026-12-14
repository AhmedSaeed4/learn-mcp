Live /mcp URL: https://learn-mcp-step-18.ahmadmakesthings.workers.dev/mcp

Staging (for testing) - https://learn-mcp-step-18-staging.ahmadmakesthings.workers.dev/mcp

## What I Built

- Updated `cloudflare.config.ts` to use `cf` 1.0 modes (`development`, `test`, `staging`, and `production`) so Staging (`learn-mcp-step-18-staging`) and Production (`learn-mcp-step-18`) run as completely isolated Workers with their own D1, KV, dual Hyperdrives, Queues + DLQs, Workflow, Durable Objects, and Worker secrets.
- Added `.github/workflows/step-18-ci.yml` to run architecture checks, typecheck, offline unit/tenancy/retrieval suites, and guarded Neon tests on every push, auto-deploy Staging with `cf build` + `cf deploy --prebuilt`, run optional evals, and require manual approval on the `production` GitHub Environment before deploying Production.
- Added `RELEASE.md` (versioning, gradual traffic shifting, rollback commands, and Cloudflare telemetry checks) and `CROSS_CLIENT_TEST_PLAN.md`, and ran a real practice canary rollout (`90/10`) and `100%` rollback drill on Staging.
- Tightened `scripts/smoke.ts`, `scripts/evals.ts`, and `cloudflare.config.ts` so remote builds fail closed unless `STOCKROOM_WORKERS_DEV_SUBDOMAIN` is set, `/health` reports the Worker name, and smoke/eval scripts check token expiry, audience, and SSE responses cleanly.

## Choices

- **Separate `.workers.dev` URLs instead of a custom domain:** I do not own a custom domain on Cloudflare's free plan, so Staging (`learn-mcp-step-18-staging.ahmadmakesthings.workers.dev`) and Production (`learn-mcp-step-18.ahmadmakesthings.workers.dev`) deploy as separate `.workers.dev` Workers with pinned `BETTER_AUTH_URL` origins.
- **Third Neon project (`stockroom-part-3`) for Step 18:** Project #2 was at 9/10 branches, so I created a free third Neon project (`stockroom-part-3`) with isolated `step-18-staging` and `step-18-production` branches while keeping earlier graded branches untouched.
- **Skip-safe CI paid evals + manual cross-client verification:** Without an `ANTHROPIC_API_KEY` balance, CI emits a warning and skips paid connector runs safely unless `STOCKROOM_REQUIRE_PAID_EVALS=true` is set, while full manual runs were completed on `claude.ai`, `Claude Desktop`, and `ChatGPT`.
- **Solo-fork production approval setting:** `RELEASE.md` explicitly notes leaving `Prevent self-review` unchecked on a solo repository so the owner can approve the `production` Environment gate without deadlocking.

## Practice Rollback Proof (Staging)

- Deployed Staging base Version `1085f4cf-0cd6-49cd-91f5-bd1ebd700519` and verified smoke checks.
- Uploaded canary Version `6d651012-aef8-4788-acbf-ccf946caaf62`, shifted `90/10` traffic (`b8be2459-b57f-4b84-9c93-063f568ac047`), verified smoke checks, then rolled back `100%` to `1085f4cf-0cd6-49cd-91f5-bd1ebd700519` (`2b6d9d6b-ad02-478a-a50c-86ba0f3ce207`) and verified smoke checks again.
- Production is live on Version `c6ab2d5c-d353-40ba-ad89-48ee41a7f401` (`https://learn-mcp-step-18.ahmadmakesthings.workers.dev/mcp`).

## How to Run

1. Open `step-18-deploy-and-test/` and run `npm install`.
2. Copy `.dev.vars.example` to `.dev.vars`, `.dev.vars.owner`, and `.dev.vars.test` with local secrets and separate dev/test Neon branches.
3. Apply local D1 migrations (`npx cf d1 migrations apply b14e9b6b-65ab-49fa-bb0b-9f87be97ffd5 --local --dir ./migrations`) and Neon migrations (`npm run db:migrate:all`).
4. Run `npm run dev` locally, `npm test` for the full suite, and `npm run build:staging` / `npm run deploy:staging` or `npm run build:production` / `npm run deploy:production` (or push to `main` for the gated CI pipeline).

## Testing & Verification

[GitHub run #2](https://github.com/AhmedSaeed4/learn-mcp/actions/runs/48817941979) passed the offline and database tests, then deployed to staging and production. [View the deployment screenshot](deployment.png).

- **Automated checks:** `bash scripts/check-architecture.sh` (`A1–A5`), `npm run typecheck`, Staging and Production `cf build` + `--dry-run`, `eval:retrieval` (`10/10` + `2/2`), `npm run evals` (clean skip), and **223 / 223** Vitest tests across **26** files (`108` unit, `56` tenancy-unit, plus full Neon integration) all passed.
- **Live cross-client verification:** `claude.ai` Production (`production-kats`, `claude.png`, `claude-2.png`) rendered all 4 widgets and tested confirmations/search/reports; `Claude Desktop` Free plan (`claude-desktop.png`) connected natively and rendered the Orders Table; `ChatGPT` passed Staging (`18/18` + `find_products`) and Production (`14/14`, `chatgpt.png`). Full results are in `evals/manual-results.md`.

## Reflection

- I learned why staging and production must each have their own database branch, KV, D1, Hyperdrives, and secrets so live tests never leak into production users.
- When my first live tests showed `find_products` returning empty results because the new Neon project had not been embedded yet, I generated real Workers AI embeddings for both environments and re-tested across all clients cleanly.
- Next I will build the intent-driven generative sales dashboard in Step 19.
