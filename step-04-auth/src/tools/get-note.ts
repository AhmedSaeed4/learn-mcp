import type { McpServer } from "@modelcontextprotocol/server";
import { getNoteInputSchema, getNoteOutputSchema } from "../notes/schemas";
import { formatNoteText, getNote } from "../notes/store";
import { toolError, withScopedNotesKv } from "./context";

/** Registers `get_note` scoped strictly to the signed-in caller's company and user ID. */
export function registerGetNoteTool(server: McpServer): void {
  server.registerTool(
    "get_note",
    {
      title: "Get Account Note",
      description:
        "Fetch the full details and complete body text of one of your Stockroom account notes by exact ID (format: 'note_xxxxxxxxxxxx'). If you do not have the ID yet, list_notes provides your note IDs. Does NOT list, create, or delete notes.",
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
      withScopedNotesKv(
        `Could not read note "${id}" from Workers KV storage. Retry the call or use list_notes to verify available notes.`,
        async (kv, scope) => {
          const result = await getNote(kv, scope, id);
          if (!result.ok) {
            if (result.reason === "corrupted") {
              return toolError(
                `Note "${id}" exists in storage but its JSON payload is corrupted. Use delete_note to remove "${id}" or create_note to save a fresh copy.`,
              );
            }
            return toolError(
              `Note "${id}" was not found. Note IDs cannot be guessed; use list_notes to see your existing notes and valid IDs.`,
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
