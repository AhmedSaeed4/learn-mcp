import {
  completable,
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import {
  createNote,
  deleteNote,
  formatNoteText,
  getNote,
  isNoteTag,
  listNotes,
  MAX_NOTE_RESOURCES,
  multiLineNoteString,
  NOTE_TAGS,
  noteIdSchema,
  noteRecordSchema,
  noteSummarySchema,
  type NoteSummary,
  noteTagSchema,
  noteUri,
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

const summarizeNotesArgsSchema = z.object({
  tag: completable(
    z
      .string()
      .trim()
      .refine((value) => value === "" || isNoteTag(value), {
        message: `Tag must be one of: ${NOTE_TAGS.join(", ")}. Omit or leave blank to summarize all notes.`,
      })
      .transform((value) =>
        value === "" ? undefined : noteTagSchema.parse(value),
      )
      .describe(
        "Optional tag filter ('sales-call', 'follow-up', 'pricing', 'support', or 'general'). Omit or leave blank to summarize all notes.",
      ),
    (value) => {
      const prefix = value.trim().toLowerCase();
      return NOTE_TAGS.filter((tag) => tag.startsWith(prefix));
    },
  ).optional(),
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

/** Runs a Workers KV resource handler, surfacing missing bindings or storage failures as JSON-RPC errors. */
async function withNotesKvForResource<TResult>(
  kvErrorMessage: string,
  action: (kv: KVNamespace) => Promise<TResult>,
): Promise<TResult> {
  const kv = env.NOTES;
  if (!kv) {
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      "Storage binding NOTES is not configured. Add the NOTES KV namespace binding in wrangler.jsonc and retry.",
    );
  }

  try {
    return await action(kv);
  } catch (error) {
    // Preserve explicit MCP protocol errors (such as ResourceNotFoundError or InvalidParams).
    if (ProtocolError.isInstance(error)) {
      throw error;
    }
    throw new ProtocolError(ProtocolErrorCode.InternalError, kvErrorMessage);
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
                text: formatNoteText(note),
              },
            ],
            structuredContent: { note },
          };
        },
      ),
  );
}

