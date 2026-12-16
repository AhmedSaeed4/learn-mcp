import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
} from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import {
  INVENTORY_DASHBOARD_WIDGET_HTML,
  PO_CARD_WIDGET_HTML,
  REORDER_FORM_WIDGET_HTML,
  STOCK_TABLE_WIDGET_HTML,
} from "./generated/bundles";
import { WIDGET_URIS } from "./uris";

export { WIDGET_URIS };

export interface WidgetResourceDef {
  name: string;
  title: string;
  description: string;
  uri: string;
  html: string;
}

const WIDGET_RESOURCES: readonly WidgetResourceDef[] = [
  {
    name: "stockroom-stock-table-widget",
    title: "Stockroom Warehouse Stock Table",
    description:
      "Interactive warehouse stock table showing SKU, unit, available stock, minimum thresholds, in-transit quantities, zero-stock and at-minimum highlights, warehouse/search filters, pagination, and role-scoped PKR unit prices.",
    uri: WIDGET_URIS.stockTable,
    html: STOCK_TABLE_WIDGET_HTML,
  },
  {
    name: "stockroom-reorder-form-widget",
    title: "Stockroom Reorder & Transfer Plan Form",
    description:
      "Interactive reorder planning and PO preparation form with destination warehouse, permitted transfer-before-buy suggestions, supplier and line-item selection, role-scoped server pricing and PKR 50,000 manager-approval notice, and explicit confirmation handoff to create_purchase_order.",
    uri: WIDGET_URIS.reorderForm,
    html: REORDER_FORM_WIDGET_HTML,
  },
  {
    name: "stockroom-po-card-widget",
    title: "Stockroom Purchase Order Card",
    description:
      "Read-only purchase order detail card showing supplier, destination warehouse, due date, overdue status, ordered/usable/damaged/short/outstanding line counts, and role-scoped PKR totals.",
    uri: WIDGET_URIS.poCard,
    html: PO_CARD_WIDGET_HTML,
  },
  {
    name: "stockroom-inventory-dashboard-widget",
    title: "Stockroom Inventory Attention Dashboard",
    description:
      "Summary KPI dashboard surfacing zero and low stock, late and outstanding deliveries, in-transit and overdue transfers, receiving discrepancies, recent corrections, and completeness-flagged stock valuation within authorized warehouses.",
    uri: WIDGET_URIS.inventoryDashboard,
    html: INVENTORY_DASHBOARD_WIDGET_HTML,
  },
];

/** Registers all self-contained `ui://` MCP App bundles with strict empty CSP allowlists. */
export function registerWidgetResources(server: McpServer): void {
  // Existing conversations can still read v1 addresses. Only v2 is linked from tools.
  for (const widget of WIDGET_RESOURCES.flatMap(w=>[w,{
    ...w, name:w.name+"-legacy", uri:w.uri.replace("/v2/","/"),
  }])) {
    registerAppResource(
      server,
      widget.name,
      widget.uri,
      {
        title: widget.title,
        description: widget.description,
        _meta: {
          ui: {
            csp: {},
          },
        },
      },
      async () => ({
        contents: [
          {
            uri: widget.uri,
            mimeType: RESOURCE_MIME_TYPE,
            text: widget.html,
            _meta: {
              ui: {
                csp: {},
              },
            },
          },
        ],
      }),
    );
  }
}
