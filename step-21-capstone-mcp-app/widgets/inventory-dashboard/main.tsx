import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import type { InventoryDashboardPayload } from "../shared/types";
import { useMcpWidget } from "../shared/useMcpWidget";
import { InventoryDashboardView } from "./view";

export function InventoryDashboardApp() {
  const widget = useMcpWidget<InventoryDashboardPayload>({
    widgetId: "inventory-dashboard",
    appName: "StockroomInventoryDashboard",
  });
  return <InventoryDashboardView widget={widget} />;
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <InventoryDashboardApp />
    </StrictMode>,
  );
}
