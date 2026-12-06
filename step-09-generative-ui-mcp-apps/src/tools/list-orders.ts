import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  ORDER_STATUSES,
  isoDateSchema,
  listOrders,
  listOrdersOutputSchema,
  tenantEntityIdSchema,
  validateListOrdersInput,
} from "../db/queries";
import { WIDGET_URIS } from "../widgets/registry";
import { runTenantTool } from "./context";
import { budgetListOrdersForUi } from "./payload-budget";

const listOrdersInputSchema = z.strictObject({
  customerId: tenantEntityIdSchema
    .optional()
    .describe("Optional customer ID filter (e.g. 'CUST-001')."),
  productId: tenantEntityIdSchema
    .optional()
    .describe("Optional product ID filter (e.g. 'PROD-RICE25')."),
  status: z
    .enum(ORDER_STATUSES)
    .optional()
    .describe("Optional order status filter ('pending', 'confirmed', 'shipped', 'delivered', 'cancelled')."),
  dateFrom: isoDateSchema
    .optional()
    .describe("Optional inclusive start date filter (YYYY-MM-DD)."),
  dateTo: isoDateSchema
    .optional()
    .describe("Optional inclusive end date filter (YYYY-MM-DD)."),
  limit: z
    .number()
    .int("Limit must be a whole number.")
    .min(1, "Limit must be at least 1.")
    .max(50, "Limit must be 50 or fewer.")
    .default(10)
    .describe("Maximum number of orders per page (1 to 50, defaults to 10)."),
  cursor: z
    .string()
    .trim()
    .min(1, "Cursor cannot be empty.")
    .max(256, "Cursor is too long.")
    .optional()
    .describe("Opaque pagination cursor returned as nextCursor from a previous list_orders call."),
});

/** Registers `list_orders` with filters, pagination, and interactive `OrdersTable` UI metadata. */
export function registerListOrdersTool(server: McpServer): void {
  registerAppTool(
    server,
    "list_orders",
    {
      title: "List Orders",
      description:
        "Show an interactive Orders Table widget in the chat and list Stockroom orders for your signed-in company with optional filters (dateFrom, dateTo, customerId, productId, status) and keyset cursor pagination. Use this whenever the user asks to see, list, browse, or filter individual orders. Scoped strictly to your company.",
      inputSchema: listOrdersInputSchema,
      outputSchema: listOrdersOutputSchema,
      _meta: {
        ui: {
          resourceUri: WIDGET_URIS.ordersTable,
        },
      },
      annotations: {
        title: "List Orders",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (input) =>
      runTenantTool(
        "Could not list orders from Neon Postgres right now.",
        async (tx, caller) => {
          const rawResult = await listOrders(tx, caller.orgId, input);
          const { structured, text } = budgetListOrdersForUi(rawResult);

          return {
            content: [{ type: "text" as const, text }],
            structuredContent: { ...structured },
          };
        },
        () => {
          validateListOrdersInput(input);
        },
      ),
  );
}
