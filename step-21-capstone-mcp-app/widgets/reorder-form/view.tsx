import { Brand, Product } from "../shared/visuals";
import { useEffect, useMemo, useRef, useState } from "react";
import { createLatestRequest } from "../shared/latest-request";
import { useModelContext } from "../shared/model-context";
import {
  computeLineTotalPaisa,
  formatPaisaAsDisplayPkr,
  parsePkrToPaisa,
  parseUnitQuantityMillis,
} from "../shared/money";
import type {
  CreatePurchaseOrderPayload,
  ReorderCandidateItem,
  ReorderFormPayload,
} from "../shared/types";
import { getSafeAreaStyle, type McpWidgetState } from "../shared/useMcpWidget";

interface DraftLine {
  id: string;
  sku: string;
  qtyInput: string;
  automatic?: boolean;
}

interface PendingConfirmation {
  confirmationToken: string;
  expiresAt: string;
  typedValue: string;
  summary: string;
  idempotencyKey: string;
}

type GuidanceStatus = "ready" | "loading" | "error";

interface GuidanceState {
  status: GuidanceStatus;
  error: string | null;
}

interface UncertainOutcome {
  message: string;
  manualVerifyText: string;
}

function makeKey(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isConfirmationRequired(
  value: unknown,
): value is {
  status: "confirmation_required";
  confirmationToken: string;
  expiresAt: string;
  typedValue: string;
  summary: string;
} {
  if (!isObjectRecord(value)) return false;
  return (
    value.status === "confirmation_required" &&
    typeof value.confirmationToken === "string" &&
    value.confirmationToken.trim().length > 0 &&
    typeof value.expiresAt === "string" &&
    value.expiresAt.trim().length > 0 &&
    typeof value.typedValue === "string" &&
    value.typedValue.trim().length > 0 &&
    typeof value.summary === "string"
  );
}

function isCreatePoSuccess(value: unknown): value is CreatePurchaseOrderPayload {
  if (!isObjectRecord(value)) return false;
  if (value.status === "confirmation_required") return false;
  return (
    typeof value.organizationId === "string" &&
    typeof value.poId === "string" &&
    value.poId.trim().length > 0 &&
    typeof value.poNumber === "string" &&
    value.poNumber.trim().length > 0 &&
    typeof value.warehouseCode === "string" &&
    value.warehouseCode.trim().length > 0 &&
    typeof value.supplierCode === "string" &&
    value.supplierCode.trim().length > 0 &&
    typeof value.status === "string" &&
    value.status.trim().length > 0 &&
    typeof value.dueDate === "string" &&
    typeof value.requiresManager === "boolean" &&
    (value.totalPkr === null ||
      (typeof value.totalPkr === "number" && Number.isFinite(value.totalPkr))) &&
    typeof value.idempotentReplay === "boolean" &&
    typeof value.summary === "string"
  );
}

function isReorderFormPayload(value: unknown): value is ReorderFormPayload {
  if (!isObjectRecord(value)) return false;
  return (
    typeof value.warehouseCode === "string" &&
    Array.isArray(value.authorizedWarehouses) &&
    Array.isArray(value.products) &&
    Array.isArray(value.suppliers) &&
    Array.isArray(value.items) &&
    isObjectRecord(value.prefill)
  );
}

function isDeclinedOrCancelledError(message: string): boolean {
  return /\b(?:declined|cancelled|canceled)\b/i.test(message);
}

function isUnsupportedClientError(message: string): boolean {
  return /(?:does not support|not connected|unsupported|widget is not connected)/i.test(
    message,
  );
}

function isWrongTypedWordError(message: string): boolean {
  return /Confirmation refused:\s*type .* exactly/i.test(message);
}

function isDefinitePreWriteRefusal(message: string): boolean {
  return /(?:Permission denied|must be configured|Active supplier|Active product|Duplicate SKU|minimum order quantity|cannot approve|only have read access|not found|Invalid unit|Confirmation is not configured|Agreed supplier prices changed|membership, role, or warehouse access changed|Confirmation refused:\s*the confirmation token is invalid|Confirmation refused:\s*the approved .* call does not match|already exists for this supplier|No active agreed purchase price|superseded|Rate limit|allows at most .* decimal|valid decimal|read-only)/i.test(
    message,
  );
}

function parseQtyForUnit(
  raw: string,
  decimalPlaces: number,
): { ok: true; value: number; millis: bigint } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "Quantity is required." };
  }
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    return { ok: false, error: "Enter a positive number without signs or symbols." };
  }
  const decimals = trimmed.includes(".") ? (trimmed.split(".")[1]?.length ?? 0) : 0;
  if (decimals > decimalPlaces) {
    return {
      ok: false,
      error:
        decimalPlaces === 0
          ? "This unit requires whole numbers (0 decimal places)."
          : `Use at most ${decimalPlaces} decimal place(s).`,
    };
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num <= 0) {
    return { ok: false, error: "Quantity must be greater than zero." };
  }
  try {
    const millis = parseUnitQuantityMillis(trimmed, decimalPlaces, "Quantity");
    if (millis <= 0n) {
      return { ok: false, error: "Quantity must be greater than zero." };
    }
    return { ok: true, value: num, millis };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Invalid quantity.",
    };
  }
}

