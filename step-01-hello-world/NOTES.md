# Step 01: Hello World Notes

- **Live MCP URL:** `https://learn-mcp-step-01.ahmedsaeed20026.workers.dev/mcp`
- **Done when:** Done when greet and get_time pass the 20-request test, work on the MCP Inspector and in Claude Free from my live Cloudflare URL, and claude.png plus NOTES.md are saved.

## What I Built

A small remote MCP server (`learn-mcp-step-01`) hosted on Cloudflare Workers Free using Streamable HTTP at `/mcp` (plus a `GET /health` check):

- **`greet`**: Takes a required single-line `name` (1–100 characters, no control characters) and returns a friendly Stockroom greeting in both plain text and structured JSON.
- **`get_time`**: Takes an optional IANA timezone name (such as `"Asia/Karachi"` or `"America/New_York"`, defaulting to `"UTC"`), returns the formatted date and time plus an ISO timestamp, and returns a helpful error (`isError: true`) if the timezone name is invalid.

## Why `McpServer` Is Created Inside `createServer()` Instead of at Module Scope

`createMcpHandler` is created once when the file loads, while `createServer()` builds a fresh `McpServer` for each incoming request. If `McpServer` were created once at module level and shared across requests:

1. Concurrent requests would collide on the same server connection—Cloudflare's `agents/mcp/server` handler protects against this with `assertNotServing` and throws an error (`"The factory returned an instance that is still serving another request. Return a new instance for each request."`).
2. Any data held inside a shared server object could leak from one user's call into another's, breaking the stateless 2026-07-28 MCP design where any copy of the Worker can safely answer any request.

## Testing Results

- **Automated checks (`npm run typecheck` and `npm test`):** TypeScript 7 passed with 0 errors, and all 7 automated tests passed inside Cloudflare's local Worker simulator—including 20 concurrent `greet` calls with no mix-ups, `2026-07-28` `server/discover` and stateless calls, `get_time` timezones, error handling, and untrusted `Origin` blocking.
- **MCP Inspector:** Tested both locally (`http://127.0.0.1:8787/mcp`) and against the live Cloudflare URL (`tools/list`, `greet`, and `get_time` all worked).
- **Claude:** Connected the live server as a custom connector and tested both `get_time` and `greet` in chat (screenshot saved as `claude.png`).
- **ChatGPT:** Connected the live server as a custom MCP server and ran both `greet` and `get_time` in chat, producing the Stockroom MCP report (screenshot saved as `chatgpt.png`).

## How to Run, Test, and Deploy

Run these commands inside `step-01-hello-world/`:

- **Type-check:** `npm run typecheck` (runs `wrangler types && tsc` with TypeScript 7)
- **Run tests:** `npm test` (runs `vitest run` in the Cloudflare Workers runtime)
- **Run locally:** `npm run dev` (starts `http://localhost:8787/mcp` and `http://localhost:8787/health`)
- **Open MCP Inspector:** `npx @modelcontextprotocol/inspector` (connect with **Streamable HTTP** to `http://127.0.0.1:8787/mcp` or the live `/mcp` URL)
- **Deploy to Cloudflare Workers Free:** `npm run deploy` (runs `wrangler deploy`)

## What I Learned in Step 01

Building a remote MCP server on Cloudflare Workers showed how one public `/mcp` URL can serve both Claude and ChatGPT with zero local installation. Keeping `createServer()` fresh on every request—backed by a 20-call concurrency test and two Dr. Gilsdorf review rounds—keeps concurrent requests completely isolated and easy to verify before deploying.
