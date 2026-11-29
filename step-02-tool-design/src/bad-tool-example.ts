import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * INTENTIONAL ANTI-PATTERN EXAMPLE FOR STEP 02 COMPARISON ONLY.
 *
 * This file is NEVER registered in `src/index.ts` on the live server.
 * It shows the exact mistakes that cause models to pick the wrong tool, pass
 * broken arguments, skip user confirmations, or crash the MCP transport:
 * 1. Vague name (`notes`) that hides whether it reads, writes, or deletes.
 * 2. No `description`, so the model has to guess what it does and what inputs mean.
 * 3. Loose schema mixing read/write/delete behind freeform strings and `unknown` payloads.
 * 4. No `outputSchema`, no `structuredContent`, and no `annotations` (hosts assume worst case).
 * 5. In-memory array (`inMemoryNotes`) that vanishes across Cloudflare Worker isolates.
 * 6. Throwing raw `Error`s instead of returning recoverable `isError: true` hints.
 */

interface BadNote {
  id: string;
  data: unknown;
}

// Anti-pattern: Worker memory is NOT shared across isolates or restarts.
const inMemoryNotes: BadNote[] = [];

const looseNotesSchema = z.object({
  action: z.string().optional(),
  id: z.string().optional(),
  data: z.unknown().optional(),
});

/** Registers a deliberately poorly designed `notes` tool (do NOT call in production). */
export function registerBadNotesToolExample(server: McpServer): void {
  server.registerTool(
    "notes",
    {
      // Intentionally missing: `description`, `outputSchema`, and `annotations`.
      inputSchema: looseNotesSchema,
    },
    async ({ action, id, data }) => {
      if (action === "list") {
        // Anti-pattern: dumps entire raw array without pagination or text summary.
        return {
          content: [{ type: "text", text: JSON.stringify(inMemoryNotes) }],
        };
      }

      if (action === "add") {
        const noteId = String(inMemoryNotes.length + 1);
        inMemoryNotes.push({ id: noteId, data });
        // Anti-pattern: returns bare `"ok"` with no ID so the model cannot reference what it created.
        return { content: [{ type: "text", text: "ok" }] };
      }

      if (action === "remove") {
        const index = inMemoryNotes.findIndex((item) => item.id === id);
        if (index === -1) {
          // Anti-pattern: throws an opaque exception instead of returning `isError: true` with next steps.
          throw new Error("Failed");
        }
        inMemoryNotes.splice(index, 1);
        return { content: [{ type: "text", text: "ok" }] };
      }

      throw new Error("Bad action");
    },
  );
}
