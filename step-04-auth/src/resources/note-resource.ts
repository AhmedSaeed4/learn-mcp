import {
  type McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import {
  MAX_NOTE_RESOURCES,
  type NoteSummary,
  formatNoteText,
  getNote,
  listNotes,
  noteIdSchema,
  noteUri,
} from "../notes/store";
import {
  getCallerFromContext,
  withScopedNotesKvForResource,
} from "../tools/context";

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

/** Validates a `note://{id}` template variable and reads the matching caller-scoped note resource. */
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

  return withScopedNotesKvForResource(
    `Could not read note resource "${uri.href}" from Workers KV storage right now.`,
    async (kv, scope) => {
      const result = await getNote(kv, scope, parsedId.data);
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

/** Exposes each caller-owned Stockroom account note as a read-only `note://{id}` resource. */
export function registerNoteResourceTemplate(server: McpServer): void {
  const template = new ResourceTemplate("note://{id}", {
    list: () =>
      withScopedNotesKvForResource(
        "Could not list note resources from Workers KV storage right now.",
        async (kv, scope) => {
          const result = await listNotes(kv, scope, {
            limit: MAX_NOTE_RESOURCES,
          });
          return {
            resources: result.notes.map(toNoteResource),
          };
        },
      ),
    complete: {
      id: async (value) => {
        const caller = getCallerFromContext();
        const kv = env.NOTES;
        if (!caller || !kv) {
          return [];
        }

        try {
          const prefix = value.trim().toLowerCase();
          const result = await listNotes(
            kv,
            { orgId: caller.orgId, userId: caller.userId },
            { limit: MAX_NOTE_RESOURCES },
          );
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
        "Read-only Stockroom account note stored in Workers KV, scoped to your company and user ID, addressable as note://{id}.",
      mimeType: "text/plain",
    },
    (uri, variables) => readNoteResource(uri, variables.id),
  );
}
