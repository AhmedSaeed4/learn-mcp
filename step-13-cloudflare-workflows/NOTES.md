Live `/mcp` URL: https://learn-mcp-step-13.mizustudio3.workers.dev/mcp

# Step 13: Durable Jobs with Cloudflare Workflows

- **Done when:** Someone can start a year-end sales report with `start_sales_report`, get a report ID right away while a Cloudflare Workflow builds the report in saved steps and pauses to wait for approval, approve it with `approve_report` as a company admin, and watch it work in both Claude and ChatGPT.
- **By the end I want to understand:** How Workflows saves finished steps so long jobs survive restarts or redeploys, how `step.waitForEvent` pauses for human approval with zero CPU cost, and why the Workflow must re-check user permissions right before publishing.

## What I Built
- Set up fresh Step 13 resources on Cloudflare Account #2 (D1, KV, database links, and queues) plus a new Neon branch (`step-13`) and declared the `SalesReportWorkflow` (`learn-mcp-step-13-sales-report`) right inside the same Worker.
- Added the `reports` table in Neon (`0013_sales_reports.sql`) locked to each company with row-level security, plus a sorting index on `orders` so the Workflow can read a full year of sales cleanly in pages.
- Built `SalesReportWorkflow`, which reads a year of orders page by page, totals sales by month, product, and customer using exact cent math, saves the draft report, and pauses at `step.waitForEvent` for up to 7 days waiting for a manager's approval.
- Before publishing, the Workflow checks the database again to make sure the approver is still an admin and the person who started the report is still in the company — if either lost access while waiting, it refuses to publish with a clear reason.
- Added three MCP tools: `start_sales_report` (starts the run and returns the report ID right away), `get_report_status` (shows the current step, draft summary, or any refusal/error for that company only), and `approve_report` (admin-only button to wake up the paused Workflow and publish).

## Checks & Live Testing
- **Tests:** `npm run typecheck`, `22/22` unit tests, `9/9` tenancy unit tests, and `60/60` full integration tests passed after fixing all issues found by an independent blind review (`0` Critical, `0` High), including a literal mid-approval demotion test and a mid-run user removal test.
- **Live Testing:** Seeded company `kats` (`f4d63537-9e20-4712-9b1f-2f3d48e46746`) with 2025 sales data and tested the full workflow end to end:
  - **Claude (`claude.png`):** Started `f6f6140b-95bd-4036-8d0c-03222df1233e`, saw `awaiting_approval` at step `"waiting for manager approval"` with `published: false`, approved it, and saw `published` (`20` orders, `27` lines, `414` units, `8795.00` revenue, `1` cancelled order excluded, best month `2025-08`).
  - **ChatGPT (`chatgpt.png`, `chatgpt-2.png`):** Started `9ed4b4c0-f6be-4c54-b03c-561016295d3c` (`queued`), checked the draft (`awaiting_approval`, `published: false`), sent `report-approved`, and finished `published` with matching figures.

## Reflection
- **Learned:** Cloudflare Workflows lets a multi-stage job save every finished step and pause for a manager's approval without holding an MCP tool call open, while re-checking database permissions right before the final publish.
- **Hard:** Testing a real demotion right between approval and publish took extra care in the local test runner, and the blind review also spotted Free-plan CPU risk on big years plus orphaned rows if a run fails early — switching to per-page cent totals and tightening failure handling fixed all of them.
- **Next on my own:** Move on to Step 14 (Long-Running Work with Tasks).
