import { z } from "zod";

export const NOTE_TAGS = [
  "sales-call",
  "follow-up",
  "pricing",
  "support",
  "general",
] as const;

export const NOTE_URI_SCHEME = "note://";
export const PREVIEW_MAX_LENGTH = 100;
export const NOTE_ID_PATTERN = /^note_[a-f0-9]{12}$/;

const SINGLE_LINE_CONTROL_CHARS = /[\u0000-\u001F\u007F]/;
// Allow tab (\u0009), LF (\u000A), and CR (\u000D) in note bodies while blocking all other ASCII control characters.
const UNSAFE_BODY_CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const KV_BATCH_GET_LIMIT = 100;
const KV_MAX_KEYS_SCANNED = 1000;
const KV_MAX_LIST_PAGES = 10;
export const MAX_NOTE_RESOURCES = KV_MAX_KEYS_SCANNED;

export interface NoteScope {
  orgId: string;
  userId: string;
}

export const noteTagSchema = z.enum(NOTE_TAGS);
export type NoteTag = z.infer<typeof noteTagSchema>;

/** Type guard verifying whether a trimmed string matches a supported Stockroom note tag. */
export function isNoteTag(value: string): value is NoteTag {
  return (NOTE_TAGS as readonly string[]).includes(value);
}

function boundedString(
  fieldLabel: string,
  maxLength: number,
  disallowedPattern: RegExp,
  patternError: string,
) {
  return z
    .string()
    .trim()
    .min(1, `${fieldLabel} must not be empty.`)
    .max(maxLength, `${fieldLabel} must be ${maxLength} characters or fewer.`)
    .refine((value) => !disallowedPattern.test(value), patternError);
}

/** Builds a trimmed single-line string schema with length bounds and control-character rejection. */
export function singleLineString(fieldLabel: string, maxLength: number) {
  return boundedString(
    fieldLabel,
    maxLength,
    SINGLE_LINE_CONTROL_CHARS,
    `${fieldLabel} must be a single line without control characters.`,
  );
}

/** Builds a trimmed multi-line string schema while preserving JSON Schema length metadata for clients. */
export function multiLineNoteString(fieldLabel: string, maxLength: number) {
  return boundedString(
    fieldLabel,
    maxLength,
    UNSAFE_BODY_CONTROL_CHARS,
    `${fieldLabel} must not contain unsafe control characters.`,
  );
}

export const noteIdSchema = z
  .string()
  .trim()
  .regex(
    NOTE_ID_PATTERN,
    'Note ID must match "note_<12 hex characters>" (for example "note_a1b2c3d4e5f6"). Call list_notes to find valid IDs.',
  );

export const noteRecordSchema = z.object({
  id: noteIdSchema,
  account: singleLineString("Account", 80),
  title: singleLineString("Title", 120),
  body: multiLineNoteString("Body", 2000),
  tag: noteTagSchema,
  createdAt: z.string().datetime(),
});

export type NoteRecord = z.infer<typeof noteRecordSchema>;

export const noteSummarySchema = z.object({
  id: noteIdSchema,
  account: z.string(),
  title: z.string(),
  tag: noteTagSchema,
  preview: z.string(),
  createdAt: z.string().datetime(),
});

export type NoteSummary = z.infer<typeof noteSummarySchema>;

export interface ListNotesOptions {
  tag?: NoteTag;
  account?: string;
  limit: number;
}

export interface ListNotesResult {
  notes: NoteSummary[];
  returned: number;
  totalMatched: number;
  truncated: boolean;
}

export type GetNoteResult =
  | { ok: true; note: NoteRecord }
  | { ok: false; reason: "not_found" | "corrupted" };

export type DeleteNoteResult =
  | { ok: true; id: string; account: string; title: string }
  | { ok: false; reason: "not_found" };

function assertScopePart(label: string, value: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes(":")) {
    throw new Error(`Invalid note scope ${label}.`);
  }
  return trimmed;
}

/** Builds the tenant- and user-scoped KV key prefix: `org:<orgId>:user:<userId>:note:`. */
export function noteKeyPrefix(scope: NoteScope): string {
  const orgId = assertScopePart("orgId", scope.orgId);
  const userId = assertScopePart("userId", scope.userId);
  return `org:${orgId}:user:${userId}:note:`;
}

/** Builds the full KV storage key for one user's note inside one company. */
export function noteKey(scope: NoteScope, id: string): string {
  return `${noteKeyPrefix(scope)}${id}`;
}

/** Builds the canonical MCP resource URI (`note://{id}`) for a saved note. */
export function noteUri(id: string): string {
  return `${NOTE_URI_SCHEME}${id}`;
}

/** Formats a saved note record consistently for both `get_note` tool output and `resources/read`. */
export function formatNoteText(note: NoteRecord): string {
  return `${note.title} (${note.id})\nAccount: ${note.account} | Tag: ${note.tag} | Created: ${note.createdAt}\n\n${note.body}`;
}

