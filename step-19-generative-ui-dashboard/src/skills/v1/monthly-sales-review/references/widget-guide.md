# Stockroom Widget Selection Guide

Choose panels in the order that answers the manager's question. The dashboard combines one to four views from KPI Card, OrdersTable, SalesChart, OrderForm, and TaskStatus/Report. Every host receives a text summary.

| Request | Tool and panel selection |
| --- | --- |
| Compare the last two fiscal quarters | Get settings. Call `open_sales_dashboard` with `kpi` and monthly `salesChart`, putting the last complete quarter in `period` and the preceding complete quarter in `comparison`. Use booked sales. |
| Get month-to-date sales | Use one `kpi` panel with the first day of the month through today. |
| Show the top ten SKUs | Use `get_sales_summary` for the requested month with `groupBy: "product"`, `basis: "booked"`, and `limit: 10`. For a dashboard `salesChart` panel, use the same grouping, basis, and limit. |
| Follow up on April's pending Northwind orders | Use `list_orders` with the known customer ID, April dates and `status: "pending"`. Ask for a missing customer ID or year. Pass the returned cursor with the same filters for more rows. |
| Compare sales slowdown and pending orders | Combine monthly `salesChart` with equal elapsed periods and an `ordersTable` filtered to this month's pending orders. Explain observed differences and identify follow-up candidates. |
| Review quantities in my draft | Use `orderForm` with `mode: "draft"`; `view_draft` gives the same caller's draft in text. Use `open_order_form` or `mode: "new"` only for new order entry. Use `add_to_draft` for an explicitly requested edit and `submit_draft` for confirmed submission. |
| Show my active imports and draft | Compose `taskStatus` with `job: { type: "imports", state: "active" }` and `orderForm` in draft mode. |
| Check an April import and show today's accepted orders | Use `list_my_imports` with `state: "recent"` and April's dates if the import ID is unknown. Ask the manager to pick when several match. Compose `taskStatus` for the exact import ID and an `ordersTable` for today's confirmed orders. Attribute orders to an import only when a verified link is available. |
| Run a year-end report and see its trend | Use `generate_sales_report` if Tasks is supported or `start_sales_report` otherwise. Once you have the returned report UUID, compose `taskStatus` for that report and `salesChart` for its period. Preserve the start result if dashboard refresh fails. |
| Review an existing report with revenue and margin targets | Compose `taskStatus` for the returned report UUID and a booked `kpi` with `showTarget` and `showMarginTargets`. Ask for the report UUID if the conversation only gives a nickname. The server withholds margin fields unless the caller has the current admin role and admin OAuth scope. Request a separate approval confirmation only on explicit instruction. |

## Data and actions

A dashboard read or refresh never starts a new report, order or import. Use `get_report_status` and `get_import_status` for text-only status. `list_my_imports` and import details show the signed-in user's own jobs. Use the active company connection to switch companies through OAuth.

For a quantitative comparison, the private playbook's sales target may be configured as an exact statement such as `Booked revenue target: USD 25000.00 for 2026-04-01 to 2026-04-30`. The dashboard treats other target text as advisory guidance. The currency and inclusive period must match the selected KPI. For forecasts, report unavailability and offer past actuals.

After applying a filter on the dashboard, use the active period, grouping and status reported to the model. The host may require the manager to restate the filter in chat.
