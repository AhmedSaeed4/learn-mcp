import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import type { PurchaseOrderDetailPayload } from "../shared/types";
import { useMcpWidget } from "../shared/useMcpWidget";
import { PoCardView } from "./view";

export function PoCardApp() {
  const widget = useMcpWidget<PurchaseOrderDetailPayload>({
    recordScope: po=>JSON.stringify([po.organizationId,po.poId,po.warehouseCode,po.priceVisibility]),
    widgetId: "po-card",
    appName: "StockroomPoCard",
  });
  return <PoCardView widget={widget} />;
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <PoCardApp />
    </StrictMode>,
  );
}
