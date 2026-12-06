Live `/mcp` URL: https://learn-mcp-step-09.ahmedsaeed20026.workers.dev/mcp

# Step 09: Generative UI with MCP Apps

- **Done when:** Stockroom shows real interactive screens (an orders table, a sales chart, and an order form) right inside Claude and ChatGPT, keeps each company's data separate, and lets the user place an order from the form.
- **By the end I want to understand:** How one standard screen setup works in both Claude and ChatGPT without writing separate code for each app.

## What I Built
- Cloned Step 08's Neon database into `step-09` and set up fresh Cloudflare D1, KV, and dual Hyperdrives so Step 08 stays untouched.
- Added 3 interactive screens built with standard MCP Apps: an Orders Table (filter, sort, expand items, and load more), a Sales Chart (switch by month, product, or customer), and an Order Form (pick a customer and products, then submit a real order).
- Kept a plain-text fallback on every tool in case a client cannot show screens, and made sure every button click inside a screen re-checks the signed-in company.

## Checks & Live Testing
- **Tests:** `typecheck`, `7/7` widget/unit tests, `4/4` tenancy unit tests, and `22/22` full integration tests all passed after fixing all findings from the blind security audit (`0` Critical, `0` High).
- **Live in Claude & ChatGPT:** Seeded company `kats` (`4c613eb6-a2f0-42c1-be0b-a6ceb33e9631`) and verified all 3 interactive screens rendering live in both **Claude** (`claude.png`, `claude-chart.png`, `claude-form.png`) and **ChatGPT** (`chatgpt.png`, `chatgpt-chart.png`, `chatgpt-form.png`).
- **Defence video:** Pending (will add link later).

## Reflection
- **Learned:** Standard MCP Apps let one set of interactive screens work inside both Claude and ChatGPT while keeping the same company login and data rules.
- **Hard:** Keeping large order lists and long customer/product lists within the screen size limit without breaking "Load more" pagination or dropping a pre-selected customer, plus remembering to seed the fresh Step 09 company first.
- **Next on my own:** Explore Step 10 (Skills over MCP) and see how skills can be packaged and shared with AI tools.
