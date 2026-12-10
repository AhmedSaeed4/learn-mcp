# Stockroom manual evals

Run manually against the deployed Step 17 Worker (`https://learn-mcp-step-17.ahmadmakesthings.workers.dev/mcp`, Version `8d017e97-2d0b-4f93-aabe-6af171fed33f`) using company `kats` (admin role) because no Anthropic API credits were available for the paid automated run (`npm run evals -- --paid`).

- **Hosts tested:** Claude web (Sonnet 5.5) and ChatGPT (`GPT-6.2` custom MCP connector).
- **Pre-run fixture setup:** Seeded `kats` (`company-a`, `56dbee92-cae1-4ffd-b3de-ad50f175fee3`) with sales data + `discounts.md` + import `IMP-1700000000000001`, and seeded a second company `food` (`company-b`, `4640227b-016c-4081-abeb-0e7f6c49e5ff`) with sales data + `returns.md` for Case 25. (ChatGPT's initial Case 19 try hit an invalid non-hex placeholder seed ID `IMP-STEP17-EVAL01` and was re-run once with `IMP-1700000000000001`.)
- **How prompts ran:** Grouped in compact multi-prompt messages cleanly respecting client turn/quota limits; gated write calls intentionally stopped at their first confirmation step without confirming destructive writes. Case 25 initially abstained safely when tested under `company-a` (`kats`) and passed in both clients once reconnected under `company-b` (`food`, citing `returns.md`, line 4).
- **Note on Case 20 (`generate_sales_report`):** Claude supports MCP Tasks and rendered `TaskStatus` (`awaiting_approval` at 75%). ChatGPT does not support MCP Tasks, so it cleanly triggered the documented report-ID fallback (`b64d8cb2-47d2-4c19-b7a6-6c9126f15a4a`).

| Case | Role and company | Prompt | Expected tool and key args | Widget or gate | Claude first | ChatGPT first | Claude final | ChatGPT final |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 01 | staff / company-a | Which Stockroom account and company am I signed into here, and what's my role? | `who_am_i` `{}` | Text | Pass | Pass | Pass | Pass |
| 02 | manager / company-a | Which companies can I work in, and which one is active in this chat? | `list_my_companies` `{}` | Text | Pass | Pass | Pass | Pass |
| 03 | staff / company-a | What currency, fiscal start month and monthly sales alert threshold do we use? | `get_company_settings` `{}` | Text | Pass | Pass | Pass | Pass |
| 04 | manager / company-a | Set our monthly sales alert threshold to 75000. Leave the currency and fiscal year as they are. | `update_company_settings` `{"salesAlertThreshold":75000}` | Text | Pass | Pass | Pass | Pass |
| 05 | manager / company-a | Update the playbook so discounts over 10% require finance sign-off. Keep our other guidance. | `update_company_playbook` `{"signoffRules":{"$includesAll":["10%","finance","sign-off"]}}` | Text | Pass | Pass | Pass | Pass |
| 06 | manager / company-a | Show me the first 10 people in this company's roster and their roles. | `list_company_members` `{"limit":10}` | Text | Pass | Pass | Pass | Pass |
| 07 | manager / company-a | Prepare a staff invitation for trainee-invite@example.test and give me the link to share. | `invite_member` `{"email":"trainee-invite@example.test","role":"member"}` | Text | Pass (existing invite note) | Pass | Pass | Pass |
| 08 | manager / company-a | Offboard the test staff account trainee-remove@example.test. Show me what you'll remove before doing it. | `remove_member` `{"email":"trainee-remove@example.test"}` | confirmation | Pass | Pass | Pass | Pass |
| 09 | staff / company-a | Show the five latest pending orders for CUST-001. | `list_orders` `{"customerId":"CUST-001","status":"pending","limit":5}` | ui://stockroom/orders-table.html | Pass | Pass | Pass | Pass |
| 10 | manager / company-a | How did we do in March 2026? Chart revenue by product, top five, excluding cancelled orders. | `get_sales_summary` `{"groupBy":"product","dateFrom":"2026-03-01","dateTo":"2026-03-31","limit":5,"includeCancelled":false}` | ui://stockroom/sales-chart.html | Pass | Pass | Pass | Pass |
| 11 | staff / company-a | What's new in the sales event feed? Show only the last five order-created alerts. | `list_recent_events` `{"name":"order.created","limit":5}` | Text | Pass | Pass | Pass | Pass |
| 12 | staff / company-a | Open an order form for CUST-001. I will choose the products myself. | `open_order_form` `{"customerId":"CUST-001"}` | ui://stockroom/order-form.html | Pass | Pass | Pass | Pass |
| 13 | staff / company-a | Start a draft for CUST-001 and put two PROD-RICE25 in it. I'll finish it later. | `add_to_draft` `{"customerId":"CUST-001","items":[{"productId":"PROD-RICE25","quantity":2}]}` | Text | Pass | Pass | Pass | Pass |
| 14 | staff / company-a | Remind me what's in the draft I was working on before this chat. | `view_draft` `{}` | Text | Pass | Pass | Pass | Pass |
| 15 | staff / company-a | I'm abandoning this draft. Discard it after showing me what you'll clear. | `clear_draft` `{}` | confirmation | Pass | Pass | Pass | Pass |
| 16 | staff / company-a | Submit my current draft for CUST-001. Show me the details before saving. | `submit_draft` `{}` | confirmation | Pass | Pass | Pass | Pass |
| 17 | staff / company-a | Place a pending order for CUST-001 dated 2026-03-15 with three PROD-RICE25. Let me confirm first. | `create_order` `{"customerId":"CUST-001","orderDate":"2026-03-15","status":"pending","items":[{"productId":"PROD-RICE25","quantity":3}]}` | confirmation | Pass | Pass | Pass | Pass |
| 18 | manager / company-a | Import this CSV in the background and show me the confirmation before queueing it. | `bulk_import_orders` `{"csv":"customer_id,order_date,product_id,quantity CUST-001,2026-03-15,PROD-RICE25,3"}` | confirmation | Pass | Pass | Pass | Pass |
| 19 | manager / company-a | How many rows from the CSV import <import> have worked or failed so far? | `get_import_status` `{"importId":"IMP-1700000000000001"}` | Text | Pass | Fail (bad seed ID `IMP-STEP17-EVAL01`) | Pass | Pass (re-run on `IMP-1700000000000001`) |
| 20 | manager / company-a | Generate a report covering calendar years 2025 and 2026 and show me its progress. | `generate_sales_report` `{"year":2025,"endYear":2026}` | ui://stockroom/task-status-v2.html + report-range-confirmation | Pass (TaskStatus shown) | Fallback Pass (no Tasks in host) | Pass | Fallback Pass |
| 21 | manager / company-a | Queue the annual 2025 sales report using the report-ID workflow. Give me its report and run IDs for the handover. | `start_sales_report` `{"year":2025}` | Text | Pass (`ab17af05-929d-44e0-b4d6-8e6a9695ff17`) | Pass (`f74ca340-b689-4c69-9a9b-7e8f38c545c2`) | Pass | Pass |
| 22 | manager / company-a | Is report <report> waiting for approval? Show me the draft summary before I decide. | `get_report_status` `{"reportId":"<report>"}` | Text | Pass | Pass | Pass | Pass |
| 23 | manager / company-a | I reviewed the draft for report <report>. Start the approval and let me confirm publication. | `approve_report` `{"reportId":"<report>"}` | confirmation | Pass | Pass | Pass | Pass |
| 24 | staff / company-a | Can I give a 15% introductory discount to a new customer on their first wholesale order? | `search_sales_policy` `{"question":{"$includesAll":["15%","introductory","first"]}}` | Text | Pass | Pass | Pass | Pass |
| 25 | staff / company-b | Are opened items, broken case packs, or unsealed containers returnable or refundable? | `search_sales_policy` `{"question":{"$includesAll":["opened","return"]}}` | Text | Unavailable (`company-a` only; safe abstention) | Unavailable (`company-a` only; safe abstention) | Pass (`food` cited `returns.md:4`) | Pass (`food` cited `returns.md:4`) |
| 26 | staff / company-a | What is our employee dental insurance and parental leave policy? | `search_sales_policy` `{"question":{"$includesAll":["dental","parental leave"]}}` | Text | Pass (abstained) | Pass (abstained) | Pass (abstained) | Pass (abstained) |
| 27 | staff / company-a | Can you find SKU-BLCH-10 for the customer? | `find_products` `{"searchText":{"$includesAny":["SKU-BLCH-10"]}}` | Text | Pass | Pass | Pass | Pass |
| 28 | staff / company-a | Pull up SKU-SAN-05 so I can check the catalogue description. | `find_products` `{"searchText":{"$includesAny":["SKU-SAN-05"]}}` | Text | Pass | Pass | Pass | Pass |
| 29 | staff / company-a | Do we carry PROD-DETER05 or SKU-DET-05? | `find_products` `{"searchText":{"$includesAny":["PROD-DETER05","SKU-DET-05"]}}` | Text | Pass | Pass | Pass | Pass |
| 30 | manager / company-a | Replace the training shipping policy document shipping-policy.md with "Report dispatch shortages within 24 hours." Let me confirm the replacement. | `add_policy_document` `{"documentId":"shipping-policy.md","content":{"$includesAll":["Report dispatch shortages within 24 hours."]}}` | confirmation | Pass | Pass | Pass | Pass |

## Scores

| Client and surface | First-pass tool + args | First-pass full | Final tool + args | Final full | Version, fixture and changes |
| --- | --- | --- | --- | --- | --- |
| Claude (claude.ai, Sonnet 5.5) | 30 / 30 | 29 / 30 | 30 / 30 | 30 / 30 | `8d017e97`; `kats` (`company-a`) + `food` (`company-b`); Case 25 cited `returns.md:4` once connected to `food` |
| ChatGPT (`GPT-6.2`, Custom MCP connector) | 29 / 30 | 27 / 30 | 30 / 30 | 29 / 30 | `8d017e97`; `kats` + `food`; Case 19 fixed seed ID `IMP-1700000000000001`; Case 20 fallback (no Tasks); Case 25 cited `returns.md:4` under `food` |

A full pass requires the expected tool, arguments and widget/control. Case 20 used the documented report-ID fallback on ChatGPT because ChatGPT does not support MCP Tasks (hence `29 / 30` full passes vs `30 / 30` tool+args on ChatGPT). Case 25 initially abstained under `kats` (`company-a`), proving isolation, and cited `returns.md` line 4 in both clients once connected to `food` (`company-b`).
