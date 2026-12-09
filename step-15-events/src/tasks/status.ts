import { sanitizeDbError } from "../db/client";
import {
  budgetReportStatusPayload,
  formatReportStatusText,
  reportPeriodLabel,
  toReportStatusPayload,
} from "../reports/status";
import {
  type ReportRecord,
  isTerminalReportStatus,
} from "../reports/queries";
import type { DetailedTask } from "./types";

/** Suggested poll cadence; the Workflow is cheap to read and changes slowly. */
export const TASK_POLL_INTERVAL_MS = 3000;

/**
 * Task status is user-facing, so it never carries a database URL, even the
 * redacted form `sanitizeDbError` leaves behind, nor credentials or tokens.
 */
export function sanitizeTaskMessage(message: string): string {
  return sanitizeDbError(
    message.replace(
      /postgres(?:ql)?:\/\/[^\s"'`)]+/gi,
      "[redacted database URL]",
    ),
  ).slice(0, 500);
}

/** The part of `WorkflowInstance.status()` this mapping needs. */
export interface WorkflowSnapshot {
  status: string;
  error?: { name: string; message: string };
}

function baseTask(report: ReportRecord) {
  return {
    taskId: report.reportId,
    createdAt: report.createdAt,
    lastUpdatedAt: report.updatedAt,
    // Report state lives in Neon and the Workflow, so it does not silently expire.
    ttlMs: null,
    pollIntervalMs: TASK_POLL_INTERVAL_MS,
  };
}

/** The `tools/call` result a completed task hands back: the saved report. */
function completedReportResult(orgId: string, report: ReportRecord) {
  const payload = budgetReportStatusPayload(
    toReportStatusPayload({
      orgId,
      report,
      workflowStatus: "complete",
      error: report.refusedReason ?? report.errorReason ?? null,
    }),
  );
  return {
    content: [
      {
        type: "text",
        text:
          formatReportStatusText(payload) ||
          `Report ${report.reportId} (${reportPeriodLabel(report)}) finished.`,
      },
    ],
    structuredContent: payload as unknown as Record<string, unknown>,
    isError: report.status !== "published",
  };
}

function workingMessage(report: ReportRecord, workflowStatus: string): string {
  if (report.status === "awaiting_approval") {
    return "Draft ready; waiting for manager approval (approve_report).";
  }
  if (report.currentStep) {
    return report.currentStep;
  }
  if (workflowStatus === "queued") {
    return "Queued.";
  }
  if (workflowStatus === "waiting") {
    return "Waiting for the next event.";
  }
  return "Working.";
}

/**
 * Maps the durable Workflow instance plus the report row onto the Tasks
 * lifecycle. The report row is the authority for terminal states; the live
 * Workflow status fills the in-between states. Never throws.
 */
export function mapTaskState(input: {
  orgId: string;
  report: ReportRecord;
  workflow: WorkflowSnapshot | null;
}): DetailedTask {
  const { orgId, report, workflow } = input;
  const workflowStatus = workflow?.status ?? "unknown";
  const base = baseTask(report);

  // A cancelled row is terminal even if the run is still shutting down.
  if (report.status === "cancelled") {
    return {
      ...base,
      status: "cancelled",
      statusMessage: report.refusedReason ?? "Task cancelled.",
    };
  }

  if (isTerminalReportStatus(report.status)) {
    if (report.status === "failed") {
      return {
        ...base,
        status: "failed",
        statusMessage: report.errorReason ?? "The report failed.",
        error: {
          code: -32603,
          message: report.errorReason ?? "The sales report failed.",
        },
      };
    }
    return {
      ...base,
      status: "completed",
      statusMessage:
        report.status === "published"
          ? "Report published."
          : `Report ${report.status}.`,
      result: completedReportResult(orgId, report),
    };
  }

  if (workflow?.status === "errored") {
    const message = sanitizeTaskMessage(
      workflow.error?.message ?? report.errorReason ?? "The Workflow errored.",
    );
    return {
      ...base,
      status: "failed",
      statusMessage: message,
      error: { code: -32603, message },
    };
  }

  if (workflow?.status === "terminated") {
    return {
      ...base,
      status: "failed",
      statusMessage: "The Workflow run was terminated before the report finished.",
      error: {
        code: -32603,
        message: "The Workflow run was terminated before the report finished.",
      },
    };
  }

  if (report.pendingInput) {
    return {
      ...base,
      status: "input_required",
      statusMessage: report.pendingInput.request.params.message,
      inputRequests: {
        [report.pendingInput.key]: report.pendingInput.request,
      },
    };
  }

  return {
    ...base,
    status: "working",
    statusMessage: workingMessage(report, workflowStatus),
  };
}
