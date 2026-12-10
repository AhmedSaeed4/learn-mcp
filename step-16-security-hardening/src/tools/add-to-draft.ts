import type { McpServer } from "@modelcontextprotocol/server";
import { requireToolScope, SCOPE_WRITE } from "../security/scopes";
import { z } from "zod";
import { sanitizeDbError } from "../db/client";
import {
  CREATE_ORDER_STATUSES,
  orderDateSchema,
  tenantEntityIdSchema,
} from "../db/queries";
import {
  MAX_DRAFT_ITEM_QUANTITY,
  MAX_DRAFT_ITEMS,
  getUserStateStub,
} from "../durable-objects/user-state";
import { tenantLogPrefix } from "../tenant/helpers";
import {
  getRuntimeEnv,
  requireWriteCallerForTool,
  toolError,
} from "./context";
import { buildDraftStateOutput, draftStateOutputSchema } from "./draft-shared";

const draftItemInputSchema = z.strictObject({
  productId: tenantEntityIdSchema.describe(
    "Product ID from your company catalog (e.g. 'PROD-RICE25').",
  ),
  quantity: z
    .number()
    .int("Quantity must be a whole number.")
    .min(1, "Quantity must be at least 1.")
    .max(
      MAX_DRAFT_ITEM_QUANTITY,
      `Quantity must be ${MAX_DRAFT_ITEM_QUANTITY.toLocaleString("en-US")} or fewer.`,
    )
    .describe("Positive whole-number quantity to add to the draft."),
});

const addToDraftInputSchema = z
  .strictObject({
    customerId: tenantEntityIdSchema
      .optional()
      .describe(
        "Customer ID in your company (e.g. 'CUST-001'). Required before submit_draft, and preserved across subsequent add_to_draft calls.",
      ),
    orderDate: orderDateSchema
      .optional()
      .describe(
        "Optional order date (YYYY-MM-DD, between 2000-01-01 and 2099-12-31).",
      ),
    status: z
      .enum(CREATE_ORDER_STATUSES)
      .optional()
      .describe(
        "Optional order status ('pending' or 'confirmed'; defaults to 'pending').",
      ),
    items: z
      .array(draftItemInputSchema)
      .min(1, "Include at least 1 item when passing items.")
      .max(MAX_DRAFT_ITEMS, `Cannot add more than ${MAX_DRAFT_ITEMS} items at once.`)
      .optional()
      .describe(
        "Line items to add to your draft order; matching productIds have their quantities summed.",
      ),
  })
  .refine(
    (input) =>
      input.customerId !== undefined ||
      input.orderDate !== undefined ||
      input.status !== undefined ||
      (input.items !== undefined && input.items.length > 0),
    {
      message:
        "Provide at least one field to update in your draft (customerId, orderDate, status, or items).",
    },
  );

/** Registers `add_to_draft`, storing incremental per-user order drafts in `UserState`. */
export function registerAddToDraftTool(server: McpServer): void {
  requireToolScope(server.registerTool(
    "add_to_draft",
    {
      title: "Add to Draft Order",
      description:
        "Create or update your personal draft order stored in your UserState Durable Object across messages. Add line items (quantities for the same productId are summed) and/or set customerId, orderDate, or status; drafts expire automatically after 24 hours of inactivity. Call view_draft to inspect or submit_draft when ready to save to Neon.",
      inputSchema: addToDraftInputSchema,
      outputSchema: draftStateOutputSchema,
      annotations: {
        title: "Add to Draft Order",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      const authResult = await requireWriteCallerForTool();
      if (!authResult.ok) {
        return authResult.response;
      }
      const { caller } = authResult;

      try {
        const stub = getUserStateStub(getRuntimeEnv(), caller);
        const upsertResult = await stub.upsertDraft({
          ...(input.customerId !== undefined
            ? { customerId: input.customerId }
            : {}),
          ...(input.orderDate !== undefined
            ? { orderDate: input.orderDate }
            : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.items !== undefined ? { items: input.items } : {}),
        });

        if (!upsertResult.ok) {
          return toolError(upsertResult.error);
        }

        const payload = buildDraftStateOutput(
          caller.orgId,
          upsertResult.draft,
          "Draft order updated.",
        );
        return {
          content: [{ type: "text", text: payload.summary }],
          structuredContent: payload,
        };
      } catch (error) {
        console.error(
          `${tenantLogPrefix(caller)} [add_to_draft] Failed: ${sanitizeDbError(error)}`,
        );
        return toolError(
          "Could not update your draft order right now. Call view_draft before retrying.",
        );
      }
    },
  ), SCOPE_WRITE);
}
