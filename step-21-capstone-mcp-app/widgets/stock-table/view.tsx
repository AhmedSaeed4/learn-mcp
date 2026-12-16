import { Brand, Product } from "../shared/visuals";
import { useEffect, useRef, useState } from "react";
import { formatPkr } from "../shared/kpi-card";
import { createLatestRequest } from "../shared/latest-request";
import { useModelContext } from "../shared/model-context";
import type { StockBalanceItem, StockListPayload } from "../shared/types";
import { getSafeAreaStyle, type McpWidgetState } from "../shared/useMcpWidget";

function statusMeta(item: StockBalanceItem): {
  label: string;
  pillClass: string;
} {
  if (item.isZeroStock) {
    return { label: "Zero stock", pillClass: "pill pill-danger" };
  }
  if (item.isAtMinimum) {
    return { label: "At minimum", pillClass: "pill pill-warning" };
  }
  if (item.isLowStock) {
    return { label: "Below minimum", pillClass: "pill pill-warning" };
  }
  return { label: "Healthy", pillClass: "pill pill-success" };
}

export function StockTableView({
  widget,
  initialFilters,
  onPayloadUpdated,
}: {
  widget: Pick<
    McpWidgetState<StockListPayload>,
    | "app"
    | "isConnected"
    | "connectionError"
    | "hostContext"
    | "toolInput"
    | "isStreamingInput"
    | "payload"
    | "payloadError"
    | "superseded"
    | "callTool"
  >;
  initialFilters?: {
    warehouseCode?: string;
    search?: string;
    lowStockOnly?: boolean;
    zeroStockOnly?: boolean;
  };
  onPayloadUpdated?: (next: StockListPayload) => void;
}) {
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
    callTool,
  } = widget;
  const publishContext = useModelContext(app, isConnected && !superseded);

  const [warehouseCode, setWarehouseCode] = useState(
    initialFilters?.warehouseCode ?? "",
  );
  const [search, setSearch] = useState(initialFilters?.search ?? "");
  const [lowStockOnly, setLowStockOnly] = useState(
    initialFilters?.lowStockOnly ?? false,
  );
  const [zeroStockOnly, setZeroStockOnly] = useState(
    initialFilters?.zeroStockOnly ?? false,
  );
  const [localPayload, setLocalPayload] = useState<StockListPayload | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const nextRequest = useRef(createLatestRequest());
  const syncedToolInputRef = useRef<string>("");

  const activeData = payloadError ? null : localPayload ?? payload;

  useEffect(() => {
    nextRequest.current();
    setIsLoading(false);
    setLocalPayload(null);
    setActionError(null);
  }, [payload]);

  useEffect(() => {
    if (!toolInput) return;
    const serialized = JSON.stringify(toolInput);
    if (serialized === syncedToolInputRef.current) return;
    syncedToolInputRef.current = serialized;
    if (typeof toolInput.warehouseCode === "string") {
      setWarehouseCode(toolInput.warehouseCode);
    }
    if (typeof toolInput.search === "string") {
      setSearch(toolInput.search);
    }
    if (typeof toolInput.lowStockOnly === "boolean") {
      setLowStockOnly(toolInput.lowStockOnly);
    }
    if (typeof toolInput.zeroStockOnly === "boolean") {
      setZeroStockOnly(toolInput.zeroStockOnly);
    }
  }, [toolInput]);

  useEffect(() => {
    if (!activeData || isLoading || actionError) return;
    const scopeLabel = warehouseCode || "all authorized warehouses";
    publishContext(
      `Stock Table viewing ${activeData.returnedCount} of ${activeData.totalCount} item(s) in ${scopeLabel} (role: ${activeData.effectiveRole}).`,
    );
  }, [activeData, warehouseCode, publishContext, isLoading, actionError]);

  async function fetchStock(params: {
    nextWarehouseCode: string;
    nextSearch: string;
    nextLowOnly: boolean;
    nextZeroOnly: boolean;
    nextOffset: number;
  }) {
    const isLatest = nextRequest.current();
    setIsLoading(true);
    setActionError(null);

    const args: Record<string, unknown> = {
      lowStockOnly: params.nextLowOnly,
      zeroStockOnly: params.nextZeroOnly,
      limit: activeData?.limit ?? 50,
      offset: params.nextOffset,
    };
    if (params.nextWarehouseCode.trim()) {
      args.warehouseCode = params.nextWarehouseCode.trim();
    }
    if (params.nextSearch.trim()) {
      args.search = params.nextSearch.trim();
    }

    const res = await callTool<StockListPayload>("list_warehouse_stock", args);
    if (!isLatest()) return;

    setIsLoading(false);
    if (!res.ok) {
      setActionError(res.error);
      return;
    }
    setLocalPayload(res.data);
    onPayloadUpdated?.(res.data);
  }

  const showPrices = activeData?.priceVisibility === "visible";
  const isWaitingForInitial = !activeData && !payloadError && !connectionError;

  return (
    <main
      className={`widget-shell${superseded ? " superseded" : ""}`}
      style={getSafeAreaStyle(hostContext)}
      aria-label="Stockroom Warehouse Stock Table"
    >
      <Brand />
      <header className="widget-header">
        <div>
          <h2 className="widget-title">Warehouse stock</h2>
          {activeData && !actionError && !isLoading && <p className="widget-subtitle" role="status">
            Showing {activeData.returnedCount} of {activeData.totalCount} items
            {activeData.hasMore || activeData.offset > 0 ? " · Partial results" : ""}
          </p>}
        </div>
        {activeData && (
          <span className="pill pill-info">
            {activeData.effectiveRole}
            {!showPrices ? " · prices hidden" : ""}
          </span>
        )}
      </header>

      {superseded && (
        <div className="banner banner-warning" role="status">
          This view was replaced by a newer Stock Table below in the conversation.
        </div>
      )}

      {connectionError && (
        <div className="banner banner-error" role="alert">
          Host connection unavailable: {connectionError}
        </div>
      )}

      {(payloadError || actionError) && (
        <div className="banner banner-error" role="alert">
          {actionError ?? payloadError}
        </div>
      )}

      <div className="toolbar filters" role="search" aria-label="Filter warehouse stock">
        <label className="field-label">
          <span>Search SKU or product</span>
          <input
            id="stock-search-input"
            className="input"
            type="search"
            value={search}
            placeholder="Name or SKU"
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                void fetchStock({
                  nextWarehouseCode: warehouseCode,
                  nextSearch: search,
                  nextLowOnly: lowStockOnly,
                  nextZeroOnly: zeroStockOnly,
                  nextOffset: 0,
                });
              }
            }}
          />
        </label>

        <label className="field-label">
          <span>Warehouse</span>
          <select
            id="stock-warehouse-select"
            className="select"
            value={warehouseCode}
            disabled={!activeData || activeData.accessibleWarehouses.length === 0}
            onChange={(e) => {
              const nextWh = e.target.value;
              setWarehouseCode(nextWh);
              void fetchStock({
                nextWarehouseCode: nextWh,
                nextSearch: search,
                nextLowOnly: lowStockOnly,
                nextZeroOnly: zeroStockOnly,
                nextOffset: 0,
              });
            }}
          >
            <option value="">All warehouses</option>
            {(activeData?.accessibleWarehouses ?? []).map((wh) => (
              <option key={wh.warehouseCode} value={wh.warehouseCode}>
                {wh.warehouseCode} — {wh.warehouseName}
              </option>
            ))}
          </select>
        </label>

        <button
          type="button"
          className={`chip${lowStockOnly ? " active" : ""}`}
          aria-pressed={lowStockOnly}
          onClick={() => {
            const next = !lowStockOnly;
            setLowStockOnly(next);
            void fetchStock({
              nextWarehouseCode: warehouseCode,
              nextSearch: search,
              nextLowOnly: next,
              nextZeroOnly: zeroStockOnly,
              nextOffset: 0,
            });
          }}
        >
          At or below minimum
        </button>

        <button
          type="button"
          className={`chip${zeroStockOnly ? " active" : ""}`}
          aria-pressed={zeroStockOnly}
          onClick={() => {
            const next = !zeroStockOnly;
            setZeroStockOnly(next);
            void fetchStock({
              nextWarehouseCode: warehouseCode,
              nextSearch: search,
              nextLowOnly: lowStockOnly,
              nextZeroOnly: next,
              nextOffset: 0,
            });
          }}
        >
          Zero stock only
        </button>

        <button
          type="button"
          className="btn btn-primary"
          disabled={isLoading || superseded}
          onClick={() =>
            void fetchStock({
              nextWarehouseCode: warehouseCode,
              nextSearch: search,
              nextLowOnly: lowStockOnly,
              nextZeroOnly: zeroStockOnly,
              nextOffset: 0,
            })
          }
        >
          {isLoading ? "Refreshing…" : "Apply filters"}
        </button>
      </div>

      {isLoading && <div role="status">Updating stock…</div>}
      {isWaitingForInitial && (
        <div className="empty-state" role="status" aria-live="polite">
          Loading warehouse stock from Stockroom Inventory…
        </div>
      )}

      {activeData && activeData.scopeStatus === "no_assigned_warehouses" && (
        <div className="banner banner-warning" role="status">
          No warehouses are assigned to your membership yet, or a temporary grant has
          expired. Ask a company manager for warehouse access.
        </div>
      )}

      {activeData &&
        activeData.scopeStatus === "ok" &&
        activeData.items.length === 0 && (
          <div className="empty-state" role="status">
            <p>No stock rows matched the active filters.</p>
            {(search || warehouseCode || lowStockOnly || zeroStockOnly) && (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setSearch("");
                  setWarehouseCode("");
                  setLowStockOnly(false);
                  setZeroStockOnly(false);
                  void fetchStock({
                    nextWarehouseCode: "",
                    nextSearch: "",
                    nextLowOnly: false,
                    nextZeroOnly: false,
                    nextOffset: 0,
                  });
                }}
              >
                Reset filters
              </button>
            )}
          </div>
        )}

      {!isLoading && !actionError && activeData?.scopeStatus === "ok" && activeData.items.length > 0 && (
        <>
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Product</th>
                  <th className="num">Available</th>
                  <th className="num">Minimum</th>
                  <th className="num">In transit</th>
                  <th>Status</th>
                  {showPrices && <th className="num">Unit price</th>}
                </tr>
              </thead>
              <tbody>
                {activeData.items.map((item) => {
                  const status = statusMeta(item);
                  return (
                    <tr key={`${item.warehouseId}:${item.sku}`}>
                      <td data-label="Product">
                        <div className="product"><Product name={item.productName}/><strong>{item.productName}</strong></div>
                        <div className="muted">{item.sku} · {item.categoryCode}</div>
                        <div className="muted">{item.warehouseName} · {item.warehouseCode}</div>
                      </td>
                      <td data-label="Available" className="num">
                        {item.qtyOnHand} {item.unitCode}
                      </td>
                      <td data-label="Minimum" className="num">
                        {item.minQty} {item.unitCode}
                      </td>
                      <td data-label="In transit" className="num">
                        {item.qtyInTransitIn} {item.unitCode}
                      </td>
                      <td data-label="Status">
                        <span className={status.pillClass}>{status.label}</span>
                      </td>
                      {showPrices && (
                        <td data-label="Unit price" className="num">
                          {formatPkr(item.agreedUnitPricePkr, "Unpriced")}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {(activeData.offset > 0 || activeData.hasMore) && (
            <div className="toolbar" aria-label="Pagination">
              <button
                type="button"
                className="btn"
                disabled={isLoading || activeData.offset === 0}
                onClick={() =>
                  void fetchStock({
                    nextWarehouseCode: warehouseCode,
                    nextSearch: search,
                    nextLowOnly: lowStockOnly,
                    nextZeroOnly: zeroStockOnly,
                    nextOffset: Math.max(
                      0,
                      activeData.offset - activeData.limit,
                    ),
                  })
                }
              >
                Previous
              </button>
              <span className="widget-subtitle">
                Page {Math.floor(activeData.offset / activeData.limit) + 1} · Items{" "}
                {activeData.offset + 1}–
                {activeData.offset + activeData.returnedCount} of{" "}
                {activeData.totalCount}
              </span>
              <button
                type="button"
                className="btn"
                disabled={isLoading || !activeData.hasMore || activeData.nextOffset === null}
                onClick={() => {
                  if (activeData.nextOffset === null) return;
                  void fetchStock({
                    nextWarehouseCode: warehouseCode,
                    nextSearch: search,
                    nextLowOnly: lowStockOnly,
                    nextZeroOnly: zeroStockOnly,
                    nextOffset: activeData.nextOffset,
                  });
                }}
              >
                Next page
              </button>
            </div>
          )}
        </>
      )}
    </main>
  );
}
