import type { McpServer } from "@modelcontextprotocol/server";
import { requireToolScope, SCOPE_WRITE } from "../security/scopes";
import { z } from "zod";
import { sanitizeDbError } from "../db/client";
import { createQueuedReport, markReportFailed } from "../reports/queries";
import { createTenantEnvelope, tenantLogPrefix } from "../tenant/helpers";
import { withTenantDb } from "../tenant/router";
import {
  getRuntimeEnv,
  handleTenantToolError,
  requireWriteCallerForTool,
  toolError,
} from "./context";

const startSalesReportInputSchema = z.strictObject({
  year: z
    .number()
    .int("Year must be a whole number.")
    .min(2000, "Year must be 2000 or later.")
    .max(2100, "Year must be 2100 or earlier.")
    .optional()
    .describe(
      "Calendar year to report on (YYYY). Defaults to the current year.",
    ),
});

const startSalesReportOutputSchema = z.object({
  organizationId: z.string(),
  reportId: z.string(),
  runId: z.string(),
  year: z.number().int(),
  status: z.literal("queued"),
  summary: z.string(),
});

/**
 * Registers `start_sales_report`: creates the tracking row, starts the durable Workflow,
 * and returns its run ID immediately so the model can poll with `get_report_status`.
 */
export function registerStartSalesReportTool(server: McpServer): void {
  requireToolScope(server.registerTool(
    "start_sales_report",
    {
      title: "Start Sales Report",
      description:
        "Start a durable year-end sales report Workflow for your signed-in company and return its reportId/runId immediately. The Workflow reads the year's orders in the background, computes totals by month, product and customer, and waits for a manager's approval. Use get_report_status to follow progress and approve_report (admin) to approve publishing. Scoped strictly to your company.",
      inputSchema: startSalesReportInputSchema,
      outputSchema: startSalesReportOutputSchema,
      annotations: {
        title: "Start Sales Report",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ year }) => {
      const authResult = await requireWriteCallerForTool();
      if (!authResult.ok) {
        return authResult.response;
      }
      const { caller } = authResult;
      const runtimeEnv = getRuntimeEnv();
      if (!runtimeEnv.SALES_REPORT_WORKFLOW) {
        return toolError(
          "Sales report Workflow binding (SALES_REPORT_WORKFLOW) is not configured.",
        );
      }

      const reportYear = year ?? new Date().getUTCFullYear();
      const reportId = crypto.randomUUID();

      try {
        await withTenantDb(runtimeEnv, caller, (tx) =>
          createQueuedReport(tx, caller.orgId, {
            reportId,
            startedByUserId: caller.userId,
            year: reportYear,
            endYear: reportYear,
          }),
        );
      } catch (error) {
        return handleTenantToolError(
          caller,
          "start_sales_report",
          "Could not record the sales report in Neon Postgres right now.",
          error,
        );
      }

      try {
        const instance = await runtimeEnv.SALES_REPORT_WORKFLOW.create({
          id: reportId,
          params: {
            ...createTenantEnvelope(caller),
            reportId,
            year: reportYear,
            endYear: reportYear,
            confirmLargeReport: false,
          },
        });

        const summary = `Started sales report ${reportId} for "${caller.orgName}" (${reportYear}). Call get_report_status with reportId "${reportId}" to follow progress; a manager approves it with approve_report.`;

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: {
            organizationId: caller.orgId,
            reportId,
            runId: instance.id,
            year: reportYear,
            status: "queued" as const,
            summary,
          },
        };
      } catch (error) {
        console.error(
          `${tenantLogPrefix(caller)} [start_sales_report] Could not start Workflow ${reportId}: ${sanitizeDbError(error)}`,
        );
        try {
          await withTenantDb(runtimeEnv, caller, (tx) =>
            markReportFailed(
              tx,
              caller.orgId,
              reportId,
              "The Workflow could not be started.",
            ),
          );
        } catch (cleanupError) {
          console.error(
            `${tenantLogPrefix(caller)} [start_sales_report] Could not mark ${reportId} failed: ${sanitizeDbError(cleanupError)}`,
          );
        }
        return toolError(
          "Could not start the sales report Workflow right now. Retry start_sales_report.",
        );
      }
    },
  ), SCOPE_WRITE);
}
