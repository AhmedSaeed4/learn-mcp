# Step 18 manual eval results

**Status** — Complete for Step 18 staging and production verification.

- Staging Worker — `learn-mcp-step-18-staging` (`https://learn-mcp-step-18-staging.ahmadmakesthings.workers.dev/mcp`, base Version `1085f4cf-0cd6-49cd-91f5-bd1ebd700519`; canary `6d651012-aef8-4788-acbf-ccf946caaf62` 90/10 split `b8be2459-b57f-4b84-9c93-063f568ac047`, rolled back 100% via `2b6d9d6b-ad02-478a-a50c-86ba0f3ce207`)
- Production Worker — `learn-mcp-step-18` (`https://learn-mcp-step-18.ahmadmakesthings.workers.dev/mcp`, Version `c6ab2d5c-d353-40ba-ad89-48ee41a7f401`)
- Date — `2026-12-11`
- Fixture companies and roles — Staging: `staging-food` (`eb6f6c05-4c54-40fa-baf6-6228f35584d3`, admin); Production: `production-kats` (`fe553df3-2b30-47c5-8124-ccc285307579`, admin)
- Paid eval status — `ANTHROPIC_API_KEY` unset (automated paid CI/CLI runner skips cleanly with exit `0`; manual verification completed across all three client surfaces below)

| Client | Environment & Tenant | Results & Evidence | Widgets, confirmations and fallback evidence |
| --- | --- | --- | --- |
| `claude.ai` (`Sonnet 5.5`) | Production (`production-kats`) | Prompt 1 & Prompt 2 passed (`find_products` returned `PROD-RICE25` after embedding load; `add_policy_document` confirmed `shipping-policy`; `search_sales_policy` cited `shipping-policy:1` at `0.58` and abstained on customs at `0.4178`; `create_order` declined cleanly; `clear_draft` & `submit_draft` confirmed -> `ORD-9CDC868F6CDD4D7427C7`; `bulk_import_orders` stopped at `IMPORT`; `start_sales_report` -> `approve_report` published) | All 4 widgets rendered (**Orders Table**, **Sales Chart**, **Order Form**, **Task Status** via `generate_sales_report`); `claude.png`, `claude-2.png` |
| `Claude Desktop` (Free plan, `Sonnet 5.5`) | Production (`production-kats`) | Native connector listed and ran `who_am_i`, `list_orders`, and `get_sales_summary` for `production-kats` | **Orders Table** rendered natively in Desktop (`claude-desktop.png`) |
| `ChatGPT web` (`GPT-6.2`) | Staging (`staging-food`) & Production (`production-kats`) | Staging: `18/18` tools executed, `0` errors, `3/3` confirmation gates stopped cleanly; `find_products` re-check passed (`PROD-RICE25`). Production: `14/14` tool calls passed (`0` errors), tenant verified (`production-kats` isolated from `staging-food`), `shipping-policy` cited, customs abstained | Two-call confirmations held on `create_order`, `clear_draft`, `bulk_import_orders`; `list_orders` / `generate_sales_report` ran cleanly (`chatgpt.png`) |

Notes:
- Initial `find_products` run before generating `@cf/baai/bge-m3` embeddings on the new `stockroom-part-3` Neon project correctly reported missing embeddings; after running `scripts/embed.ts` for both `staging-food` and `production-kats` (`3` policy docs, `12` passages, `16` product descriptions each), `find_products` matched `PROD-RICE25` in Claude Production, ChatGPT Staging, and ChatGPT Production.
- Protocol-only regressions (`403 insufficient_scope` read-only step-up, `jti` replay refusal, removed-member denial, and prompt-injection non-write) are covered by the **223/223** automated Vitest + Neon integration suite.
