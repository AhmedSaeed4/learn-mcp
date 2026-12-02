import type { McpServer } from "@modelcontextprotocol/server";
import {
  deleteNoteInputSchema,
  deleteNoteOutputSchema,
} from "../notes/schemas";
import { deleteNote } from "../notes/store";
import { toolError, withScopedNotesKv } from "./context";

/** Registers `delete_note` scoped strictly to the signed-in caller's company and user ID. */
export function registerDeleteNoteTool(server: McpServer): void {
  server.registerTool(
    "delete_note",
    {
      title: "Delete Account Note",
      description:
        "Permanently delete one of your Stockroom account notes from Workers KV storage by exact ID. Irreversible—if you do not have the exact ID, list_notes or get_note can locate it first. Does NOT list, read, or create notes.",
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
      withScopedNotesKv(
        `Could not delete note "${id}" from Workers KV storage right now. Retry the call or check list_notes.`,
        async (kv, scope) => {
          const result = await deleteNote(kv, scope, id);
          if (!result.ok) {
            return toolError(
              `Cannot delete note "${id}" because no note with that ID exists in your workspace. Use list_notes to see valid note IDs.`,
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