/** Registers `create_note` for saving a new account note in shared Workers KV. */
function registerCreateNoteTool(
  server: McpServer,
  onNotesChanged: () => void,
): void {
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
          onNotesChanged();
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
function registerDeleteNoteTool(
  server: McpServer,
  onNotesChanged: () => void,
): void {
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

          onNotesChanged();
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

/** Maps a compact note summary into an MCP Resource descriptor for `resources/list`. */
function toNoteResource(note: NoteSummary) {
  return {
    uri: noteUri(note.id),
    name: note.id,
    title: `${note.account}: ${note.title}`,
    description: `[${note.tag}] ${note.preview}`,
    mimeType: "text/plain",
    annotations: {
      lastModified: note.createdAt,
    },
  };
}

/** Validates a `note://{id}` template variable and reads the matching note resource from KV. */
async function readNoteResource(
  uri: URL,
  rawId: string | string[] | undefined,
) {
  const candidateId = Array.isArray(rawId) ? rawId[0] : rawId;
  const parsedId = noteIdSchema.safeParse(candidateId);
  if (!parsedId.success) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Invalid note resource URI "${uri.href}". Note IDs match "note_<12 hex characters>"; inspect resources/list or call list_notes to see valid note URIs.`,
    );
  }

  return withNotesKvForResource(
    `Could not read note resource "${uri.href}" from shared Workers KV storage right now.`,
    async (kv) => {
      const result = await getNote(kv, parsedId.data);
      if (!result.ok) {
        if (result.reason === "corrupted") {
          throw new ProtocolError(
            ProtocolErrorCode.InternalError,
            `Note "${parsedId.data}" exists in storage but its JSON payload is corrupted. Use delete_note to remove "${parsedId.data}" or create_note to save a fresh copy.`,
          );
        }
        throw new ResourceNotFoundError(uri.href);
      }

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/plain",
            text: formatNoteText(result.note),
          },
        ],
      };
    },
  );
}

/** Exposes each saved Stockroom account note as a read-only `note://{id}` resource. */
function registerNoteResourceTemplate(server: McpServer): void {
  const template = new ResourceTemplate("note://{id}", {
    list: () =>
      withNotesKvForResource(
        "Could not list note resources from shared Workers KV storage right now.",
        async (kv) => {
          const result = await listNotes(kv, { limit: MAX_NOTE_RESOURCES });
          return {
            resources: result.notes.map(toNoteResource),
          };
        },
      ),
    complete: {
      id: async (value) => {
        const kv = env.NOTES;
        if (!kv) {
          return [];
        }

        try {
          const prefix = value.trim().toLowerCase();
          const result = await listNotes(kv, { limit: MAX_NOTE_RESOURCES });
          return result.notes
            .map((note) => note.id)
            .filter((id) => id.startsWith(prefix));
        } catch {
          return [];
        }
      },
    },
  });

  server.registerResource(
    "account_note",
    template,
    {
      title: "Stockroom Account Note",
      description:
        "Read-only Stockroom account note stored in Workers KV, addressable as note://{id}.",
      mimeType: "text/plain",
    },
    (uri, variables) => readNoteResource(uri, variables.id),
  );
}

/** Registers the user-selectable `summarize_notes` prompt template with an optional tag filter. */
function registerSummarizeNotesPrompt(server: McpServer): void {
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize Account Notes",
      description:
        "Prepare a structured weekly summary of saved Stockroom account notes, optionally filtered to one category tag.",
      argsSchema: summarizeNotesArgsSchema,
    },
    ({ tag }) => {
      const scopeLabel = tag ? `tagged "${tag}"` : "across all tags";
      const listNotesCallHint = tag
        ? `\`list_notes\` with \`{ tag: "${tag}" }\``
        : "`list_notes`";
      const filterInstruction = tag
        ? `Only include notes whose tag is "${tag}". Ignore notes with other tags.`
        : "Include notes from all tags and mention each note's tag.";

      return {
        description: `Summarize Stockroom account notes ${scopeLabel}.`,
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                `Prepare a concise Stockroom weekly summary of account notes ${scopeLabel}.`,
                "",
                "How to gather the notes:",
                "1. First inspect any `note://{id}` resources already attached to this conversation.",
                `2. Next call ${listNotesCallHint} to discover all matching saved notes (and raise \`limit\` up to 50 if \`truncated\` is true).`,
                "3. Whenever a preview is truncated or you need exact details, read the full note via `get_note` (or an attached `note://{id}` resource).",
                "",
                "Formatting instructions:",
                `- ${filterInstruction}`,
                "- Group updates by customer account name, listing each note's title, tag, and note ID (`note_...`).",
                "- Highlight follow-up actions, pricing requests, and support blockers.",
                "- If no matching notes are found, say so clearly and suggest saving one with `create_note`.",
              ].join("\n"),
            },
          },
        ],
      };
    },
  );
}

/**
 * Builds a fresh stateless MCP server for one request.
 * Keeping server creation inside this factory ensures zero per-request state leaks across calls.
 */
function createServer(onNotesChanged: () => void): McpServer {
  const server = new McpServer(
    {
      name: "learn-mcp-step-03",
      version: "0.1.0",
    },
    {
      instructions:
        "Stockroom account-notes server. Tools: use list_notes to browse or filter notes by account or tag (returns IDs and 100-character previews), get_note to read a note's full body by ID, create_note to save a new account note, and delete_note to permanently remove a note by ID. Resources: saved notes are also published as read-only note://{id} resources (discoverable via resources/list and readable via resources/read) so hosts or users can attach them directly to a chat. Prompts: summarize_notes provides a user-selectable weekly summary template with an optional tag filter.",
    },
  );

  registerListNotesTool(server);
  registerGetNoteTool(server);
  registerCreateNoteTool(server, onNotesChanged);
  registerDeleteNoteTool(server, onNotesChanged);
  registerNoteResourceTemplate(server);
  registerSummarizeNotesPrompt(server);

  return server;
}

// Create the stateless handler once at module scope; it invokes `createServer` per request.
export const mcpHandler = createMcpHandler(() =>
  createServer(() => {
    mcpHandler.notify.resourcesChanged();
  }),
);

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return Promise.resolve(
        Response.json({
          ok: true,
          service: "learn-mcp-step-03",
        }),
      );
    }

    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
