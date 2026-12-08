import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { sanitizeDbError } from "../db/client";
import {
  formatReportSummary,
  getReportForOrg,
  isTerminalReportStatus,
  reportIdSchema,
  reportStatusSchema,
  salesReportSummarySchema,
} from "../reports/queries";
import { withTenantDb } from "../tenant/router";
import {
  getRuntimeEnv,
  handleTenantToolError,
  requireCallerForTool,
  toolError,
} from "./context";

const getReportStatusInputSchema = z.strictObject({
  reportId: reportIdSchema.describe(
    "Report ID (UUID) returned by start_sales_report.",
  ),
});

const getReportStatusOutputSchema = z.object({
  organizationId: z.string(),
  reportId: z.string(),
  status: reportStatusSchema,
  workflowStatus: z.string(),
  currentStep: z.string().nullable(),
  published: z.boolean(),
  summary: salesReportSummarySchema.nullable(),
  summaryText: z.string().nullable(),
  error: z.string().nullable(),
  updatedAt: z.string(),
});

/**
 * Registers read-only `get_report_status`: the tenant-scoped row is looked up first
 * (RLS hides other companies' runs), and only then is the Workflow binding queried.
 */
export function registerGetReportStatusTool(server: McpServer): void {
  server.registerTool(
    "get_report_status",
    {
      title: "Get Report Status",
      description:
        "Check a sales report you can see in your active company: current step, any error, Workflow state, and a short summary. While a report is awaiting approval the draft summary is returned with published=false; once approved and published it is marked published=true. Scoped strictly to your company.",
      inputSchema: getReportStatusInputSchema,
      outputSchema: getReportStatusOutputSchema,
      annotations: {
        title: "Get Report Status",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ reportId }) => {
      const authResult = requireCallerForTool();
      if (!authResult.ok) {
        return authResult.response;
      }
      const { caller } = authResult;
      const runtimeEnv = getRuntimeEnv();

      let report: Awaited<ReturnType<typeof getReportForOrg>>;
      try {
        report = await withTenantDb(runtimeEnv, caller, (tx) =>
          getReportForOrg(tx, caller.orgId, reportId),
        );
      } catch (error) {
        return handleTenantToolError(
          caller,
          "get_report_status",
          "Could not read the sales report from Neon Postgres right now.",
          error,
        );
      }

      if (!report) {
        return toolError(
          `Report "${reportId}" was not found in your company.`,
        );
      }

      let workflowStatus = "unavailable";
      let workflowError: string | null = null;
      try {
        const instance = await runtimeEnv.SALES_REPORT_WORKFLOW.get(reportId);
        const details = await instance.status();
        workflowStatus = details.status;
        workflowError = details.error
          ? sanitizeDbError(`${details.error.name}: ${details.error.message}`)
          : null;
      } catch {
        // Instance state expires after the Workflow retention window; the Neon row is the durable record.
        workflowStatus = "unavailable (run details expired)";
      }

      // If the run died (terminated/errored) while the row still looks in progress, don't keep
      // saying "awaiting approval": reconcile the displayed status with the live instance.
      let effectiveStatus = report.status;
      let reconciledError: string | null = null;
      if (
        !isTerminalReportStatus(report.status) &&
        (workflowStatus === "terminated" || workflowStatus === "errored")
      ) {
        effectiveStatus = "failed";
        reconciledError =
          workflowError ??
          `The Workflow run was ${workflowStatus} before the report finished.`;
      }

      const published = effectiveStatus === "published";
      const summaryText = report.summary
        ? formatReportSummary(report.summary)
        : null;
      // A refusal or expiry is the most useful "error" to show, then a recorded failure, then the Workflow's own error.
      const error =
        report.refusedReason ??
        report.errorReason ??
        reconciledError ??
        workflowError;

      const lines = [
        `Report ${report.reportId} (${report.year}): ${effectiveStatus}${published ? "" : " (not published)"}.`,
        `Workflow: ${workflowStatus}. Current step: ${report.currentStep ?? "unknown"}.`,
      ];
      if (summaryText) {
        lines.push(
          published
            ? `Published summary: ${summaryText}`
            : `Draft summary (not published yet): ${summaryText}`,
        );
      }
      if (error) {
        lines.push(`Error: ${error}`);
      }

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: {
          organizationId: caller.orgId,
          reportId: report.reportId,
          status: effectiveStatus,
          workflowStatus,
          currentStep: report.currentStep,
          published,
          summary: report.summary,
          summaryText,
          error,
          updatedAt: report.updatedAt,
        },
      };
    },
  );
}
