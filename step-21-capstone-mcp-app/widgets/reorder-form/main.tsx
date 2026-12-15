import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import type { ReorderFormPayload } from "../shared/types";
import { useMcpWidget } from "../shared/useMcpWidget";
import { ReorderFormView } from "./view";

export function ReorderFormApp() {
  const widget = useMcpWidget<ReorderFormPayload>({
    widgetId: "reorder-form",
    appName: "StockroomReorderForm",
  });
  return <ReorderFormView widget={widget} />;
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <ReorderFormApp />
    </StrictMode>,
  );
}
