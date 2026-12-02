# Step 04: Adding Sign-In, Companies, and Isolation Notes

- **Live MCP URL:** `https://learn-mcp-step-04.ahmedsaeed20026.workers.dev/mcp`
- **Project Defence Video:** https://drive.google.com/drive/folders/1IiSBHslYmMUXy0VoaRmLU_TAzMo26ijN?usp=sharing
- **Done when:** Claude and ChatGPT sign in with email and password, each new user gets a personal company, every user sees only their own notes (including saved `note://` links and summaries), regular members are blocked from `list_company_members`, all isolation tests and GLM’s blind check pass, and I record my 5-minute defence video.

## What I Built

I built on my Step 03 Stockroom server (`learn-mcp-step-04`) so `/mcp` now sits behind **Better Auth** OAuth sign-in, backed by a separate **Cloudflare D1** login database (`learn-mcp-step-04-auth`):

- **Sign-In & Consent Screens ([`src/auth/pages.ts`](src/auth/pages.ts)):** Hosted Email + Password sign-in/sign-up (`/login`) with an optional **Company Name** box, plus an authorization popup (`/consent`) showing the connecting app, company, and requested permissions.
- **Companies & Roles ([`src/auth/better-auth.ts`](src/auth/better-auth.ts)):** Every user gets an initial company on first sign-up (`admin` or `member` roles only), and `/mcp` verifies their session and current company role in D1 on every request.
- **Per-User & Per-Company Notes ([`src/notes/store.ts`](src/notes/store.ts)):** `list_notes`, `get_note`, `create_note`, `delete_note`, `note://{id}` links, and `summarize_notes` all lock notes under `org:<orgId>:user:<userId>:note:<noteId>` using only the verified login pass—never tool arguments.
- **`who_am_i` (all signed-in users):** Shows the caller’s verified account (`name`, `email`, `userId`), active company, and live role inside chat.
- **`list_company_members` (admin only):** Lists members of the caller’s active company and returns a clear `403 Forbidden` error for regular `member` users.

## Design Choices I Made

- **Added optional Company Name on Sign-Up + `who_am_i` tool:** The first AI plan only auto-generated `"<Name>'s Company"` defaults and gave admins `list_company_members`, leaving normal members unable to check which company or role they signed into. Adding an optional Company Name field (keeping 1 company per sign-up with a unique random slug suffix so duplicate user or company names never clash) plus `who_am_i` makes multi-company login immediately clear for everyone.
- **Started with Email + Password (parked social buttons & optional `#9` SSO):** Built-in Email + Password lets any small Stockroom customer company sign up and start using notes right away without needing Google, GitHub, or an enterprise IT system (while Better Auth stays ready to add `#9` SSO later).

## Independent Review, Testing & Screenshots

- **Automated checks:** `npm run typecheck` (`0` errors) and `npm test` (`11/11` passed inside Cloudflare’s local simulator), covering discovery, real signed wrong-audience/expiry/foreign-company tokens, same-name user & company isolation, `who_am_i`, `list_company_members` role checks, sign-out refresh revocation, and stale-company consent recovery.
- **Second-AI blind reviews (`GLM`):** Audited `step-04-auth/` cold twice without seeing earlier grades (`7.5/10` initial + post-refactor checks) and caught key hardening items—stopping cross-tenant `list_changed` pings, separating verified `client_id` domain from unverified website URLs on `/consent`, closing refresh tokens on sign-out, repairing stale active companies before consent lookup, blocking unverified team invites, and real JWKS-signed negative tests—all fixed and re-verified (`11/11`).
- **Local MCP Inspector (`http://localhost:8787/mcp`):** Tested Sign-Up, `/consent`, OAuth connection, and `who_am_i` in Chrome before deploying.
- **Claude ([`claude.png`](claude.png), [`claude-login.png`](claude-login.png), [`claude-consent.png`](claude-consent.png), [`claude-connect.png`](claude-connect.png)):** Signed up for a new `indus.lcc` company using `CIMD` (`claude.ai` client ID metadata), saw an empty notes list, and saved a Lahore Mart note.
- **ChatGPT ([`chatgpt.png`](chatgpt.png)):** Signed up as a separate user in company `food`, saw an empty list (`Claude's notes stayed hidden`), and checked my account, saved note, and company members.

## How to Run, Test, and Deploy

Run inside `step-04-auth/`:

- **Type-check & tests:** `npm run typecheck && npm test`
- **Local setup:** copy `.dev.vars.example` to `.dev.vars` (set a 32+ char `BETTER_AUTH_SECRET`), run `npx wrangler d1 migrations apply learn-mcp-step-04-auth --local`, then `npm run dev`
- **Remote deploy:** run `npx wrangler d1 migrations apply learn-mcp-step-04-auth --remote`, set `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL` via `npx wrangler secret put`, then `npm run deploy`

## What I Learned in Step 04

- **Verified login passes plus fresh database checks keep roles honest:** Tokens prove who signed in and which company they approved, while checking D1 on every `/mcp` call guarantees removals, demotions, and sign-outs take effect immediately.
- **Privacy means watching metadata, not just note bodies:** Blind review caught that even an unverified consent label or a cross-company `"list changed"` ping is a trust leak once multiple companies share one server.
- **KV listing has a short sync delay:** Querying `list_notes` in the exact same millisecond after `create_note` briefly returned empty in Claude before catching up a moment later, showing why real business data moves to Postgres in Step 05.
