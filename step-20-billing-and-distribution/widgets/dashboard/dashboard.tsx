import { type FormEvent, useEffect, useLayoutEffect, useState, useRef } from "react";
import { OrderFormView } from "../order-form/view";
import { getSafeAreaStyle, type McpWidgetState } from "../shared/useMcpWidget";
import { useModelContext } from "../shared/model-context";
import { createLatestRequest } from "../shared/latest-request";
import type { CreateOrderStatus, OrderFormInitPayload } from "../shared/types";
import {
  canRefreshPanel, formatDashboardContext, initialDashboardState, recordDashboardOrder, replaceDashboardPanel,
  type DashboardPanelState,
} from "./state";
import type { Basis, Dashboard, Panel, PanelFilters } from "./types";
import { validateDashboard } from "./validation.js";
import { DraftReview, KPI, OrdersTable, PanelFrame, SalesChart, TaskStatus } from "./views";

const titles: Record<PanelFilters["kind"], string> = {
  kpi: "KPI Card", salesChart: "SalesChart", ordersTable: "OrdersTable",
  orderForm: "OrderForm", taskStatus: "TaskStatus/Report",
};

function readDateFilter(data: FormData, key: string): string {
  const value = data.get(key);
  return typeof value === "string" ? value : "";
}

function Filters({
  filters, busy, run,
}: { filters: PanelFilters; busy: boolean; run: (filters: PanelFilters) => void }) {
  if (filters.kind !== "salesChart" && filters.kind !== "kpi" && filters.kind !== "ordersTable") return null;
  const isSales = filters.kind !== "ordersTable";
  function onFilter(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const dateFrom = readDateFilter(data, "from");
    const dateTo = readDateFilter(data, "to");
    if (Boolean(dateFrom) !== Boolean(dateTo)) {
      const input = event.currentTarget.elements.namedItem(dateFrom ? "to" : "from");
      if (input instanceof HTMLInputElement) {
        input.setCustomValidity("Provide both dates or clear the date range.");
        input.reportValidity();
        input.setCustomValidity("");
      }
      return;
    }
    const period = dateFrom && dateTo ? { dateFrom, dateTo } : undefined;
    if (filters.kind === "ordersTable") {
      const status = data.get("status") as typeof filters.status | "";
      run({ ...filters, period, cursor: undefined, status: status || undefined });
    } else if (period && (filters.kind === "salesChart" || filters.kind === "kpi")) {
      const samePeriod = filters.period.dateFrom === dateFrom && filters.period.dateTo === dateTo;
      const common = { period, comparison: samePeriod ? filters.comparison : undefined, basis: data.get("basis") as Basis };
      if (filters.kind === "salesChart") {
        const groupBy = data.get("groupBy") as typeof filters.groupBy;
        run({ ...filters, ...common, groupBy, comparison: groupBy === "month" ? common.comparison : undefined,
          limit: groupBy === "month" ? filters.limit : Math.min(filters.limit ?? 10, 10) });
      } else {
        run({ ...filters, ...common });
      }
    }
  }
  return <form className="dashboard-filters" onSubmit={onFilter} key={JSON.stringify(filters)}>
    <label>From<input name="from" type="date" defaultValue={filters.period?.dateFrom} required={isSales} /></label>
    <label>To<input name="to" type="date" defaultValue={filters.period?.dateTo} required={isSales} /></label>
    {filters.kind === "ordersTable" ? <label>Status<select name="status" defaultValue={filters.status ?? ""}>
      <option value="">All statuses</option>
      {["pending", "confirmed", "shipped", "delivered", "cancelled"].map((status) => <option key={status}>{status}</option>)}
    </select></label> : <label>Revenue basis<select name="basis" defaultValue={filters.basis}>
      <option value="booked">Booked</option><option value="pending">Pending</option>
      <option value="non_cancelled">Non-cancelled</option><option value="all">All statuses</option>
    </select></label>}
    {filters.kind === "salesChart" && <label>Group by<select name="groupBy" defaultValue={filters.groupBy}>
      <option value="month">Month</option><option value="product">Product</option><option value="customer">Customer</option>
    </select></label>}
    <button className="btn" disabled={busy}>{busy ? "Loading…" : "Apply filters"}</button>
  </form>;
}

function OrderPanel({ panel, widget, onOrderSubmitted }: {
  panel: Extract<Panel, { kind: "orderForm" }>; widget: McpWidgetState<Dashboard>;
  onOrderSubmitted?: (status: CreateOrderStatus) => void;
}) {
  const { data } = panel;
  // A new-order panel lives for the session. Sibling updates must never reset its form.
  const [payload] = useState<OrderFormInitPayload | null>(() => data.mode === "new" ? {
    customers: data.customers, products: data.products,
    truncatedForUi: data.truncated, summary: "Order form ready.",
  } : null);
  return <OrderFormView embedded currency={panel.currency} widget={{ ...widget, payload }} onOrderSubmitted={onOrderSubmitted} />;
}

