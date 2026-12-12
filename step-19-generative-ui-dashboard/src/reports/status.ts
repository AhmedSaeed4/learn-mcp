import {
  type ReportRecord,
  type ReportStatus,
  type SalesReportSummary,
  formatReportSummary,
} from "./queries";

/** Shared shape of a report's status, used by `get_report_status` and by Tasks. */
export interface ReportStatusPayload {
  organizationId: string;
  currency?: string;
  reportId: string;
  year: number;
  endYear: number;
  status: ReportStatus;
  workflowStatus: string;
  currentStep: string | null;
  published: boolean;
  summary: SalesReportSummary | null;
  summaryText: string | null;
  error: string | null;
  updatedAt: string;
  /** True while the Workflow waits for the user's confirmation (Tasks input_required). */
  awaitingConfirmation: boolean;
  /** The elicitation message to show while awaitingConfirmation is true. */
  pendingInputMessage: string | null;
}

/** `2026` for a single year, `2024-2026` for a multi-year report. */
export function reportPeriodLabel(
  report: Pick<ReportRecord, "year" | "endYear">,
): string {
  return report.year === report.endYear
    ? String(report.year)
    : `${report.year}-${report.endYear}`;
}

export function toReportStatusPayload(input: {
  orgId: string;
  currency?: string;
  report: ReportRecord;
  workflowStatus: string;
  /** Overrides the stored status when the live run disagrees with the row. */
  status?: ReportStatus;
  /** Most useful error to show, already reconciled by the caller. */
  error?: string | null;
}): ReportStatusPayload {
  const status = input.status ?? input.report.status;
  return {
    organizationId: input.orgId,
    ...(input.currency && { currency: input.currency }),
    reportId: input.report.reportId,
    year: input.report.year,
    endYear: input.report.endYear,
    status,
    workflowStatus: input.workflowStatus,
    currentStep: input.report.currentStep,
    published: status === "published",
    summary: input.report.summary,
    summaryText: input.report.summary
      ? formatReportSummary(input.report.summary, input.currency)
      : null,
    error: input.error ?? null,
    updatedAt: input.report.updatedAt,
    awaitingConfirmation: input.report.pendingInput !== null,
    pendingInputMessage:
      input.report.pendingInput?.request.params.message ?? null,
  };
}

export function formatReportStatusText(payload: ReportStatusPayload): string {
  const lines = [
    `Report ${payload.reportId} (${reportPeriodLabel(payload)}): ${payload.status}${payload.published ? "" : " (not published)"}.`,
    `Workflow: ${payload.workflowStatus}. Current step: ${payload.currentStep ?? "unknown"}.`,
  ];
  if (payload.summaryText) {
    lines.push(
      payload.published
        ? `Published summary: ${payload.summaryText}`
        : `Draft summary (not published yet): ${payload.summaryText}`,
    );
  }
  if (payload.error) {
    lines.push(`Error: ${payload.error}`);
  }
  return lines.join("\n");
}

/** Same 130 KB ceiling the other widget payloads use. */
export const MAX_REPORT_PAYLOAD_CHARS = 130_000;

/**
 * Trims a report payload to the summary's documented caps and, in the worst
 * case, drops the breakdown so a task result can never flood a model's context.
 */
export function budgetReportStatusPayload(
  payload: ReportStatusPayload,
): ReportStatusPayload {
  const budgeted: ReportStatusPayload = {
    ...payload,
    summaryText: payload.summaryText?.slice(0, 4000) ?? null,
    error: payload.error?.slice(0, 1000) ?? null,
    summary: payload.summary
      ? {
          ...payload.summary,
          byMonth: payload.summary.byMonth.slice(0, 12),
          topProducts: payload.summary.topProducts.slice(0, 10),
          topCustomers: payload.summary.topCustomers.slice(0, 10),
        }
      : null,
  };
  if (JSON.stringify(budgeted).length <= MAX_REPORT_PAYLOAD_CHARS) {
    return budgeted;
  }
  return {
    ...budgeted,
    summary: null,
    summaryText:
      budgeted.summaryText?.slice(0, 1000) ??
      "The report summary was too large to display in full.",
  };
}
