Live `/mcp` URL: https://learn-mcp-step-10.ahmedsaeed20026.workers.dev/mcp

# Step 10: Skills over MCP

- **Done when:** Stockroom shares a standard monthly sales review playbook for everyone plus a private custom playbook for each company, keeps company settings separate, and lets an admin update their company's rules safely.
- **By the end I want to understand:** How an online server can ship playbooks alongside its tools, keep one company's rules hidden from another, and still work in apps that only use regular tools.

## What I Built
- Cloned Step 09's Neon database into `step-10` and set up fresh Cloudflare D1, KV, and dual Hyperdrives so Step 09 stays untouched.
- Added a shared `monthly-sales-review` playbook that guides the AI to pull sales summaries, recent orders, charts, and recommendations without holding any company-specific data.
- Added a private per-company `company-playbook` built from each company's saved sales targets, product terms, and sign-off rules, marked as private so no shared cache leaks one company's rules to another, and kept admin-written text strictly as quoted data.
- Added an admin-only `update_company_playbook` tool (blocking regular members) that updates the company's rules and triggers re-approval when the playbook changes.
- Cleaned up tool descriptions so single-tool rules stay on each tool (even if a client does not load skills) while multi-step review workflows live in the playbook.

## Checks & Live Testing
- **Tests:** `typecheck`, `11/11` unit tests, `4/4` tenancy unit tests, offline retrieval check (`10/10` hits, `2/2` abstentions), and `27/27` full integration tests all passed after fixing all findings from the blind security audit (`0` Critical, `0` High).
- **Live Testing & Client Support:** Seeded company `kats` (`8da35074-5e47-41ae-9879-31ec50706779`) and tested both playbooks live.
  - **MCP Inspector:** Verified both `monthly-sales-review` and `company-playbook` in the **Skills** tab (`0` errors, `0` warnings, with SHA-256 digests) (`inspector-skills.png`).
  - **Claude:** `claude.ai` did not auto-trigger the beta skill approval popup on its own, so we asked Claude to read both `skill://` files directly and follow them — after reading them, it pulled company settings, policy search, charts, orders, updated the company playbook, and reviewed sales against the new rules (`claude.png`, `claude-playbook-update.png`, `claude-playbook-review.png`).
  - **ChatGPT:** ChatGPT has only partial beta support and does not load Skills over MCP yet, so it ran the monthly sales review, updated the company playbook, and reviewed sales cleanly using Stockroom's regular tools and widgets (`chatgpt.png`, `chatgpt-playbook-update.png`, `chatgpt-playbook-review.png`).

## Reflection
- **Learned:** Tools tell the AI what actions it can take, while skills teach it the step-by-step way to combine those tools — and keeping admin settings as quoted private data prevents company text from acting like instructions.
- **Hard:** Catching and fixing how database errors behaved when loading skills so a database outage never leaks internal details or breaks the rest of the server's tool and widget lists.
- **Next on my own:** Explore Step 11 (Per-User State with Durable Objects) and see how user-level memory fits alongside company-level data.
