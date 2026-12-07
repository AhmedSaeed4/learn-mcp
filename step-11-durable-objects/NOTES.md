Live `/mcp` URL: https://learn-mcp-step-11.mizustudio3.workers.dev/mcp

# Step 11: Per-User State with Durable Objects

- **Done when:** Each signed-in user gets their own private Durable Object that saves their draft order across messages, limits write tools to 20 calls per minute, clears old drafts after 24 hours, and works in both Claude and ChatGPT.
- **By the end I want to understand:** Why short-lived drafts and exact rate limits belong in Durable Objects instead of Neon or KV, and how each user's data stays locked to their verified company and user ID.

## What I Built
- Cloned Step 10's Neon database into `step-11` (branch 10 of 10 in my first Neon project) and set up Step 11 on a second Cloudflare account after hitting the 10-Hyperdrive free limit on my first account, so Steps 01–10 stay live and untouched.
- Added a `UserState` Durable Object (backed by SQLite so it works on Cloudflare Free) while keeping `/mcp` stateless (`createMcpHandler`), with every object named strictly from the verified company and user ID (`org:<orgId>:user:<userId>`), never from tool input.
- Added four draft order tools (`add_to_draft`, `view_draft`, `clear_draft`, `submit_draft`) so users can build an order over several messages and only save it into Neon when they submit.
- Added an exact 20-calls-per-minute write limit across all write tools with a clear wait message when exceeded, plus a 24-hour alarm that clears abandoned drafts.
- Added a submit lock and short receipt inside `UserState` (plus a deterministic order ID) so edits sent during submit don't get wiped and retries don't create duplicate orders — without needing any Neon table changes.

## Checks & Live Testing
- **Tests:** `npm run typecheck` (`0` errors), `11/11` unit tests, `9/9` tenancy/Durable Object unit tests, and `33/33` full integration tests all passed after fixing the edge cases found by two blind code reviews (`0` Critical, `0` High).
- **Live Testing:** Seeded company `kats` (`ba0078a2-998d-4fc4-89fd-7740a5c25755`) and tested live across **Claude** and **ChatGPT** signed in as the same user (`mizustudio3@gmail.com`):
  - **Claude:** Built a draft order across multiple messages (`claude-draft-1.png`, `claude-draft-2.jpg`) and hit the exact 20/min rate-limit error while `view_draft` kept working (`claude.png`).
  - **ChatGPT:** Opened the exact same draft started in Claude, added more units (`chatgpt-draft-1.png`, `chatgpt-draft-2.png`), submitted it to Neon (`ORD-B1CED4CB553385C5CC8C`, verified in `list_orders`, `chatgpt-submit.png`), and also hit the 20/min rate-limit error (`chatgpt.png`).

## Reflection
- **Learned:** A Durable Object gives each user one consistent place for their draft and call count across messages — even across Claude and ChatGPT at the same time — while the main `/mcp` server stays stateless.
- **Hard:** First we hit Cloudflare's 10-Hyperdrive free limit and had to move Step 11 to a second Cloudflare account; then in live testing Claude ran sequential calls too slowly (~84 seconds for 25 calls) to trip the 20/min limit, so running Claude and ChatGPT together crossed 20 writes in under a minute and proved the limit works.
- **Next on my own:** Move on to Step 12 (Background Work with Queues) and set up a second Neon project for future branches.
