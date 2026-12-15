export const SCOPE_READ = "stockroom:read";
export const SCOPE_WRITE = "stockroom:write";
export const SCOPE_ADMIN = "stockroom:admin";

export type StockroomScope =
  | typeof SCOPE_READ
  | typeof SCOPE_WRITE
  | typeof SCOPE_ADMIN;

/** Every scope this server can grant, in consent order. */
export const STOCKROOM_SCOPES: readonly StockroomScope[] = [
  SCOPE_READ,
  SCOPE_WRITE,
  SCOPE_ADMIN,
];

/**
 * Tool name → scope it requires. Tools register their challenge with
 * `requireToolScope` from this module; keep this map exhaustive (the
 * tool-list test asserts every registered tool appears here).
 */
export const TOOL_SCOPES = {
  // Prompt 3 access & company foundation (12)
  who_am_i: SCOPE_READ,
  list_my_companies: SCOPE_READ,
  get_company_settings: SCOPE_READ,
  list_my_warehouses: SCOPE_READ,
  update_company_settings: SCOPE_ADMIN,
  invite_member: SCOPE_ADMIN,
  remove_member: SCOPE_ADMIN,
  list_company_members: SCOPE_ADMIN,
  create_warehouse: SCOPE_ADMIN,
  set_member_inventory_role: SCOPE_ADMIN,
  grant_warehouse_access: SCOPE_ADMIN,
  revoke_warehouse_access: SCOPE_ADMIN,
  // Prompt 4 core inventory, transfers, corrections & purchasing (17)
  list_products: SCOPE_READ,
  upsert_product: SCOPE_ADMIN,
  list_suppliers: SCOPE_READ,
  upsert_supplier: SCOPE_ADMIN,
  list_warehouse_stock: SCOPE_READ,
  update_warehouse_minimums: SCOPE_WRITE,
  record_stock_movement: SCOPE_WRITE,
  request_stock_correction: SCOPE_WRITE,
  approve_stock_correction: SCOPE_WRITE,
  open_reorder_form: SCOPE_READ,
  create_warehouse_transfer: SCOPE_WRITE,
  confirm_receipt: SCOPE_WRITE,
  create_purchase_order: SCOPE_WRITE,
  approve_purchase_order: SCOPE_WRITE,
  get_purchase_order: SCOPE_READ,
  open_inventory_dashboard: SCOPE_READ,
  export_inventory_snapshot: SCOPE_ADMIN,
  // Prompt 6 Queues (CSV imports) & Workflows (durable lifecycle/reminders) (4)
  preview_inventory_csv: SCOPE_WRITE,
  start_inventory_csv_import: SCOPE_WRITE,
  get_import_status: SCOPE_READ,
  get_workflow_status: SCOPE_READ,
} as const satisfies Record<string, StockroomScope>;

export type StockroomToolName = keyof typeof TOOL_SCOPES;
