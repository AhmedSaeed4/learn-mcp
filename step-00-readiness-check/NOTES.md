# Step 00: Readiness Check Notes

## Setup and Tool Versions

Checked on 2026-11-27 (completed 2026-11-28, Windows, free-plan local workflow):

- **GitHub fork:** `https://github.com/AhmedSaeed4/learn-mcp` (synced with `panaversity/learn-mcp` on `main`)
- **Node.js (`node --version`):** `v24.22.3` (updated from `v22.21.1` via `nvm`)
- **npm (`npm --version`):** `11.19.1`
- **Git (`git --version`):** `git version 2.43.0.windows.1`
- **Wrangler (`npx wrangler --version`):** `4.169.0`

## Bootcamp Helper Guides (Skills)

All three guides live in `.claude/skills/` and are ready to use:

- `build-mcp-server`: Helps plan and build the online service that gives an AI assistant safe tools and information to use.
- `build-mcp-app`: Helps build interactive screens—like forms, pickers, and charts—that show up right inside the chat.
- `build-mcpb`: Packages a helper tool into one installable file when it has to run directly on a user's own computer instead of online.

## Readiness Checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Yes (fork cloned and synced; commit, `step-00-done` tag, and push next in GitHub Desktop) | No extra reading needed (passed check) |
| 2. The terminal | Yes (all 4 tool versions pass; confirmed temporary window variables do not carry over to new windows) | No extra reading needed (passed check) |
| 3. Reading TypeScript | Yes (correctly explained whole-number validation, waiting for web replies with `await`, and `404` handling) | Reviewed the linked TypeScript sections (13.1, 13.3, 13.6, 14.2, 14.4, 14.5, 14.8, 14.9) briefly to refresh my memory before passing |
| 4. HTTP, JSON and APIs | Yes (live GitHub check returned `200 OK` and `"default_branch": "main"`; confirmed `404` for missing pages and login token headers) | No extra reading needed (passed check) |
| 5. SQL basics | Yes (confirmed `Karachi Foods` with total `500` after filtering and grouping, plus primary/foreign key link) | Reviewed the linked SQL sections (19.2, 19.3) briefly to refresh my memory before passing |
| 6. Keeping secrets safe | Yes (confirmed `.dev.vars` locally, `wrangler secret put` online, and rotating leaked keys first) | No extra reading needed (passed check) |
| 7. Working with an AI helper | Yes (repo guides ready, never commit/push rule active, confirmed online remote server fits Claude and ChatGPT) | No extra reading needed (passed check) |
