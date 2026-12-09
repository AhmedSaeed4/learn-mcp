import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  CREATE_ORDER_STATUSES,
  createOrder,
  createOrderOutputSchema,
  orderDateSchema,
  tenantEntityIdSchema,
  validateCreateOrderInput,
} from "../db/queries";
import { runTenantTool } from "./context";

const createOrderItemInputSchema = z.strictObject({
  productId: tenantEntityIdSchema.describe(
    "Product ID from your company catalog (e.g. 'PROD-RICE25').",
  ),
  quantity: z
    .number()
    .int("Quantity must be a whole number.")
    .min(1, "Quantity must be at least 1.")
    .max(10_000, "Quantity must be 10,000 or fewer.")
    .describe("Positive whole-number quantity to order."),
});

const createOrderInputSchema = z.strictObject({
  customerId: tenantEntityIdSchema.describe(
    "Customer ID in your company (e.g. 'CUST-001').",
  ),
  orderDate: orderDateSchema
    .optional()
    .describe("Optional order date (YYYY-MM-DD, between 2000-01-01 and 2099-12-31). Defaults to today's UTC date."),
  status: z
    .enum(CREATE_ORDER_STATUSES)
    .default("pending")
    .describe("Initial order status ('pending' or 'confirmed', defaults to 'pending')."),
  items: z
    .array(createOrderItemInputSchema)
    .min(1, "Order must include at least 1 item.")
    .max(50, "Order cannot include more than 50 lines.")
    .describe("Line items to create; unit_price is copied automatically from current products.catalog_price."),
});

/** Registers transactional `create_order` copying current catalog_price into order_items.unit_price. */
export function registerCreateOrderTool(server: McpServer): void {
  server.registerTool(
    "create_order",
    {
      title: "Create Order",
      description:
        "Create a new Stockroom order and its order_items in a single transaction for your signed-in company. Requires an explicit customerId and 1–25 unique productId/integer quantity items (defaults orderDate to today UTC and status to 'pending'). Validates tenant ownership and snapshots each active product's catalog_price into unit_price; confirm details with the user before writing.",
      inputSchema: createOrderInputSchema,
      outputSchema: createOrderOutputSchema,
      annotations: {
        title: "Create Order",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    (input) =>
      runTenantTool(
        "Could not create the order in Neon Postgres right now.",
        async (tx, caller) => {
          const result = await createOrder(tx, caller.orgId, input);
          const itemLines = result.order.items.map(
            (i) =>
              `  ${i.lineNo}. ${i.productName} (${i.productId}, ${i.sku}) x ${i.quantity} @ $${i.unitPrice.toFixed(2)} = $${i.lineTotal.toFixed(2)}`,
          );
          const text = `${result.summary}\n${itemLines.join("\n")}`;

          return {
            content: [{ type: "text", text }],
            structuredContent: { ...result },
          };
        },
        () => {
          validateCreateOrderInput(input);
        },
        { rateLimitWrite: true },
      ),
  );
}
