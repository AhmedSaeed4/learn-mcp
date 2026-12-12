import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { requireToolScope, SCOPE_READ } from "../security/scopes";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  SALES_BASES,
  SUMMARY_GROUP_BY,
  getCompanyCurrency,
  getSalesSummary,
  getSalesSummaryOutputSchema,
  isoDateSchema,
  validateGetSalesSummaryInput,
} from "../db/queries";
import { WIDGET_URIS } from "../widgets/registry";
import { runTenantTool } from "./context";
import { budgetSalesSummaryResultForUi } from "./payload-budget";

const getSalesSummaryInputSchema = z.strictObject({
  groupBy: z
    .enum(SUMMARY_GROUP_BY)
    .default("month")
    .describe("Dimension to aggregate totals by: 'month', 'product', or 'customer'."),
  dateFrom: isoDateSchema
    .optional()
    .describe("Optional inclusive start date filter (YYYY-MM-DD)."),
  dateTo: isoDateSchema
    .optional()
    .describe("Optional inclusive end date filter (YYYY-MM-DD)."),
  basis: z.enum(SALES_BASES).optional()
    .describe("Explicit order revenue basis. Booked includes confirmed, shipped, and delivered orders. When set, it takes precedence over includeCancelled."),
  includeCancelled: z
    .boolean()
    .default(false)
    .describe("Include cancelled orders in totals (defaults to false)."),
  limit: z
    .number()
    .int("Limit must be a whole number.")
    .min(1, "Limit must be at least 1.")
    .max(50, "Limit must be 50 or fewer.")
    .default(12)
    .describe("Maximum number of summary groups to return (1 to 50, defaults to 12)."),
});

/** Registers `get_sales_summary` returning company-scoped totals and interactive `SalesChart` UI metadata. */
export function registerGetSalesSummaryTool(server: McpServer): void {
  requireToolScope(registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Get Sales Summary",
      description:
        "Show immediate sales totals and a SalesChart grouped by month, product, or customer. Use date filters and an explicit basis such as booked. Use limit 10 for the top ten SKUs. For a report that runs in the background and awaits approval, use generate_sales_report.",
      inputSchema: getSalesSummaryInputSchema,
      outputSchema: getSalesSummaryOutputSchema,
      _meta: {
        ui: {
          resourceUri: WIDGET_URIS.salesChart,
        },
      },
      annotations: {
        title: "Get Sales Summary",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (input) =>
      runTenantTool(
        "get_sales_summary",
        "Could not compute sales summary from Neon Postgres right now.",
        async (tx, caller) => {
          const rawResult = await getSalesSummary(tx, caller.orgId, input);
          const currency = await getCompanyCurrency(tx, caller.orgId);
          const { structured, text } = budgetSalesSummaryResultForUi({ ...rawResult, currency });

          return {
            content: [{ type: "text" as const, text }],
            structuredContent: { ...structured },
          };
        },
        () => {
          validateGetSalesSummaryInput(input);
        },
        { rateLimitRead: true },
      ),
  ), SCOPE_READ);
}
