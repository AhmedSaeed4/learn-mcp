import { logDiagnostic } from "../telemetry/diagnostics";
import { captureTrace, inSpan } from "../telemetry/spans";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  APPROVAL_EVENT_TYPE,
  getReportForOrg,
  isApproverRole,
  reportIdSchema,
} from "../reports/queries";
import {
  confirmationInputFields,
  confirmationRequiredOutputSchema,
  requireConfirmation,
} from "../security/confirmations";
import { requireToolScope, SCOPE_ADMIN } from "../security/scopes";
import { withTenantDb } from "../tenant/router";
import {
  enforceWriteRateLimit,
  getRuntimeEnv,
  requireAdminCallerForTool,
  toolError,
} from "./context";

const approveReportInputSchema = z.strictObject({
  reportId: reportIdSchema.describe(
    "Report ID (UUID) returned by start_sales_report or generate_sales_report.",
  ),
  ...confirmationInputFields,
});

const approveReportOutputSchema = z.object({
  organizationId: z.string(),
  reportId: z.string(),
  eventType: z.string(),
  status: z.literal("approval_sent"),
  message: z.string(),
});

/**
 * Registers admin-only `approve_report`: sends the approval event to the caller's company's
 * run. The Workflow re-checks the approver's role before publishing, so this is a request,
 * not a guarantee.
 */
export function registerApproveReportTool(server: McpServer): void {
  requireToolScope(
    server.registerTool(
      "approve_report",
      {
        title: "Approve Report",
        description:
          "Approve publishing a sales report that is awaiting approval in your active company (admin role required), whether it came from start_sales_report or generate_sales_report. Sends the approval event to the Workflow; the Workflow re-checks that you are still an admin right before publishing, and refuses a report that is not yet awaiting approval. Use get_report_status to review the draft summary first. Asks the user to confirm the report ID before the approval is sent.",
        inputSchema: approveReportInputSchema,
        outputSchema: z.union([
          approveReportOutputSchema,
          confirmationRequiredOutputSchema,
        ]),
        annotations: {
          title: "Approve Report",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async (input, ctx) => {
        const { reportId, confirmationToken, confirmation } = input;
        const authResult = requireAdminCallerForTool("approve_report");
        if (!authResult.ok) {
          return authResult.response;
        }
        const { caller } = authResult;
      // Belt and braces: the auth helper already requires admin, but approval is the one
      // action that publishes a report, so the role is asserted again at the tool.
      if (!isApproverRole(caller.role)) {
        return toolError(
          `403 Forbidden: Only company admins can approve a report. Your role is "${caller.role}".`,
        );
      }
      const runtimeEnv = getRuntimeEnv();

      let report: Awaited<ReturnType<typeof getReportForOrg>>;
      try {
        report = await withTenantDb(runtimeEnv, caller, (tx) =>
          getReportForOrg(tx, caller.orgId, reportId),
        );
      } catch (error) {
        logDiagnostic("error", "workflow.approval_lookup_failed", error, caller.requestId);
        return toolError(
          "Could not read the sales report from Neon Postgres right now.",
        );
      }

      if (!report) {
        return toolError(
          `Report "${reportId}" was not found in your company.`,
        );
      }
        if (report.status !== "awaiting_approval") {
          return toolError(
            `Report "${reportId}" is "${report.status}", not awaiting approval. Check get_report_status before approving.`,
          );
        }

        const gate = await requireConfirmation({
          caller,
          ctx,
          tool: "approve_report",
          boundArgs: { reportId },
          summary:
            `Approve publishing sales report ${reportId} ` +
            `(${report.year}–${report.endYear}) for "${caller.orgName}"? ` +
            `The Workflow re-checks your admin role before it publishes.`,
          typedValue: reportId,
          typedNoun: "the report ID exactly as shown above",
          confirmationToken,
          confirmation,
        });
        if (!gate.confirmed) {
          return gate.response;
        }
        const rateLimit = await enforceWriteRateLimit(caller);
        if (!rateLimit.ok) {
          return rateLimit.response;
        }

        try {
        const instance = await runtimeEnv.SALES_REPORT_WORKFLOW.get(reportId);
        await inSpan("stockroom.workflow.approval", caller, () => instance.sendEvent({
          type: APPROVAL_EVENT_TYPE,
          payload: {
            requestId: caller.requestId,
            traceContext: captureTrace(),
            approvedByUserId: caller.userId,
            approvedByRole: caller.role,
            approvedAt: new Date().toISOString(),
          },
        }));
      } catch (error) {
        logDiagnostic("error", "workflow.approval_failed", error, caller.requestId);
        return toolError(
          `Could not send the approval for report "${reportId}" right now. The run may have finished or expired; check get_report_status.`,
        );
      }

        const message = `Approval sent for report ${reportId}. The Workflow re-checks your admin role before publishing; follow it with get_report_status.`;
        return {
          content: [{ type: "text", text: message }],
          structuredContent: {
            organizationId: caller.orgId,
            reportId,
            eventType: APPROVAL_EVENT_TYPE,
            status: "approval_sent" as const,
            message,
          },
        };
      },
    ),
    SCOPE_ADMIN,
  );
}
