import type { StockroomToolName } from "../security/tool-catalogue";

export const plans = {
  Free: {
    credits: 100,
    cents: 0,
    product: "prod_VnVHGXYWXXCAhA",
    price: "price_1UluGgGRdVxIxW2cktCfxtlr",
  },
  Pro: {
    credits: 2000,
    cents: 1900,
    product: "prod_VnVH0b0wBJUd7A",
    price: "price_1UluGmGRdVxIxW2cUprwbOID",
  },
  Team: {
    credits: 10000,
    cents: 4900,
    product: "prod_VnVH9MiVvlzpgR",
    price: "price_1UluGqGRdVxIxW2cLqCw28cu",
  },
} as const;
export type Plan = keyof typeof plans;
export const costs = {
  who_am_i: 0,
  list_my_companies: 0,
  get_company_settings: 0,
  update_company_settings: 0,
  update_company_playbook: 0,
  list_company_members: 0,
  invite_member: 0,
  remove_member: 0,
  list_orders: 1,
  open_sales_dashboard: 3,
  list_my_imports: 0,
  get_sales_summary: 2,
  list_recent_events: 0,
  open_order_form: 0,
  add_to_draft: 0,
  view_draft: 0,
  clear_draft: 0,
  submit_draft: 2,
  create_order: 2,
  bulk_import_orders: "csv",
  get_import_status: 0,
  generate_sales_report: "annual",
  start_sales_report: "annual",
  get_report_status: 0,
  approve_report: 0,
  search_sales_policy: 1,
  find_products: 1,
  add_policy_document: 2,
  get_my_plan: 0,
  manage_subscription: 0,
} as const satisfies Record<StockroomToolName, number | "csv" | "annual">;
export const MAX_REPORT_YEARS = 20;
export const importCost = (rows: number) => 5 * Math.ceil(rows / 100);
export const nextMonth = (now: number) => {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
};
export const grace = 3 * 86400000;
export interface Grant {
  plan: Plan;
  revision: number;
  start: number;
  end: number;
  cancel: boolean;
  failed: boolean;
  generation: number;
  renewal: number;
  firstPaidInvoice?: string;
  scheduled?: Plan;
}
export function freeGrant(): Grant {
  return {
    plan: "Free",
    revision: 0,
    start: 0,
    end: 0,
    cancel: false,
    failed: false,
    generation: 0,
    renewal: 0,
  };
}
export function paidUntil(g: Grant) {
  return g.end + (g.failed && !g.cancel ? grace : 0);
}
export function phase(g: Grant, now: number) {
  if (g.plan === "Free") return "free";
  if (now < g.end) return g.cancel ? "ending" : "active";
  if (g.cancel) return "cancelled";
  if (!g.failed) return "pending";
  return now < paidUntil(g) ? "grace" : "revoked";
}
export function effective(g: Grant, now: number) {
  const expires = paidUntil(g); // Do not refill before the renewal invoice is verified.
  if (g.plan === "Free" || now >= expires)
    return {
      plan: "Free" as const,
      reset: nextMonth(now),
      period: String(nextMonth(now)),
      epoch: g.generation,
    };
  return {
    plan: g.plan,
    reset: now >= g.end ? expires : g.end,
    period: String(g.renewal),
    epoch: g.generation,
  };
}
export const listed = (env: Env) => env.DISTRIBUTION !== "private";