function expiryLabel(value: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "unavailable — request a new review";
  return new Intl.DateTimeFormat(undefined, {
    year:"numeric", month:"short", day:"numeric", hour:"numeric", minute:"2-digit",
    second:"2-digit", timeZoneName:"short",
  }).format(date);
}

function catalogEntry(data: ReorderFormPayload, supplier: string, sku: string) {
  const entry = data.suppliers.find(s => s.code === supplier)?.products.find(p => p.sku === sku);
  // Staff see active catalog links with the server-redacted price.
  return entry && (data.priceVisibility === "redacted_for_staff" || (entry.agreedUnitPricePkr ?? 0) > 0)
    ? entry : undefined;
}

function refreshSuggestions(data: ReorderFormPayload, supplier: string, previous: DraftLine[]) {
  const manual = previous.filter(line => !line.automatic);
  const suggestions = data.items.flatMap(item => {
    const entry = catalogEntry(data,supplier,item.sku);
    if (!entry || !item.suggestedBuyQty || item.suggestedBuyQty < entry.minOrderQty ||
        manual.some(line => line.sku === item.sku)) return [];
    return [{id:"suggested-"+item.sku,sku:item.sku,qtyInput:String(item.suggestedBuyQty),automatic:true}];
  });
  return [...manual,...suggestions.slice(0,5)];
}

