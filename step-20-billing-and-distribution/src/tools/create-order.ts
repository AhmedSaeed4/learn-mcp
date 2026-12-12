import {recordOperation} from "../billing/operation";
import { logDiagnostic } from "../telemetry/diagnostics";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  CREATE_ORDER_STATUSES,
  type PendingOutboxEvent,
  createOrder,
  createOrderOutputSchema,
  orderDateSchema,
  tenantEntityIdSchema,
  validateCreateOrderInput,
} from "../db/queries";
import { publishNewEvents } from "../queues/events";
import {
  confirmationInputFields,
  confirmationRequiredOutputSchema,
  requireConfirmation,
} from "../security/confirmations";
import { requireToolScope, SCOPE_WRITE } from "../security/scopes";
import { type TenantContext } from "../tenant/helpers";
import {
  getRuntimeEnv,
  requireCallerForTool,
  runTenantTool,
} from "./context";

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
  ...confirmationInputFields,
});

/** Registers transactional `create_order` copying current catalog_price into order_items.unit_price. */
export function registerCreateOrderTool(server: McpServer): void {
  requireToolScope(
    server.registerTool(
      "create_order",
      {
        title: "Create Order",
        description:
        "Place a single fully specified order or submit the OrderForm selection. Provide the customer and product IDs with quantities. The server shows the details and asks the user to confirm before saving. Use submit_draft to save an existing draft.",
        inputSchema: createOrderInputSchema,
        outputSchema: z.union([
          createOrderOutputSchema,
          confirmationRequiredOutputSchema,
        ]),
        annotations: {
          title: "Create Order",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async (input: z.infer<typeof createOrderInputSchema>, ctx) => {
        const { confirmationToken, confirmation, ...orderInput } = input;
        const authResult = requireCallerForTool();
        if (!authResult.ok) {
          return authResult.response;
        }
        const totalUnits = orderInput.items.reduce(
          (sum, item) => sum + item.quantity,
          0,
        );
        const gate = await requireConfirmation({
          caller: authResult.caller,
          ctx,
          tool: "create_order",
          boundArgs: orderInput,
          summary:
            `Create an order for customer ${orderInput.customerId} ` +
            `(${orderInput.items.length} line(s), ${totalUnits} unit(s), date ${orderInput.orderDate ?? "today"}, status ${orderInput.status})? ` +
            `Prices are copied from the current catalog when the order is saved.`,
          typedValue: orderInput.customerId,
          typedNoun: "the customer ID exactly as shown above",
          confirmationToken,
          confirmation,
        });
        if (!gate.confirmed) {
          return gate.response;
        }

        const pendingEvents: PendingOutboxEvent[] = [];
      let committedCaller: TenantContext | null = null;
      const result = await runTenantTool(
        "create_order",
        "Could not create the order in Neon Postgres right now.",
        async (tx, caller) => {
          committedCaller = caller;
          const created = await createOrder(tx, caller.orgId, orderInput, {
            actorUserId: caller.userId,
            requestId: caller.requestId,
            pendingEvents,
          });
          await recordOperation(tx,caller.orgId);
          const itemLines = created.order.items.map(
            (i) =>
              `  ${i.lineNo}. ${i.productName} (${i.productId}, ${i.sku}) x ${i.quantity} @ ${created.order.currency ?? ""} ${i.unitPrice.toFixed(2)} = ${created.order.currency ?? ""} ${i.lineTotal.toFixed(2)}`,
          );
          const text = `${created.summary}\n${itemLines.join("\n")}`;

          return {
            content: [{ type: "text" as const, text }],
            structuredContent: { ...created },
          };
        },
        () => {
          validateCreateOrderInput(orderInput);
        },
        { rateLimitWrite: true },
      );

      // Publish only after runTenantTool's transaction has committed, and never
      // fail the (already committed) order over event delivery: unpublished
      // outbox rows are retried by the sweep. Rolled-back orders collected
      // nothing (or the result is an error) and publish nothing.
      const isError =
        result !== null &&
        typeof result === "object" &&
        "isError" in result &&
        (result as { isError?: unknown }).isError === true;
      if (!isError && committedCaller && pendingEvents.length > 0) {
        try {
          await publishNewEvents(getRuntimeEnv(), committedCaller, pendingEvents);
        } catch (error) {
          logDiagnostic("error", "events.publish_deferred", error, authResult.caller.requestId);
        }
      }
        return result;
      },
    ),
    SCOPE_WRITE,
  );
}
