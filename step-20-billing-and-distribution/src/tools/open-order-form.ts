import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { requireToolScope, SCOPE_READ } from "../security/scopes";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  CREATE_ORDER_STATUSES,
  getCompanyCurrency,
  getOrderFormContext,
  openOrderFormOutputSchema,
  orderDateSchema,
  tenantEntityIdSchema,
} from "../db/queries";
import { WIDGET_URIS } from "../widgets/registry";
import { runTenantTool } from "./context";
import { budgetOrderFormResultForUi } from "./payload-budget";

const openOrderFormInputSchema = z.strictObject({
  customerId: tenantEntityIdSchema
    .optional()
    .describe("Optional customer ID to preselect in the order form (e.g. 'CUST-001')."),
  orderDate: orderDateSchema
    .optional()
    .describe("Optional initial order date (YYYY-MM-DD) for the form."),
  status: z
    .enum(CREATE_ORDER_STATUSES)
    .optional()
    .describe("Optional initial order status ('pending' or 'confirmed')."),
  note: z
    .string()
    .trim()
    .max(240, "Note must be 240 characters or fewer.")
    .optional()
    .describe("Optional short guidance note displayed at the top of the order form."),
});

/**
 * Registers read-only `open_order_form`, linking to the interactive React `OrderForm`
 * widget that submits new orders through `create_order`.
 */
export function registerOpenOrderFormTool(server: McpServer): void {
  requireToolScope(registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open Order Form",
      description:
        "Open an interactive OrderForm so the user can choose a customer and products themselves. Optionally preselect a customer, date, or status. Opening the form does not save an order. Its submit action invokes create_order.",
      inputSchema: openOrderFormInputSchema,
      outputSchema: openOrderFormOutputSchema,
      _meta: {
        ui: {
          resourceUri: WIDGET_URIS.orderForm,
        },
      },
      annotations: {
        title: "Open Order Form",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (input) =>
      runTenantTool(
        "open_order_form",
        "Could not load customers and products for the order form right now.",
        async (tx, caller) => {
          const {
            customers,
            products,
            customersTruncated,
            productsTruncated,
          } = await getOrderFormContext(tx, caller.orgId, input.customerId);

          const isTruncated = customersTruncated || productsTruncated;
          const truncationNote = isTruncated
            ? " Note: Customer or active product list reached the 100-row UI limit; use find_products + create_order if an item is missing."
            : "";

          const prefill =
            input.customerId || input.orderDate || input.status || input.note
              ? {
                  ...(input.customerId ? { customerId: input.customerId } : {}),
                  ...(input.orderDate ? { orderDate: input.orderDate } : {}),
                  ...(input.status ? { status: input.status } : {}),
                  ...(input.note ? { note: input.note } : {}),
                }
              : undefined;

          const summary = `Order form ready for "${caller.orgName}" (${caller.orgId}): ${customers.length} customer(s) and ${products.length} active product(s) available.${truncationNote}`;
          const { structured, text } = budgetOrderFormResultForUi({
            organizationId: caller.orgId,
            currency: await getCompanyCurrency(tx, caller.orgId),
            organizationName: caller.orgName,
            customers,
            products,
            ...(prefill ? { prefill } : {}),
            ...(isTruncated ? { truncatedForUi: true } : {}),
            summary,
          });

          return {
            content: [{ type: "text" as const, text }],
            structuredContent: structured,
          };
        },
        undefined,
        { rateLimitRead: true },
      ),
  ), SCOPE_READ);
}
