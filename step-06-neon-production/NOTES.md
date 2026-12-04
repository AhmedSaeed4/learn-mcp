Live `/mcp` URL: https://learn-mcp-step-06.ahmedsaeed20026.workers.dev/mcp

# Step 06: Production Neon, Hyperdrive & Row-Level Security

- **Done when:** Stockroom staff can page through orders, check sales summaries, and create new orders in Claude and ChatGPT, while the database itself stops one company from ever seeing or changing another company's rows.
- **By the end I want to understand:** Why Hyperdrive needs caching turned off, why company IDs should only be set for one transaction at a time, and which tests catch which security bugs.

## What I Built
- Cloned my Step 05 Neon database into a new `step-06` branch (so Step 05 stays working) and connected the live server through **Cloudflare Hyperdrive** with **query caching turned off** and no raw database URL saved on the Worker.
- Set up two database accounts: an owner account on my PC for setup changes only, and a restricted app account (`stockroom_app`) that cannot skip company rules or wipe tables.
- Kept `who_am_i` and `list_company_members` from Step 04, trimmed the Step 05 demo tools so the AI picks the right tool cleanly, and added 3 real Stockroom tools:
  - `list_orders` — filter orders and move page by page using a cursor.
  - `get_sales_summary` — total sales by month, product, or customer.
  - `create_order` — save a new order in one all-or-nothing step using the product's catalog price.

## Database Locks & 3 Planted-Bug Checks
- Turned on forced Row-Level Security on all 5 business tables so every read and write checks the signed-in company, and wrapped every tool call in one helper (`forTenant`) that sets the company ID for that single transaction only.
- Before deploying, I temporarily planted 3 bugs on the test branch to prove our tests catch all 3, then removed them:
  1. **Missing write lock (`WITH CHECK (true)`):** Caught by the two-company data matrix test — Company A couldn't read Company B's orders, but could insert a row into Company B's bucket until the write lock was restored.
  2. **Running a query outside `forTenant`:** Caught by the database failing closed and returning `0` orders instead of leaking another company's rows.
  3. **Forgetting `WHERE org_id` in code:** Normal app tests still passed because the database lock hid Company B's rows anyway, so only our separate owner-level (`BYPASSRLS`) query test caught Company B's order leaking out.

## Checks & Live Testing
- Typecheck and all 8 real-database tests passed against the Neon test branch through Hyperdrive, and a blind second-AI review caught missing test checks and local secret cleanup before deploy.
- Tested live in **Claude** (`claude.png`, `claude-summary.png`, `claude-create-order.png`) and **ChatGPT** (`chatgpt.png`, `chatgpt-summary.png`, `chatgpt-create-order.png`), and saw orders created in Claude immediately show up in ChatGPT.

## Reflection
- **Learned:** Hyperdrive reuses connections across different companies, so turning caching off and wiping the company ID after each transaction stops companies from ever seeing each other's data.
- **Hard:** All automated tests passed, yet live testing in Claude caught that page 2 failed because `nextCursor` wasn't shown in the text reply — fixing that and redeploying made both Claude and ChatGPT work cleanly.
- **Next on my own:** Keep testing every new tool live in Claude and ChatGPT right after deploying instead of only trusting automated tests.
