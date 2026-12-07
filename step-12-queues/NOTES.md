Live `/mcp` URL: https://learn-mcp-step-12.mizustudio3.workers.dev/mcp

# Step 12: Background Work with Queues

- **Done when:** Someone can paste a CSV of orders into `bulk_import_orders`, get an import ID right away while the queue saves valid rows in the background and skips bad rows with clear reasons, check progress with `get_import_status`, and see it work in both Claude and ChatGPT.
- **By the end I want to understand:** How queues run big jobs in small background batches without making the user wait, why background workers must be safe to repeat and re-check permissions, and when to use a Queue instead of a Workflow.

## What I Built
- Moved Step 12 to a new Neon project (`stockroom-part-2`) after filling all 10 free branches in the first project, and set up fresh Step 12 resources (D1, KV, database links, and two queues) on Cloudflare Account #2.
- Added `imports` and `import_rows` tables in Neon (locked to each company) so every import tracks progress and duplicate queue deliveries never create duplicate orders.
- Added `bulk_import_orders`, which checks the CSV, saves a new import record, splits rows into batches of 50 tagged with the signed-in user's company, puts them on `learn-mcp-step-12-order-imports`, and returns the import ID right away.
- Added the background queue worker (plus a dead-letter queue `learn-mcp-step-12-order-imports-dlq` for repeated failures): before writing each batch, it re-checks that the user is still an admin, saves valid orders, records clear reasons for bad rows, and stops if the user was removed or demoted.
- Added `get_import_status` so the user who started the import can see how many rows finished, how many failed, and why.
- **Note for later (file uploads):** Right now CSV text is pasted into the chat tool call, so it is capped at 128 KB / 1,000 rows. Once MCP clients support file uploads, `bulk_import_orders` can give the client a direct Cloudflare R2 upload link under `org:<orgId>:` instead of sending the whole file through chat.

## Checks & Live Testing
- **Tests:** `npm run typecheck`, `17/17` unit tests, `9/9` tenancy unit tests, and `44/44` full integration tests passed after fixing all issues found by an independent blind review (`0` Critical, `0` High).
- **Live Testing:** Seeded company `kats` (`45008982-a8f6-4aa6-b73e-ab97230ea3e0`) and tested a 5-row CSV with 3 good rows and 2 bad rows (`CUST-999` and `not-a-date`):
  - **Claude (`claude.png`):** Started `IMP-BA6B7D161A774717`, saw `queued` at first, then `completed_with_errors` (`3` imported, `2` failed, `0` pending) with exact reasons for both bad rows.
  - **ChatGPT (`chatgpt.png`):** Started `IMP-AE659EC234C84BE3` and finished `completed_with_errors` (`3` done, `2` failed).

## Reflection
- **Learned:** Queues let an MCP tool reply right away while large imports run safely in the background, as long as each message carries the real company info, re-checks permissions before writing, and avoids duplicates if delivered twice.
- **Hard:** My first Neon project ran out of its 10 free branches, so I had to set up a second Neon project (`stockroom-part-2`); the blind review also caught edge cases where failed batches or mid-import removals could leave rows stuck `pending`, which we fixed before deploying.
- **Next on my own:** Move on to Step 13 (Durable Jobs with Cloudflare Workflows).
