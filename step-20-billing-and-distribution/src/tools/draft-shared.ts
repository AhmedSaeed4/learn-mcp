import { z } from "zod";
import { CREATE_ORDER_STATUSES } from "../db/queries";
import type { DraftOrderSnapshot } from "../durable-objects/user-state";

export const draftOrderItemOutputSchema = z.object({
  productId: z.string(),
  quantity: z.number().int().positive(),
});

export const draftStateOutputSchema = z.object({
  organizationId: z.string(),
  hasDraft: z.boolean(),
  draftId: z.string().nullable(),
  customerId: z.string().nullable(),
  orderDate: z.string().nullable(),
  status: z.enum(CREATE_ORDER_STATUSES).nullable(),
  items: z.array(draftOrderItemOutputSchema),
  lineCount: z.number().int().nonnegative(),
  totalUnits: z.number().int().nonnegative(),
  updatedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  summary: z.string(),
});

export type DraftStateOutput = z.infer<typeof draftStateOutputSchema>;

/** Builds a consistent structured draft payload and concise text summary for MCP draft tools. */
export function buildDraftStateOutput(
  orgId: string,
  draft: DraftOrderSnapshot | null,
  prefix?: string,
): DraftStateOutput {
  if (!draft) {
    return {
      organizationId: orgId,
      hasDraft: false,
      draftId: null,
      customerId: null,
      orderDate: null,
      status: null,
      items: [],
      lineCount: 0,
      totalUnits: 0,
      updatedAt: null,
      expiresAt: null,
      summary:
        prefix ??
        `No active draft order for company ${orgId}. Use add_to_draft to start one.`,
    };
  }

  const totalUnits = draft.items.reduce((acc, item) => acc + item.quantity, 0);
  const updatedAt = new Date(draft.updatedAtMs).toISOString();
  const expiresAt = new Date(draft.expiresAtMs).toISOString();
  const customerLabel = draft.customerId
    ? `customer ${draft.customerId}`
    : "no customerId set yet";
  const itemsLabel =
    draft.items.length === 0
      ? "0 items"
      : `${draft.items.length} line(s) (${totalUnits} total unit(s))`;
  const linesText =
    draft.items.length > 0
      ? ` Items: ${draft.items.map((i) => `${i.productId} x ${i.quantity}`).join(", ")}.`
      : "";

  const summary = `${prefix ? `${prefix} ` : ""}Draft ${draft.draftId} for ${customerLabel} (${draft.status}${draft.orderDate ? `, date ${draft.orderDate}` : ""}): ${itemsLabel}.${linesText} Expires if untouched after ${expiresAt}.`;

  return {
    organizationId: orgId,
    hasDraft: true,
    draftId: draft.draftId,
    customerId: draft.customerId,
    orderDate: draft.orderDate,
    status: draft.status,
    items: draft.items,
    lineCount: draft.items.length,
    totalUnits,
    updatedAt,
    expiresAt,
    summary,
  };
}

/**
 * Derives a deterministic `ORD-...` identifier bound strictly to `(orgId, draftId)`—never mutable
 * `orderDate` or `updatedAtMs`—so retries always target the same order ID.
 */
export async function deriveDeterministicOrderId(
  orgId: string,
  draftId: string,
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${orgId}:${draftId}`),
  );
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 20)
    .toUpperCase();
  return `ORD-${hex}`;
}
