import type { McpServer } from "@modelcontextprotocol/server";
import {
  createNoteInputSchema,
  createNoteOutputSchema,
} from "../notes/schemas";
import { createNote } from "../notes/store";
import { withScopedNotesKv } from "./context";

/** Registers `create_note` scoped strictly to the signed-in caller's company and user ID. */
export function registerCreateNoteTool(server: McpServer): void {
  server.registerTool(
    "create_note",
    {
      title: "Create Account Note",
      description:
        "Create and save a new personal Stockroom account note in your active company. Generates a unique note ID and UTC timestamp. Does NOT list, read existing notes, or delete notes.",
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
      withScopedNotesKv(
        "Could not save the note to Workers KV storage right now. Verify your input length and retry the call.",
        async (kv, scope) => {
          const note = await createNote(kv, scope, {
            account,
            title,
            body,
            tag,
          });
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
