import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  SUMMARY_GROUP_BY,
  getSalesSummary,
  getSalesSummaryOutputSchema,
  isoDateSchema,
  validateGetSalesSummaryInput,
} from "../db/queries";
import { runTenantTool } from "./context";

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

/** Registers `get_sales_summary` returning company-scoped totals by month, product, or customer. */
export function registerGetSalesSummaryTool(server: McpServer): void {
  server.registerTool(
    "get_sales_summary",
    {
      title: "Get Sales Summary",
      description:
        "Summarize Stockroom sales totals (order count, units sold, and revenue) grouped by 'month', 'product', or 'customer' for your signed-in company, with optional dateFrom/dateTo filters. Excludes cancelled orders unless includeCancelled is true.",
      inputSchema: getSalesSummaryInputSchema,
      outputSchema: getSalesSummaryOutputSchema,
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
        "Could not compute sales summary from Neon Postgres right now.",
        async (tx, caller) => {
          const result = await getSalesSummary(tx, caller.orgId, input);
          const lines = result.groups.map((g) => {
            const idPrefix = g.key !== g.label ? `${g.key} | ` : "";
            const label = g.secondaryLabel
              ? `${g.label} (${g.secondaryLabel})`
              : g.label;
            return `- ${idPrefix}${label}: ${g.orderCount} order(s), ${g.unitsSold} unit(s), $${g.revenue.toFixed(2)}`;
          });
          const totalsLine =
            result.groups.length > 0
              ? `Totals: ${result.totals.orderCount} order(s), ${result.totals.unitsSold} unit(s), $${result.totals.revenue.toFixed(2)}`
              : null;
          const text = [
            result.summary,
            ...(totalsLine ? [totalsLine] : []),
            ...lines,
          ].join("\n");

          return {
            content: [{ type: "text", text }],
            structuredContent: { ...result },
          };
        },
        () => {
          validateGetSalesSummaryInput(input);
        },
      ),
  );
}