export function ReorderFormView({
  widget,
}: {
  widget: Pick<
    McpWidgetState<ReorderFormPayload>,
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

  const [localPayload, setLocalPayload] = useState<ReorderFormPayload | null>(null);
  const activeData = payloadError ? null : localPayload ?? payload;

  const [warehouseCode, setWarehouseCode] = useState("");
  const [supplierCode, setSupplierCode] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [note, setNote] = useState("");
  const [lines, setLines] = useState<DraftLine[]>([]);

  const [guidanceState, setGuidanceState] = useState<GuidanceState>({
    status: "ready",
    error: null,
  });
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [declinedMessage, setDeclinedMessage] = useState<string | null>(null);
  const [showUnsupportedFallback, setShowUnsupportedFallback] = useState(false);
  const [pendingConfirmation, setPendingConfirmation] =
    useState<PendingConfirmation | null>(null);
  const [typedConfirmation, setTypedConfirmation] = useState("");
  const [uncertainOutcome, setUncertainOutcome] =
    useState<UncertainOutcome | null>(null);
  const [createdPo, setCreatedPo] = useState<CreatePurchaseOrderPayload | null>(null);
  const [draftIdempotencyKey, setDraftIdempotencyKey] = useState(() =>
    makeKey("po-widget"),
  );

  const nextGuidanceRequest = useRef(createLatestRequest());
  const draftEdited = useRef(false);
  const syncedHostPayloadRef = useRef<ReorderFormPayload | null>(null);
  const submitInFlightRef = useRef(false);

  useEffect(() => {
    if (!payload) return;
    if (syncedHostPayloadRef.current === payload) return;
    const keepDraft = (draftEdited.current || !!uncertainOutcome) &&
      syncedHostPayloadRef.current?.organizationId === payload.organizationId &&
      warehouseCode === payload.warehouseCode;
    syncedHostPayloadRef.current = payload;

    // Invalidate any in-flight warehouse refresh from an older host payload.
    nextGuidanceRequest.current();
    setLocalPayload(null);
    setGuidanceState({ status: "ready", error: null });
    setFormError(null);
    setDeclinedMessage(null);
    setShowUnsupportedFallback(false);
    setPendingConfirmation(null);
    setTypedConfirmation("");
    // A refresh invalidates confirmation but must not erase edits or reset retry protection.
    if (keepDraft) return;
    draftEdited.current = false;
    setUncertainOutcome(null);
    setCreatedPo(null);
    setDraftIdempotencyKey(makeKey("po-widget"));

    setWarehouseCode(payload.prefill.warehouseCode || payload.warehouseCode);
    setSupplierCode(
      payload.prefill.supplierCode ?? "",
    );
    setDueDate(payload.prefill.dueDate);
    setNote("");

    setLines(payload.prefill.lines.map((line,index) => ({
      id: "line-" + index, sku: line.sku, qtyInput: String(line.qty), automatic: line.automatic,
    })));
  }, [payload]);

  const guidanceMatchesSelection = Boolean(
    activeData &&
      guidanceState.status === "ready" &&
      activeData.warehouseCode === warehouseCode,
  );

  const selectedWarehouse = useMemo(() => {
    if (!activeData) return null;
    return (
      activeData.authorizedWarehouses.find(
        (w) => w.warehouseCode === warehouseCode,
      ) ?? null
    );
  }, [activeData, warehouseCode]);

  const canWriteSelectedWarehouse = guidanceMatchesSelection
    ? selectedWarehouse
      ? selectedWarehouse.canWrite
      : Boolean(activeData?.canWriteToDestination)
    : false;

  const selectedSupplier = useMemo(() => {
    if (!activeData || !supplierCode) return null;
    return activeData.suppliers.find((s) => s.code === supplierCode) ?? null;
  }, [activeData, supplierCode]);

  const productMap = useMemo(() => {
    const map = new Map<string, ReorderFormPayload["products"][number]>();
    for (const p of activeData?.products ?? []) {
      map.set(p.sku, p);
    }
    return map;
  }, [activeData]);

  const showPrices = activeData?.priceVisibility === "visible";

  const lineBreakdown = useMemo(() => {
    return lines.map((line) => {
      const product = productMap.get(line.sku);
      const parsed = parseQtyForUnit(line.qtyInput, product?.decimalPlaces ?? 0);
      const catalogRow = selectedSupplier?.products.find(
        (sp) => sp.sku === line.sku,
      );

      let unitPricePaisa: bigint | null = null;
      if (
        showPrices &&
        catalogRow?.agreedUnitPricePkr !== null &&
        catalogRow?.agreedUnitPricePkr !== undefined
      ) {
        try {
          unitPricePaisa = parsePkrToPaisa(
            catalogRow.agreedUnitPricePkr,
            "Agreed unit price",
          );
        } catch {
          unitPricePaisa = null;
        }
      }

      const lineTotalPaisa =
        parsed.ok && unitPricePaisa !== null
          ? computeLineTotalPaisa(parsed.millis, unitPricePaisa)
          : null;

      const belowMoq =
        parsed.ok && catalogRow && parsed.value < catalogRow.minOrderQty
          ? catalogRow.minOrderQty
          : null;

      return {
        line,
        product,
        parsed,
        catalogRow,
        unitPricePaisa,
        lineTotalPaisa,
        belowMoq,
      };
    });
  }, [lines, productMap, selectedSupplier, showPrices]);

  const estimatedTotalPaisa = useMemo(() => {
    if (!showPrices || lineBreakdown.length === 0) return null;
    let sum = 0n;
    for (const entry of lineBreakdown) {
      if (!entry.parsed.ok || entry.lineTotalPaisa === null) {
        return null;
      }
      sum += entry.lineTotalPaisa;
    }
    return sum;
  }, [showPrices, lineBreakdown]);

  const thresholdPaisa = useMemo(() => {
    try {
      return parsePkrToPaisa(
        activeData?.poManagerThresholdPkr ?? 50000,
        "PO manager threshold",
      );
    } catch {
      return 5_000_000n;
    }
  }, [activeData?.poManagerThresholdPkr]);

  const requiresManagerEstimate =
    showPrices &&
    estimatedTotalPaisa !== null &&
    estimatedTotalPaisa > thresholdPaisa;

  useEffect(() => {
    if (!activeData) return;
    publishContext(
      `Reorder Form open for warehouse ${warehouseCode || activeData.warehouseCode} (role: ${activeData.effectiveRole}, supplier: ${supplierCode || "unselected"}, draft lines: ${lines.length}, guidance matched: ${guidanceMatchesSelection}).`,
    );
  }, [
    activeData,
    warehouseCode,
    supplierCode,
    lines.length,
    guidanceMatchesSelection,
    publishContext,
  ]);

  function markDraftModified() {
    draftEdited.current = true;
    setPendingConfirmation(null);
    setTypedConfirmation("");
    setFormError(null);
    setDeclinedMessage(null);
    setShowUnsupportedFallback(false);
    setUncertainOutcome(null);
    setDraftIdempotencyKey(makeKey("po-widget"));
  }

  function startNewOrder() {
    draftEdited.current = true;
    setLines([]);
    setNote("");
    setCreatedPo(null);
    setPendingConfirmation(null);
    setTypedConfirmation("");
    setFormError(null);
    setDeclinedMessage(null);
    setShowUnsupportedFallback(false);
    setUncertainOutcome(null);
    setDraftIdempotencyKey(makeKey("po-widget"));
  }

  async function loadWarehouseGuidance(nextWarehouse: string, rotateKey: boolean) {
    if (rotateKey) {
      markDraftModified();
    } else {
      setFormError(null);
    }
    setWarehouseCode(nextWarehouse);

    if (!nextWarehouse) return;
    if (!isConnected) {
      setGuidanceState({
        status: "error",
        error: `Cannot load guidance or write access for ${nextWarehouse} while the widget is disconnected.`,
      });
      return;
    }

    const isLatest = nextGuidanceRequest.current();
    setGuidanceState({ status: "loading", error: null });
    const res = await callTool<ReorderFormPayload>("open_reorder_form", {
      warehouseCode: nextWarehouse,
      supplierCode: supplierCode || undefined,
    });
    if (!isLatest()) return;

    if (!res.ok) {
      setGuidanceState({ status: "error", error: res.error });
      return;
    }

    if (!isReorderFormPayload(res.data) || res.data.warehouseCode !== nextWarehouse) {
      setGuidanceState({
        status: "error",
        error: `Received mismatched or incomplete warehouse guidance while switching to ${nextWarehouse}.`,
      });
      return;
    }

    setLines(prev => refreshSuggestions(res.data, supplierCode, prev));
    setLocalPayload(res.data);
    setGuidanceState({ status: "ready", error: null });
  }

  function restorePriorWarehouse() {
    if (!activeData) return;
    nextGuidanceRequest.current();
    setWarehouseCode(activeData.warehouseCode);
    setGuidanceState({ status: "ready", error: null });
    setFormError(null);
  }

  function applySuggestedItem(item: ReorderCandidateItem) {
    if (!guidanceMatchesSelection || createdPo) return;
    markDraftModified();
    if (!activeData || !catalogEntry(activeData,supplierCode,item.sku) ||
        lines.some(line => line.sku === item.sku)) return;
    setLines(prev => [...prev, {id:makeKey("line"),sku:item.sku,
      qtyInput:item.suggestedBuyQty ? String(item.suggestedBuyQty) : ""}]);
  }

  function validateForm(): {
    ok: true;
    validatedLines: Array<{ sku: string; qty: number }>;
  } | { ok: false; error: string } {
    if (!warehouseCode) {
      return { ok: false, error: "Choose an authorized destination warehouse." };
    }
    if (!guidanceMatchesSelection) {
      return {
        ok: false,
        error: `Guidance for ${warehouseCode} has not finished loading cleanly. Retry loading or restore the previous warehouse first.`,
      };
    }
    if (!canWriteSelectedWarehouse) {
      return {
        ok: false,
        error: `You only have read access to ${warehouseCode}. Select a writable warehouse or request temporary edit access.`,
      };
    }
    if (!supplierCode) {
      return { ok: false, error: "Choose an active supplier." };
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate.trim())) {
      return { ok: false, error: "Enter a valid due date in YYYY-MM-DD format." };
    }
    if (lines.length === 0) {
      return { ok: false, error: "Add at least one product line." };
    }

    const seenSkus = new Set<string>();
    const validatedLines: Array<{ sku: string; qty: number }> = [];
    for (const entry of lineBreakdown) {
      if (!entry.line.sku) {
        return { ok: false, error: "Select a product on every order line." };
      }
      if (seenSkus.has(entry.line.sku)) {
        return {
          ok: false,
          error: `Combine duplicate lines for ${entry.line.sku} into a single row.`,
        };
      }
      seenSkus.add(entry.line.sku);
      if (!entry.parsed.ok) {
        return {
          ok: false,
          error: `${entry.line.sku}: ${entry.parsed.error}`,
        };
      }
      if (!activeData || !catalogEntry(activeData,supplierCode,entry.line.sku))
        return {ok:false,error:entry.line.sku + ": No active supplier price. Choose another supplier or edit this line."};
      if (entry.belowMoq !== null)
        return {ok:false,error:entry.line.sku + ": Minimum order quantity is " + entry.belowMoq + "."};
      validatedLines.push({ sku: entry.line.sku, qty: entry.parsed.value });
    }
    return { ok: true, validatedLines };
  }

  function buildManualCreateText(): string {
    const lineSummary = lines
      .filter((l) => l.sku && l.qtyInput.trim())
      .map((l) => `${l.sku} x ${l.qtyInput.trim()}`)
      .join(", ");
    return `Create a purchase order via create_purchase_order for warehouse ${warehouseCode || "<warehouse>"}, supplier ${supplierCode || "<supplier>"}, due date ${dueDate || "<YYYY-MM-DD>"}, lines: ${lineSummary || "<sku x qty>"}${note.trim() ? `, note: "${note.trim()}"` : ""}.`;
  }

  function buildManualVerifyText(): string {
    return `Verify whether a purchase order was already saved via open_inventory_dashboard or get_purchase_order for warehouse ${warehouseCode || "<warehouse>"}, supplier ${supplierCode || "<supplier>"}, due date ${dueDate || "<YYYY-MM-DD>"} before placing another order.`;
  }

  async function requestOrderConfirmation() {
    if (submitInFlightRef.current || createdPo) return;
    const validated = validateForm();
    if (!validated.ok) {
      setFormError(validated.error);
      return;
    }

    const hostCaps =
      app && typeof app.getHostCapabilities === "function"
        ? app.getHostCapabilities()
        : undefined;
    if (!isConnected || (hostCaps && !hostCaps.serverTools)) {
      setFormError("This client cannot execute interactive tool confirmation directly.");
      setShowUnsupportedFallback(true);
      return;
    }

    submitInFlightRef.current = true;
    setIsSubmitting(true);
    setFormError(null);
    setDeclinedMessage(null);
    setShowUnsupportedFallback(false);
    setUncertainOutcome(null);

    const activeKey = draftIdempotencyKey;
    const res = await callTool<unknown>("create_purchase_order", {
      warehouseCode,
      supplierCode,
      dueDate: dueDate.trim(),
      lines: validated.validatedLines,
      note: note.trim() ? note.trim() : undefined,
      idempotencyKey: activeKey,
    });

    submitInFlightRef.current = false;
    setIsSubmitting(false);

    if (res.ok) {
      if (isCreatePoSuccess(res.data)) {
        setPendingConfirmation(null);
        setTypedConfirmation("");
        setUncertainOutcome(null);
        draftEdited.current = false;
        setCreatedPo(res.data);
        return;
      }
      if (isConfirmationRequired(res.data)) {
        setPendingConfirmation({
          confirmationToken: res.data.confirmationToken,
          expiresAt: res.data.expiresAt,
          typedValue: res.data.typedValue,
          summary: res.data.summary,
          idempotencyKey: activeKey,
        });
        setTypedConfirmation("");
        return;
      }
      setUncertainOutcome({
        message:
          "Received an unvalidated or incomplete response after requesting confirmation. Before starting another order, verify whether a purchase order was already saved.",
        manualVerifyText: buildManualVerifyText(),
      });
      return;
    }

    if (isDeclinedOrCancelledError(res.error)) {
      setPendingConfirmation(null);
      setDeclinedMessage(
        "Purchase order confirmation was declined or cancelled — no purchase order was created.",
      );
      return;
    }

    if (isUnsupportedClientError(res.error)) {
      setFormError(res.error);
      setShowUnsupportedFallback(true);
      return;
    }

    if (isDefinitePreWriteRefusal(res.error)) {
      setFormError(res.error);
      return;
    }

    setUncertainOutcome({
      message: `Outcome uncertain (${res.error}). If your client showed a confirmation prompt, check existing purchase orders or safely retry with the same draft key before starting a new order.`,
      manualVerifyText: buildManualVerifyText(),
    });
  }

  async function submitConfirmedOrder() {
    if (submitInFlightRef.current || !pendingConfirmation || createdPo) return;
    const validated = validateForm();
    if (!validated.ok) {
      setFormError(validated.error);
      return;
    }
    if (typedConfirmation.trim() !== pendingConfirmation.typedValue) {
      setFormError(
        `Type ${pendingConfirmation.typedValue} exactly to confirm this purchase order.`,
      );
      return;
    }

    submitInFlightRef.current = true;
    setIsSubmitting(true);
    setFormError(null);
    setDeclinedMessage(null);
    setShowUnsupportedFallback(false);
    setUncertainOutcome(null);

    const tokenToSend = pendingConfirmation.confirmationToken;
    const idempotencyKeyToSend = pendingConfirmation.idempotencyKey;
    const res = await callTool<unknown>("create_purchase_order", {
      warehouseCode,
      supplierCode,
      dueDate: dueDate.trim(),
      lines: validated.validatedLines,
      note: note.trim() ? note.trim() : undefined,
      idempotencyKey: idempotencyKeyToSend,
      confirmationToken: tokenToSend,
      confirmation: typedConfirmation.trim(),
    });

    submitInFlightRef.current = false;
    setIsSubmitting(false);

    if (res.ok) {
      if (isCreatePoSuccess(res.data)) {
        setPendingConfirmation(null);
        setTypedConfirmation("");
        setUncertainOutcome(null);
        draftEdited.current = false;
        setCreatedPo(res.data);
        return;
      }
      setPendingConfirmation(null);
      setTypedConfirmation("");
      setUncertainOutcome({
        message:
          "Confirmation was sent, but the server returned an unvalidated response. Verify Recent Purchase Orders before starting another order.",
        manualVerifyText: buildManualVerifyText(),
      });
      return;
    }

    if (isWrongTypedWordError(res.error)) {
      setFormError(res.error);
      return;
    }

    if (isDeclinedOrCancelledError(res.error)) {
      setPendingConfirmation(null);
      setTypedConfirmation("");
      setDeclinedMessage(
        "Purchase order confirmation was declined or cancelled — no purchase order was created.",
      );
      return;
    }

    if (isDefinitePreWriteRefusal(res.error)) {
      setPendingConfirmation(null);
      setTypedConfirmation("");
      setFormError(res.error);
      return;
    }

    setPendingConfirmation(null);
    setTypedConfirmation("");
    setUncertainOutcome({
      message: `Submission outcome uncertain (${res.error}). The response was lost after confirmation, so the purchase order may already exist. Verify existing orders first instead of submitting a duplicate.`,
      manualVerifyText: buildManualVerifyText(),
    });
  }

  return (
    <div className="widget-shell" style={getSafeAreaStyle(hostContext)}>
      {superseded && (
        <div className="alert alert-warning" role="status">
          A newer Reorder Form appeared below in the conversation. Continue there.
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

      <Brand role={activeData?.effectiveRole}/>
      <div className="widget-header">
        <div>
          <h1 className="widget-title">Draft purchase order</h1>
          <p className="widget-subtitle">
            Review before confirming. A different person must approve.
          </p>
        </div>

      </div>

      {!activeData && !connectionError && !payloadError && (
        <div className="loading-state" role="status">
          Loading reorder form and permitted warehouse suggestions...
        </div>
      )}

      {activeData && activeData.authorizedWarehouses.length === 0 && (
        <div className="empty-state" role="status">
          No active warehouses are assigned to your membership. Ask a manager to assign
          warehouse access before drafting a purchase order.
        </div>
      )}

      {activeData && activeData.authorizedWarehouses.length > 0 && (
        <>
          <section className="section-card" aria-label="Order details">

            <div className="form-grid">
              <label className="field-label">
                <span>Destination warehouse</span>
                <select
                  className="select"
                  value={warehouseCode}
                  disabled={
                    isSubmitting || !!uncertainOutcome ||
                    guidanceState.status === "loading" ||
                    createdPo !== null
                  }
                  onChange={(e) => {
                    void loadWarehouseGuidance(e.target.value, true);
                  }}
                >
                  {activeData.authorizedWarehouses.map((wh) => (
                    <option key={wh.warehouseCode} value={wh.warehouseCode}>
                      {wh.warehouseCode} — {wh.warehouseName}
                      {wh.canWrite ? "" : " (read-only)"}
                    </option>
                  ))}
                </select>
              </label>

              <label className="field-label">
                <span>Supplier</span>
                <select
                  className="select"
                  value={supplierCode}
                  disabled={isSubmitting || !!uncertainOutcome || createdPo !== null || !guidanceMatchesSelection}
                  onChange={(e) => {
                    markDraftModified();
                    const next = e.target.value;
                    setSupplierCode(next);
                    setLines(prev => refreshSuggestions(activeData,next,prev));
                  }}
                >
                  <option value="">Select active supplier...</option>
                  {activeData.suppliers.map((sup) => (
                    <option key={sup.code} value={sup.code}>
                      {sup.code} — {sup.name} ({sup.leadTimeDays}d lead)
                    </option>
                  ))}
                </select>
              </label>

              {!selectedSupplier && (
                <p role="status">
                  {activeData.suppliers.length
                    ? "Select a supplier to check product availability and minimum quantities."
                    : "No active suppliers are available for this order."}
                </p>
              )}
              {activeData.companyToday && dueDate && dueDate < activeData.companyToday &&
                <p role="alert">Past due in the company calendar. Check the date before confirming.</p>}
              {selectedSupplier && selectedSupplier.name.length > 22 && (
                <div className="muted">{selectedSupplier.name} · {selectedSupplier.leadTimeDays} days lead time</div>
              )}
              <label className="field-label">
                <span>Delivery due</span>
                <input
                  type="date"
                  className="input"
                  value={dueDate}
                  disabled={isSubmitting || !!uncertainOutcome || createdPo !== null}
                  onChange={(e) => {
                    markDraftModified();
                    setDueDate(e.target.value);
                  }}
                />
              </label>

              <label className="field-label">
                <span>Internal note (optional)</span>
                <input
                  type="text"
                  className="input"
                  placeholder="Delivery instructions or urgency reason"
                  maxLength={240}
                  value={note}
                  disabled={isSubmitting || !!uncertainOutcome || createdPo !== null}
                  onChange={(e) => {
                    markDraftModified();
                    setNote(e.target.value);
                  }}
                />
              </label>
            </div>

            {guidanceState.status === "loading" && (
              <div className="alert alert-info" role="status">
                Loading warehouse guidance and permissions for {warehouseCode}...
              </div>
            )}

            {guidanceState.status === "error" && (
              <div className="alert alert-error" role="alert">
                <div>
                  Guidance unavailable for {warehouseCode}: {guidanceState.error}
                </div>
                <div className="toolbar">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      void loadWarehouseGuidance(warehouseCode, false);
                    }}
                  >
                    Retry {warehouseCode}
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={restorePriorWarehouse}
                  >
                    Restore {activeData.warehouseCode}
                  </button>
                </div>
              </div>
            )}

            {guidanceMatchesSelection && !canWriteSelectedWarehouse && (
              <div className="alert alert-warning" role="status">
                Your access to {warehouseCode} is read-only. You can inspect reorder needs
                here, or switch to a writable warehouse to draft a purchase order.
              </div>
            )}
          </section>

          {guidanceMatchesSelection && activeData.items.length > 0 && (
            <section className="section-card" aria-label="Transfer and reorder guidance">
              <div className="widget-header">
                <h2 className="section-title">
                  Check transfers first ({warehouseCode})
                </h2>
              </div>
              <p className="muted">Only on-time transfers and approved deliveries reduce the projected shortage. Confirm supplier dispatch. Pending approvals are excluded.</p>
              <div className="item-list">
                {activeData.items.map((item) => {
                  const link = catalogEntry(activeData,supplierCode,item.sku);
                  const included = lines.some(line => line.sku === item.sku);
                  return (
                  <div key={item.sku} className="item-row">
                    <div>
                      <div>
                        <strong>{item.sku}</strong> — {item.productName}
                      </div>
                      <div className="muted">
                        Available: {item.qtyOnHand} {item.unitCode} · Minimum:{" "}
                        {item.minQty} {item.unitCode} · In-transit:{" "}
                        {item.qtyInTransitIn} {item.unitCode} · Physical shortage:{" "}
                        {item.shortfallQty} {item.unitCode}
                      </div>
                      <div className="muted">
                        {item.internalTransferRecommended ? (
                          <span className="pill pill-info" style={{ marginRight: "6px" }}>
                            Transfer first
                          </span>
                        ) : null}
                        {item.guidance}
                      </div>
                      {selectedSupplier && !link && <div className="muted">No active agreement with the selected supplier.</div>}
                      {link && !!item.suggestedBuyQty && item.suggestedBuyQty < link.minOrderQty &&
                        <div className="muted">Below supplier minimum ({link.minOrderQty} {item.unitCode}). Review manually.</div>}
                    </div>
                    <div>
                      <button
                        type="button"
                        className="btn"
                        disabled={
                          !link || included || !canWriteSelectedWarehouse ||
                          isSubmitting || !!uncertainOutcome ||
                          createdPo !== null
                        }
                        onClick={() => applySuggestedItem(item)}
                      >
                        {included ? "In draft" : item.suggestedBuyQty ? "Use for PO" : "Add manually"}
                      </button>
                    </div>
                  </div>
                  );
                })}
              </div>
            </section>
          )}

          {activeData.products.length === 0 && <div className="empty-state" role="status">Ask a manager to add products before ordering.</div>}
          {activeData.suppliers.length === 0 && <div className="empty-state" role="status">Ask a manager to add a supplier before ordering.</div>}
          <section className="section-card" aria-label="Purchase order lines">
            <div className="widget-header">
              <h2 className="section-title">
                Order lines
              </h2>
              <button
                type="button"
                className="btn"
                disabled={
                  isSubmitting || !!uncertainOutcome ||
                  createdPo !== null ||
                  activeData.products.length === 0
                }
                onClick={() => {
                  markDraftModified();
                  setLines((prev) => [
                    ...prev,
                    {
                      id: makeKey("line"),
                      sku: "",
                      qtyInput: "",
                    },
                  ]);
                }}
              >
                + Add line
              </button>
            </div>

            {showPrices ? (
              <p className="muted" style={{ marginTop: 0, marginBottom: "10px" }}>
                Prices follow the selected supplier’s catalog.
              </p>
            ) : (
              <p className="muted" style={{ marginTop: 0, marginBottom: "10px" }}>
                Purchase prices and PKR approval totals are hidden for staff. You can still
                prepare this purchase order request for supervisor or manager approval.
              </p>
            )}

            {lines.length === 0 && <p role="status">No draft lines. Add a line to enter your own quantity.</p>}
            <div className="table-wrap">
              <table className="table draft">
                <thead>
                  <tr>
                    <th scope="col">Product</th>
                    <th scope="col" className="num">
                      Quantity
                    </th>
                    <th scope="col">Unit</th>
                    {showPrices && (
                      <>
                        <th scope="col" className="num">
                          Agreed price
                        </th>
                        <th scope="col" className="num">
                          Line total
                        </th>
                      </>
                    )}
                    <th scope="col">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {lineBreakdown.map((entry, idx) => (
                    <tr key={entry.line.id}>
                      <td data-label="Product">
                        <select
                          aria-label={`Product line ${idx + 1}`}
                          className="select"
                          value={entry.line.sku}
                          disabled={isSubmitting || !!uncertainOutcome || createdPo !== null}
                          onChange={(e) => {
                            markDraftModified();
                            const nextSku = e.target.value;
                            setLines((prev) =>
                              prev.map((row) =>
                                row.id === entry.line.id ? { ...row, sku: nextSku, automatic:false } : row,
                              ),
                            );
                          }}
                        >
                          <option value="">Choose product...</option>
                          {activeData.products.map((prod) => (
                            <option key={prod.sku} value={prod.sku}>
                              {prod.sku} — {prod.productName}
                            </option>
                          ))}
                        </select>
                        {entry.product && <div className="draft-product product"><Product name={entry.product.productName}/><strong>{entry.product.productName}</strong> · {entry.product.sku}</div>}
                        {selectedSupplier && entry.line.sku && !catalogEntry(activeData,supplierCode,entry.line.sku) &&
                          <div role="status">No active agreement. Edit or remove this line before review.</div>}
                        {guidanceMatchesSelection && activeData.items.some(item =>
                          item.sku === entry.line.sku && item.internalTransferRecommended
                        ) && <div className="pill pill-info">Consider a transfer</div>}
                        {entry.belowMoq !== null && (
                          <div className="muted">
                            Minimum order qty: {entry.belowMoq}
                          </div>
                        )}
                      </td>
                      <td data-label="Quantity" className="num">
                        <input
                          aria-label={`Quantity line ${idx + 1}`}
                          type="text"
                          inputMode="decimal"
                          className="input"
                          
                          value={entry.line.qtyInput}
                          placeholder={entry.product?.decimalPlaces === 0 ? "0" : "0.00"}
                          disabled={isSubmitting || !!uncertainOutcome || createdPo !== null}
                          onChange={(e) => {
                            markDraftModified();
                            const nextVal = e.target.value;
                            setLines((prev) =>
                              prev.map((row) =>
                                row.id === entry.line.id
                                  ? { ...row, qtyInput: nextVal, automatic:false }
                                  : row,
                              ),
                            );
                          }}
                        />
                        {entry.line.qtyInput.trim() !== "" && !entry.parsed.ok && (
                          <div className="muted" style={{ color: "var(--danger-ink)" }}>
                            {entry.parsed.error}
                          </div>
                        )}
                      </td>
                      <td data-label="Unit">{entry.product?.unitCode ?? "-"}</td>
                      {showPrices && (
                        <>
                          <td data-label="Agreed price" className="num">
                            {entry.unitPricePaisa !== null
                              ? formatPaisaAsDisplayPkr(entry.unitPricePaisa)
                              : selectedSupplier ? "No active price" : "—"}
                          </td>
                          <td data-label="Line total" className="num">
                            {entry.lineTotalPaisa !== null
                              ? formatPaisaAsDisplayPkr(entry.lineTotalPaisa)
                              : "—"}
                          </td>
                        </>
                      )}
                      <td data-label="Remove">
                        <button
                          type="button"
                          className="btn"
                          aria-label={`Remove line ${idx+1}`}
                          disabled={isSubmitting || !!uncertainOutcome || createdPo !== null}
                          onClick={() => {
                            markDraftModified();
                            setLines((prev) =>
                              prev.filter((row) => row.id !== entry.line.id),
                            );
                          }}
                        >
                          Remove
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {showPrices && (
              <div
                className="total-row"
              >
                <div>
                  <span className="muted">Order total: </span>
                  <strong>
                    {!lines.length ? "No lines yet" : estimatedTotalPaisa !== null
                      ? formatPaisaAsDisplayPkr(estimatedTotalPaisa)
                      : selectedSupplier ? "Pending valid supplier prices" : "Select a supplier"}
                  </strong>
                </div>
                {requiresManagerEstimate && (
                  <div>
                    <span className="pill pill-warning">
                      Manager approval required (above {formatPaisaAsDisplayPkr(thresholdPaisa)})
                    </span>
                  </div>
                )}
              </div>
            )}
          </section>

          {declinedMessage && (
            <div className="alert alert-warning" role="status">
              {declinedMessage}
            </div>
          )}

          {formError && (
            <div className="alert alert-error" role="alert">
              {formError}
            </div>
          )}

          {uncertainOutcome && (
            <section
              className="section-card"
              role="alert"
              aria-label="Verify purchase order status"
            >
              <h2 className="section-title">Verify order status before retrying</h2>
              <p style={{ marginTop: 0 }}>{uncertainOutcome.message}</p>
              <code>
                {uncertainOutcome.manualVerifyText}
              </code>
              <div className="toolbar">
                <button
                  type="button"
                  className="btn"
                  disabled={
                    isSubmitting ||
                    !guidanceMatchesSelection ||
                    !canWriteSelectedWarehouse
                  }
                  onClick={() => {
                    void requestOrderConfirmation();
                  }}
                >
                  Retry safely with same attempt ID
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={isSubmitting}
                  onClick={startNewOrder}
                >
                  Discard & Start Fresh Draft
                </button>
              </div>
            </section>
          )}

          {showUnsupportedFallback && (
            <div className="section-card" role="region" aria-label="Manual chat fallback">
              <h2 className="section-title">Continue manually in chat</h2>
              <p className="muted" style={{ marginTop: 0 }}>
                If your client does not support interactive tool execution, copy or send
                this request in chat:
              </p>
              <code>
                {buildManualCreateText()}
              </code>
            </div>
          )}

          {pendingConfirmation && !createdPo && (
            <section
              className="section-card"
              role="region"
              aria-label="Purchase order confirmation"
            >
              <h2 className="section-title">Confirm purchase order draft</h2>
              <p style={{ marginTop: 0 }}>{pendingConfirmation.summary}</p>
              <p className="muted">
                Creating this PO saves a Stockroom request awaiting internal approval — it
                does not claim the supplier has received an order. Token expires at{" "}
                <time dateTime={pendingConfirmation.expiresAt}>{expiryLabel(pendingConfirmation.expiresAt)}</time>.
              </p>
              <label className="field-label" style={{ maxWidth: "340px" }}>
                <span>
                  Type supplier code ({pendingConfirmation.typedValue}) to confirm
                </span>
                <input
                  type="text"
                  className="input"
                  value={typedConfirmation}
                  disabled={isSubmitting}
                  placeholder={pendingConfirmation.typedValue}
                  onChange={(e) => setTypedConfirmation(e.target.value)}
                />
              </label>
              <div className="toolbar">
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={
                    isSubmitting ||
                    typedConfirmation.trim() !== pendingConfirmation.typedValue
                  }
                  onClick={() => {
                    void submitConfirmedOrder();
                  }}
                >
                  {isSubmitting ? "Creating PO..." : "Confirm & Create PO"}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={isSubmitting}
                  onClick={() => {
                    setPendingConfirmation(null);
                    setTypedConfirmation("");
                  }}
                >
                  Cancel Review
                </button>
              </div>
            </section>
          )}

          {createdPo && (
            <section
              className="alert alert-success"
              role="status"
              aria-label="Purchase order created"
            >
              <div>
                <strong>
                  {createdPo.poNumber} saved ({createdPo.status.replaceAll("_", " ")})
                </strong>
                {createdPo.idempotentReplay && (
                  <span className="pill pill-info" style={{ marginLeft: "8px" }}>
                    Already saved
                  </span>
                )}
              </div>
              <div>
                Destination: {createdPo.warehouseCode} · Supplier: {createdPo.supplierCode}{" "}
                · Due: {createdPo.dueDate}
                {showPrices && createdPo.totalPkr !== null
                  ? ` · Total: ${formatPaisaAsDisplayPkr(parsePkrToPaisa(createdPo.totalPkr, "PO total"))}`
                  : ""}
                {createdPo.requiresManager ? " · Requires Manager approval" : ""}
              </div>
              {createdPo.summary.includes("Reminder launch unconfirmed") && (
                <div role="status">Check reminder status in chat before retrying.</div>
              )}
              <div>
                <button
                  type="button"
                  className="btn"
                  onClick={startNewOrder}
                >
                  Start New Order
                </button>
              </div>
            </section>
          )}

          {!pendingConfirmation && !createdPo && !uncertainOutcome && (
            <div className="toolbar">
              <button
                type="button"
                className="btn btn-primary"
                disabled={
                  isSubmitting ||
                  !guidanceMatchesSelection ||
                  !canWriteSelectedWarehouse
                }
                onClick={() => {
                  void requestOrderConfirmation();
                }}
              >
                {isSubmitting ? "Preparing review..." : "Review Purchase Order"}
              </button>
              {!isConnected && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => setShowUnsupportedFallback(true)}
                >
                  Show manual chat next step
                </button>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
