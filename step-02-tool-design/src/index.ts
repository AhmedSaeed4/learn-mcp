import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import {
  createNote,
  deleteNote,
  getNote,
  listNotes,
  multiLineNoteString,
  noteIdSchema,
  noteRecordSchema,
  noteSummarySchema,
  noteTagSchema,
  singleLineString,
} from "./notes-store";

const listNotesInputSchema = z.object({
  tag: noteTagSchema
    .optional()
    .describe(
      "Optional tag filter ('sales-call', 'follow-up', 'pricing', 'support', or 'general'). Omit to include all tags.",
    ),
  account: singleLineString("Account filter", 80)
    .optional()
    .describe(
      "Optional case-insensitive substring to match against the customer account name (for example 'Karachi Foods').",
    ),
  limit: z
    .number()
    .int("Limit must be a whole number.")
    .min(1, "Limit must be at least 1.")
    .max(50, "Limit must be 50 or fewer.")
    .default(20)
    .describe("Maximum number of notes to return (1 to 50, defaults to 20)."),
});

const listNotesOutputSchema = z.object({
  notes: z.array(noteSummarySchema),
  returned: z.number().int().min(0),
  totalMatched: z.number().int().min(0),
  truncated: z.boolean(),
});

const getNoteInputSchema = z.object({
  id: noteIdSchema.describe(
    "Exact note ID returned by list_notes or create_note (for example 'note_a1b2c3d4e5f6').",
  ),
});

const getNoteOutputSchema = z.object({
  note: noteRecordSchema,
});

const createNoteInputSchema = z.object({
  account: singleLineString("Account", 80).describe(
    "Customer or distributor account name (1 to 80 characters, single line, for example 'Karachi Foods').",
  ),
  title: singleLineString("Title", 120).describe(
    "Short single-line note title (1 to 120 characters, for example 'Price list request').",
  ),
  body: multiLineNoteString("Body", 2000).describe(
    "Full details of the account note (1 to 2,000 characters; newlines allowed, unsafe control characters rejected).",
  ),
  tag: noteTagSchema
    .default("general")
    .describe(
      "Category tag for the note: 'sales-call', 'follow-up', 'pricing', 'support', or 'general' (defaults to 'general').",
    ),
});

const createNoteOutputSchema = z.object({
  note: noteRecordSchema,
});

const deleteNoteInputSchema = z.object({
  id: noteIdSchema.describe(
    "Exact ID of the note to permanently delete (for example 'note_a1b2c3d4e5f6').",
  ),
});

const deleteNoteOutputSchema = z.object({
  deleted: z.literal(true),
  id: z.string(),
  account: z.string(),
  title: z.string(),
});

