import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { registerSummarizeNotesPrompt } from "./prompts/summarize-notes";
import { registerNoteResourceTemplate } from "./resources/note-resource";
import { registerCreateNoteTool } from "./tools/create-note";
import { registerDeleteNoteTool } from "./tools/delete-note";
import { registerGetNoteTool } from "./tools/get-note";
import { registerListCompanyMembersTool } from "./tools/list-company-members";
import { registerListNotesTool } from "./tools/list-notes";
import { registerWhoAmITool } from "./tools/who-am-i";

export const SERVICE_NAME = "learn-mcp-step-04";

/**
 * Builds a fresh stateless MCP server for one request.
 * Keeping server creation inside this factory ensures zero per-request state leaks across calls.
 * All `listChanged` capabilities stay disabled until per-tenant state (Durable Objects in Step 11) is added
 * so an isolate-wide notification bus can never leak mutation timing signals across companies.
 */
export function createServer(): McpServer {
  const server = new McpServer(
    {
      name: SERVICE_NAME,
      version: "0.1.0",
    },
    {
      capabilities: {
        tools: { listChanged: false },
        resources: { listChanged: false },
        prompts: { listChanged: false },
      },
      instructions:
        "Authenticated Stockroom account-notes server. Tools: use who_am_i to inspect your verified user identity, company, and role; use list_company_members (admin role required) to list members of your company; use list_notes to browse or filter your notes by account or tag (returns IDs and 100-character previews), get_note to read one of your note's full body by ID, create_note to save a new note, and delete_note to permanently remove one of your notes by ID. Resources: your saved notes are published as read-only note://{id} resources. Prompts: summarize_notes provides a weekly summary template.",
    },
  );

  registerListNotesTool(server);
  registerGetNoteTool(server);
  registerCreateNoteTool(server);
  registerDeleteNoteTool(server);
  registerWhoAmITool(server);
  registerListCompanyMembersTool(server);
  registerNoteResourceTemplate(server);
  registerSummarizeNotesPrompt(server);

  return server;
}

// Create the stateless handler once at module scope; it invokes `createServer` per request.
// Origin validation runs upstream in `isAllowedMcpOrigin(request, baseURL)` (supporting pinned custom domains
// via BETTER_AUTH_URL and blocking untrusted Origins with 403 before Better Auth initialization).
export const mcpHandler = createMcpHandler(() => createServer(), {
  allowedOriginHostnames: "*",
});
