import type { McpServer } from "@modelcontextprotocol/server";
import { listNotesInputSchema, listNotesOutputSchema } from "../notes/schemas";
import { listNotes } from "../notes/store";
import { withScopedNotesKv } from "./context";

/** Registers `list_notes` scoped to the signed-in caller's company and user ID. */
export function registerListNotesTool(server: McpServer): void {
  server.registerTool(
    "list_notes",
    {
      title: "List Account Notes",
      description:
        "List your saved Stockroom account notes in your active company with IDs, accounts, titles, tags, timestamps, and 100-character previews, sorted newest first. Supports optional tag and account substring filters. Does NOT return full note bodies—use get_note with an ID for the complete body. Does not create or delete notes.",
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
      withScopedNotesKv(
        "Could not list notes from Workers KV storage right now. Retry the call; if the issue persists, check the NOTES KV binding.",
        async (kv, scope) => {
          const result = await listNotes(kv, scope, { tag, account, limit });
          if (result.returned === 0) {
            const filterNote = tag || account ? " matching your filters" : "";
            return {
              content: [
                {
                  type: "text",
                  text: `No Stockroom account notes found${filterNote}. Use create_note to save a new note, or list_notes without filters to view all of your notes.`,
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
