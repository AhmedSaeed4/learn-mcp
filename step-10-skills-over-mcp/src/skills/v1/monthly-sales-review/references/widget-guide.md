# Stockroom Widget Selection Guide

Choose MCP App widgets to match the user's intent without cluttering the chat:

- **Sales trends, comparisons, and leaderboards -> `get_sales_summary` (`SalesChart`):**
  - Use `groupBy: "month"` for revenue trajectory and MoM changes.
  - Use `groupBy: "product"` to spot leading/lagging SKUs.
  - Use `groupBy: "customer"` to check customer concentration.
- **Order inspection, status checks, and pagination -> `list_orders` (`OrdersTable`):**
  - Default `limit` is `10` (max `50`); pass `status`, `dateFrom`, `dateTo`, `customerId`, or `productId` to keep the table focused.
- **Interactive order entry -> `open_order_form` (`OrderForm`):**
  - Use only when the user asks to place or draft a new order without supplying exact `customerId` and `items`.
  - If the user already supplied `customerId` and all `productId`/`quantity` pairs and confirmed creation, call `create_order` directly.
