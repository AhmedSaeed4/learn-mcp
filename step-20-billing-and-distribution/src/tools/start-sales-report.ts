import { credits } from "../durable-objects/credits";
import {
  confirmationInputFields,
  confirmationRequiredOutputSchema,
  requireConfirmation,
} from "../security/confirmations";
import { jobId } from "../billing/operation";
import { logDiagnostic } from "../telemetry/diagnostics";
import { captureTrace, inSpan } from "../telemetry/spans";
import type { McpServer } from "@modelcontextprotocol/server";
import { requireToolScope, SCOPE_WRITE } from "../security/scopes";
import { z } from "zod";
import { createQueuedReport, markReportFailed } from "../reports/queries";
import { createTenantEnvelope } from "../tenant/helpers";
import { withTenantDb } from "../tenant/router";
import {
  getRuntimeEnv,
  handleTenantToolError,
  requireWriteCallerForTool,
  toolError,
} from "./context";

const startSalesReportInputSchema = z.strictObject({
  ...confirmationInputFields,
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
  requireToolScope(
    server.registerTool(
      "start_sales_report",
      {
        title: "Start Sales Report",
        description:
          "Ask for confirmation of 10 credits before queueing a single calendar-year report and return the report and run IDs. Follow it with get_report_status and use approve_report after reviewing the draft. For a progress widget or multiple years, use generate_sales_report.",
        inputSchema: startSalesReportInputSchema,
        outputSchema: z.union([
          startSalesReportOutputSchema,
          confirmationRequiredOutputSchema,
        ]),
        annotations: {
          title: "Start Sales Report",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async ({ year, confirmationToken, confirmation }, ctx) => {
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
        const gate = await requireConfirmation({
          caller,
          ctx,
          tool: "start_sales_report",
          boundArgs: { year: reportYear, endYear: reportYear },
          summary: `Start a report for ${reportYear}? A saved draft counts even if publication is later declined.`,
          typedValue: "REPORT",
          typedNoun: "the word REPORT",
          confirmationToken,
          confirmation,
        });
        if (!gate.confirmed) return gate.response;
        const reportId = jobId();
        const params = {
          ...createTenantEnvelope(caller),
          traceContext: captureTrace(),
          reportId,
          year: reportYear,
          endYear: reportYear,
          confirmLargeReport: false,
        };
        await credits(runtimeEnv, caller.orgId).stage(
          reportId,
          caller.orgId,
          caller.dbBinding,
          JSON.stringify(params),
        );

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
          const instance = await inSpan(
            "stockroom.workflow.start",
            caller,
            () =>
              runtimeEnv.SALES_REPORT_WORKFLOW.create({
                id: reportId,
                params,
              }),
          );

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
          logDiagnostic(
            "error",
            "workflow.start_failed",
            error,
            caller.requestId,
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
            logDiagnostic(
              "error",
              "workflow.persist_failure",
              cleanupError,
              caller.requestId,
            );
          }
          return toolError(
            "Could not start the sales report Workflow right now. Retry start_sales_report.",
          );
        }
      },
    ),
    SCOPE_WRITE,
  );
}
