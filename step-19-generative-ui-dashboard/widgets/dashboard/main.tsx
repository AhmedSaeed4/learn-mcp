import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { parseToolResultPayload, useMcpWidget } from "../shared/useMcpWidget";
import { DashboardView } from "./dashboard";
import type { Dashboard } from "./types";
import { validateDashboard } from "./validation.js";

function DashboardApp() {
  const widget = useMcpWidget<Dashboard>({
    widgetId: "sales-dashboard",
    appName: "StockroomSalesDashboard",
    parseResult(result) {
      const parsed = parseToolResultPayload<Dashboard>(result);
      if (!parsed.ok) return parsed;
      return validateDashboard(parsed.data) ? parsed : {
        ok: false, error: "This dashboard layout is unsupported. Use the tool's text result in chat.",
      };
    },
  });
  return <DashboardView widget={widget} />;
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<StrictMode><DashboardApp /></StrictMode>);
