Live `/mcp` URL: https://learn-mcp-step-14.mizustudio3.workers.dev/mcp

# Step 14: Long-Running Work with Tasks

- **Done when:** Someone can start a sales report with `generate_sales_report`, check or cancel it through MCP Tasks (`tasks/get`, `tasks/update`, `tasks/cancel`) or fall back to `get_report_status`, see live progress in the `TaskStatus` screen, confirm multi-year reports before they run, and test the whole flow in Claude and ChatGPT.

## What I Built
- Created new Step 14 cloud resources (D1, KV, queues, database links, and a `step-14` Neon branch) and added a small database update (`0014_task_inputs.sql`) so reports can span multiple years, save pending questions, and record when a task is cancelled.
- Connected `generate_sales_report` to the background Workflow from Step 13. When a client supports MCP Tasks, it returns a task ID right away; `tasks/get` checks status, `tasks/cancel` stops the Workflow run, and another company's task ID returns the same "not found" error as a random ID.
- Added a safety pause (`input_required`) when a report covers more than one year so the user confirms first, and re-checked in the database that the person answering is the same user and still in the company before continuing.
- Built the `TaskStatus` widget so you can watch the progress bar move and see the final sales numbers right in the chat, while keeping Step 13's tools (`start_sales_report`, `get_report_status`, `approve_report`) working as a fallback.

## Client Support & Testing
- **Client Support Matrix:** The MCP client support matrix still lists no Tasks support for Claude or ChatGPT right now (even though newer Claude plans are starting to roll it out).
- **Claude (`claude.png`, `claude-2.png`) & ChatGPT (`chatgpt.png`, `chatgpt-2.png`):** Neither client asked for the Tasks extension over this connection yet, so both automatically used the `get_report_status` fallback path and finished cleanly. The `TaskStatus` card worked live in both (`$8,795.00`, `20` orders, `414` units, `awaiting_approval` -> `approved` -> `published`), and a 2024-2026 report in ChatGPT also finished without getting stuck.
- **Checks:** Typecheck, all unit tests (`38` + `9`), and all `89` full integration tests passed after fixing review issues.

## Reflection
- **Learned:** Wrapping a Workflow in MCP Tasks lets clients track, confirm, and cancel long jobs in a standard way, while keeping plain fallback tools makes sure every client still works today.
- **Hard:** My new `TaskStatus` screen kept vanishing in Claude because Claude was holding onto an old cached copy that crashed on a plain text response; checking the browser console showed the exact crash, and adding a safer check plus renaming the widget link (`task-status-v2.html`) fixed it.
- **Next on my own:** Move on to Step 15 (Events).
