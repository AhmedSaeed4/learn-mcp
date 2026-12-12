import { money } from "../shared/kpi-card";
import {
  Component,
  type ErrorInfo,
  type ReactNode,
  StrictMode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import type {
  ReportStatusPayload,
  TaskStatusPayload,
} from "../shared/types";
import { getSafeAreaStyle, useMcpWidget } from "../shared/useMcpWidget";
import { isSalesReportSummary, parseTaskStatusResult } from "./parser";

export { isSalesReportSummary, parseTaskStatusResult };

const TERMINAL_REPORT_STATUSES = new Set([
  "published",
  "refused",
  "expired",
  "failed",
  "cancelled",
  "completed",
]);

const POLL_INTERVAL_MS = 3000;
/**
 * Step 18 (M6): while a report waits for human approval (up to 7 days), poll
 * slowly — 3s polling would burn the per-user read rate limit and waste
 * calls. Active states keep the responsive 3s cadence; manual Refresh is
 * always immediate.
 */
const APPROVAL_POLL_INTERVAL_MS = 15_000;
/** Errors that will not fix themselves by polling again. */
const FATAL_POLL_ERROR = /not found|expired|unauthori[sz]ed|forbidden|invalid|session/i;
const MAX_CONSECUTIVE_POLL_FAILURES = 3;

/** Coarse, honest progress from the real stage names the Workflow writes. */
function progressPercent(
  status: string | undefined,
  currentStep: string | null | undefined,
): number {
  if (status && TERMINAL_REPORT_STATUSES.has(status)) {
    return 100;
  }
  if (status === "completed" || status === "failed" || status === "cancelled") {
    return 100;
  }
  const step = (currentStep ?? "").toLowerCase();
  if (step.includes("waiting for manager approval") || status === "awaiting_approval") {
    return 75;
  }
  if (step.includes("publishing")) {
    return 90;
  }
  if (step.includes("size confirmation")) {
    return 30;
  }
  const page = /page (\d+) of (\d+)/.exec(step);
  if (page) {
    const done = Number(page[1]);
    const total = Math.max(Number(page[2]), 1);
    return Math.min(70, 30 + Math.round((40 * done) / total));
  }
  if (step.includes("reading orders")) {
    return 35;
  }
  if (step.includes("totals")) {
    return 70;
  }
  if (step.includes("counting orders")) {
    return 20;
  }
  return status === "working" || status === "input_required" ? 10 : 5;
}

function statusPillClass(status: string | undefined): string {
  if (!status) return "pill pill-info";
  if (TERMINAL_REPORT_STATUSES.has(status)) {
    return status === "published" ? "pill pill-success" : "pill pill-danger";
  }
  if (status === "completed") return "pill pill-success";
  if (status === "failed" || status === "cancelled") return "pill pill-danger";
  if (status === "input_required" || status === "awaiting_approval") {
    return "pill pill-warning";
  }
  return "pill pill-info";
}

function formatLegacyMoney(amount: number): string {
  return `$${amount.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function TaskStatusApp() {
  const {
    isConnected,
    connectionError,
    hostContext,
    payload,
    payloadError,
    superseded,
    callTool,
  } = useMcpWidget<TaskStatusPayload>({
    widgetId: "task-status",
    appName: "StockroomTaskStatus",
    parseResult: parseTaskStatusResult,
  });

  const [report, setReport] = useState<ReportStatusPayload | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [pollingStopped, setPollingStopped] = useState(false);
  const inFlight = useRef(false);
  const consecutiveFailures = useRef(0);

  const task = payload?.kind === "task" ? payload.task : null;
  const seedReport = payload?.kind === "report" ? payload.report : null;
  const currentReport = report ?? seedReport;
  const formatMoney = (amount: number) => currentReport?.currency ? money(amount, currentReport.currency) : formatLegacyMoney(amount);
  const taskId = task?.taskId ?? currentReport?.reportId ?? null;
  const status = currentReport?.status ?? task?.status;
  const currentStep = currentReport?.currentStep ?? task?.statusMessage ?? null;
  const isTerminal = status ? TERMINAL_REPORT_STATUSES.has(status) : false;

  // A new task in the same widget must never show the previous task's state.
  useEffect(() => {
    setReport(null);
    setPollError(null);
    setPollingStopped(false);
    consecutiveFailures.current = 0;
  }, [taskId]);

  const poll = useCallback(
    async (manual = false) => {
      if (!taskId || inFlight.current || superseded) {
        return;
      }
      if (manual) {
        consecutiveFailures.current = 0;
        setPollingStopped(false);
      }
      inFlight.current = true;
      const res = await callTool<ReportStatusPayload>("get_report_status", {
        reportId: taskId,
      });
      inFlight.current = false;
      if (res.ok) {
        setReport(res.data);
        setPollError(null);
        consecutiveFailures.current = 0;
        return;
      }
      setPollError(res.error);
      consecutiveFailures.current += 1;
      // Stop hammering on errors polling cannot fix, or after repeated failures.
      if (
        FATAL_POLL_ERROR.test(res.error) ||
        consecutiveFailures.current >= MAX_CONSECUTIVE_POLL_FAILURES
      ) {
        setPollingStopped(true);
      }
    },
    [taskId, callTool, superseded],
  );

  useEffect(() => {
    if (!taskId || isTerminal || superseded || pollingStopped) {
      return;
    }
    void poll();
    const intervalMs =
      status === "awaiting_approval"
        ? APPROVAL_POLL_INTERVAL_MS
        : POLL_INTERVAL_MS;
    const timer = setInterval(() => void poll(), intervalMs);
    return () => clearInterval(timer);
  }, [taskId, isTerminal, poll, superseded, pollingStopped, status]);

  const percent = progressPercent(status, currentStep);
  const summary = isSalesReportSummary(currentReport?.summary)
    ? currentReport.summary
    : null;
  const summaryText =
    typeof currentReport?.summaryText === "string" &&
    currentReport.summaryText.trim().length > 0
      ? currentReport.summaryText
      : null;
  const inputMessage =
    currentReport?.pendingInputMessage ??
    (task?.status === "input_required" ? task.statusMessage : undefined);
  const awaitingConfirmation =
    currentReport?.awaitingConfirmation === true ||
    task?.status === "input_required";

  return (
    <main
      className={`widget-shell${superseded ? " superseded" : ""}`}
      style={getSafeAreaStyle(hostContext)}
    >
      <header className="widget-header">
        <div>
          <h1 className="widget-title">Stockroom Sales Report Task</h1>
          <p className="widget-subtitle">
            {taskId
              ? `Task ${taskId}`
              : isConnected
                ? "Waiting for a task…"
                : "Connecting to host…"}
          </p>
        </div>
        {status && <span className={statusPillClass(status)}>{status}</span>}
      </header>

      {superseded && (
        <div className="banner banner-warning" role="status">
          A newer task view appeared below in this chat. Polling is paused here.
        </div>
      )}

      {(connectionError || payloadError || pollError) && (
        <div className="banner banner-error" role="alert">
          {connectionError ?? payloadError ?? pollError}
        </div>
      )}

      {taskId && (
        <>
          <div
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            aria-label="Report progress"
            style={{
              height: 8,
              borderRadius: 999,
              background: "var(--border, #d4d4d8)",
              overflow: "hidden",
              margin: "12px 0",
            }}
          >
            <div
              style={{
                width: `${percent}%`,
                height: "100%",
                borderRadius: 999,
                background: "var(--accent, #2563eb)",
                transition: "width 400ms ease",
              }}
            />
          </div>
          <p className="widget-subtitle">
            {currentStep ?? "Working…"} ({percent}%)
          </p>
        </>
      )}

      {awaitingConfirmation && (
        <div className="banner banner-warning" role="status">
          <strong>Your confirmation is needed:</strong>{" "}
          {inputMessage ?? "The report is waiting for your confirmation."}
          <br />
          Answer in the form your host shows. This widget never decides for you.
        </div>
      )}

      {pollingStopped && (
        <div className="banner banner-warning" role="status">
          Automatic refresh stopped{pollError ? `: ${pollError}` : "."} Use
          Refresh status to try again.
        </div>
      )}

      {task?.error && (
        <div className="banner banner-error" role="alert">
          {task.error.message}
        </div>
      )}

      {currentReport?.error && (
        <div className="banner banner-error" role="alert">
          {currentReport.error}
        </div>
      )}

      {!summary && summaryText && (
        <div className="banner" role="status">
          {summaryText}
        </div>
      )}

      {summary && (
        <>
          <div className="kpi-grid">
            <div className="kpi-card">
              <div className="kpi-label">Revenue</div>
              <div className="kpi-value">{formatMoney(summary.totals.revenue)}</div>
            </div>
            <div className="kpi-card">
              <div className="kpi-label">Orders</div>
              <div className="kpi-value">{summary.totals.orderCount}</div>
            </div>
            <div className="kpi-card">
              <div className="kpi-label">Units</div>
              <div className="kpi-value">{summary.totals.unitsSold}</div>
            </div>
          </div>

          {Array.isArray(summary.byMonth) && summary.byMonth.length > 0 && (
            <div className="table-wrap">
              <table>
                <caption className="sr-only">Monthly revenue</caption>
                <thead>
                  <tr>
                    <th scope="col">Month</th>
                    <th scope="col">Orders</th>
                    <th scope="col">Revenue</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.byMonth.slice(0, 12).map((month) => (
                    <tr key={month.month}>
                      <td className="mono">{month.month}</td>
                      <td className="num">{month.orderCount}</td>
                      <td className="num">{formatMoney(month.revenue)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {Array.isArray(summary.topProducts) && summary.topProducts.length > 0 && (
            <p className="widget-subtitle">
              Top product: {summary.topProducts[0]!.productId} (
              {formatMoney(summary.topProducts[0]!.revenue)})
              {Array.isArray(summary.topCustomers) && summary.topCustomers[0]
                ? ` · Top customer: ${summary.topCustomers[0].customerId} (${formatMoney(summary.topCustomers[0].revenue)})`
                : ""}
            </p>
          )}
        </>
      )}

      {taskId && !isTerminal && (
        <div className="toolbar">
          <button type="button" className="btn" onClick={() => void poll(true)}>
            Refresh status
          </button>
        </div>
      )}

      {!taskId && !payloadError && (
        <p className="empty-state">No task yet.</p>
      )}
    </main>
  );
}

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  errorMessage: string | null;
}

/** Catches unexpected render errors so malformed payloads never blank the widget. */
export class TaskStatusErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { errorMessage: null };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      errorMessage:
        error instanceof Error && error.message
          ? error.message
          : "Unexpected error rendering sales report status.",
    };
  }

  componentDidCatch(_error: unknown, _info: ErrorInfo): void {
    // Rendered inline via state so the widget stays visible.
  }

  render(): ReactNode {
    if (this.state.errorMessage) {
      return (
        <main className="widget-shell">
          <header className="widget-header">
            <div>
              <h1 className="widget-title">Stockroom Sales Report Task</h1>
              <p className="widget-subtitle">Unable to render widget state</p>
            </div>
            <span className="pill pill-danger">error</span>
          </header>
          <div className="banner banner-error" role="alert">
            {this.state.errorMessage}
          </div>
        </main>
      );
    }
    return this.props.children;
  }
}

if (typeof document !== "undefined") {
  const rootElement = document.getElementById("root");
  if (rootElement) {
    createRoot(rootElement).render(
      <StrictMode>
        <TaskStatusErrorBoundary>
          <TaskStatusApp />
        </TaskStatusErrorBoundary>
      </StrictMode>,
    );
  }
}
