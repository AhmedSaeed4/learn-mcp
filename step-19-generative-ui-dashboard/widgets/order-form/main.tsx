import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import type { OrderFormInitPayload } from "../shared/types";
import { useMcpWidget } from "../shared/useMcpWidget";
import { OrderFormView } from "./view";

export function OrderFormApp() {
  const widget = useMcpWidget<OrderFormInitPayload>({
    widgetId: "order-form",
    appName: "StockroomOrderForm",
  });
  return <OrderFormView widget={widget} />;
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <OrderFormApp />
    </StrictMode>,
  );
}
