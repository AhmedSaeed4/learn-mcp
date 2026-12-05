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
import { runTenantTool } from "./context";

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

/** Registers `list_orders` with filters and keyset cursor pagination inside `forTenant`. */
export function registerListOrdersTool(server: McpServer): void {
  server.registerTool(
    "list_orders",
    {
      title: "List Orders",
      description:
        "List Stockroom orders for your signed-in company with optional filters (dateFrom, dateTo, customerId, productId, status) and keyset cursor pagination. Ordered newest first. Returns compact order headers and line items scoped strictly to your company.",
      inputSchema: listOrdersInputSchema,
      outputSchema: listOrdersOutputSchema,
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
          const result = await listOrders(tx, caller.orgId, input);
          const lines = result.orders.map((o) => {
            const itemSummary =
              o.items.length > 0
                ? ` | items: ${o.items.map((i) => `${i.productId} x${i.quantity}`).join(", ")}`
                : "";
            return `- ${o.orderId} | ${o.orderDate} | ${o.status} | ${o.customerName} (${o.customerId}) | ${o.lineCount} line(s), ${o.totalUnits} unit(s), $${o.orderTotal.toFixed(2)}${itemSummary}`;
          });
          const parts = [result.summary, ...lines];
          if (result.nextCursor) {
            parts.push(`nextCursor: ${result.nextCursor}`);
          }
          const text = parts.join("\n");

          return {
            content: [{ type: "text", text }],
            structuredContent: { ...result },
          };
        },
        () => {
          validateListOrdersInput(input);
        },
      ),
  );
}
