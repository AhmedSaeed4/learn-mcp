import type { OrderStatus, SummaryGroupBy } from "../shared/types";

type Period = { dateFrom: string; dateTo: string };
export type Basis = "booked" | "pending" | "non_cancelled" | "all";
type SalesFilters = { period: Period; comparison?: Period; basis: Basis };
type KpiFilters = SalesFilters & { kind: "kpi"; showTarget: boolean; showMarginTargets: boolean };
type ChartFilters = SalesFilters & { kind: "salesChart"; groupBy: SummaryGroupBy; limit?: number };
type OrdersFilters = {
  kind: "ordersTable"; period?: Period; status?: OrderStatus;
  customerId?: string; productId?: string; cursor?: string; limit: number;
};
type FormFilters = { kind: "orderForm"; mode: "draft" | "new" };
type TaskFilters = { kind: "taskStatus"; job:
  | { type: "report"; reportId: string }
  | { type: "import"; importId: string }
  | { type: "imports"; state: "active" | "recent"; period?: Period; limit: number }
};
export type PanelFilters = KpiFilters | ChartFilters | OrdersFilters | FormFilters | TaskFilters;
type Totals = { revenue: number; orderCount: number; unitsSold: number };
type Group = Totals & { key: string; label: string; secondaryLabel: string | null };
type Comparison = { period: Period; totals: Totals };
type Order = {
  orderId: string; orderDate: string; status: OrderStatus; customerName: string;
  orderTotal: number; lineCount: number; totalUnits: number;
};
type Draft = {
  customerId: string | null; orderDate: string | null; status: OrderStatus;
  items: { productId: string; quantity: number }[]; expiresAt: string;
};
export type FormData =
  | { mode: "draft"; draft: Draft | null }
  | { mode: "new"; customers: { customerId: string; name: string; city: string }[];
      products: { productId: string; sku: string; name: string; catalogPrice: number }[]; truncated: boolean };
type ImportStatus = "queued" | "processing" | "completed" | "completed_with_errors" | "refused";
export type ImportRow = {
  importId: string; status: ImportStatus; totalRows: number; rowsDone: number; rowsFailed: number; updatedAt: string;
};
export type JobData =
  | { type: "imports"; imports: ImportRow[] }
  | { type: "import"; detail: ImportRow & {
      stalled: boolean; refusedReason: string | null; failures: { rowNumber: number; reason: string }[];
      failuresTruncated: boolean;
    } }
  | { type: "report"; detail: {
      reportId: string; year: number; endYear: number;
      status: "queued" | "running" | "awaiting_approval" | "published" | "refused" | "expired" | "failed" | "cancelled";
      currentStep: string | null; published: boolean; totals: Totals | null; error: string | null;
      pendingInputMessage: string | null; updatedAt: string;
    } };

export type Panel =
  | { kind: "unavailable"; filters: PanelFilters; message: string }
  | { kind: "orderForm"; filters: FormFilters; data: FormData; currency?: string }
  | ({ currency: string } & (
      | { kind: "kpi"; filters: KpiFilters; totals: Totals; comparison?: Comparison;
          targetGuidance?: string | null; revenueTarget?: number; marginTargets?: { category: string; percent: number }[]; marginNotice?: string }
      | { kind: "salesChart"; filters: ChartFilters; totals: Totals; groups: Group[];
          comparison?: Comparison & { groups: Group[] }; truncated: boolean }
      | { kind: "ordersTable"; filters: OrdersFilters; orders: Order[]; nextCursor: string | null }
      | { kind: "taskStatus"; filters: TaskFilters; data: JobData }
    ));
export type Dashboard = { version: 1; asOf: string; panels: Panel[] };
