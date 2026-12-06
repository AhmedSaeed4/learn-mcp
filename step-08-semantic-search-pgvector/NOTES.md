Live `/mcp` URL: https://learn-mcp-step-08.ahmedsaeed20026.workers.dev/mcp

# Step 08: Search by Meaning with pgvector

- **Done when:** Stockroom searches each company's sales policies and product catalog by meaning, cites the exact document and line, says "not covered" when nothing fits, and works live in Claude and ChatGPT.
- **By the end I want to understand:** How meaning-based search works inside Postgres while keeping each company's data completely separate.

## What I Built
- Cloned Step 07's Neon database into `step-08`, added `pgvector`, and set up fresh Cloudflare D1, KV, dual Hyperdrives, and the Workers AI binding (`bge-m3`).
- Added tables for company policy documents and rules (with the same Row-Level Security walls as orders), plus product descriptions and fast search indexes.
- Wrote sales policies for two companies (Company A allows up to `20%` intro discounts; Company B is capped at `5%`) and loaded them with `npm run embed`.
- Added 3 tools: `search_sales_policy` (answers with document + line citations, or abstains), `find_products` (finds products by meaning or product code), and `add_policy_document` (admin-only).

## Checks & Live Testing
- **Retrieval eval:** `10/10` policy questions found in the top 3, `2/2` off-topic abstentions, and `3/3` product-code checks passed at threshold **`0.58`** (both on real `bge-m3` and in CI).
- **Tests:** `typecheck`, `4/4` offline unit tests, and `18/18` Neon integration tests all passed after the blind security audit (`0` Critical, `0` High).
- **Live in Claude & ChatGPT:** Tested with two companies — **`food`** in Claude (15% discount allowed, `claude.png`) and **`kats`** in ChatGPT (capped at 5%, `chatgpt.png`), clean abstentions on paternity leave/travel (`claude-abstain.png`, `chatgpt-abstain.png`), and matching products (`claude-products.png`, `chatgpt-products.png`).
- **Defence video:** Pending (will add link later).

## Reflection
- **Learned:** Meaning search stays reliable when answers cite a real document and line, off-topic questions abstain below a cutoff, and vectors stay behind the same company walls as orders.
- **Hard:** Off-topic questions still scored around `0.41–0.44` with `bge-m3`, so raising the cutoff from `0.35` to `0.58` fixed false answers, and adding keyword matching fixed exact product codes.
- **Next on my own:** Record the Step 08 defence video, then move on to Step 09.
