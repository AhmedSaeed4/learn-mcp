import { money } from "../shared/kpi-card";
import { StrictMode, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import type { OrderStatus, OrderSummaryItem, OrdersListPayload } from "../shared/types";
import { useModelContext } from "../shared/model-context";
import { getSafeAreaStyle, useMcpWidget } from "../shared/useMcpWidget";

type SortField = "orderDate" | "orderId" | "customerName" | "orderTotal";
type SortDir = "asc" | "desc";

const STATUS_OPTIONS: Array<"all" | OrderStatus> = [
  "all",
  "pending",
  "confirmed",
  "shipped",
  "delivered",
  "cancelled",
];

function statusPillClass(status: OrderStatus): string {
  switch (status) {
    case "delivered":
    case "confirmed":
      return "pill pill-success";
    case "shipped":
      return "pill pill-info";
    case "pending":
      return "pill pill-warning";
    case "cancelled":
      return "pill pill-danger";
  }
}

function formatLegacyMoney(amount: number): string {
  return `$${amount.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function OrdersTableApp() {
  const {
    app,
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
  } = useMcpWidget<OrdersListPayload>({
    widgetId: "orders-table",
    appName: "StockroomOrdersTable",
  });

  const formatMoney = (amount: number) => payload?.currency ? money(amount, payload.currency) : formatLegacyMoney(amount);
  const publishContext = useModelContext(app, isConnected && !superseded);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<"all" | OrderStatus>("all");
  const [sortField, setSortField] = useState<SortField>("orderDate");
  const [sortDir, setSortDir] = useState<SortDir>("desc");
  const [expandedOrderId, setExpandedOrderId] = useState<string | null>(null);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const visibleOrders = useMemo(() => {
    const orders = payload?.orders ?? [];
    const needle = search.trim().toLowerCase();
    const filtered = orders.filter((order) => {
      if (statusFilter !== "all" && order.status !== statusFilter) {
        return false;
      }
      if (!needle) {
        return true;
      }
      if (
        order.orderId.toLowerCase().includes(needle) ||
        order.customerName.toLowerCase().includes(needle) ||
        order.customerCity.toLowerCase().includes(needle) ||
        order.customerId.toLowerCase().includes(needle)
      ) {
        return true;
      }
      return order.items.some(
        (item) =>
          item.sku.toLowerCase().includes(needle) ||
          item.productName.toLowerCase().includes(needle) ||
          item.productId.toLowerCase().includes(needle),
      );
    });

    const sorted = [...filtered].sort((a, b) => {
      let cmp = 0;
      if (sortField === "orderTotal") {
        cmp = a.orderTotal - b.orderTotal;
      } else {
        cmp = a[sortField].localeCompare(b[sortField]);
      }
      return sortDir === "asc" ? cmp : -cmp;
    });
    return sorted;
  }, [payload?.orders, search, statusFilter, sortField, sortDir]);

  const visibleRevenue = useMemo(
    () => visibleOrders.reduce((sum, o) => sum + o.orderTotal, 0),
    [visibleOrders],
  );

  function toggleSort(field: SortField) {
    if (sortField === field) {
      setSortDir((prev) => (prev === "asc" ? "desc" : "asc"));
    } else {
      setSortField(field);
      setSortDir(field === "orderDate" || field === "orderTotal" ? "desc" : "asc");
    }
  }

  function handleSelectOrder(order: OrderSummaryItem) {
    const nextId = expandedOrderId === order.orderId ? null : order.orderId;
    setExpandedOrderId(nextId);
    if (nextId) publishContext(`Orders table opened order ${order.orderId} (${order.status}).`);
  }

  function applyStatus(status: "all" | OrderStatus) {
    setStatusFilter(status);
    publishContext(`Orders table shows ${status === "all" ? "all returned statuses" : status} on the current page.`);
  }

  async function handleRefresh() {
    if (isLoadingMore || superseded) {
      return;
    }
    setIsLoadingMore(true);
    setActionError(null);
    const baseArgs = toolInput ? { ...toolInput } : {};
    delete baseArgs.cursor;
    const res = await callTool<OrdersListPayload>("list_orders", baseArgs);
    setIsLoadingMore(false);
    if (!res.ok) {
      setActionError(res.error);
      return;
    }
    setPayload(res.data);
    setPayloadError(null);
  }

  async function handleLoadMore() {
    if (!payload?.nextCursor || isLoadingMore || superseded) {
      return;
    }
    setIsLoadingMore(true);
    setActionError(null);
    const nextArgs = {
      ...(toolInput ?? {}),
      cursor: payload.nextCursor,
    };
    const res = await callTool<OrdersListPayload>("list_orders", nextArgs);
    setIsLoadingMore(false);
    if (!res.ok) {
      setActionError(res.error);
      return;
    }
    const existingIds = new Set(payload.orders.map((o) => o.orderId));
    const merged = [
      ...payload.orders,
      ...res.data.orders.filter((o) => !existingIds.has(o.orderId)),
    ];
    setPayload({
      ...res.data,
      orders: merged,
      returned: merged.length,
    });
  }

  return (
    <main
      className={`widget-shell${superseded ? " superseded" : ""}`}
      style={getSafeAreaStyle(hostContext)}
    >
      <header className="widget-header">
        <div>
          <h1 className="widget-title">Stockroom Orders</h1>
          <p className="widget-subtitle">
            {payload
              ? `${payload.organizationId} · ${visibleOrders.length} shown (${payload.orders.length} loaded) · ${formatMoney(visibleRevenue)}`
              : isStreamingInput
                ? "Preparing orders query…"
                : isConnected
                  ? "Waiting for orders data…"
                  : "Connecting to host…"}
          </p>
        </div>
        <div className="toolbar">
          <button
            type="button"
            className="btn"
            onClick={handleRefresh}
            disabled={!isConnected || isLoadingMore || superseded}
          >
            {isLoadingMore ? "Loading…" : "Refresh"}
          </button>
        </div>
      </header>

      {superseded && (
        <div className="banner banner-warning" role="status">
          A newer orders view appeared below in this chat. Interactive callbacks are paused here.
        </div>
      )}

      {(connectionError || payloadError || actionError) && (
        <div className="banner banner-error" role="alert">
          {connectionError ?? payloadError ?? actionError}
        </div>
      )}

      {payload?.truncatedForUi && (
        <div className="banner banner-warning" role="status">
          Large order list trimmed to fit widget payload budget. Use filters or Load more to narrow results.
        </div>
      )}

      {payload && (
        <>
          <div className="toolbar">
            <label htmlFor="orders-search" className="sr-only">
              Filter orders
            </label>
            <input
              id="orders-search"
              type="search"
              className="input"
              placeholder="Filter by order ID, customer, city, or SKU…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              style={{ flex: "1 1 200px" }}
            />
          </div>

          <div className="toolbar" role="group" aria-label="Filter by status">
            {STATUS_OPTIONS.map((status) => (
              <button
                key={status}
                type="button"
                className={`chip${statusFilter === status ? " active" : ""}`}
                onClick={() => applyStatus(status)}
                aria-pressed={statusFilter === status}
              >
                {status === "all" ? "All statuses" : status}
              </button>
            ))}
          </div>

          {visibleOrders.length === 0 ? (
            <div className="empty-state">
              No orders match the current filter.
            </div>
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th aria-sort={sortField === "orderId" ? (sortDir === "asc" ? "ascending" : "descending") : "none"}>
                      <button type="button" className="sort-btn" onClick={() => toggleSort("orderId")}>
                        Order {sortField === "orderId" ? (sortDir === "asc" ? "↑" : "↓") : ""}
                      </button>
                    </th>
                    <th aria-sort={sortField === "orderDate" ? (sortDir === "asc" ? "ascending" : "descending") : "none"}>
                      <button type="button" className="sort-btn" onClick={() => toggleSort("orderDate")}>
                        Date {sortField === "orderDate" ? (sortDir === "asc" ? "↑" : "↓") : ""}
                      </button>
                    </th>
                    <th aria-sort={sortField === "customerName" ? (sortDir === "asc" ? "ascending" : "descending") : "none"}>
                      <button type="button" className="sort-btn" onClick={() => toggleSort("customerName")}>
                        Customer {sortField === "customerName" ? (sortDir === "asc" ? "↑" : "↓") : ""}
                      </button>
                    </th>
                    <th>Status</th>
                    <th className="num">Units</th>
                    <th className="num" aria-sort={sortField === "orderTotal" ? (sortDir === "asc" ? "ascending" : "descending") : "none"}>
                      <button type="button" className="sort-btn" onClick={() => toggleSort("orderTotal")}>
                        Total {sortField === "orderTotal" ? (sortDir === "asc" ? "↑" : "↓") : ""}
                      </button>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {visibleOrders.map((order) => {
                    const expanded = expandedOrderId === order.orderId;
                    return (
                      <tr key={order.orderId}>
                        <td>
                          <button
                            type="button"
                            className="sort-btn mono"
                            onClick={() => handleSelectOrder(order)}
                            aria-expanded={expanded}
                          >
                            {expanded ? "▾" : "▸"} {order.orderId}
                          </button>
                          {expanded && order.items.length > 0 && (
                            <div className="line-items-box">
                              {order.items.map((item) => (
                                <div key={`${order.orderId}-${item.lineNo}`}>
                                  {item.lineNo}. {item.productName} ({item.sku}) × {item.quantity} @{" "}
                                  {formatMoney(item.unitPrice)} = {formatMoney(item.lineTotal)}
                                </div>
                              ))}
                            </div>
                          )}
                        </td>
                        <td className="mono">{order.orderDate}</td>
                        <td>
                          <div>{order.customerName}</div>
                          <div className="widget-subtitle">{order.customerCity}</div>
                        </td>
                        <td>
                          <span className={statusPillClass(order.status)}>{order.status}</span>
                        </td>
                        <td className="num">{order.totalUnits}</td>
                        <td className="num">{formatMoney(order.orderTotal)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {payload.hasMore && payload.nextCursor && (
            <div className="toolbar" style={{ justifyContent: "flex-end" }}>
              <button
                type="button"
                className="btn btn-primary"
                onClick={handleLoadMore}
                disabled={isLoadingMore || superseded}
              >
                {isLoadingMore ? "Loading next page…" : "Load more orders"}
              </button>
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
      <OrdersTableApp />
    </StrictMode>,
  );
}