/** Builds an actionable MCP tool error response instead of throwing an unhandled exception. */
function toolError(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

/** Runs a Workers KV tool handler with consistent missing-binding and storage-error recovery. */
async function withNotesKv<TResult>(
  kvErrorMessage: string,
  action: (kv: KVNamespace) => Promise<TResult>,
) {
  const kv = env.NOTES;
  if (!kv) {
    return toolError(
      "Storage binding NOTES is not configured. Add the NOTES KV namespace binding in wrangler.jsonc and retry.",
    );
  }

  try {
    return await action(kv);
  } catch {
    return toolError(kvErrorMessage);
  }
}

/** Registers `list_notes` for browsing and filtering compact note summaries. */
function registerListNotesTool(server: McpServer): void {
  server.registerTool(
    "list_notes",
    {
      title: "List Account Notes",
      description:
        "List saved Stockroom account notes with IDs, accounts, titles, tags, timestamps, and 100-character previews, sorted newest first. Supports optional tag and account substring filters. Does NOT return full note bodies—use get_note with an ID for the complete body. Does not create or delete notes.",
      inputSchema: listNotesInputSchema,
      outputSchema: listNotesOutputSchema,
      annotations: {
        title: "List Account Notes",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    ({ tag, account, limit }) =>
      withNotesKv(
        "Could not list notes from shared Workers KV storage right now. Retry the call; if the issue persists, check the NOTES KV binding.",
        async (kv) => {
          const result = await listNotes(kv, { tag, account, limit });
          if (result.returned === 0) {
            const filterNote = tag || account ? " matching your filters" : "";
            return {
              content: [
                {
                  type: "text",
                  text: `No Stockroom account notes found${filterNote}. Use create_note to save a new note, or list_notes without filters to view all notes.`,
                },
              ],
              structuredContent: result,
            };
          }

          const lines = result.notes.map(
            (note) =>
              `- ${note.id} | ${note.account} | ${note.title} [${note.tag}] (${note.createdAt}) — ${note.preview}`,
          );
          const footer = result.truncated
            ? `\nShowing ${result.returned} of ${result.totalMatched} matching notes. Narrow with account/tag filters or raise limit (max 50).`
            : "";

          return {
            content: [
              {
                type: "text",
                text: `Found ${result.totalMatched} Stockroom account note(s) (showing ${result.returned}):\n${lines.join("\n")}${footer}`,
              },
            ],
            structuredContent: result,
          };
        },
      ),
  );
}

/** Registers `get_note` for retrieving one full account note by exact ID. */
function registerGetNoteTool(server: McpServer): void {
  server.registerTool(
    "get_note",
    {
      title: "Get Account Note",
      description:
        "Fetch the full details and complete body text of one Stockroom account note by exact ID (format: 'note_xxxxxxxxxxxx'). If you do not have the ID yet, list_notes provides note IDs. Does NOT list, create, or delete notes.",
      inputSchema: getNoteInputSchema,
      outputSchema: getNoteOutputSchema,
      annotations: {
        title: "Get Account Note",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    ({ id }) =>
      withNotesKv(
        `Could not read note "${id}" from shared Workers KV storage. Retry the call or use list_notes to verify available notes.`,
        async (kv) => {
          const result = await getNote(kv, id);
          if (!result.ok) {
            if (result.reason === "corrupted") {
              return toolError(
                `Note "${id}" exists in storage but its JSON payload is corrupted. Use delete_note to remove "${id}" or create_note to save a fresh copy.`,
              );
            }
            return toolError(
              `Note "${id}" was not found. Note IDs cannot be guessed; use list_notes to see existing notes and valid IDs.`,
            );
          }

          const { note } = result;
          return {
            content: [
              {
                type: "text",
                text: `${note.title} (${note.id})\nAccount: ${note.account} | Tag: ${note.tag} | Created: ${note.createdAt}\n\n${note.body}`,
              },
            ],
            structuredContent: { note },
          };
        },
      ),
  );
}

/** Registers `create_note` for saving a new account note in shared Workers KV. */
function registerCreateNoteTool(server: McpServer): void {
  server.registerTool(
    "create_note",
    {
      title: "Create Account Note",
      description:
        "Create and save a new Stockroom account note in shared Workers KV storage. Generates a unique note ID and UTC timestamp. Does NOT list, read existing notes, or delete notes.",
      inputSchema: createNoteInputSchema,
      outputSchema: createNoteOutputSchema,
      annotations: {
        title: "Create Account Note",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    ({ account, title, body, tag }) =>
      withNotesKv(
        "Could not save the note to shared Workers KV storage right now. Verify your input length and retry the call.",
        async (kv) => {
          const note = await createNote(kv, { account, title, body, tag });
          return {
            content: [
              {
                type: "text",
                text: `Created note ${note.id} for ${note.account} ("${note.title}", tag: ${note.tag}).`,
              },
            ],
            structuredContent: { note },
          };
        },
      ),
  );
}

/** Registers `delete_note` for permanently removing an account note by exact ID. */
function registerDeleteNoteTool(server: McpServer): void {
  server.registerTool(
    "delete_note",
    {
      title: "Delete Account Note",
      description:
        "Permanently delete a Stockroom account note from shared Workers KV storage by exact ID. Irreversible—if you do not have the exact ID, list_notes or get_note can locate it first. Does NOT list, read, or create notes.",
      inputSchema: deleteNoteInputSchema,
      outputSchema: deleteNoteOutputSchema,
      annotations: {
        title: "Delete Account Note",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    ({ id }) =>
      withNotesKv(
        `Could not delete note "${id}" from shared Workers KV storage right now. Retry the call or check list_notes.`,
        async (kv) => {
          const result = await deleteNote(kv, id);
          if (!result.ok) {
            return toolError(
              `Cannot delete note "${id}" because no note with that ID exists. Use list_notes to see valid note IDs.`,
            );
          }

          return {
            content: [
              {
                type: "text",
                text: `Deleted note ${result.id} for ${result.account} ("${result.title}").`,
              },
            ],
            structuredContent: {
              deleted: true as const,
              id: result.id,
              account: result.account,
              title: result.title,
            },
          };
        },
      ),
  );
}

/**
 * Builds a fresh stateless MCP server for one request.
 * Keeping server creation inside this factory ensures zero per-request state leaks across calls.
 */
function createServer(): McpServer {
  const server = new McpServer(
    {
      name: "learn-mcp-step-02",
      version: "0.1.0",
    },
    {
      instructions:
        "Stockroom account-notes server. Use list_notes to browse or filter notes by account or tag (returns IDs and 100-character previews), get_note to read a note's full body by ID, create_note to save a new account note, and delete_note to permanently remove a note by ID. Because note IDs are generated server-side, use list_notes when you do not yet know a note's exact ID.",
    },
  );

  registerListNotesTool(server);
  registerGetNoteTool(server);
  registerCreateNoteTool(server);
  registerDeleteNoteTool(server);

  return server;
}

// Create the stateless handler once at module scope; it invokes `createServer` per request.
const mcpHandler = createMcpHandler(createServer);

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return Promise.resolve(
        Response.json({
          ok: true,
          service: "learn-mcp-step-02",
        }),
      );
    }

    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
