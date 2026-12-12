import type { CreateOrderStatus } from "../shared/types";
import type { Dashboard, Panel } from "./types";

const periodText = (period: { dateFrom: string; dateTo: string }) => `${period.dateFrom} to ${period.dateTo}`;

export interface DashboardPanelState {
  panel: Panel;
  asOf: string;
  page: number;
  submittedCount?: number;
  submittedStatus?: CreateOrderStatus;
}

export interface DashboardState {
  initialAsOf: string;
  panels: DashboardPanelState[];
}

export function initialDashboardState(initial: Dashboard): DashboardState {
  return {
    initialAsOf: initial.asOf,
    panels: initial.panels.map((panel) => ({ panel, asOf: initial.asOf, page: 1 })),
  };
}

export function replaceDashboardPanel(
  state: DashboardState,
  index: number,
  panel: Panel,
  asOf: string,
  pageForward: boolean,
): DashboardState {
  return {
    ...state,
    panels: state.panels.map((entry, slot) => slot === index
      ? { panel, asOf, page: pageForward ? entry.page + 1 : 1 }
      : entry),
  };
}

export function recordDashboardOrder(
  state: DashboardState, index: number, status: CreateOrderStatus,
): DashboardState {
  if (status !== "pending" && status !== "confirmed") return state;
  return {
    ...state,
    panels: state.panels.map((entry, slot) => slot === index && entry.panel.kind === "orderForm" &&
      entry.panel.data.mode === "new" ? { ...entry, submittedCount: (entry.submittedCount ?? 0) + 1, submittedStatus: status } : entry),
  };
}

/** A new-order form owns its in-progress edits and confirmation. */
export function canRefreshPanel(panel: Panel): boolean {
  return panel.kind === "taskStatus" || panel.kind === "unavailable" ||
    (panel.kind === "orderForm" && panel.data.mode === "draft");
}

/** Summaries are built from allowlisted metadata, never row text or confirmations. */
function describePanel({ panel, page, submittedStatus, submittedCount }: DashboardPanelState): string {
  switch (panel.kind) {
    case "kpi":
    case "salesChart":
      return `Active ${panel.kind === "kpi" ? "KPI" : "sales chart"} filter: ${periodText(panel.filters.period)}, ${panel.filters.basis.replaceAll("_", " ")} orders${panel.kind === "salesChart" ? `, grouped by ${panel.filters.groupBy}` : ""}. Revenue ${panel.currency} ${panel.totals.revenue.toFixed(2)}.`;
    case "ordersTable":
      return `Active orders table filter: ${panel.filters.status ?? "all statuses"}${panel.filters.period ? `, ${periodText(panel.filters.period)}` : ""}. Page ${page} has ${panel.orders.length} order${panel.orders.length === 1 ? "" : "s"}. ${panel.nextCursor ? "Another page is available." : "Last page."}`;
    case "taskStatus": {
      const { data } = panel;
      if (data.type === "report") return `Sales report status: ${data.detail.status}.`;
      if (data.type === "import") return `Import status: ${data.detail.status}. ${data.detail.rowsDone} of ${data.detail.totalRows} rows complete.`;
      return `Import list shows ${data.imports.length} jobs.`;
    }
    case "orderForm":
      if (panel.data.mode === "draft") return panel.data.draft ? "A personal order draft is displayed." : "No active personal order draft.";
      return submittedStatus ? `Orders submitted: ${submittedCount}. Latest order status: ${submittedStatus}.` : "New order form is open.";
    case "unavailable":
      return `The ${panel.filters.kind} panel is unavailable.`;
  }
}

export function formatDashboardContext(state: DashboardState): string {
  return [
    `Stockroom dashboard opened as of ${state.initialAsOf}.`,
    ...state.panels.map((entry, index) => `Panel ${index + 1} as of ${entry.asOf}. ${describePanel(entry)}`),
  ].join("\n");
}
