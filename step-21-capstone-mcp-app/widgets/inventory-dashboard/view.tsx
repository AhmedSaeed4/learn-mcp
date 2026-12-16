import { Brand, Icon, Health, Product } from "../shared/visuals";
import { useEffect, useRef, useState } from "react";
import { displayDate, formatPkr } from "../shared/kpi-card";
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
    return { label: "At minimum", pillClass: "pill pill-neutral" };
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
  const [expanded,setExpanded]=useState(false);
  const [review,setReview]=useState(false);
  const nextRequest = useRef(createLatestRequest());

  const activeData = payloadError ? null : localPayload ?? payload;

  useEffect(() => {
    nextRequest.current();
    setLocalPayload(null);
    setReview(false); setExpanded(false);
    setRefreshError(null);
    setStockTableNotice(null);
    setIsRefreshing(false);
    return ()=>{nextRequest.current()};
  }, [payload, superseded]);

  useEffect(() => {
    if (!activeData) return;
    if(refreshError){publishContext("Dashboard refresh failed. Request current authorized data again.");return;}
    if (activeData.scopeStatus === "no_assigned_warehouses") {
      publishContext(
        `Inventory Dashboard unavailable: user (${activeData.effectiveRole}) has no assigned active warehouses.`,
      );
      return;
    }
    publishContext(
      activeData.detailText ? [activeData.summary,activeData.detailText].join("\n") : `Inventory Dashboard for warehouses [${activeData.accessibleWarehouseCodes.join(", ")}] (role: ${activeData.effectiveRole}, zero stock: ${activeData.zeroStockCount}, low stock: ${activeData.lowStockCount}, overdue transfers: ${activeData.overdueTransfers.length}, overdue POs: ${activeData.overduePurchaseOrders.length}, discrepancies: ${activeData.recentDiscrepancies.length}).`,
    );
  }, [activeData, publishContext,refreshError]);

  async function handleRefresh(warehouse=activeData?.selectedWarehouse,page = refreshError ? 1 : (activeData?.page ?? 1)) {
    const isLatest = nextRequest.current();
    setIsRefreshing(true);
    setRefreshError(null);
    const res = await callTool<InventoryDashboardPayload>(
      "open_inventory_dashboard",
      {warehouseCode:warehouse||undefined,page},
    );
    if (!isLatest()) return;
    setIsRefreshing(false);
    if (!res.ok) {
      setRefreshError(res.error);
      return;
    }
    if(res.data.organizationId!==activeData?.organizationId || (res.data.selectedWarehouse||"")!==(warehouse||"")){
      setRefreshError("Dashboard scope changed. Request the dashboard again.");return;
    }
    setStockTableNotice(null); setReview(false); setExpanded(false);
    setLocalPayload(res.data);
  }

  async function handleSeeAllLowStock() {
    if (!activeData) return;
    const total = activeData.lowStockCount;
    const filter=activeData.selectedWarehouse?", warehouseCode: "+activeData.selectedWarehouse:"";
    const fallbackPrompt = `To inspect all ${total} low-stock item(s) in the current scope, ask in chat: "Show all low and zero stock items in the Stock Table (list_warehouse_stock with lowStockOnly: true${filter})."`;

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
              text: "Show all low and zero stock items in the Stock Table using list_warehouse_stock (lowStockOnly: true"+filter+").",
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

  const d=activeData;
  const options=d?.warehouseOptions??d?.accessibleWarehouseCodes.map(code=>({code,name:code}))??[];
  const busy=!isConnected||superseded||isRefreshing;
  const first=d?.recentDiscrepancies[0];
  const page=d?.page??1;
  const totals=d?.totals;
  return <main className="widget-shell overview" style={getSafeAreaStyle(hostContext)} aria-busy={isRefreshing}>
    <header className="widget-header"><Brand role={d?.effectiveRole}/>
      <div className="scope">
        <select className="select" aria-label="Warehouse" value={d?.selectedWarehouse??""} disabled={busy||!options.length}
          onChange={e=>void handleRefresh(e.target.value,1)}>
          <option value="">All warehouses</option>
          {options.map(w=><option key={w.code} value={w.code}>{w.name} ({w.code})</option>)}
        </select>
        <button className="btn refresh" aria-label="Refresh dashboard" disabled={busy} onClick={()=>void handleRefresh()}><Icon name="refresh"/></button>
      </div>
    </header>
    <h1 className="widget-title">Inventory overview</h1>
    {(connectionError||payloadError||refreshError)&&<div className="alert alert-error" role="alert">{connectionError||payloadError||refreshError} Use refresh to retry.</div>}
    {superseded&&<p role="status">Use the newer dashboard in chat.</p>}
    {!isConnected&&!connectionError&&<p role="status">Host disconnected. Live controls unavailable.</p>}
    {isRefreshing&&<p role="status">Refreshing inventory...</p>}
    {!d&&!payloadError&&!connectionError&&<p role="status">Loading dashboard...</p>}
    {d?.scopeStatus==="no_assigned_warehouses"&&<p role="status">Dashboard unavailable for your current scope. Ask a manager for a warehouse assignment.</p>}
    {d&&activeData&&d.scopeStatus==="ok"&&!refreshError&&<>
      <section className="hero">
        <div className="value"><h2>{showPrices?"Stock value":"Stock lines"}</h2>
          <strong className={showPrices&&Number(d.totalValuationPkr)>=1000000?"large-amount":undefined}>{showPrices?(d.totalValuationPkr===null||(!d.totalValuationPkr&&d.valuationComplete===false)?"Unavailable":formatPkr(d.totalValuationPkr).replace(/\.00$/,"")):d.stockLineCount??"--"}</strong>
          <span>{d.accessibleWarehouseCodes.length} warehouse{d.accessibleWarehouseCodes.length===1?"":"s"}</span>
          {showPrices&&d.valuationComplete===false&&<small>Incomplete stock valuation: {d.unpricedStockItemsCount} stocked product-warehouse lines missing prices</small>}
        </div>
        <Health total={d.stockLineCount??0} healthy={d.healthyCount??0}/>
      </section>
      <div className="metrics">{([
        ["boxes",d.lowStockCount,"At or below minimum"],
        ["truck",d.inTransitTransfersCount,"In transit"],
        ["box",totals?.deliveries??d.outstandingDeliveries.length,"Open deliveries"],
      ] as const).map(([icon,count,label])=><div key={label}><Icon name={icon}/><div><strong>{count}</strong>{label}</div></div>)}</div>
      {!!d.overdueRemindersCount&&<p className="alert alert-warning">{d.overdueRemindersCount} overdue workflow reminders. Ask for get_workflow_status.</p>}
      <section className="review-stock">
        <div className="widget-header"><h2>Stock to review</h2>
        {d.lowStockCount>4&&<button className="link" disabled={superseded||isRefreshing}
          onClick={()=>d.lowStockCount>d.lowAndZeroStockItems.length?void handleSeeAllLowStock():setExpanded(!expanded)}>
          {expanded&&d.lowStockCount<=d.lowAndZeroStockItems.length?"Show fewer":"View all "+d.lowStockCount+" ↗"}
          {d.lowStockCount>d.lowAndZeroStockItems.length&&<span className="sr-only">See all in Stock Table ({d.lowStockCount})</span>}
        </button>}</div>
        {stockTableNotice&&<p role="status">{stockTableNotice}</p>}
        {!d.lowStockCount?<p className="muted">{d.stockLineCount?"All stock lines above minimum.":"No stock lines in this scope."}</p>:
        <table><thead><tr><th>Product</th><th>Warehouse</th><th>Available</th><th>Min</th><th>Status</th></tr></thead>
        <tbody>{d.lowAndZeroStockItems.slice(0,expanded?15:4).map(r=>
          <tr key={r.warehouseCode+":"+r.sku}>
            <td><div className="product"><Product name={r.productName}/><div>{r.productName}<small>{r.sku}</small></div></div></td>
            <td data-label="Warehouse">{options.find(w=>w.code===r.warehouseCode)?.name??r.warehouseCode}</td>
            <td data-label="Available">{r.qtyOnHand} {r.unitCode}</td><td data-label="Min">{r.minQty}</td>
            <td data-label="Status"><span className={stockBadge(r).pillClass}>{stockBadge(r).label}</span></td>
          </tr>)}</tbody></table>}
        {d.lowStockCount>d.lowAndZeroStockItems.length&&<small>{!expanded&&<>Showing {Math.min(4,d.lowAndZeroStockItems.length)} of {d.lowStockCount} low/zero stock item(s).</>} <button className="link" onClick={()=>setExpanded(!expanded)}>{expanded?"Collapse preview":"Show "+d.lowAndZeroStockItems.length+" here"}</button>{expanded&&<span>Showing {d.lowAndZeroStockItems.length} of {d.lowStockCount} low/zero stock item(s)</span>}</small>}
      </section>
      {first&&<section className="issues">
        <div className="issue"><Icon name="warning"/><div><strong>{first.shortageQty?first.shortageQty+" "+first.unitCode+" short":first.damagedQty+" "+first.unitCode+" damaged"}</strong> · {first.targetNumber}</div>
        <button className="btn btn-primary" aria-expanded={review} onClick={()=>setReview(!review)}>{review?"Close":d.recentDiscrepancies.length>1?"Review "+d.recentDiscrepancies.length+" →":"Review →"}</button></div>
        <div hidden={!review}><h2>Receipt discrepancies · read only</h2>
          {d.recentDiscrepancies.map(r=><div key={r.receiptId+r.sku} className="item-row"><div><strong>{r.targetNumber}</strong> · {r.warehouseCode} · {r.sku}
            <p>Damaged: {r.damagedQty} {r.unitCode} · Short: {r.shortageQty} {r.unitCode} · {displayDate(r.receivedAt,d.timezone)}</p>
            {showPrices&&r.note&&<p className="muted">Recorded note: {r.note}</p>}</div></div>)}
          <small>Final discrepancies are recorded. Only outstanding units remain due. No stock changes or notifications.</small>
        </div>
      </section>}
      {d.inTransitTransfers.length>0&&<details><summary>Transfers in transit · {totals?.lines??d.inTransitTransfers.length} {(totals?.lines??d.inTransitTransfers.length)===1?"line":"lines"} · {totals?.late??d.overdueTransfers.length} overdue</summary>
        {d.inTransitTransfers.map(r=><div className="item-row" key={r.transferId+":"+r.sku}><div>
        <strong>{r.transferNumber}</strong> · {r.sourceWarehouseCode??"Restricted source"} → {r.destWarehouseCode}
        {r.sku&&<p>{r.sku} · {r.dispatchedQty} {r.unitCode} dispatched · {r.outstandingQty} {r.unitCode} outstanding</p>}
        <small>{r.status.replaceAll("_"," ")} · {r.arrivalLocal??displayDate(r.expectedArrivalAt,d.timezone)}</small></div>
        <span className={r.isOverdue?"pill pill-danger":"pill pill-info"}>{r.isOverdue?"Overdue receipt":"On time"}</span></div>)}
      </details>}
      {(d.pendingPurchaseOrders.length>0||d.outstandingDeliveries.length>0)&&<details><summary>Purchase orders · {totals?.orders??d.pendingPurchaseOrders.length} pending · {totals?.overdueOrders??d.overduePurchaseOrders.length} overdue</summary>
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
</details>}
      {d.pendingCorrections.length>0&&<details><summary>Pending corrections · {totals?.pending??d.pendingCorrections.length}</summary>
        {d.pendingCorrections.map(c=><div key={c.correctionId} className="item-row"><div>
          <strong>{c.correctionId}</strong> · {c.warehouseCode} · {c.sku} · {c.qtyDelta>0?"+":""}{c.qtyDelta} {c.unitCode}
          <p>{c.correctionType} · {c.requiresManager?"Manager":"Supervisor or manager"} approval · {c.ownRequest?"Your request, another reviewer required":"No self-approval"}</p>
          <small>{displayDate(c.requestedAt,d.timezone)} {showPrices&&c.estimatedValuePkr!==null?"Est. "+formatPkr(c.estimatedValuePkr):""}</small>
        </div></div>)}</details>}
      {d.recentCorrections.length>0&&<details><summary>Correction history · {totals?.history??d.recentCorrections.length}</summary>
        {d.recentCorrections.map(c=><div key={c.correctionId} className="item-row"><div>{c.correctionId} · {c.warehouseCode} · {c.sku} · {c.qtyDelta} {c.unitCode} · {c.status}
        {showPrices&&<p>{c.reason}</p>}{c.decidedAt&&<small>{displayDate(c.decidedAt,d.timezone)}</small>}</div></div>)}</details>}
      {(d.pages??1)>1&&<nav className="toolbar" aria-label="Detail pages">
        <button className="btn" disabled={busy||page===1} onClick={()=>void handleRefresh(d.selectedWarehouse,page-1)}>Previous</button>
        Page {page} of {d.pages} · 10 per section · {totals?.discrepancies} discrepancies
        <button className="btn" disabled={busy||page===d.pages} onClick={()=>void handleRefresh(d.selectedWarehouse,page+1)}>Next</button>
      </nav>}
    </>}
  </main>
}
