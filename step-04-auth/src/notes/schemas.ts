import { completable } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  NOTE_TAGS,
  isNoteTag,
  multiLineNoteString,
  noteIdSchema,
  noteRecordSchema,
  noteSummarySchema,
  noteTagSchema,
  singleLineString,
} from "./store";

export const listNotesInputSchema = z.object({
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

export const listNotesOutputSchema = z.object({
  notes: z.array(noteSummarySchema),
  returned: z.number().int().min(0),
  totalMatched: z.number().int().min(0),
  truncated: z.boolean(),
});

export const getNoteInputSchema = z.object({
  id: noteIdSchema.describe(
    "Exact note ID returned by list_notes or create_note (for example 'note_a1b2c3d4e5f6').",
  ),
});

export const getNoteOutputSchema = z.object({
  note: noteRecordSchema,
});

export const createNoteInputSchema = z.object({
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

export const createNoteOutputSchema = z.object({
  note: noteRecordSchema,
});

export const deleteNoteInputSchema = z.object({
  id: noteIdSchema.describe(
    "Exact ID of the note to permanently delete (for example 'note_a1b2c3d4e5f6').",
  ),
});

export const deleteNoteOutputSchema = z.object({
  deleted: z.literal(true),
  id: z.string(),
  account: z.string(),
  title: z.string(),
});

export const summarizeNotesArgsSchema = z.object({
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
