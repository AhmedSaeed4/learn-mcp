import { reconcile } from "../billing/recovery";
import { markReportFailed } from "../reports/queries";
import { currencyCodeSchema, getCompanyCurrency } from "../db/queries";
import type { McpServer } from "@modelcontextprotocol/server";
import { requireToolScope, SCOPE_READ } from "../security/scopes";
import { z } from "zod";
import { sanitizeDbError } from "../db/client";
import {
  getReportForOrg,
  isTerminalReportStatus,
  reportIdSchema,
  reportStatusSchema,
  salesReportSummarySchema,
} from "../reports/queries";
import {
  budgetReportStatusPayload,
  formatReportStatusText,
  toReportStatusPayload,
} from "../reports/status";
import type { TenantContext } from "../tenant/helpers";
import { withTenantDb } from "../tenant/router";
import { inSpan } from "../telemetry/spans";
import {
  getRuntimeEnv,
  handleTenantToolError,
  requireReadCallerForTool,
  toolError,
} from "./context";

const getReportStatusInputSchema = z.strictObject({
  reportId: reportIdSchema.describe(
    "Report ID (UUID) returned by start_sales_report or generate_sales_report.",
  ),
});

const getReportStatusOutputSchema = z.object({
  currency: currencyCodeSchema.optional(),
  organizationId: z.string(),
  reportId: z.string(),
  year: z.number().int(),
  endYear: z.number().int(),
  status: reportStatusSchema,
  workflowStatus: z.string(),
  currentStep: z.string().nullable(),
  published: z.boolean(),
  summary: salesReportSummarySchema.nullable(),
  summaryText: z.string().nullable(),
  error: z.string().nullable(),
  updatedAt: z.string(),
  awaitingConfirmation: z.boolean(),
  pendingInputMessage: z.string().nullable(),
});

/**
 * Registers read-only `get_report_status`: the tenant-scoped row is looked up first
 * (RLS hides other companies' runs), and only then is the Workflow binding queried.
 */
export function registerGetReportStatusTool(server: McpServer): void {
  requireToolScope(
    server.registerTool(
      "get_report_status",
      {
        title: "Get Report Status",
        description:
          "Look up an existing sales report by reportId. Shows whether it is running, waiting for approval or published, with the available draft or published summary. For live task polling in a Tasks-capable client, use tasks/get.",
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
        const authResult = await requireReadCallerForTool();
        if (!authResult.ok) {
          return authResult.response;
        }
        const { caller } = authResult;
        const runtimeEnv = getRuntimeEnv();

        let payload: Awaited<ReturnType<typeof readReportStatus>>;
        try {
          payload = await readReportStatus(runtimeEnv, caller, reportId);
        } catch (error) {
          return handleTenantToolError(
            caller,
            "get_report_status",
            "Could not read the sales report from Neon Postgres right now.",
            error,
          );
        }
        if (!payload)
          return toolError(
            `Report "${reportId}" was not found in your company.`,
          );

        return {
          content: [{ type: "text", text: formatReportStatusText(payload) }],
          structuredContent: payload,
        };
      },
    ),
    SCOPE_READ,
  );
}

/** Check the tenant's persisted report before contacting the Workflow. */
export async function readReportStatus(
  runtimeEnv: Env,
  caller: TenantContext,
  reportId: string,
) {
  const record = await withTenantDb(runtimeEnv, caller, async (tx) => {
    const report = await getReportForOrg(tx, caller.orgId, reportId);
    return report
      ? { report, currency: await getCompanyCurrency(tx, caller.orgId) }
      : null;
  });
  if (!record) return null;
  const { report, currency } = record;

  let workflowStatus = "unavailable";
  let workflowError: string | null = null;
  try {
    const details = await inSpan(
      "stockroom.workflow.status",
      caller,
      async () => {
        const instance = await runtimeEnv.SALES_REPORT_WORKFLOW.get(reportId);
        return instance.status();
      },
    );
    workflowStatus = details.status;
    workflowError = details.error
      ? sanitizeDbError(
          `${details.error.name}: ${details.error.message}`,
        ).slice(0, 500)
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
    await withTenantDb(runtimeEnv, caller, (tx) =>
      markReportFailed(
        tx,
        caller.orgId,
        reportId,
        "Workflow " + workflowStatus,
      ),
    );
    await reconcile(runtimeEnv, caller, reportId);
    effectiveStatus = "failed";
    reconciledError =
      workflowError ??
      `The Workflow run was ${workflowStatus} before the report finished.`;
  }

  // A refusal, expiry or cancellation is the most useful "error" to show,
  // then a recorded failure, then the Workflow's own error.
  // Step 18 (L10): refused_reason is free text recorded from run history
  // (it can quote user-/model-influenced strings), so it is displayed as
  // untrusted text: control characters and newlines flattened, length
  // capped, and labelled so neither the model nor the user mistakes it
  // for a server instruction.
  const refusedReason = report.refusedReason
    ? `Recorded reason (untrusted text): ${report.refusedReason
        .replace(/[\u0000-\u001F\u007F]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 500)}`
    : null;
  const error =
    refusedReason ?? report.errorReason ?? reconciledError ?? workflowError;

  return budgetReportStatusPayload(
    toReportStatusPayload({
      orgId: caller.orgId,
      currency,
      report,
      workflowStatus,
      status: effectiveStatus,
      error,
    }),
  );
}
