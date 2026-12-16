import { Brand, Product } from "../shared/visuals";
import { useEffect, useRef, useState } from "react";
import { displayDate, formatPkr, KpiCard } from "../shared/kpi-card";
import { createLatestRequest } from "../shared/latest-request";
import { useModelContext } from "../shared/model-context";
import type { PurchaseOrderDetailPayload } from "../shared/types";
import { getSafeAreaStyle, type McpWidgetState } from "../shared/useMcpWidget";

function poStatusTone(status: string, isOverdue: boolean): {
  label: string;
  pillClass: string;
} {
  if (isOverdue) {
    return { label: `${status.replaceAll("_", " ")} · Overdue`, pillClass: "pill pill-danger" };
  }
  switch (status) {
    case "received":
      return { label: "Received", pillClass: "pill pill-success" };
    case "received_with_discrepancy":
      return { label: "Received with discrepancy", pillClass: "pill pill-warning" };
    case "partially_received":
      return { label: "Partially received", pillClass: "pill pill-info" };
    case "approved":
      return { label: "Approved (awaiting delivery)", pillClass: "pill pill-info" };
    case "rejected":
      return { label: "Rejected", pillClass: "pill pill-danger" };
    default:
      return { label: "Pending approval", pillClass: "pill pill-warning" };
  }
}

