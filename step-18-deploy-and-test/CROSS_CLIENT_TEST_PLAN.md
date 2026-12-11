# Step 18 cross-client test plan

Use equivalent disposable company A and company B fixtures across clients, with separate data per environment. Run the checklist against staging before release. After release, repeat sign-in, tool discovery, and representative read-only widget checks on production. Record timestamp, Worker version, client/version, observed tool and widget, result, request ID, and a redacted screenshot where useful. Record documented host limitations and observed fallbacks separately from passes.

- [x] **claude.ai.** Connected production HTTPS `/mcp` (`https://learn-mcp-step-18.ahmadmakesthings.workers.dev/mcp`, `production-kats`) and verified read, write, confirmation, and widget paths (`claude.png`, `claude-2.png`).
- [x] **Claude Desktop.** Connected natively on the Free plan (`production-kats`) and verified `who_am_i`, `list_orders` (**Orders Table**), and `get_sales_summary` (`claude-desktop.png`).
- [x] **ChatGPT web.** Connected both Staging (`learn-mcp-step-18-staging`, `staging-food`) and Production (`learn-mcp-step-18`, `production-kats`), verifying isolation between environments, two-call confirmation stops, policy search, and tool calls (`chatgpt.png`).
- [ ] Full manual two-company disconnect/reconnect + removed-member protocol matrix in client UIs (partially verified live between `staging-food` and `production-kats`; full multi-tenant removal & step-up isolation verified in automated `npm test` `223/223`).

[Claude custom connectors](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) | [mcp-remote](https://github.com/punkpeye/mcp-remote) | [ChatGPT custom MCP servers](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)

## Security regressions

- [ ] Read-only token `403 insufficient_scope` + step-up re-authorise in MCP Inspector / client UI *(verified automatically in Vitest `tokens-scopes.test.ts`; manual Inspector step-up left unchecked)*.
- [ ] Single-use sealed confirmation `jti` replay in MCP Inspector *(verified automatically in Vitest `confirmations.test.ts` + offline tests; live decline on `create_order` & confirm on `clear_draft`/`submit_draft`/`add_policy_document`/`approve_report` verified in Claude & ChatGPT)*.
- [ ] Correlating individual live client request IDs to `mcp_tool_call` log lines *(verified automatically in `audit.test.ts`; live client responses omitted request IDs in chat summaries)*.
- [ ] Synthetic imported-data prompt-injection check in live client UI *(verified automatically in `injection.test.ts`)*.

## Tools and widgets

- [x] `who_am_i` and `list_my_companies` show the active identity and permitted companies (`claude.ai`, `Claude Desktop`, `ChatGPT` Staging + Production).
- [x] `get_company_settings` reads current settings; `update_company_settings` changed `salesAlertThreshold` to `75000` and restored `1000` in `claude.ai` (`get_company_settings` also verified in `ChatGPT`).
- [x] `list_orders` renders the **Orders Table** (`claude.ai`, `Claude Desktop`, and `ChatGPT` tool execution verified).
- [x] `get_sales_summary` renders the **Sales Chart** in `claude.ai` and executes cleanly in `Claude Desktop` & `ChatGPT`.
- [x] `find_products` returns `PROD-RICE25` after embedding sync; `search_sales_policy` cites `shipping-policy` line 1 and abstains for `"What is our international customs tariff?"` in `claude.ai` and `ChatGPT`.
- [x] `open_order_form` renders the **Order Form** (`claude.ai`) / returns tenant choices (`ChatGPT`); `create_order` stopped/declined safely without saving in `claude.ai` and `ChatGPT`.
- [x] `add_to_draft` and `view_draft` retained `PROD-RICE25` quantities across turns; `clear_draft` confirmed (`CLEAR`); rebuilt draft and confirmed `submit_draft` (`SUBMIT` -> `ORD-9CDC868F6CDD4D7427C7`) in `claude.ai` (`add_to_draft`, `view_draft`, and `clear_draft` confirmation gate also verified in `ChatGPT Staging`).
- [x] `bulk_import_orders` requested `IMPORT` confirmation cleanly in `claude.ai` and `ChatGPT Staging` (stopped before queueing).
- [x] `start_sales_report`, `get_report_status`, and `approve_report` progressed to `published` in `claude.ai` (`start_sales_report` + `get_report_status` verified in `ChatGPT`).
- [x] `generate_sales_report` opened the **Task Status** widget (`awaiting_approval`) in `claude.ai` and executed cleanly in `ChatGPT`.
- [x] `list_recent_events` executed cleanly in `claude.ai`, `ChatGPT Staging`, and `ChatGPT Production`.
- [x] `update_company_playbook` updated `signoffRules` in `claude.ai`.
- [x] `add_policy_document` requested confirmation (`shipping-policy` / `staging-returns`) and indexed into semantic search (`claude.ai` & `ChatGPT Staging`).
- [x] `invite_member` and `list_company_members` verified in `claude.ai` (`list_company_members` also verified in `ChatGPT Staging`; `remove_member` kept gated & covered by `npm test` without deleting the only admin).

## Evidence and client differences

- [x] Verified widgets and fallbacks across `claude.ai` (all 4 inline widgets), `Claude Desktop` (`Orders Table` inline), and `ChatGPT` (`Staging` `18/18` + `find_products` re-check, `Production` `14/14`).
- [x] Saved redacted production screenshots `claude.png`, `claude-2.png`, `claude-desktop.png`, and `chatgpt.png`, recorded results in `evals/manual-results.md`, and documented choices in `NOTES.md`.
