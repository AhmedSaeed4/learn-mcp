import type { McpServer } from "@modelcontextprotocol/server";
import { summarizeNotesArgsSchema } from "../notes/schemas";
import { requireCallerForProtocol } from "../tools/context";

/** Registers the user-selectable `summarize_notes` prompt template scoped to the signed-in caller. */
export function registerSummarizeNotesPrompt(server: McpServer): void {
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize Account Notes",
      description:
        "Prepare a structured weekly summary of your saved Stockroom account notes in your active company, optionally filtered to one category tag.",
      argsSchema: summarizeNotesArgsSchema,
    },
    ({ tag }) => {
      const { caller } = requireCallerForProtocol();
      const scopeLabel = tag ? `tagged "${tag}"` : "across all tags";
      const listNotesCallHint = tag
        ? `\`list_notes\` with \`{ tag: "${tag}" }\``
        : "`list_notes`";
      const filterInstruction = tag
        ? `Only include notes whose tag is "${tag}". Ignore notes with other tags.`
        : "Include notes from all tags and mention each note's tag.";

      return {
        description: `Summarize ${caller.name}'s Stockroom account notes in ${caller.orgName} ${scopeLabel}.`,
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                `Prepare a concise Stockroom weekly summary of ${caller.name}'s account notes in "${caller.orgName}" ${scopeLabel}.`,
                "",
                "How to gather the notes:",
                "1. First inspect any `note://{id}` resources already attached to this conversation.",
                `2. Next call ${listNotesCallHint} to discover all of your matching saved notes (and raise \`limit\` up to 50 if \`truncated\` is true).`,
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
