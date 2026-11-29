# Step 02: Designing Good Tools Notes

- **Live MCP URL:** `https://learn-mcp-step-02.ahmedsaeed20026.workers.dev/mcp`
- **Done when:** Done when the four Stockroom notes tools (list_notes, get_note, create_note, and delete_note) save and read notes in Cloudflare’s shared NOTES storage with safety labels and helpful error messages, all automated tests and the bad-vs-good tool comparison are finished, and my live learn-mcp-step-02 link picks the right tool on all 5 test prompts in Claude and ChatGPT with claude.png, chatgpt.png, and NOTES.md saved.

## What I Built

I updated my Step 01 server into a Stockroom account-notes helper (`learn-mcp-step-02`) backed by Cloudflare’s shared `NOTES` storage:

- **`list_notes`**: Shows saved notes (newest first) with optional customer-name or tag filters and a short 100-character preview so lists stay tidy.
- **`get_note`**: Opens one note’s full text using its exact note ID.
- **`create_note`**: Saves a new note (customer name, title, full message, and a category tag like `pricing` or `sales-call`) and generates a unique ID.
- **`delete_note`**: Checks that a note exists first, then deletes it permanently.
- **Comparison example**: Added a deliberately messy `notes` tool in [`src/bad-tool-example.ts`](src/bad-tool-example.ts) (kept off the live server) and explained why the 4 clean tools work better in [`TOOL-DESIGN-COMPARISON.md`](TOOL-DESIGN-COMPARISON.md).

## Design Choices I Made

- **Stockroom note fields & preset tags (`account`, `title`, `body`, `tag`):** I structured notes around sales reps using 5 preset tags (`sales-call`, `follow-up`, `pricing`, `support`, `general`) so notes stay tidy now and plug into Step 03 later.
- **Short preview in `list_notes`, full text only in `get_note`:** I capped `list_notes` to a 100-character preview so lists stay short and Claude/ChatGPT clearly know when to open `get_note`.
- **Checking before deleting:** `delete_note` checks if a note ID actually exists before deleting, so missing IDs return a clear error instead of pretending the delete worked.
- **Keeping the bad tool off the live server:** I kept the messy `notes` example unregistered inside [`src/bad-tool-example.ts`](src/bad-tool-example.ts) so Claude and ChatGPT never accidentally pick it live.

## How the Core Requirements Work

- **Cloudflare `NOTES` storage (`Workers KV`) instead of temporary memory:** Cloudflare may run different copies of the app for different requests, so notes kept in temporary memory vanish between calls. Shared `NOTES` storage keeps notes saved across requests (with a brief sync delay across locations, which is fine for demo notes).
- **Safety labels (`readOnlyHint` & `destructiveHint`):** Marking `list_notes` and `get_note` as read-only lets AI apps run lookups smoothly, while marking `delete_note` as destructive makes them ask for confirmation first (seen in [`chatgpt.png`](chatgpt.png)).
- **Helpful errors:** Instead of crashing on missing IDs, tools return a clear hint telling the AI to check `list_notes` for valid IDs.

## Testing & Screenshots

- **Automated checks:** `npm run typecheck` (`0` errors) and `npm test` (`7/7` tests passed inside Cloudflare’s local simulator).
- **Live deploy:** Deployed `learn-mcp-step-02` separately on Cloudflare Workers Free alongside Step 01.
- **Claude ([`claude.png`](claude.png)):** Connected the live link and tested creating, listing, reading, error handling, and deleting—the screenshot shows Claude picking `create_note` for the Karachi Foods note.
- **ChatGPT ([`chatgpt.png`](chatgpt.png)):** Tested the same 5 prompts—confirmed helpful "Note not found" error recovery on a fake ID, retrieved full note details, and saw the delete confirmation popup (`Allow ChatGPT to use learn-mcp-step-02?`).

## How to Run, Test, and Deploy

Run these inside `step-02-tool-design/`:

- **Type-check:** `npm run typecheck`
- **Run tests:** `npm test`
- **Run locally:** `npm run dev` (`http://localhost:8787/mcp` and `/health`)
- **MCP Inspector:** `npx @modelcontextprotocol/inspector`
- **Deploy:** `npm run deploy`

## What I Learned in Step 02

- **The AI only sees tool names, descriptions, and input rules:** Claude and ChatGPT never read my code, so vague names or missing descriptions cause wrong tool picks. Comparing `bad-tool-example.ts` against the 4 clear tools made that obvious.
- **Helpful errors keep the chat moving:** When I tested a fake ID (`note_000000000000`) in ChatGPT, returning a clear "not found, use `list_notes`" hint made ChatGPT explain the mistake cleanly instead of breaking or guessing.
- **Checking what the AI sees matters:** During our polish checks, automated tests caught a reply-format mismatch in `delete_note`, and checking the rules sent to Claude/ChatGPT caught a missing length limit on the note body before I deployed.
- **Cloudflare `NOTES` storage takes a moment to sync:** Notes don't always appear the exact millisecond after saving across regions, which showed why a real database will help later in Step 05.