function createNoteId(): string {
  return `note_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

/** Builds a single-line Unicode-safe preview capped at `maxLength` characters. */
export function buildPreview(
  body: string,
  maxLength = PREVIEW_MAX_LENGTH,
): string {
  const normalized = body.replace(/\s+/g, " ").trim();
  const characters = Array.from(normalized);
  if (characters.length <= maxLength) {
    return normalized;
  }
  return `${characters.slice(0, Math.max(0, maxLength - 3)).join("")}...`;
}

function toNoteSummary(note: NoteRecord): NoteSummary {
  return {
    id: note.id,
    account: note.account,
    title: note.title,
    tag: note.tag,
    preview: buildPreview(note.body),
    createdAt: note.createdAt,
  };
}

function parseNoteRecord(rawText: string): NoteRecord | null {
  try {
    const parsed = noteRecordSchema.safeParse(JSON.parse(rawText));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Collects note keys strictly under the caller's `org:<orgId>:user:<userId>:note:` prefix. */
async function listAllNoteKeys(
  kv: KVNamespace,
  scope: NoteScope,
): Promise<{ keys: string[]; scanTruncated: boolean }> {
  const prefix = noteKeyPrefix(scope);
  const keys: string[] = [];
  let cursor: string | undefined;
  let listComplete = false;

  for (
    let page = 0;
    page < KV_MAX_LIST_PAGES && keys.length < KV_MAX_KEYS_SCANNED;
    page++
  ) {
    const remaining = KV_MAX_KEYS_SCANNED - keys.length;
    const pageResult = await kv.list({
      prefix,
      limit: remaining,
      ...(cursor ? { cursor } : {}),
    });
    for (const entry of pageResult.keys) {
      keys.push(entry.name);
    }
    if (pageResult.list_complete) {
      listComplete = true;
      break;
    }
    cursor = pageResult.cursor;
  }

  return { keys, scanTruncated: !listComplete };
}

/** Lists one user's notes in their company from Workers KV, sorted newest first without returning full bodies. */
export async function listNotes(
  kv: KVNamespace,
  scope: NoteScope,
  options: ListNotesOptions,
): Promise<ListNotesResult> {
  const { keys, scanTruncated } = await listAllNoteKeys(kv, scope);
  if (keys.length === 0) {
    return { notes: [], returned: 0, totalMatched: 0, truncated: false };
  }

  const parsedNotes: NoteRecord[] = [];
  // Fetch raw text in chunks of 100 keys so one corrupted value never fails the entire batch.
  for (let offset = 0; offset < keys.length; offset += KV_BATCH_GET_LIMIT) {
    const batchKeys = keys.slice(offset, offset + KV_BATCH_GET_LIMIT);
    const batchValues = await kv.get(batchKeys, "text");
    for (const rawValue of batchValues.values()) {
      if (rawValue === null) {
        continue;
      }
      const parsed = parseNoteRecord(rawValue);
      if (parsed) {
        parsedNotes.push(parsed);
      }
    }
  }

  const accountNeedle = options.account?.toLowerCase();
  const filtered = parsedNotes.filter((note) => {
    if (options.tag && note.tag !== options.tag) {
      return false;
    }
    if (
      accountNeedle &&
      !note.account.toLowerCase().includes(accountNeedle)
    ) {
      return false;
    }
    return true;
  });

  filtered.sort((a, b) => {
    const timeDiff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
    if (timeDiff !== 0) {
      return timeDiff;
    }
    return b.id.localeCompare(a.id);
  });

  const sliced = filtered.slice(0, options.limit).map(toNoteSummary);
  return {
    notes: sliced,
    returned: sliced.length,
    totalMatched: filtered.length,
    truncated: scanTruncated || filtered.length > sliced.length,
  };
}

/** Fetches one full note record by ID within the caller's company + user scope. */
export async function getNote(
  kv: KVNamespace,
  scope: NoteScope,
  id: string,
): Promise<GetNoteResult> {
  const rawText = await kv.get(noteKey(scope, id), "text");
  if (rawText === null) {
    return { ok: false, reason: "not_found" };
  }

  const parsed = parseNoteRecord(rawText);
  if (!parsed) {
    return { ok: false, reason: "corrupted" };
  }
  return { ok: true, note: parsed };
}

/** Creates and persists a new note scoped to the caller's company and user ID in Workers KV. */
export async function createNote(
  kv: KVNamespace,
  scope: NoteScope,
  input: {
    account: string;
    title: string;
    body: string;
    tag: NoteTag;
  },
): Promise<NoteRecord> {
  const record: NoteRecord = {
    id: createNoteId(),
    account: input.account,
    title: input.title,
    body: input.body.replace(/\r\n?/g, "\n").trim(),
    tag: input.tag,
    createdAt: new Date().toISOString(),
  };

  await kv.put(noteKey(scope, record.id), JSON.stringify(record));
  return record;
}

/** Deletes an existing note belonging to the caller in Workers KV, failing explicitly when not found. */
export async function deleteNote(
  kv: KVNamespace,
  scope: NoteScope,
  id: string,
): Promise<DeleteNoteResult> {
  const key = noteKey(scope, id);
  const rawText = await kv.get(key, "text");
  if (rawText === null) {
    return { ok: false, reason: "not_found" };
  }

  // Allow cleanup of corrupted KV entries while preserving metadata when readable.
  const parsed = parseNoteRecord(rawText);
  const account = parsed?.account ?? "Unknown account";
  const title = parsed?.title ?? "(unreadable note)";

  await kv.delete(key);
  return { ok: true, id, account, title };
}
