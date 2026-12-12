import { type FormEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createLatestRequest } from "../shared/latest-request";
import { useModelContext } from "../shared/model-context";
import { money } from "../shared/kpi-card";
import type {
  CreateOrderPayload,
  CreateOrderStatus,
  OrderFormInitPayload,
} from "../shared/types";
import { getSafeAreaStyle, type McpWidgetState } from "../shared/useMcpWidget";

interface DraftLine {
  rowKey: string;
  productId: string;
  quantity: number;
}

/**
 * Step 18: `create_order` now asks for confirmation before writing. The first
 * widget submit returns this shape instead of an order; the form then shows
 * the summary and a confirm step (second call with token + typed customer ID).
 */
interface PendingOrderConfirmation {
  confirmationToken: string;
  summary: string;
  typedValue: string;
  expiresAt: string;
}

type CreateOrderResult = CreateOrderPayload & Partial<PendingOrderConfirmation>;

function todayUtcDate(): string {
  return new Date().toISOString().slice(0, 10);
}

function isValidOrderDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const [yStr, mStr, dStr] = value.split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  const parsed = new Date(Date.UTC(y, m - 1, d));
  const isCalendarValid =
    parsed.getUTCFullYear() === y &&
    parsed.getUTCMonth() === m - 1 &&
    parsed.getUTCDate() === d;
  return isCalendarValid && value >= "2000-01-01" && value <= "2099-12-31";
}

