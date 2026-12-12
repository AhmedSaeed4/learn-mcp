import {confirmationInputFields,confirmationRequiredOutputSchema,requireConfirmation} from "../security/confirmations";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { requireToolScope, SCOPE_WRITE } from "../security/scopes";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { clientDeclaresTasks } from "../tasks/capability";
import { buildCreateTaskResult, startReportTask } from "../tasks/service";
import { WIDGET_URIS } from "../widgets/registry";
import {
  handleTenantToolError,
  requireWriteCallerForTool,
  toolError,
} from "./context";

import { MAX_REPORT_YEARS } from "../billing/pricing";

const generateSalesReportInputSchema = z.strictObject({
  ...confirmationInputFields,
  year: z
    .number()
    .int("Year must be a whole number.")
    .min(2000, "Year must be 2000 or later.")
    .max(2100, "Year must be 2100 or earlier.")
    .optional()
    .describe("First calendar year of the report (YYYY). Defaults to this year."),
  endYear: z
    .number()
    .int("End year must be a whole number.")
    .min(2000, "End year must be 2000 or later.")
    .max(2100, "End year must be 2100 or earlier.")
    .optional()
    .describe(
      "Last calendar year, inclusive. Defaults to year. A span over one year asks you to confirm first.",
    ),
});

/**
 * Registers `generate_sales_report`, the task-based face of the step 13 Workflow.
 *
 * When the client declares the Tasks extension the call returns a task handle
 * immediately; otherwise it returns the same plain report handle as
 * `start_sales_report`, so every client keeps working.
 */
export function registerGenerateSalesReportTool(server: McpServer): void {
  requireToolScope(registerAppTool(
    server,
    "generate_sales_report",
    {
      title: "Generate Sales Report",
      description:
        "Use by default to start an approval-gated sales report in the background, for one or more calendar years. Returns an MCP task and the TaskStatus widget. Use tasks/get for progress when available. Other clients receive reportId/runId and use get_report_status. All reports ask for confirmation at 10 credits per calendar year.",
      inputSchema: generateSalesReportInputSchema,
      annotations: {
        title: "Generate Sales Report",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: WIDGET_URIS.taskStatus,
        },
      },
    },
    async ({ year, endYear, confirmationToken, confirmation },ctx) => {
      const authResult = await requireWriteCallerForTool();
      if (!authResult.ok) {
        return authResult.response;
      }
      const { caller } = authResult;

      const reportYear = year ?? new Date().getUTCFullYear();
      const reportEndYear = endYear ?? reportYear;
      if (reportEndYear < reportYear) {
        return toolError(
          `endYear (${reportEndYear}) must be the same as or later than year (${reportYear}).`,
        );
      }
      if (reportEndYear - reportYear + 1 > MAX_REPORT_YEARS) {
        return toolError(
          `A report covers at most ${MAX_REPORT_YEARS} years; narrow the span.`,
        );
      }

      try {
        const gate=await requireConfirmation({caller,ctx,tool:"generate_sales_report",
          boundArgs:{year:reportYear,endYear:reportEndYear},summary:`Start a report for ${reportYear} through ${reportEndYear}? A saved draft counts even if publication is later declined.`,
          typedValue:"REPORT",typedNoun:"the word REPORT",confirmationToken,confirmation});
        if(!gate.confirmed)return gate.response;
        const declaresTasks = clientDeclaresTasks(ctx);
        const started = await startReportTask(caller, {
          year: reportYear,
          endYear: reportEndYear,
          // A non-Tasks client cannot answer tasks/update, so it must never wait on one.
          confirmLargeReport: declaresTasks,
        });

        if (declaresTasks) {
          // The tool callback is typed as CallToolResult | InputRequiredResult.
          // CreateTaskResult is the extension's polymorphic tools/call result and
          // passes the SDK's encode contract (resultType "task" is allowed for
          // tools/call); there is no inputRequired() builder for it. SDK v2.4.0
          // normalizes a contentless result with `content: []`, which is harmless
          // for a task handle.
          return buildCreateTaskResult(started) as unknown as CallToolResult;
        }

        const period =
          reportYear === reportEndYear
            ? String(reportYear)
            : `${reportYear}-${reportEndYear}`;
        const summary = `Started sales report ${started.reportId} for "${caller.orgName}" (${period}). Call get_report_status with reportId "${started.reportId}" to follow progress; a manager approves it with approve_report.`;
        return {
          content: [{ type: "text", text: summary }],
          structuredContent: {
            organizationId: caller.orgId,
            reportId: started.reportId,
            runId: started.runId,
            year: reportYear,
            endYear: reportEndYear,
            status: "queued" as const,
            summary,
          },
        };
      } catch (error) {
        return handleTenantToolError(
          caller,
          "generate_sales_report",
          "Could not start the sales report right now. Retry generate_sales_report.",
          error,
        );
      }
    },
  ), SCOPE_WRITE);
}
