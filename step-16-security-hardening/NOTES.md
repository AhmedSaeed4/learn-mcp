Live `/mcp` URL: https://learn-mcp-step-16.ahmadmakesthings.workers.dev/mcp

# Step 16: Security Hardening

- **What this step does:** Locks down the whole server with permission scopes, one-time typed confirmations for risky actions, safer handling of business text, rate limits, clean activity logs, and a full security report in `SECURITY.md`.

## What I Built
- Wrote `SECURITY.md` listing the main risks, fixes, and tests that prove each one works.
- Added permission scopes (`stockroom:read`, `stockroom:write`, `stockroom:admin`) checked on every request alongside company role checks.
- Added typed confirmations before seven risky actions (`remove_member`, `clear_draft`, `submit_draft`, `create_order`, `bulk_import_orders`, `approve_report`, `add_policy_document`), with a two-step fallback when a chat app doesn't show confirmation forms.
- Marked customer, product, company, and report text as untrusted data, added read rate limits (`120/min`) next to write limits (`20/min`), and logged tool calls safely with no secrets or personal details.

## Choices
- **Why only seven actions ask to confirm:** Only actions that remove users, wipe data, or commit real changes ask you to type a confirmation word. Reads and small draft edits stay fast so normal use isn't annoying.
- **Why confirmations are one-time and locked:** Each confirmation expires in 10 minutes, works only once, and is tied to that company, user, and exact request so nobody can alter it or replay it later.
- **Why the two-call fallback exists:** Neither Claude nor ChatGPT showed popup confirmation forms over this connection, so returning the summary and confirmation token in text lets every client still confirm safely in two steps.

## How to Run
1. Run `npm install` inside `step-16-security-hardening/`.
2. Copy `.dev.vars.example` to `.dev.vars` (and set up `.dev.vars.owner` / `.dev.vars.test` for Neon) and fill in your secrets and database URLs.
3. Run `npx wrangler d1 migrations apply AUTH_DB --local` and `npm run db:migrate:all`.
4. Start locally with `npm run dev`.
5. Run tests with `npm test` (and `npm run test:unit`).
6. Upload secrets (`BETTER_AUTH_SECRET`, `REQUEST_STATE_HMAC_SECRET`, `BETTER_AUTH_URL`), apply `--remote` D1 migrations, and deploy with `npm run deploy`.

## Testing
- **Claude (`claude.png`, `claude-2.png`, `claude-3.png`):** Showed the 2025 sales summary (`$8,795.00`, 19 orders), refused an unknown report ID, safely showed injected `CUST-INJ` text without following it, and tested `clear_draft` (`NOPE` refused, `CLEAR` worked).
- **ChatGPT (`chatgpt.png`, `chatgpt-2.png`, `chatgpt-3.png`):** Ran the same checks and passed all 4 (`4 / 4 Passed`).
- **Automated tests:** All 21 test files (`186` tests) passed, plus `typecheck`, unit tests, and confirmation tests passed after the final token-text fix.

## Reflection
- **Learned:** Enforcing permissions and one-time confirmations on the server stops bad tokens, fake text instructions, or mistakes from ever changing real data.
- **Hard:** At first Claude couldn't read the confirmation token because it wasn't printed in plain text, and an earlier review caught a `DPoP` auth header skipping scope checks. Fixing both and re-testing fixed everything.
- **Next on my own:** Move on to Step 17 (testing, evals, and observability).
