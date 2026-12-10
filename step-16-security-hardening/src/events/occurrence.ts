import {
  ORDER_CREATED_CUSTOMER_NAME_MAX,
  type EventOccurrence,
  eventOccurrenceSchema,
  isEventName,
  truncateUtf16Safe,
} from "./types";

/**
 * Shared mapping from `public.event_outbox` rows to wire occurrences, used by
 * the poll handler, the `list_recent_events` tool, and the webhook consumer.
 * Stored payloads are re-validated against the strict payload schemas on
 * every read: a row that no longer validates is dropped, never delivered.
 */
export interface OutboxRow {
  event_id: string;
  name: string;
  data: unknown;
  seq: string | number;
  created_at: string | Date;
}

/** Column list for occurrence reads (`created_at` cast so drivers return text, not Date). */
export const OUTBOX_OCCURRENCE_COLUMNS =
  "event_id, name, data, seq::TEXT AS seq, created_at::TEXT AS created_at";

/** Formats a Postgres timestamptz text value as an ISO 8601 UTC timestamp. */
export function formatEventTimestamp(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

/**
 * Clips `order.created.customerName` to the schema limit. Rows written before
 * the write-side cap (or by an older step) stay deliverable instead of failing
 * validation and silently vanishing.
 */
function normalizeOccurrenceData(data: unknown): unknown {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return data;
  }
  const record = data as Record<string, unknown>;
  if (typeof record.customerName !== "string") {
    return data;
  }
  return {
    ...record,
    customerName: truncateUtf16Safe(
      record.customerName,
      ORDER_CREATED_CUSTOMER_NAME_MAX,
    ),
  };
}

/** Builds (and validates) the wire occurrence for one outbox row, or null when unusable. */
export function toEventOccurrence(row: OutboxRow): EventOccurrence | null {
  if (!isEventName(row.name)) {
    return null;
  }
  const candidate = {
    eventId: row.event_id,
    name: row.name,
    timestamp: formatEventTimestamp(row.created_at),
    data: normalizeOccurrenceData(row.data),
    cursor: String(row.seq),
  };
  const parsed = eventOccurrenceSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}
