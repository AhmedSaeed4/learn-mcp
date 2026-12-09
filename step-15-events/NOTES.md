Live `/mcp` URL: https://learn-mcp-step-15.mizustudio3.workers.dev/mcp

# Step 15: Events

- **What this step does:** Sends alerts when a new order is placed or monthly sales pass the target, saves them safely in the database, works with a fallback tool for apps that don't support Events yet, and passes tests in Claude and ChatGPT.

## What I Built
- Set up the Step 15 cloud databases and queues, and added two alerts: one for a new order and one when monthly sales pass the company limit (sent only once per month).
- Saved alerts inside the same step as saving the order, then sent them through a queue in the background so creating an order stays fast and failed orders never send alerts.
- Added the MCP Events endpoints (`events/list`, `events/poll`, `events/subscribe`, `events/unsubscribe`), safe webhook delivery (`https` only), and a plain `list_recent_events` tool that links big sales alerts to running a report.
- **Why I stored alerts per company:** I kept subscriptions in one shared place per company instead of once per user so alerts only need one lookup instead of checking every user, and I saved the monthly alert check in the database so cancelled or rolled-back orders never trigger it.

## Testing & Client Support
- **Client support:** The MCP support table lists no Events support in Claude yet and webhook-only support in ChatGPT. Neither app used native Events in our chats, so both used `list_recent_events` instead.
- **Claude (`claude.png`, `claude-2.png`):** Placed a $2,600 order (`2026-12-09`), saw both the new order alert and the monthly target alert, and started the 2026 sales report card.
- **ChatGPT (`chatgpt.png`, `chatgpt-2.png`):** Placed a $2,600 order (`2026-11-15`), saw both alerts return cleanly, and confirmed it used `list_recent_events`.
- **Tests:** All 128 checks passed across all 14 test files.

## Reflection
- **Learned:** Saving alerts together with the order and sending them in the background stops slow connections from breaking orders and stops failed orders from sending fake alerts.
- **Hard:** At first my background queue failed because it sent alerts in the wrong format, and website checks blocked some valid webhook links; testing everything cleanly and doing an extra review caught both before going live.
- **Next on my own:** Move on to Step 16 and record the Step 15 video when ready.