export function PoCardView({
  widget,
}: {
  widget: Pick<
    McpWidgetState<PurchaseOrderDetailPayload>,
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
    useState<PurchaseOrderDetailPayload | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const nextRequest = useRef(createLatestRequest());

  const activePo = payloadError ? null :
    localPayload && localPayload.organizationId===payload?.organizationId && localPayload.poId===payload.poId
      ? localPayload : payload;

  useEffect(() => {
    nextRequest.current();
    setIsRefreshing(false);
    setLocalPayload(null);
    setRefreshError(null);
    return ()=>{nextRequest.current()};
  }, [payload, superseded]);

  useEffect(() => {
    if (!activePo) return;
    publishContext(
      `Viewing ${activePo.poNumber} (status: ${activePo.status}${activePo.isOverdue ? ", overdue" : ""}, destination: ${activePo.warehouseCode}, role: ${activePo.priceVisibility === "visible" ? "authorized" : "staff redacted"}).`,
    );
  }, [activePo, publishContext]);

  async function refreshPo() {
    if (!activePo) return;
    const isLatest = nextRequest.current();
    setIsRefreshing(true);
    setRefreshError(null);
    const res = await callTool<PurchaseOrderDetailPayload>("get_purchase_order", {
      poNumber: activePo.poNumber,
    });
    if (!isLatest()) return;
    setIsRefreshing(false);
    if (!res.ok) {
      setRefreshError(res.error);
      return;
    }
    if(res.data.organizationId!==activePo.organizationId || res.data.poId!==activePo.poId ||
       res.data.poNumber!==activePo.poNumber || res.data.warehouseCode!==activePo.warehouseCode){
      setRefreshError("Order details did not match this card. Refresh again.");
      return;
    }
    setLocalPayload(res.data);
  }

  const showPrices = activePo?.priceVisibility === "visible";
  const statusMeta = activePo
    ? poStatusTone(activePo.status, activePo.isOverdue)
    : null;

  return (
    <main
      className={`widget-shell${superseded ? " superseded" : ""}`}
      style={getSafeAreaStyle(hostContext)}
      aria-label="Stockroom Purchase Order Card"
    >
      <Brand />
      <header className="widget-header">
        <div>
          <h2 className="widget-title">
            {activePo ? activePo.poNumber : "Purchase Order"}
          </h2>
          <p className="widget-subtitle">
            {activePo
              ? `${activePo.supplierName} (${activePo.supplierCode}) → ${activePo.warehouseCode} (${activePo.warehouseName})`
              : isStreamingInput
                ? "Loading purchase order details…"
                : "Supplier order status, quantities, and receiving progress"}
          </p>
        </div>
        <div className="toolbar">
          {statusMeta && <span className={statusMeta.pillClass}>{statusMeta.label}</span>}
          {activePo && (
            <button
              type="button"
              className="btn"
              disabled={!isConnected || isRefreshing || superseded}
              onClick={() => void refreshPo()}
            >
              {isRefreshing ? "Refreshing…" : "Refresh"}
            </button>
          )}
        </div>
      </header>

      {superseded && (
        <div className="banner banner-warning" role="status">
          This card was replaced by a newer Purchase Order Card below in the chat.
        </div>
      )}

      {connectionError && (
        <div className="banner banner-error" role="alert">
          Host connection unavailable: {connectionError}
        </div>
      )}

      {(payloadError || refreshError) && (
        <div className="banner banner-error" role="alert">
          {refreshError ?? payloadError}
        </div>
      )}

      {!activePo && !payloadError && !connectionError && (
        <div className="empty-state" role="status" aria-live="polite">
          Loading purchase order from Stockroom Inventory…
        </div>
      )}

      {activePo && !refreshError && (
        <>
          <div className="meta-grid">
            <KpiCard
              label="Due Date"
              value={displayDate(activePo.dueDate)}
              tone={activePo.isOverdue ? "danger" : "neutral"}
            />
            <KpiCard
              label="Approval Path"
              value={activePo.requiresManager ? "Manager required" : "Supervisor or Manager"}
              detail={activePo.decidedAt ? `Decided ${displayDate(activePo.decidedAt)}` : "Awaiting decision"}
            />
            {showPrices ? (
              <>
                <KpiCard label="Order Total" value={formatPkr(activePo.totalPkr, "Unavailable")} />
                <KpiCard
                  label="Outstanding"
                  value={formatPkr(activePo.outstandingPkr, "Unavailable")}
                  tone={(activePo.outstandingPkr ?? 0) > 0 ? "info" : "success"}
                />
              </>
            ) : (
              <KpiCard
                label="Purchase Prices"
                value="Restricted"
                detail="Only supervisors and managers can view purchase prices"
              />
            )}
          </div>

          {activePo.lines.length === 0 ? (
            <div className="empty-state">No line items recorded on this purchase order.</div>
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>SKU & Product</th>
                    <th className="num">Ordered</th>
                    <th className="num">Usable</th>
                    <th className="num">Damaged</th>
                    <th className="num">Short</th>
                    <th className="num">Outstanding</th>
                    {showPrices && <th className="num">Line Total</th>}
                  </tr>
                </thead>
                <tbody>
                  {activePo.lines.map((line) => (
                    <tr key={`${line.lineNo}:${line.sku}`}>
                      <td data-label="Product">
                        <div>
                          <div className="product"><Product name={line.productName}/><strong>{line.productName}</strong></div>
                        </div>
                        <div className="widget-subtitle">{line.sku} · {line.unitCode}</div>
                        <progress aria-label={`Usable units received for ${line.sku}`} max={line.qtyOrdered} value={line.qtyUsableReceived} />
                      </td>
                      <td data-label="Ordered" className="num">
                        {line.qtyOrdered} {line.unitCode}
                      </td>
                      <td data-label="Usable" className="num">{line.qtyUsableReceived}</td>
                      <td data-label="Damaged" className={line.qtyDamaged ? "num discrepancy" : "num"}>{line.qtyDamaged}</td>
                      <td data-label="Short" className={line.qtyShortage ? "num discrepancy" : "num"}>{line.qtyShortage}</td>
                      <td data-label="Outstanding" className="num">
                        <strong>{line.qtyRemaining}</strong> {line.unitCode}
                      </td>
                      {showPrices && (
                        <td data-label="Line total" className="num">
                          {formatPkr(line.lineTotalPkr, "Unavailable")}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {showPrices && (activePo.note || activePo.decisionNote) && (
            <div className="section-card">
              {activePo.note && (
                <div className="widget-subtitle">
                  <strong>Order note:</strong> {activePo.note}
                </div>
              )}
              {activePo.decisionNote && (
                <div className="widget-subtitle">
                  <strong>Decision note:</strong> {activePo.decisionNote}
                </div>
              )}
            </div>
          )}

        </>
      )}
    </main>
  );
}
