import { useEffect, useRef, useState } from "react";
import { displayDate, formatPkr, KpiCard } from "../shared/kpi-card";
import { createLatestRequest } from "../shared/latest-request";
import { useModelContext } from "../shared/model-context";
import type { InventoryDashboardPayload } from "../shared/types";
import { getSafeAreaStyle, type McpWidgetState } from "../shared/useMcpWidget";

function stockBadge(item: InventoryDashboardPayload["lowAndZeroStockItems"][number]): {
  label: string;
  pillClass: string;
} {
  if (item.isZeroStock) {
    return { label: "Zero stock", pillClass: "pill pill-danger" };
  }
  if (item.isAtMinimum) {
    return { label: "At minimum", pillClass: "pill pill-warning" };
  }
  return { label: "Below minimum", pillClass: "pill pill-warning" };
}

export function InventoryDashboardView({
  widget,
}: {
  widget: Pick<
    McpWidgetState<InventoryDashboardPayload>,
    | "app"
    | "isConnected"
    | "connectionError"
    | "hostContext"
    | "isStreamingInput"
    | "payload"
    | "payloadError"
    | "superseded"
    | "callTool"
  >;
}) {
  const {
    app,
    isConnected,
    connectionError,
    hostContext,
    isStreamingInput,
    payload,
    payloadError,
    superseded,
    callTool,
  } = widget;
  const publishContext = useModelContext(app, isConnected && !superseded);

  const [localPayload, setLocalPayload] =
    useState<InventoryDashboardPayload | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [stockTableNotice, setStockTableNotice] = useState<string | null>(null);
  const nextRequest = useRef(createLatestRequest());

  const activeData = payloadError ? null : localPayload ?? payload;

  useEffect(() => {
    nextRequest.current();
    setLocalPayload(null);
    setRefreshError(null);
    setStockTableNotice(null);
    setIsRefreshing(false);
  }, [payload]);

  useEffect(() => {
    if (!activeData) return;
    if (activeData.scopeStatus === "no_assigned_warehouses") {
      publishContext(
        `Inventory Dashboard unavailable: user (${activeData.effectiveRole}) has no assigned active warehouses.`,
      );
      return;
    }
    publishContext(
      `Inventory Dashboard for warehouses [${activeData.accessibleWarehouseCodes.join(", ")}] (role: ${activeData.effectiveRole}, zero stock: ${activeData.zeroStockCount}, low stock: ${activeData.lowStockCount}, overdue transfers: ${activeData.overdueTransfers.length}, overdue POs: ${activeData.overduePurchaseOrders.length}, discrepancies: ${activeData.recentDiscrepancies.length}).`,
    );
  }, [activeData, publishContext]);

  async function handleRefresh() {
    const isLatest = nextRequest.current();
    setIsRefreshing(true);
    setRefreshError(null);
    const res = await callTool<InventoryDashboardPayload>(
      "open_inventory_dashboard",
      {},
    );
    if (!isLatest()) return;
    setIsRefreshing(false);
    if (!res.ok) {
      setRefreshError(res.error);
      return;
    }
    setLocalPayload(res.data);
  }

  async function handleSeeAllLowStock() {
    if (!activeData) return;
    const total = activeData.lowStockCount;
    const fallbackPrompt = `To inspect all ${total} low-stock item(s) across your authorized warehouses, ask in chat: "Show all low and zero stock items in the Stock Table (list_warehouse_stock with lowStockOnly: true)."`;

    if (
      isConnected &&
      !superseded &&
      app &&
      typeof app.sendMessage === "function"
    ) {
      try {
        const res = await app.sendMessage({
          role: "user",
          content: [
            {
              type: "text",
              text: "Show all low and zero stock items in the Stock Table using list_warehouse_stock (lowStockOnly: true).",
            },
          ],
        });
        if (!res?.isError) {
          setStockTableNotice(
            "Requested the full stock table in chat.",
          );
          return;
        }
      } catch {
        // Fall through to plain chat guidance below.
      }
    }
    setStockTableNotice(fallbackPrompt);
  }

  const showPrices = activeData?.priceVisibility === "visible";
  const isLowStockPartial = Boolean(
    activeData && activeData.lowStockCount > activeData.lowAndZeroStockItems.length,
  );

  const hasAnyAttention = activeData
    ? activeData.lowAndZeroStockItems.length > 0 ||
      activeData.inTransitTransfers.length > 0 ||
      activeData.overdueTransfers.length > 0 ||
      activeData.pendingPurchaseOrders.length > 0 ||
      activeData.outstandingDeliveries.length > 0 ||
      activeData.overduePurchaseOrders.length > 0 ||
      activeData.recentDiscrepancies.length > 0 ||
      activeData.pendingCorrections.length > 0 ||
      activeData.recentCorrections.length > 0
    : false;

  return (
    <div className="widget-shell" style={getSafeAreaStyle(hostContext)}>
      {superseded && (
        <div className="alert alert-warning" role="status">
          A newer Inventory Attention Dashboard appeared below in the conversation.
        </div>
      )}

      {connectionError && (
        <div className="alert alert-error" role="alert">
          Host connection unavailable: {connectionError}
        </div>
      )}

      {payloadError && (
        <div className="alert alert-error" role="alert">
          {payloadError}
        </div>
      )}

      {refreshError && (
        <div className="alert alert-error" role="alert">
          {refreshError}
        </div>
      )}

      <div className="widget-header">
        <div>
          <h1 className="widget-title">Inventory overview</h1>
          <p className="widget-subtitle">
            {activeData?.scopeStatus === "ok"
              ? `${activeData.accessibleWarehouseCodes.join(", ")} · ${activeData.timezone}`
              : "Cross-warehouse stock risks, transfers, deliveries, mismatches, and corrections."}
          </p>
        </div>
        <div className="toolbar">
          {activeData && (
            <span className="pill pill-neutral">
              Role: {activeData.effectiveRole}
            </span>
          )}
          <button
            type="button"
            className="btn"
            disabled={!isConnected || superseded || isRefreshing}
            onClick={() => {
              void handleRefresh();
            }}
          >
            {isRefreshing ? "Refreshing..." : "Refresh"}
          </button>
        </div>
      </div>

      {!activeData && !connectionError && !payloadError && (
        <div className="loading-state" role="status">
          Loading authorized inventory dashboard...
        </div>
      )}

      {activeData && activeData.scopeStatus === "no_assigned_warehouses" && (
        <div className="empty-state" role="status">
          <strong>Dashboard unavailable for your current scope.</strong> No active
          warehouses are assigned to your membership (temporary grants may have expired or
          been revoked). Ask a manager for warehouse assignment, then refresh.
        </div>
      )}

      {activeData && !refreshError && activeData.scopeStatus === "ok" && (
        <>
          <div className="attention">
            <strong>{activeData.zeroStockCount} out of stock</strong>
            <span>{activeData.overdueTransfers.length} overdue transfer{activeData.overdueTransfers.length === 1 ? "" : "s"}</span>
            <span>{activeData.overduePurchaseOrders.length} late {activeData.overduePurchaseOrders.length === 1 ? "delivery" : "deliveries"}</span>
          </div>

          {!hasAnyAttention && (
            <div className="empty-state" role="status">
              No stock alerts, overdue transfers, overdue deliveries, discrepancies, or
              pending corrections need attention right now across{" "}
              {activeData.accessibleWarehouseCodes.join(", ")}.
            </div>
          )}

          {activeData.lowAndZeroStockItems.length > 0 && (
            <section className="section-card" aria-label="Low and zero stock">
              <div className="widget-header">
                <div>
                  <h2 className="section-title">
                    Stock to review
                  </h2>
                  {isLowStockPartial && (
                    <div className="muted">
                      Showing {activeData.lowAndZeroStockItems.length} of{" "}
                      {activeData.lowStockCount} low/zero stock item(s) (zero stock
                      shown first).
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={superseded}
                  onClick={() => {
                    void handleSeeAllLowStock();
                  }}
                >
                  See all in Stock Table ({activeData.lowStockCount})
                </button>
              </div>
              {stockTableNotice && (
                <div className="alert alert-info" role="status">
                  {stockTableNotice}
                </div>
              )}
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">Product</th>
                      <th scope="col" className="num">
                        Available
                      </th>
                      <th scope="col" className="num">
                        Minimum
                      </th>
                      <th scope="col" className="num">
                        In-transit
                      </th>
                      <th scope="col">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {activeData.lowAndZeroStockItems.map((item) => {
                      const badge = stockBadge(item);
                      return (
                        <tr key={`${item.warehouseCode}:${item.sku}`}>
                          <td data-label="Product">
                            <strong>{item.productName}</strong>
                            <div className="muted">{item.sku} · {item.warehouseCode} · {item.unitCode}</div>
                          </td>
                          <td data-label="Available" className="num">{item.qtyOnHand}</td>
                          <td data-label="Minimum" className="num">{item.minQty}</td>
                          <td data-label="In transit" className="num">{item.qtyInTransitIn}</td>
                          <td data-label="Status">
                            <span className={badge.pillClass}>{badge.label}</span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          <div className="kpi-grid">
            <KpiCard label="At or below minimum" value={String(activeData.lowStockCount)} />
            <KpiCard label="In transit" value={String(activeData.inTransitTransfersCount)} />
            <KpiCard label="Open deliveries" value={String(activeData.outstandingDeliveries.length)} />
            <KpiCard label="POs to approve" value={String(activeData.pendingPurchaseOrders.length)} />
            <KpiCard label="Corrections to review" value={String(activeData.pendingCorrections.length)} />
            {showPrices && <KpiCard label="Stock value" value={formatPkr(activeData.totalValuationPkr, "Unavailable")} />}
          </div>
          {showPrices && activeData.valuationComplete === false && (
            <div className="alert alert-warning" role="status">
              Incomplete stock valuation: {activeData.unpricedStockItemsCount} stocked product-warehouse
              balance{activeData.unpricedStockItemsCount === 1 ? "" : "s"} excluded for missing prices.
            </div>
          )}

          {(activeData.overdueTransfers.length > 0 ||
            activeData.inTransitTransfers.length > 0) && (
            <section className="section-card" aria-label="Transfers in transit and overdue">
              <h2 className="section-title">In-transit & overdue transfers</h2>
              <div className="item-list">
                {activeData.inTransitTransfers.map((tr) => (
                  <div key={tr.transferId} className="item-row">
                    <div>
                      <strong>{tr.transferNumber}</strong> → {tr.destWarehouseCode}
                      <div className="muted">Expected arrival: {displayDate(tr.expectedArrivalAt, activeData.timezone)}</div>
                    </div>
                    <span
                      className={tr.isOverdue ? "pill pill-danger" : "pill pill-info"}
                    >
                      {tr.isOverdue ? "Overdue receipt" : "In transit"}
                    </span>
                  </div>
                ))}
              </div>
            </section>
          )}

          {(activeData.overduePurchaseOrders.length > 0 ||
            activeData.outstandingDeliveries.length > 0 ||
            activeData.pendingPurchaseOrders.length > 0) && (
            <section className="section-card" aria-label="Purchase orders and deliveries">
              <h2 className="section-title">Purchase orders & deliveries</h2>
              <div className="item-list">
                {activeData.outstandingDeliveries.map((po) => (
                  <div key={`open-${po.poNumber}`} className="item-row">
                    <div>
                      <strong>{po.poNumber}</strong> · {po.supplierCode} →{" "}
                      {po.warehouseCode}
                      <div className="muted">
                        Due {displayDate(po.dueDate, activeData.timezone)} · Status: {po.status.replaceAll("_", " ")}
                        {showPrices && po.totalPkr !== null
                          ? ` · ${formatPkr(po.totalPkr)}`
                          : ""}
                      </div>
                    </div>
                    <span
                      className={po.isOverdue ? "pill pill-danger" : "pill pill-info"}
                    >
                      {po.isOverdue ? "Late delivery" : "Awaiting delivery"}
                    </span>
                  </div>
                ))}
                {activeData.pendingPurchaseOrders.map((po) => (
                  <div key={`pending-${po.poNumber}`} className="item-row">
                    <div>
                      <strong>{po.poNumber}</strong> · {po.supplierCode} →{" "}
                      {po.warehouseCode}
                      <div className="muted">
                        Due {displayDate(po.dueDate, activeData.timezone)}
                        {po.requiresManager ? " · Manager approval required" : ""}
                        {showPrices && po.totalPkr !== null
                          ? ` · ${formatPkr(po.totalPkr)}`
                          : ""}
                      </div>
                    </div>
                    <span className="pill pill-warning">Pending approval</span>
                  </div>
                ))}
              </div>
            </section>
          )}

          {activeData.recentDiscrepancies.length > 0 && (
            <section className="section-card" aria-label="Receiving discrepancies">
              <h2 className="section-title">Recent discrepancies · latest 15</h2>
              <div className="item-list">
                {activeData.recentDiscrepancies.map((disc) => (
                  <div key={disc.receiptId + ":" + disc.sku} className="item-row">
                    <div>
                      <strong>{disc.targetNumber}</strong> ({disc.targetType.replaceAll("_", " ")})
                      · {disc.warehouseCode} · {disc.sku}
                      <div className="muted">
                        Damaged: {disc.damagedQty} {disc.unitCode} · Shortage:{" "}
                        {disc.shortageQty} {disc.unitCode} · {displayDate(disc.receivedAt, activeData.timezone)}
                        {showPrices && disc.note ? ` · ${disc.note}` : ""}
                      </div>
                    </div>
                    <span className="pill pill-danger">Discrepancy</span>
                  </div>
                ))}
              </div>
            </section>
          )}

          {(activeData.pendingCorrections.length > 0 ||
            activeData.recentCorrections.length > 0) && (
            <section className="section-card" aria-label="Corrections">
              <h2 className="section-title">Corrections · pending in latest 30 and recent activity</h2>
              <div className="item-list">
                {activeData.pendingCorrections.map((corr) => (
                  <div key={`pend-${corr.correctionId}`} className="item-row">
                    <div>
                      <strong>{corr.warehouseCode}</strong> · {corr.sku} (delta{" "}
                      {corr.qtyDelta > 0 ? `+${corr.qtyDelta}` : corr.qtyDelta})
                      <div className="muted">
                        {corr.correctionType} · Requested {displayDate(corr.requestedAt, activeData.timezone)}
                        {corr.requiresManager ? " · Manager required" : ""}
                        {showPrices && corr.estimatedValuePkr !== null
                          ? ` · Est. ${formatPkr(corr.estimatedValuePkr)}`
                          : ""}
                      </div>
                    </div>
                    <span className="pill pill-warning">Pending approval</span>
                  </div>
                ))}
                {activeData.recentCorrections.filter(corr => corr.status !== "pending_approval").map((corr) => (
                  <div key={`rec-${corr.correctionId}`} className="item-row">
                    <div>
                      <strong>{corr.warehouseCode}</strong> · {corr.sku} (delta{" "}
                      {corr.qtyDelta > 0 ? `+${corr.qtyDelta}` : corr.qtyDelta})
                      <div className="muted">
                        {showPrices ? corr.reason : "Correction reviewed"}
                        {corr.decidedAt ? ` · Decided ${displayDate(corr.decidedAt, activeData.timezone)}` : ""}
                      </div>
                    </div>
                    <span
                      className={
                        corr.status === "approved"
                          ? "pill pill-success"
                          : corr.status === "rejected"
                            ? "pill pill-danger"
                            : "pill pill-neutral"
                      }
                    >
                      {corr.status}
                    </span>
                  </div>
                ))}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}