export function PanelBody({ panel, widget, onOrderSubmitted }: {
  panel: Panel; widget?: McpWidgetState<Dashboard>;
  onOrderSubmitted?: (status: CreateOrderStatus) => void;
}) {
  switch (panel.kind) {
    case "kpi": return <KPI panel={panel} />;
    case "salesChart": return <SalesChart panel={panel} />;
    case "ordersTable": return <OrdersTable panel={panel} />;
    case "taskStatus": return <TaskStatus data={panel.data} currency={panel.currency} />;
    case "orderForm":
      if (panel.data.mode === "draft") return <DraftReview data={panel.data} />;
      return widget ? <OrderPanel panel={panel} widget={widget} onOrderSubmitted={onOrderSubmitted} /> : <p>New Stockroom order form.</p>;
    case "unavailable": return <p className="banner" role="status">{panel.message}</p>;
  }
}

function InteractivePanel({ entry, widget, onRefresh, onOrderSubmitted }: {
  entry: DashboardPanelState;
  widget: McpWidgetState<Dashboard>;
  onRefresh: (panel: Panel, asOf: string, pageForward: boolean) => void;
  onOrderSubmitted: (status: CreateOrderStatus) => void;
}) {
  const { panel, asOf } = entry;
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const nextRequest = useRef(createLatestRequest());
  const disabled = !widget.isConnected || widget.superseded;
  useLayoutEffect(() => {
    setBusy(false);
    return () => { nextRequest.current(); };
  }, [widget.app, disabled]);

  async function refresh(filters: PanelFilters, pageForward = false) {
    if (disabled) return;
    const stillCurrent = nextRequest.current();
    setBusy(true);
    setNotice(null);
    const result = await widget.callTool<Dashboard>("open_sales_dashboard", { panels: [filters] });
    if (!stillCurrent()) return;
    setBusy(false);
    if (!result.ok) {
      const limit=result.error.match(/^Usage limit reached\. Need \d+ credits, \d+ remaining\. Reset [\dT:.Z-]+\.(?: Ask to upgrade via manage_subscription or check get_my_plan\.| Check get_my_plan for recovery options\.)?/);
      setNotice((limit?.[0]??"Refresh failed.")+" The previous data is still shown.");
      return;
    }
    if (!validateDashboard(result.data) || result.data.panels.length !== 1 ||
      result.data.panels[0]!.filters.kind !== filters.kind) {
      setNotice("The host returned an unsupported dashboard result. The previous data is still shown.");
      return;
    }
    onRefresh(result.data.panels[0]!, result.data.asOf, pageForward);
  }

  return <PanelFrame title={titles[panel.filters.kind]}>
    <Filters filters={panel.filters} busy={busy || disabled} run={(filters) => void refresh(filters)} />
    {notice && <p className="banner banner-warning" role="status">{notice}</p>}
    <PanelBody panel={panel} widget={widget} onOrderSubmitted={onOrderSubmitted} />
    {panel.kind === "ordersTable" && panel.nextCursor && <button className="btn" disabled={busy || disabled}
      onClick={() => void refresh({ ...panel.filters, cursor: panel.nextCursor ?? undefined }, true)}>Next page</button>}
    {canRefreshPanel(panel) && <button className="btn" disabled={busy || disabled}
      onClick={() => void refresh(panel.filters)}>{busy ? "Loading." : "Refresh view (3 credits)"}</button>}
    <p className="widget-subtitle">As of <time dateTime={asOf}>{new Date(asOf).toLocaleString()}</time></p>
  </PanelFrame>;
}

function DashboardSession({ initial, widget }: { initial: Dashboard; widget: McpWidgetState<Dashboard> }) {
  const [state, setState] = useState(() => initialDashboardState(initial));
  const publish = useModelContext(widget.app, widget.isConnected && !widget.superseded);
  const context = formatDashboardContext(state);
  useEffect(() => publish(context), [context, publish]);

  return state.panels.map((entry, index) => <InteractivePanel key={index}
    entry={entry} widget={widget}
    onRefresh={(panel, asOf, pageForward) =>
      setState((state) => replaceDashboardPanel(state, index, panel, asOf, pageForward))}
    onOrderSubmitted={(status) => setState((state) => recordDashboardOrder(state, index, status))}
  />);
}

export function DashboardView({ widget }: { widget: McpWidgetState<Dashboard> }) {
  const payload = widget.payloadError ? null : widget.payload;
  const [session, setSession] = useState({ payload, revision: 0 });
  if (payload !== session.payload) {
    setSession({ payload, revision: session.revision + 1 });
  }

  return <main className="dashboard-shell" style={getSafeAreaStyle(widget.hostContext)}>
    <header className="widget-shell"><h1 className="widget-title">Stockroom Sales Dashboard</h1></header>
    {widget.superseded && <p className="banner" role="status">A newer dashboard is active. This view is read-only.</p>}
    {(widget.connectionError || widget.payloadError) && <p className="banner banner-error" role="alert">
      {widget.payloadError ?? "The dashboard could not connect. Use the tool's text result in chat."}
    </p>}
    {!payload && !widget.payloadError && !widget.connectionError && <p role="status">Waiting for dashboard data.</p>}
    {payload && <DashboardSession key={session.revision} initial={payload} widget={widget} />}
  </main>;
}
