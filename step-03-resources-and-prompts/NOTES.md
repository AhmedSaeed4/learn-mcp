# Step 03: Resources and Prompts Notes

- **Live MCP URL:** `https://learn-mcp-step-03.ahmedsaeed20026.workers.dev/mcp`
- **Done when:** My Step 03 Stockroom app is live online (`learn-mcp-step-03`), lets sales reps attach any saved account note directly into a chat (`note://{id}`), gives managers a `summarize_notes` shortcut to get a weekly summary (optionally filtered by tag), alerts connected chat apps when notes are added or deleted, passes all local checks, and has honest screenshots and `NOTES.md`.

## What I Built

I built on my Step 02 Stockroom notes server (`learn-mcp-step-03`) so the same saved notes in Cloudflare `NOTES` storage now work across all three MCP building blocks:

- **Tools (kept from Step 02):** `list_notes`, `get_note`, `create_note`, and `delete_note` still let the AI browse, read, save, and delete notes, and now send a list-changed alert whenever a note is saved or deleted.
- **Resources (`note://{id}`):** Each saved note is listed with its title, tag, preview, and timestamp, and can be opened directly by address (`note://note_...`) using the same text formatter as `get_note`.
- **Prompt (`summarize_notes`):** A one-click shortcut with an optional `tag` filter that guides the AI to check attached `note://{id}` notes and use `list_notes` / `get_note` to write a weekly summary.

## Design Choices I Made

- **Used a separate Step 03 storage bucket (`learn-mcp-step-03-NOTES`):** Created a fresh KV bucket (`623b09e7f8f346f898d04a11a4149f95`) in [`wrangler.jsonc`](wrangler.jsonc) instead of sharing Step 02's bucket, so Step 03 testing never changes or deletes my graded Step 02 sample notes.
- **Kept `summarize_notes` as a pure instruction template:** Running `summarize_notes` builds the instructions right away without reading storage first, telling the AI to inspect any attached `note://{id}` notes and fetch the rest with `list_notes` / `get_note`.
- **Making optional tags forgiving in real UIs:** Tools like the MCP Inspector send `""` when you skip an optional box, so I let blank inputs mean "all tags" while still catching invalid ones like `"urgent"`.
- **Typing hints for tags and note IDs:** Nobody wants to type `note_f61c78376e8a` from memory, so clients that support suggestions can autocomplete valid tags and saved note IDs.
- **One consistent look per note:** Whether a rep attaches `note://{id}` directly or the AI pulls it with `get_note`, both render through the same formatter in [`src/notes-store.ts`](src/notes-store.ts) so the content never drifts.

## How the Core Requirements Work

- **Three controls for three building blocks:** The **AI model** picks **Tools**, **you or the chat app** pick **Resources** (`note://{id}`) to attach context on purpose, and **you** pick **Prompts** (`summarize_notes`) from a menu or `/` command.
- **Why update alerts only reach clients listening on the same server copy (and why that is fine):** Saving or deleting a note sends a `"notes changed"` alert (`notifications/resources/list_changed`) inside that one running server copy. Only a chat app holding an open live stream on that same copy receives it—apps on other Cloudflare server copies or without an open stream won't see the push alert. That is fine in Step 03 because `resources/list` always reads fresh notes straight from `NOTES` storage whenever the app checks.
- **Why MCP prompts are rarely used today vs. skills over MCP (Step 10):**
  - **Who picks it:** A person has to find and click a prompt like `summarize_notes` manually. A skill (built later in Step 10) is discovered and picked by the AI automatically when needed.
  - **When it loads:** A prompt runs when triggered up front, whereas a skill loads on demand mid-chat when the AI realizes it needs that playbook.
  - **Why skills work better across apps:** Many chat apps still hide or skip MCP prompt menus, while skills travel as standard resources and instructions that models can read across Claude, ChatGPT, and other clients.

## Tool, Resource, or Prompt? (Whole-Server Review)

| Feature | Building Block | Why it belongs there | Should anything move? |
| --- | --- | --- | --- |
| `list_notes` | **Tool** | Takes search filters (`account`, `tag`, `limit`) that the AI chooses mid-chat so it doesn't load every note at once. | Keep as a tool. |
| `get_note` | **Tool** | Lets the AI open a full note mid-conversation after finding its ID in `list_notes`. | Keep alongside `note://{id}` so clients without resource menus still work. |
| `create_note` | **Tool** | Creates new saved data and generates a note ID, which only tools should do. | Keep as a tool. |
| `delete_note` | **Tool** | Permanently removes a note, so the AI calls it with a safety confirmation label. | Keep as a tool. |
| `note://{id}` | **Resource template** | Read-only saved data at a stable address (`note://...`) so reps or apps can attach a note on purpose. | Keep as a resource template. |
| `summarize_notes` | **Prompt** | Repeatable weekly summary shortcut triggered by a manager, with an optional `tag` filter. | Fine for Step 03; in Step 10, turning playbooks like this into an MCP **skill** works automatically across more apps. |

## Testing & Screenshots

- **Automated checks:** `npm run typecheck` (`0` errors) and `npm test` (`10/10` tests passed in Cloudflare's local simulator, covering capabilities, listing/reading `note://{id}` notes, bad/missing/corrupted note handling, `summarize_notes`, autocomplete, and live change alerts).
- **Live deploy:** Deployed `learn-mcp-step-03` separately on Cloudflare Workers Free (`GET /health` and read-only `/mcp` discovery checks passed).
- **Claude ([`claude.png`](claude.png)):** Worked smoothly—both the `Summarize Account Notes` prompt and saved notes (`Lahore Mart: Tuesday dock hours`, `Karachi Foods: Q4 oil price list`) appeared in Claude's connector menu, and running `summarize_notes` produced the weekly summary for `Lahore Mart` (`note_c025a28540ec`).
- **ChatGPT ([`chatgpt.png`](chatgpt.png)):** Connected to `learn-mcp-step-03` and saved a Karachi Foods note (`note_f61c78376e8a`) cleanly via tools, **but ChatGPT's UI does not show MCP Resources or Prompts yet today.**
- **MCP Inspector ([`inspector-resources.png`](inspector-resources.png), [`inspector-prompts.png`](inspector-prompts.png)):** Tested directly against the live `/mcp` link—verified `Templates (1)` (`Stockroom Account Note`), `URIs (3)`, reading `note://note_f61c78376e8a`, running `summarize_notes`, and autocomplete (`completion/complete`).

## What I Learned in Step 03

- **Resources and prompts shift control to the user:** Instead of waiting for the AI to guess which note to fetch, reps can attach `note://{id}` directly and managers can launch `summarize_notes` in one click.
- **Different chat apps support different MCP features right now:** Claude already lists saved resources and prompts in its connector menu, while ChatGPT only ran the tools today—which is why checking with MCP Inspector alongside Claude and ChatGPT caught the full picture.
- **One damaged note shouldn't break the whole list:** During our polish tests, reading notes in bulk crashed the entire list if a single entry had broken JSON; changing [`src/notes-store.ts`](src/notes-store.ts) to parse each entry safely skips only bad records so healthy notes still load.
- **Polishing before deploying catches real edge cases early:** Catching that list bug, handling blank `""` optional tags cleanly, and verifying update alerts safely ignore disconnected listeners all happened locally before going live.
