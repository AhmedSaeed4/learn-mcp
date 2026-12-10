import type {
  ReportStatusPayload,
  SalesReportSummaryPayload,
  TaskHandlePayload,
  TaskStatusPayload,
  ToolCallResultLike,
} from "../shared/types";

function extractResultText(result: ToolCallResultLike): string {
  const blocks = result.content ?? [];
  const textParts: string[] = [];
  for (const block of blocks) {
    if (
      block.type === "text" &&
      typeof block.text === "string" &&
      block.text.trim()
    ) {
      textParts.push(block.text.trim());
    }
  }
  return textParts.join("\n");
}

/**
 * Type guard verifying a report `summary` value is a populated
 * `SalesReportSummaryPayload` object (not a fallback string or partial shape).
 */
export function isSalesReportSummary(
  value: unknown,
): value is SalesReportSummaryPayload {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  const totals = candidate.totals;
  if (!totals || typeof totals !== "object" || Array.isArray(totals)) {
    return false;
  }
  const t = totals as Record<string, unknown>;
  return (
    typeof t.revenue === "number" &&
    Number.isFinite(t.revenue) &&
    typeof t.orderCount === "number" &&
    Number.isFinite(t.orderCount) &&
    typeof t.unitsSold === "number" &&
    Number.isFinite(t.unitsSold)
  );
}

/**
 * Parses either a Tasks extension `CreateTaskResult` (`resultType: "task"`) or
 * a report status `structuredContent` object (including `generate_sales_report`'s
 * non-Tasks fallback where `summary` is a status string).
 */
export function parseTaskStatusResult(
  result: ToolCallResultLike,
): { ok: true; data: TaskStatusPayload } | { ok: false; error: string } {
  if (result.isError) {
    return {
      ok: false,
      error: extractResultText(result) || "Tool call returned an error.",
    };
  }

  const raw = result as ToolCallResultLike & Record<string, unknown>;
  if (raw.resultType === "task" && typeof raw.taskId === "string") {
    return {
      ok: true,
      data: { kind: "task", task: raw as unknown as TaskHandlePayload },
    };
  }

  const structured = result.structuredContent;
  if (
    structured &&
    typeof structured === "object" &&
    !Array.isArray(structured) &&
    typeof (structured as { reportId?: unknown }).reportId === "string"
  ) {
    const rawReport = structured as Record<string, unknown>;
    const rawSummary = rawReport.summary;
    const rawSummaryText = rawReport.summaryText;
    const summary = isSalesReportSummary(rawSummary) ? rawSummary : null;
    const summaryText =
      typeof rawSummaryText === "string" && rawSummaryText.trim().length > 0
        ? rawSummaryText
        : typeof rawSummary === "string" && rawSummary.trim().length > 0
          ? rawSummary
          : null;

    return {
      ok: true,
      data: {
        kind: "report",
        report: {
          ...(rawReport as unknown as ReportStatusPayload),
          summary,
          summaryText,
        },
      },
    };
  }

  const text = extractResultText(result);
  return {
    ok: false,
    error: text || "This widget received no task or report status.",
  };
}
