import type { ReactNode } from "react";
import { KpiCard, money } from "../shared/kpi-card";
import type { FormData, ImportRow, JobData, Panel } from "./types";

export function PanelFrame({ title, children }: { title: string; children: ReactNode }) {
  return <section className="widget-shell" aria-label={title} data-view={title}>
    <h2 className="widget-title">{title}</h2>
    {children}
  </section>;
}

export function KPI({ panel }: { panel: Extract<Panel, { kind: "kpi" }> }) {
  const { currency, totals, comparison, filters } = panel;
  const delta = comparison ? totals.revenue - comparison.totals.revenue : undefined;
  return <>
    <KpiCard label={`Revenue · ${filters.basis.replaceAll("_", " ")} orders`}
      value={money(totals.revenue, currency)}
      detail={`${filters.period.dateFrom} to ${filters.period.dateTo} · ${totals.orderCount} orders · ${totals.unitsSold} units`} />
    {comparison && delta !== undefined && <p className="widget-subtitle">
      Compared with {comparison.period.dateFrom} to {comparison.period.dateTo}: {money(comparison.totals.revenue, currency)}.
      Change {money(delta, currency)}.
    </p>}
    {panel.revenueTarget !== undefined ? <p className="widget-subtitle">
      Booked revenue target {money(panel.revenueTarget, currency)} · difference {money(totals.revenue - panel.revenueTarget, currency)}
    </p> : filters.showTarget && <p className="widget-subtitle">
      {panel.targetGuidance && <>Company playbook target: {panel.targetGuidance}. </>}
      Verified numeric target for this period unavailable.
    </p>}
    {panel.marginNotice && <p className="banner">{panel.marginNotice}</p>}
    {panel.marginTargets && (panel.marginTargets.length
      ? <ul aria-label="Category margin targets">{panel.marginTargets.map(({ category, percent }, index) =>
          <li key={index}>{category}: {percent}%</li>)}</ul>
      : <p>Category margin targets unavailable.</p>)}
  </>;
}

export function OrdersTable({ panel }: { panel: Extract<Panel, { kind: "ordersTable" }> }) {
  if (!panel.orders.length) return <p className="empty-state">No orders match these filters.</p>;
  return <div className="table-wrap">
    <table>
      <caption className="sr-only">Matching {panel.filters.status ?? ""} orders</caption>
      <thead><tr>{["Order", "Date", "Customer", "Status", "Units", "Total"].map((label) =>
        <th key={label} scope="col">{label}</th>)}</tr></thead>
      <tbody>{panel.orders.map((order) => <tr key={order.orderId}>
        <th scope="row">{order.orderId}</th><td>{order.orderDate}</td><td>{order.customerName}</td>
        <td>{order.status}</td><td>{order.totalUnits}</td><td>{money(order.orderTotal, panel.currency)}</td>
      </tr>)}</tbody>
    </table>
  </div>;
}

export function SalesChart({ panel }: { panel: Extract<Panel, { kind: "salesChart" }> }) {
  const max = Math.max(1, ...panel.groups.map((group) => group.revenue),
    ...(panel.comparison?.groups.map((group) => group.revenue) ?? []));
  function bars(groups: typeof panel.groups, label: string) {
    return <section aria-label={label}>
      <h3 className="widget-subtitle">{label}</h3>
      {groups.length ? <ul className="sales-bars">{groups.map((group) => <li key={group.key}>
        <div><span>{group.label}{group.secondaryLabel ? ` (${group.secondaryLabel})` : ""}</span>
          <strong>{money(group.revenue, panel.currency)}</strong></div>
        <meter aria-label={group.label} min={0} max={max} value={group.revenue} />
      </li>)}</ul> : <p className="empty-state">No matching sales in this period.</p>}
    </section>;
  }
  const { filters, comparison } = panel;
  return <>
    <p className="widget-subtitle">{panel.filters.basis.replaceAll("_", " ")} orders · {money(panel.totals.revenue, panel.currency)} across the selected period</p>
    {bars(panel.groups, `${filters.period.dateFrom} to ${filters.period.dateTo}`)}
    {comparison && bars(comparison.groups, `Comparison ${comparison.period.dateFrom} to ${comparison.period.dateTo}`)}
    {panel.truncated && <p className="widget-subtitle">Some groups are outside the display limit.</p>}
  </>;
}

export function DraftReview({ data }: { data: Extract<FormData, { mode: "draft" }> }) {
  const draft = data.draft;
  if (!draft) return <p className="empty-state">No active personal order draft.</p>;
  return <>
    <div className="dashboard-filters">
      <label>Customer<input readOnly value={draft.customerId ?? "Unassigned"} /></label>
      <label>Order date<input readOnly value={draft.orderDate ?? "Unset"} /></label>
      <label>Status<input readOnly value={draft.status} /></label>
    </div>
    <ul aria-label="Draft items">{draft.items.map((item) =>
      <li key={item.productId}>{item.productId} × {item.quantity}</li>)}</ul>
    <p className="widget-subtitle">Expires {draft.expiresAt}. To submit the saved draft, ask Stockroom for confirmation in chat.</p>
  </>;
}

function ImportProgress({ job }: { job: ImportRow }) {
  return <div className="import-progress">
    <strong>{job.importId}</strong> <span>{job.status.replaceAll("_", " ")}</span>
    <progress aria-label={`Rows processed for ${job.importId}`} max={Math.max(1, job.totalRows)}
      value={Math.min(job.totalRows, job.rowsDone + job.rowsFailed)} />
    <span>{job.rowsDone} done · {job.rowsFailed} failed · {job.totalRows} total</span>
  </div>;
}

export function TaskStatus({ data, currency }: { data: JobData; currency: string }) {
  if (data.type === "imports") return data.imports.length ? <ul aria-label="Your imports">
    {data.imports.map((job) => <li key={job.importId}><ImportProgress job={job} /></li>)}
  </ul> : <p className="empty-state">No matching imports for your account.</p>;
  if (data.type === "import") {
    const job = data.detail;
    return <>
      <ImportProgress job={job} />
      {job.stalled && <p role="status">Import progress may be stalled.</p>}
      {job.refusedReason && <p>{job.refusedReason}</p>}
      {job.failures.length > 0 && <ul aria-label="Sample failed rows">{job.failures.map((failure) =>
        <li key={failure.rowNumber}>Row {failure.rowNumber}: {failure.reason}</li>)}</ul>}
      {job.failuresTruncated && <p>More failed rows are available in import details.</p>}
    </>;
  }
  const report = data.detail;
  return <>
    <p>Report {report.reportId} · {report.year}{report.year !== report.endYear && `–${report.endYear}`}</p>
    <p role="status">{report.status.replaceAll("_", " ")}{report.currentStep && ` · ${report.currentStep}`}</p>
    {report.pendingInputMessage && <p className="banner">{report.pendingInputMessage} Respond in the chat confirmation.</p>}
    {report.error && <p className="banner banner-error">{report.error}</p>}
    {report.totals && <KpiCard label={report.published ? "Published revenue" : "Draft revenue"}
      value={money(report.totals.revenue, currency)}
      detail={`${report.totals.orderCount} orders · ${report.totals.unitsSold} units`} />}
    {report.status === "awaiting_approval" && <p className="widget-subtitle">An admin can request the existing approval confirmation in chat.</p>}
  </>;
}