function formatLegacyMoney(amount: number): string {
  return `$${amount.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function OrderFormView({
  widget, embedded = false, currency, onOrderSubmitted,
}: {
  widget: Pick<McpWidgetState<OrderFormInitPayload>, "app" | "isConnected" | "connectionError" |
    "hostContext" | "isStreamingInput" | "payload" | "payloadError" | "superseded" | "callTool">;
  embedded?: boolean;
  currency?: string;
  onOrderSubmitted?: (status: CreateOrderStatus) => void;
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
  const publishContext = useModelContext(app, isConnected && !superseded && !embedded);

  const [customerId, setCustomerId] = useState("");
  const [orderDate, setOrderDate] = useState(todayUtcDate());
  const [status, setStatus] = useState<CreateOrderStatus>("pending");
  const [lines, setLines] = useState<DraftLine[]>([]);
  const [formError, setFormError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [createdOrder, setCreatedOrder] = useState<CreateOrderPayload | null>(
    null,
  );
  const displayCurrency = createdOrder?.order.currency ?? currency ?? payload?.currency;
  const formatMoney = (amount: number) => displayCurrency ? money(amount, displayCurrency) : formatLegacyMoney(amount);
  const [pendingConfirmation, setPendingConfirmation] =
    useState<PendingOrderConfirmation | null>(null);
  const [confirmationWord, setConfirmationWord] = useState("");
  const nextRequest = useRef(createLatestRequest());

  useLayoutEffect(() => {
    setIsSubmitting(false);
    return () => { nextRequest.current(); };
  }, [payload, app, isConnected, superseded]);

  useEffect(() => {
    if (!payload) {
      return;
    }
    setCreatedOrder(null);
    setPendingConfirmation(null);
    setConfirmationWord("");
    setFormError(null);
    const defaultCustomer =
      payload.prefill?.customerId &&
      payload.customers.some((c) => c.customerId === payload.prefill?.customerId)
        ? payload.prefill.customerId
        : (payload.customers[0]?.customerId ?? "");
    setCustomerId(defaultCustomer);

    if (payload.prefill?.orderDate) {
      setOrderDate(payload.prefill.orderDate);
    }
    if (payload.prefill?.status) {
      setStatus(payload.prefill.status);
    }

    const firstProduct = payload.products[0];
    setLines(
      firstProduct
        ? [{ rowKey: "line-1", productId: firstProduct.productId, quantity: 1 }]
        : [],
    );
  }, [payload]);

  const productMap = useMemo(() => {
    return new Map((payload?.products ?? []).map((p) => [p.productId, p]));
  }, [payload?.products]);

  const estimatedTotal = useMemo(() => {
    return lines.reduce((sum, line) => {
      const product = productMap.get(line.productId);
      const price = product ? product.catalogPrice : 0;
      const qty = Number.isFinite(line.quantity) && line.quantity > 0 ? line.quantity : 0;
      return sum + price * qty;
    }, 0);
  }, [lines, productMap]);

  function addLine() {
    if (!payload || lines.length >= 50) {
      return;
    }
    const usedIds = new Set(lines.map((l) => l.productId));
    const nextProduct =
      payload.products.find((p) => !usedIds.has(p.productId)) ??
      payload.products[0];
    if (!nextProduct) {
      return;
    }
    setLines((prev) => [
      ...prev,
      {
        rowKey: `line-${Date.now()}-${prev.length + 1}`,
        productId: nextProduct.productId,
        quantity: 1,
      },
    ]);
  }

  function removeLine(rowKey: string) {
    setLines((prev) => (prev.length <= 1 ? prev : prev.filter((l) => l.rowKey !== rowKey)));
  }

  function updateLineProduct(rowKey: string, nextProductId: string) {
    setLines((prev) =>
      prev.map((l) => (l.rowKey === rowKey ? { ...l, productId: nextProductId } : l)),
    );
  }

  function updateLineQty(rowKey: string, rawQty: string) {
    if (rawQty.trim() === "") {
      setLines((prev) =>
        prev.map((l) => (l.rowKey === rowKey ? { ...l, quantity: 0 } : l)),
      );
      return;
    }
    const parsed = Number.parseInt(rawQty, 10);
    setLines((prev) =>
      prev.map((l) =>
        l.rowKey === rowKey
          ? { ...l, quantity: Number.isNaN(parsed) ? 0 : parsed }
          : l,
      ),
    );
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isSubmitting || superseded || !payload) {
      return;
    }
    setFormError(null);

    if (!customerId) {
      setFormError("Please select a customer.");
      return;
    }
    if (!isValidOrderDate(orderDate)) {
      setFormError("Please enter a valid order date between 2000-01-01 and 2099-12-31.");
      return;
    }
    if (lines.length === 0) {
      setFormError("Add at least one line item.");
      return;
    }

    const seen = new Set<string>();
    for (const line of lines) {
      if (!line.productId) {
        setFormError("Every line item must have a product selected.");
        return;
      }
      if (seen.has(line.productId)) {
        setFormError(
          `Duplicate product "${line.productId}". Combine quantities onto a single line.`,
        );
        return;
      }
      seen.add(line.productId);
      if (!Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > 10_000) {
        setFormError("Each line quantity must be a whole number between 1 and 10,000.");
        return;
      }
    }

    const stillCurrent = nextRequest.current();
    setIsSubmitting(true);
    const res = await callTool<CreateOrderResult>("create_order", {
      customerId,
      orderDate,
      status,
      items: lines.map((l) => ({
        productId: l.productId,
        quantity: l.quantity,
      })),
    });
    if (!stillCurrent()) return;
    setIsSubmitting(false);

    if (!res.ok) {
      setFormError(res.error);
      return;
    }

    // Step 18: the server confirms before writing. A confirmation-shaped
    // result carries a sealed token instead of an order — show the summary
    // and let the user confirm in the form (second call below).
    if (res.data.confirmationToken) {
      setPendingConfirmation({
        confirmationToken: res.data.confirmationToken,
        summary: res.data.summary ?? "Review this order before it is created.",
        typedValue: res.data.typedValue ?? customerId,
        expiresAt: res.data.expiresAt ?? "",
      });
      setConfirmationWord("");
      return;
    }

    showOrderSuccess(res.data);
  }

  async function handleConfirmOrder() {
    if (isSubmitting || superseded || !pendingConfirmation) {
      return;
    }
    setFormError(null);
    const stillCurrent = nextRequest.current();
    setIsSubmitting(true);
    const res = await callTool<CreateOrderResult>("create_order", {
      customerId,
      orderDate,
      status,
      items: lines.map((l) => ({
        productId: l.productId,
        quantity: l.quantity,
      })),
      confirmationToken: pendingConfirmation.confirmationToken,
      confirmation: confirmationWord,
    });
    if (!stillCurrent()) return;
    setIsSubmitting(false);

    if (!res.ok) {
      setFormError(res.error);
      return;
    }
    if (res.data.confirmationToken) {
      // Server refused or re-asked (e.g. the form changed): refresh the panel.
      setPendingConfirmation({
        confirmationToken: res.data.confirmationToken,
        summary: res.data.summary ?? pendingConfirmation.summary,
        typedValue: res.data.typedValue ?? pendingConfirmation.typedValue,
        expiresAt: res.data.expiresAt ?? pendingConfirmation.expiresAt,
      });
      setConfirmationWord("");
      return;
    }

    setPendingConfirmation(null);
    setConfirmationWord("");
    showOrderSuccess(res.data);
  }

  function showOrderSuccess(result: CreateOrderPayload) {
    setCreatedOrder(result);
    const { orderId, status } = result.order;
    if (embedded) {
      if (status === "pending" || status === "confirmed") onOrderSubmitted?.(status);
    } else {
      publishContext(`Order submitted: ${orderId}, status ${status}.`);
    }
  }

  function handleResetForNewOrder() {
    setCreatedOrder(null);
    setPendingConfirmation(null);
    setConfirmationWord("");
    setFormError(null);
    if (payload?.products[0]) {
      setLines([
        {
          rowKey: `line-${Date.now()}`,
          productId: payload.products[0].productId,
          quantity: 1,
        },
      ]);
    }
  }

  function handleShareInChat() {
    if (!app || !createdOrder || superseded) {
      return;
    }
    void app.sendMessage({
      role: "user",
      content: [
        {
          type: "text",
          text: `I submitted order ${createdOrder.order.orderId} (${formatMoney(createdOrder.order.orderTotal)}).`,
        },
      ],
    });
  }

  const Container = embedded ? "div" : "main";
  return (
    <Container
      className={`widget-shell${superseded ? " superseded" : ""}`}
      style={getSafeAreaStyle(hostContext)}
    >
      <header className="widget-header">
        <div>
          <h1 className="widget-title">Create Stockroom Order</h1>
          {(!payload || !embedded) && <p className="widget-subtitle">
            {payload
              ? `${payload.organizationName} (${payload.organizationId})`
              : isStreamingInput
                ? "Loading company catalog & customers…"
                : isConnected
                  ? "Waiting for order form options…"
                  : "Connecting to host…"}
          </p>}
        </div>
        {payload && (
          <span className="pill pill-info">
            {payload.products.length} active product(s)
          </span>
        )}
      </header>

      {superseded && (
        <div className="banner banner-warning" role="status">
          A newer order form appeared below in this chat. Submission is paused here.
        </div>
      )}

      {payload?.prefill?.note && (
        <div className="banner" role="note">
          {payload.prefill.note}
        </div>
      )}

      {payload?.prefill?.customerId &&
        !payload.customers.some((c) => c.customerId === payload.prefill?.customerId) && (
          <div className="banner banner-warning" role="status">
            Requested customer "{payload.prefill.customerId}" was not found for your company; please choose a customer below.
          </div>
        )}

      {payload?.truncatedForUi && (
        <div className="banner banner-warning" role="status">
          Customer or product list was truncated; if an item is missing, ask in chat to find it with find_products and submit with create_order.
        </div>
      )}

      {(connectionError || payloadError || formError) && (
        <div className="banner banner-error" role="alert">
          {connectionError ?? payloadError ?? formError}
        </div>
      )}

      {pendingConfirmation && !createdOrder ? (
        <section
          aria-live="polite"
          style={{ display: "flex", flexDirection: "column", gap: "10px" }}
        >
          <div className="banner banner-warning">
            <strong>Confirm this order</strong>
            <div>{pendingConfirmation.summary}</div>
            {pendingConfirmation.expiresAt ? (
              <div className="widget-subtitle">
                Confirmation expires at {pendingConfirmation.expiresAt}.
              </div>
            ) : null}
          </div>
          <label
            htmlFor="order-confirm-word"
            style={{ fontSize: "12px", fontWeight: 600 }}
          >
            Type the customer ID ({pendingConfirmation.typedValue}) to confirm
          </label>
          <input
            id="order-confirm-word"
            className="input"
            value={confirmationWord}
            onChange={(e) => setConfirmationWord(e.target.value)}
            disabled={isSubmitting || superseded}
            autoComplete="off"
          />
          <div className="toolbar" style={{ justifyContent: "space-between" }}>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setPendingConfirmation(null);
                setConfirmationWord("");
                setFormError(null);
              }}
              disabled={isSubmitting || superseded}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void handleConfirmOrder()}
              disabled={isSubmitting || superseded || !confirmationWord.trim()}
            >
              {isSubmitting ? "Creating…" : "Confirm and create order"}
            </button>
          </div>
        </section>
      ) : null}

      {createdOrder ? (
        <section aria-live="polite" style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
          <div className="banner banner-success">
            <strong>Order Created:</strong>{" "}
            <span className="mono">{createdOrder.order.orderId}</span> —{" "}
            {createdOrder.order.customerName} ({createdOrder.order.status}) on{" "}
            {createdOrder.order.orderDate} for{" "}
            <strong>{formatMoney(createdOrder.order.orderTotal)}</strong>.
          </div>

          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Product</th>
                  <th className="num">Qty</th>
                  <th className="num">Unit Price</th>
                  <th className="num">Line Total</th>
                </tr>
              </thead>
              <tbody>
                {createdOrder.order.items.map((item) => (
                  <tr key={`${createdOrder.order.orderId}-${item.lineNo}`}>
                    <td>
                      <div>{item.productName}</div>
                      <div className="widget-subtitle mono">{item.sku}</div>
                    </td>
                    <td className="num">{item.quantity}</td>
                    <td className="num">{formatMoney(item.unitPrice)}</td>
                    <td className="num">{formatMoney(item.lineTotal)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="toolbar" style={{ justifyContent: "space-between" }}>
            <button
              type="button"
              className="btn"
              onClick={handleResetForNewOrder}
              disabled={superseded}
            >
              Create another order
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={handleShareInChat}
              disabled={superseded}
            >
              Send summary to chat
            </button>
          </div>
        </section>
      ) : payload && (payload.customers.length === 0 || payload.products.length === 0) ? (
        <div className="empty-state">
          Your company needs at least one customer and one active catalog product before placing an order.
        </div>
      ) : payload ? (
        <form onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))",
              gap: "10px",
            }}
          >
            <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
              <label htmlFor="order-customer" style={{ fontSize: "12px", fontWeight: 600 }}>
                Customer
              </label>
              <select
                id="order-customer"
                className="select"
                value={customerId}
                onChange={(e) => setCustomerId(e.target.value)}
                disabled={isSubmitting || superseded}
              >
                {payload.customers.map((c) => (
                  <option key={c.customerId} value={c.customerId}>
                    {c.name} ({c.customerId}) — {c.city}
                  </option>
                ))}
              </select>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
              <label htmlFor="order-date" style={{ fontSize: "12px", fontWeight: 600 }}>
                Order Date
              </label>
              <input
                id="order-date"
                type="date"
                required
                className="input"
                value={orderDate}
                min="2000-01-01"
                max="2099-12-31"
                onChange={(e) => setOrderDate(e.target.value)}
                disabled={isSubmitting || superseded}
              />
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
              <label htmlFor="order-status" style={{ fontSize: "12px", fontWeight: 600 }}>
                Initial Status
              </label>
              <select
                id="order-status"
                className="select"
                value={status}
                onChange={(e) => setStatus(e.target.value as CreateOrderStatus)}
                disabled={isSubmitting || superseded}
              >
                <option value="pending">pending</option>
                <option value="confirmed">confirmed</option>
              </select>
            </div>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            <div className="toolbar" style={{ justifyContent: "space-between" }}>
              <span style={{ fontSize: "12px", fontWeight: 600 }}>Line Items</span>
              <button
                type="button"
                className="btn"
                onClick={addLine}
                disabled={
                  isSubmitting ||
                  superseded ||
                  lines.length >= 50 ||
                  lines.length >= payload.products.length
                }
              >
                + Add line
              </button>
            </div>

            {lines.map((line, index) => {
              const selectedProduct = productMap.get(line.productId);
              const lineTotal = selectedProduct
                ? selectedProduct.catalogPrice * Math.max(1, line.quantity)
                : 0;
              return (
                <div
                  key={line.rowKey}
                  className="order-line-row"
                >
                  <div>
                    <label
                      htmlFor={`line-product-${line.rowKey}`}
                      className="sr-only"
                    >
                      Line {index + 1} product
                    </label>
                    <select
                      id={`line-product-${line.rowKey}`}
                      className="select"
                      style={{ width: "100%" }}
                      value={line.productId}
                      onChange={(e) => updateLineProduct(line.rowKey, e.target.value)}
                      disabled={isSubmitting || superseded}
                    >
                      {payload.products.map((p) => (
                        <option key={p.productId} value={p.productId}>
                          {p.name} ({p.sku}) — {formatMoney(p.catalogPrice)}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label htmlFor={`line-qty-${line.rowKey}`} className="sr-only">
                      Line {index + 1} quantity
                    </label>
                    <input
                      id={`line-qty-${line.rowKey}`}
                      type="number"
                      className="input"
                      style={{ width: "100%" }}
                      min={1}
                      max={10000}
                      value={line.quantity === 0 ? "" : line.quantity}
                      onChange={(e) => updateLineQty(line.rowKey, e.target.value)}
                      disabled={isSubmitting || superseded}
                    />
                  </div>

                  <div className="num" style={{ fontWeight: 600 }}>
                    {formatMoney(lineTotal)}
                  </div>

                  <button
                    type="button"
                    className="btn"
                    onClick={() => removeLine(line.rowKey)}
                    disabled={lines.length <= 1 || isSubmitting || superseded}
                    aria-label={`Remove line ${index + 1}`}
                  >
                    Remove
                  </button>
                </div>
              );
            })}
          </div>

          <div
            className="toolbar"
            style={{
              justifyContent: "space-between",
              paddingTop: "8px",
              borderTop: "1px solid var(--line-subtle)",
            }}
          >
            <div>
              <span className="widget-subtitle">Estimated Total: </span>
              <strong>{formatMoney(estimatedTotal)}</strong>
            </div>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={!isConnected || isSubmitting || superseded}
            >
              {isSubmitting ? "Submitting order…" : "Submit Order"}
            </button>
          </div>
        </form>
      ) : null}
    </Container>
  );
}

