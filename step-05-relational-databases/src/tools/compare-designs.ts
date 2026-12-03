import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  COMPARE_FOCUSES,
  compareDesignsForCompany,
  compareDesignsOutputSchema,
} from "../db/queries";
import { withAuthenticatedPg } from "./context";

const compareDesignsInputSchema = z.object({
  focus: z
    .enum(COMPARE_FOCUSES)
    .default("all")
    .describe(
      "Which schema design comparison to inspect: 'all' (recommended), 'update_anomaly_cities', '1nf_repeating_groups', 'insert_anomaly_catalog', or 'price_drift_3nf'.",
    ),
});

/** Registers `compare_designs` contrasting `staging.flat_sales` against the 3NF tables for `caller.orgId`. */
export function registerCompareDesignsTool(server: McpServer): void {
  server.registerTool(
    "compare_designs",
    {
      title: "Compare Flat Spreadsheet vs 3NF Design",
      description:
        "Run side-by-side parameterized queries comparing the messy staging.flat_sales spreadsheet against Stockroom's normalized 3NF tables (customers, categories, products, orders, order_items) for your signed-in company. Shows exact numerical discrepancies and anomalies: customers appearing in two cities (update anomaly), multi-product comma-separated cells breaking 1NF counts/totals, unordered catalog products (insert anomaly), and historical vs catalog price drift. Read-only.",
      inputSchema: compareDesignsInputSchema,
      outputSchema: compareDesignsOutputSchema,
      annotations: {
        title: "Compare Flat Spreadsheet vs 3NF Design",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    ({ focus }) =>
      withAuthenticatedPg(
        "Could not compare flat vs 3NF sales designs right now.",
        async (client, caller) => {
          const report = await compareDesignsForCompany(
            client,
            caller.orgId,
            focus,
          );
          const details: string[] = [report.summary];

          if (report.anomalies.updateAnomalyCustomerCities?.length) {
            for (const c of report.anomalies.updateAnomalyCustomerCities) {
              details.push(
                `Update anomaly (cities): ${c.customerName} (${c.customerId}) appears in [${c.flatCities.join(", ")}] in staging.flat_sales, vs canonical "${c.normalizedCanonicalCity}" ($${c.normalizedCustomerRevenue.toFixed(2)}) in public.customers.`,
              );
            }
          }
          if (report.anomalies.firstNormalFormRepeatingGroups) {
            const r = report.anomalies.firstNormalFormRepeatingGroups;
            details.push(
              `1NF repeating groups: ${r.multiProductFlatRows} multi-SKU flat row(s) (${r.multiProductOrderIds.join(", ")}) pack multiple SKUs into one cell (${r.miscategorizedFlatRows} single-SKU flat row(s) carry a mismatched category); naive single-SKU flat aggregation drops $${r.revenueOmittedByNaiveFlatQuery.toFixed(2)} and ${r.unitsOmittedByNaiveFlatQuery} units compared to 3NF.`,
            );
          }
          if (report.anomalies.insertAnomalyCatalog) {
            const ins = report.anomalies.insertAnomalyCatalog;
            details.push(
              `Insert anomaly: staging.flat_sales only knows ${ins.distinctSingleSkusInFlatOrders} ordered SKUs, while public.products holds ${ins.totalProductsInNormalizedCatalog} SKUs (${ins.unorderedCatalogProducts.length} unordered catalog items).`,
            );
          }
          if (report.anomalies.priceDriftIntentionalCopy) {
            const pd = report.anomalies.priceDriftIntentionalCopy;
            details.push(
              `Price drift (intentional copy, excluding cancelled orders): recorded historical revenue is $${pd.historicalOrderRevenue.toFixed(2)} vs $${pd.repricedAtCurrentCatalog.toFixed(2)} if overwritten by current catalog_price (drift: $${pd.totalRevenueDriftIfOverwritten.toFixed(2)}).`,
            );
          }

          return {
            content: [{ type: "text", text: details.join("\n") }],
            structuredContent: { ...report },
          };
        },
      ),
  );
}
