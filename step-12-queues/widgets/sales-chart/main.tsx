import { StrictMode, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import type {
  SalesSummaryGroup,
  SalesSummaryPayload,
  SummaryGroupBy,
} from "../shared/types";
import { getSafeAreaStyle, useMcpWidget } from "../shared/useMcpWidget";

const GROUP_OPTIONS: Array<{ value: SummaryGroupBy; label: string }> = [
  { value: "month", label: "By Month" },
  { value: "product", label: "By Product" },
  { value: "customer", label: "By Customer" },
];

function formatMoney(amount: number): string {
  return `$${amount.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function SalesChartApp() {
  const {
    isConnected,
    connectionError,
    hostContext,
    toolInput,
    isStreamingInput,
    payload,
    payloadError,
    superseded,
    setPayload,
    setPayloadError,
    callTool,
  } = useMcpWidget<SalesSummaryPayload>({
    widgetId: "sales-chart",
    appName: "StockroomSalesChart",
  });

  const [isUpdating, setIsUpdating] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [selectedGroup, setSelectedGroup] = useState<SalesSummaryGroup | null>(
    null,
  );
  const [showTable, setShowTable] = useState(false);

  const maxRevenue = useMemo(() => {
    const groups = payload?.groups ?? [];
    const max = groups.reduce((acc, g) => Math.max(acc, g.revenue), 0);
    return max > 0 ? max : 1;
  }, [payload?.groups]);

  async function reloadSummary(
    groupBy: SummaryGroupBy,
    includeCancelled: boolean,
  ) {
    if (isUpdating || superseded) {
      return;
    }
    setIsUpdating(true);
    setActionError(null);
    const nextArgs = {
      ...(toolInput ?? {}),
      groupBy,
      includeCancelled,
    };
    const res = await callTool<SalesSummaryPayload>(
      "get_sales_summary",
      nextArgs,
    );
    setIsUpdating(false);
    if (!res.ok) {
      setActionError(res.error);
      return;
    }
    setSelectedGroup(null);
    setPayload(res.data);
    setPayloadError(null);
  }

  return (
    <main
      className={`widget-shell${superseded ? " superseded" : ""}`}
      style={getSafeAreaStyle(hostContext)}
    >
      <header className="widget-header">
        <div>
          <h1 className="widget-title">Stockroom Sales Summary</h1>
          <p className="widget-subtitle">
            {payload
              ? `${payload.organizationId} · Grouped by ${payload.groupBy}${payload.includeCancelled ? " (including cancelled)" : " (excluding cancelled)"}`
              : isStreamingInput
                ? "Calculating sales totals…"
                : isConnected
                  ? "Waiting for sales summary…"
                  : "Connecting to host…"}
          </p>
        </div>
        {payload && (
          <button
            type="button"
            className="btn"
            aria-pressed={showTable}
            onClick={() => setShowTable((prev) => !prev)}
          >
            {showTable ? "Chart view" : "Table view"}
          </button>
        )}
      </header>

      {superseded && (
        <div className="banner banner-warning" role="status">
          A newer sales chart appeared below in this chat. Interactive controls are paused here.
        </div>
      )}

      {(connectionError || payloadError || actionError) && (
        <div className="banner banner-error" role="alert">
          {connectionError ?? payloadError ?? actionError}
        </div>
      )}

      {payload && (
        <>
          <div className="toolbar" style={{ justifyContent: "space-between" }}>
            <div className="toolbar" role="group" aria-label="Group sales by">
              {GROUP_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className={`chip${payload.groupBy === opt.value ? " active" : ""}`}
                  disabled={isUpdating || superseded}
                  aria-pressed={payload.groupBy === opt.value}
                  onClick={() =>
                    void reloadSummary(opt.value, payload.includeCancelled)
                  }
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
                fontSize: "12px",
                color: "var(--ink-muted)",
                cursor: "pointer",
              }}
            >
              <input
                type="checkbox"
                checked={payload.includeCancelled}
                disabled={isUpdating || superseded}
                onChange={(e) =>
                  void reloadSummary(payload.groupBy, e.target.checked)
                }
              />
              Include cancelled
            </label>
          </div>

          <section className="kpi-grid" aria-label="Sales totals">
            <div className="kpi-card">
              <div className="kpi-label">Revenue</div>
              <div className="kpi-value">{formatMoney(payload.totals.revenue)}</div>
            </div>
            <div className="kpi-card">
              <div className="kpi-label">Orders</div>
              <div className="kpi-value">
                {payload.totals.orderCount.toLocaleString("en-US")}
              </div>
            </div>
            <div className="kpi-card">
              <div className="kpi-label">Units Sold</div>
              <div className="kpi-value">
                {payload.totals.unitsSold.toLocaleString("en-US")}
              </div>
            </div>
          </section>

          {payload.truncated && (
            <div className="banner banner-warning" role="status">
              Showing top {payload.groups.length} of {payload.totalAvailableGroups} groups.
            </div>
          )}

          {payload.groups.length === 0 ? (
            <div className="empty-state">
              No matching sales found for the selected filters.
            </div>
          ) : showTable ? (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Group</th>
                    <th className="num">Orders</th>
                    <th className="num">Units</th>
                    <th className="num">Revenue</th>
                  </tr>
                </thead>
                <tbody>
                  {payload.groups.map((g) => (
                    <tr key={g.key}>
                      <td>
                        <div>{g.label}</div>
                        {g.secondaryLabel && (
                          <div className="widget-subtitle">{g.secondaryLabel}</div>
                        )}
                      </td>
                      <td className="num">{g.orderCount}</td>
                      <td className="num">{g.unitsSold}</td>
                      <td className="num">{formatMoney(g.revenue)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div
              style={{
                border: "1px solid var(--line-subtle)",
                borderRadius: "var(--radius-sm)",
                padding: "10px 12px",
                background: "var(--bg-muted)",
              }}
            >
              <svg
                role="img"
                aria-label={`Sales revenue bar chart grouped by ${payload.groupBy}`}
                viewBox={`0 0 600 ${Math.max(1, payload.groups.length) * 34 + 12}`}
                style={{ width: "100%", height: "auto", display: "block" }}
              >
                <title>
                  Sales summary by {payload.groupBy}: {formatMoney(payload.totals.revenue)}
                </title>
                <defs>
                  <clipPath id="sales-chart-label-clip">
                    <rect x={0} y={0} width={178} height={Math.max(1, payload.groups.length) * 34 + 12} />
                  </clipPath>
                </defs>
                {payload.groups.map((group, idx) => {
                  const y = idx * 34 + 8;
                  const barTrackX = 185;
                  const barTrackW = 290;
                  const barW = Math.max(
                    4,
                    Math.round((group.revenue / maxRevenue) * barTrackW),
                  );
                  const displayLabel =
                    group.label.length > 24
                      ? `${group.label.slice(0, 22)}…`
                      : group.label;
                  const isSelected = selectedGroup?.key === group.key;
                  return (
                    <g
                      key={group.key}
                      className="chart-bar-row"
                      tabIndex={0}
                      role="button"
                      aria-pressed={isSelected}
                      aria-label={`${group.label}: ${formatMoney(group.revenue)}, ${group.orderCount} orders, ${group.unitsSold} units`}
                      onClick={() => setSelectedGroup(group)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setSelectedGroup(group);
                        }
                      }}
                    >
                      <text
                        x={4}
                        y={y + 16}
                        fill="currentColor"
                        fontSize="12"
                        fontWeight={isSelected ? "700" : "500"}
                        clipPath="url(#sales-chart-label-clip)"
                      >
                        {displayLabel}
                      </text>
                      <rect
                        x={barTrackX}
                        y={y + 4}
                        width={barTrackW}
                        height={18}
                        rx={4}
                        fill="var(--bg-subtle)"
                      />
                      <rect
                        x={barTrackX}
                        y={y + 4}
                        width={barW}
                        height={18}
                        rx={4}
                        fill={isSelected ? "var(--ring)" : "var(--accent-ink)"}
                      />
                      <text
                        x={484}
                        y={y + 16}
                        fill="currentColor"
                        fontSize="12"
                        fontWeight="600"
                      >
                        {formatMoney(group.revenue)}
                      </text>
                    </g>
                  );
                })}
              </svg>

              {selectedGroup && (
                <div className="banner" style={{ marginTop: "8px" }}>
                  <strong>{selectedGroup.label}</strong>
                  {selectedGroup.secondaryLabel
                    ? ` (${selectedGroup.secondaryLabel})`
                    : ""}
                  : {formatMoney(selectedGroup.revenue)} across{" "}
                  {selectedGroup.orderCount} order(s) and{" "}
                  {selectedGroup.unitsSold} unit(s).
                </div>
              )}
            </div>
          )}
        </>
      )}
    </main>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <SalesChartApp />
    </StrictMode>,
  );
}
