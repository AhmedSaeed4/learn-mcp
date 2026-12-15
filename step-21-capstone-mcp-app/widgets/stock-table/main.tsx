import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import type { StockListPayload } from "../shared/types";
import { useMcpWidget } from "../shared/useMcpWidget";
import { StockTableView } from "./view";

export function StockTableApp() {
  const widget = useMcpWidget<StockListPayload>({
    widgetId: "stock-table",
    appName: "StockroomStockTable",
  });
  return <StockTableView widget={widget} />;
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <StockTableApp />
    </StrictMode>,
  );
}
