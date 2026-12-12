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
  get_my_plan: SCOPE_READ,
  manage_subscription: SCOPE_ADMIN,
  who_am_i: SCOPE_READ,
  list_my_companies: SCOPE_READ,
  get_company_settings: SCOPE_READ,
  list_orders: SCOPE_READ,
  open_sales_dashboard: SCOPE_READ,
  list_my_imports: SCOPE_READ,
  get_sales_summary: SCOPE_READ,
  list_recent_events: SCOPE_READ,
  open_order_form: SCOPE_READ,
  view_draft: SCOPE_READ,
  find_products: SCOPE_READ,
  search_sales_policy: SCOPE_READ,
  get_import_status: SCOPE_READ,
  get_report_status: SCOPE_READ,
  add_to_draft: SCOPE_WRITE,
  clear_draft: SCOPE_WRITE,
  submit_draft: SCOPE_WRITE,
  create_order: SCOPE_WRITE,
  start_sales_report: SCOPE_WRITE,
  generate_sales_report: SCOPE_WRITE,
  update_company_settings: SCOPE_ADMIN,
  update_company_playbook: SCOPE_ADMIN,
  add_policy_document: SCOPE_ADMIN,
  invite_member: SCOPE_ADMIN,
  remove_member: SCOPE_ADMIN,
  list_company_members: SCOPE_ADMIN,
  bulk_import_orders: SCOPE_ADMIN,
  approve_report: SCOPE_ADMIN,
} as const satisfies Record<string, StockroomScope>;

export type StockroomToolName = keyof typeof TOOL_SCOPES;
