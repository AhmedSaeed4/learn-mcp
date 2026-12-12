import {listed} from "../billing/pricing";
import {getRuntimeEnvFromMcpContext} from "../tenant/context";
import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
} from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import {
  ORDERS_TABLE_WIDGET_HTML,
  ORDER_FORM_WIDGET_HTML,
  SALES_CHART_WIDGET_HTML,
  PLAN_WIDGET_HTML,
  TASK_STATUS_WIDGET_HTML,
  SALES_DASHBOARD_WIDGET_HTML,
} from "./generated/bundles";

export const WIDGET_URIS = {
  plan:"ui://stockroom/plan.html",
  dashboard: "ui://stockroom/sales-dashboard.html",
  ordersTable: "ui://stockroom/orders-table.html",
  salesChart: "ui://stockroom/sales-chart.html",
  orderForm: "ui://stockroom/order-form.html",
  taskStatus: "ui://stockroom/task-status-v2.html",
} as const;

interface WidgetResourceDef {
  name: string;
  title: string;
  description: string;
  uri: string;
  html: string;
}

const WIDGET_RESOURCES: WidgetResourceDef[] = [
  {
    name: "sales-dashboard-widget",
    title: "Stockroom Sales Dashboard",
    description: "A dashboard composed from approved sales KPIs, orders, charts, order forms, and job statuses.",
    uri: WIDGET_URIS.dashboard,
    html: SALES_DASHBOARD_WIDGET_HTML,
  },
  {
    name: "orders-table-widget",
    title: "Stockroom Orders Table",
    description:
      "Interactive React table of company orders with search, status filters, sorting, expandable line items, and pagination.",
    uri: WIDGET_URIS.ordersTable,
    html: ORDERS_TABLE_WIDGET_HTML,
  },
  {
    name: "sales-chart-widget",
    title: "Stockroom Sales Chart",
    description:
      "Interactive React sales summary chart and KPI cards with live month/product/customer switching.",
    uri: WIDGET_URIS.salesChart,
    html: SALES_CHART_WIDGET_HTML,
  },
  {
    name: "order-form-widget",
    title: "Stockroom Order Form",
    description:
      "Interactive React order-entry form populated with the signed-in company's customers and active products.",
    uri: WIDGET_URIS.orderForm,
    html: ORDER_FORM_WIDGET_HTML,
  },
  {
    name: "task-status-widget",
    title: "Stockroom Task Status",
    description:
      "React view of a sales report task: real stage progress, a pending confirmation message, and the finished report summary.",
    uri: WIDGET_URIS.taskStatus,
    html: TASK_STATUS_WIDGET_HTML,
  },
];

/** Registers all self-contained `ui://` MCP App bundles with strict empty CSP allowlists. */
export function registerWidgetResources(server: McpServer): void {
  const WIDGET_RESOURCES_FOR_REQUEST=[...WIDGET_RESOURCES];
  if(!listed(getRuntimeEnvFromMcpContext()))WIDGET_RESOURCES_FOR_REQUEST.push({
    name:"plan-widget",title:"Company usage",description:"View company credit usage and refresh remaining credits.",uri:WIDGET_URIS.plan,html:PLAN_WIDGET_HTML
  });
  for (const widget of WIDGET_RESOURCES_FOR_REQUEST) {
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
