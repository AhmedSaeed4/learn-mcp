Live /mcp URL: https://learn-mcp-step-17.ahmadmakesthings.workers.dev/mcp

## What I Built

- Ported Step 17 from Wrangler to the new Cloudflare CLI (`cf` 1.0) with `cloudflare.config.ts` and Cloudflare's Vitest runtime (`config: true`), keeping all Step 16 security controls intact.
- Expanded the Vitest suite to cover every tool, resource, prompt check, widget bundle, Durable Object, queue + dead-letter queue, workflow, task, event, and offline + live Neon tenant isolation (`208` passing tests across `25` files).
- Added a 30-prompt eval set (`evals/prompts.json`) covering all 26 tools, built `npm run evals` (with a zero-cost skip path when no Anthropic key is present), sharpened overlapping tool descriptions, and recorded manual results from both Claude and ChatGPT (`evals/manual-results.md`).
- Added structured JSON logs for every tool and extension call, turned on Cloudflare Workers Logs and Traces (`redactQueryString: true`), added custom spans around Neon queries, queues, and workflows, and documented how to debug live calls in `OBSERVABILITY.md`.
- Wrote our server boundary rules in `ARCHITECTURE.md`, enforced them with `scripts/check-architecture.sh`, and added `.github/workflows/step-17-ci.yml` to run checks automatically on every push.

## Choices

- **Manual evals instead of paid API credits:** I had no Anthropic API key or credits, so `npm run evals` skips paid calls cleanly without making network requests. I wrote the full script as required and ran all 30 prompts by hand in Claude and ChatGPT instead.
- **Keeping existing tool names compatible:** Instead of renaming `start_sales_report` or `add_policy_document`, I kept their names unchanged so older flows keep working, and clarified their descriptions so the model knows when to pick `generate_sales_report` vs `start_sales_report` and how "what's new?" differs across events, orders, and sales summaries.
- **Moving to `cf` 1.0 and 100% staging observability:** Converting `wrangler.jsonc` to `cloudflare.config.ts` aligned Step 17 with the updated bootcamp standard, and 100% sampling with query-string redaction makes every staging tool call traceable without exposing OAuth parameters or user arguments.

## Architecture Check Failure Proof

When I temporarily added a direct `import ... from "pg"` to `src/tools/find-products.ts` (and reverted it right after), `bash scripts/check-architecture.sh` exited with `1` and printed:

```text
$ bash scripts/check-architecture.sh
A1 src/tools/find-products.ts:1 Only src/db/client.ts may import the Postgres driver.
```

## How to Run

1. Open `step-17-testing-and-observability/` and run `npm install`.
2. Copy `.dev.vars.example` to `.dev.vars`, `.dev.vars.owner`, and `.dev.vars.test` with your secrets and separate dev/test Neon URLs.
3. Apply local D1 migrations (`npx cf d1 migrations apply 9372ab83-f783-4469-8e00-0c93e95963a2 --local --dir ./migrations`) and Neon migrations (`npm run db:migrate:all`).
4. Run `npm run dev` to start locally, `bash scripts/check-architecture.sh` for boundary checks, `npm test` for the full suite, and `npm run deploy` (`cf deploy`) to publish.

## Testing & Verification

- **Architecture & build:** `bash scripts/check-architecture.sh` (`A1–A5`), `npm run typecheck`, `npx cf build`, and `npx cf deploy --prebuilt --dry-run` all passed cleanly.
- **Automated tests & CI:** `npm test` passed **208 / 208** tests across **25** files (`88` unit, `52` tenancy-unit, and full Neon/Workers integration + cross-tenant checks), and **GitHub Actions (`Step 17 CI`)** passed green on push (`ci-pass.png`). `npm run eval:retrieval` scored `10/10` top-3 hits and `2/2` abstentions offline. `npm run evals` skipped cleanly with exit `0` because `ANTHROPIC_API_KEY` was unset.
- **Live clients & traces:** Tested in Claude (`30/30` full pass across `kats` and `food`; `OrdersTable`, `SalesChart`, and `TaskStatus` widgets rendered, and Case 25 cited `returns.md:4`) and ChatGPT (`29/30` -> `30/30` tool choices, `29/30` full pass with Case 20 using the documented non-Tasks fallback and Case 25 citing `returns.md:4` under `food`). Cloudflare Observability captured real `POST /mcp` traces with D1, `UserState` DO, `stockroom.neon.transaction`, and `stockroom.workflow.status` spans (`cf-trace.png`).

## Reflection

- I learned how much easier debugging becomes when every MCP tool call writes a clean JSON log line and traces connect Cloudflare Workers straight into Neon and Workflows.
- Setting up the manual 30-prompt evals without an Anthropic API key and dealing with ChatGPT lacking MCP Tasks was tricky at first, so batching the prompts neatly and checking the fallback paths carefully got me through both clients cleanly.
- Next I will learn how to promote this setup into separate staging and production environments with CI deploy gates in Step 18.
