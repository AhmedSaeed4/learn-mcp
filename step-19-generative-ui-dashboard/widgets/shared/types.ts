export type OrderStatus =
  | "pending"
  | "confirmed"
  | "shipped"
  | "delivered"
  | "cancelled";

export type CreateOrderStatus = "pending" | "confirmed";
export type SummaryGroupBy = "month" | "product" | "customer";

export interface OrderLineItem {
  lineNo: number;
  productId: string;
  sku: string;
  productName: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

export interface OrderSummaryItem {
  currency?: string;
  orderId: string;
  orderDate: string;
  status: OrderStatus;
  customerId: string;
  customerName: string;
  customerCity: string;
  lineCount: number;
  totalUnits: number;
  orderTotal: number;
  items: OrderLineItem[];
}

export interface OrdersListPayload {
  currency?: string;
  organizationId: string;
  orders: OrderSummaryItem[];
  returned: number;
  hasMore: boolean;
  nextCursor: string | null;
  summary: string;
  truncatedForUi?: boolean;
}

export interface SalesSummaryGroup {
  key: string;
  label: string;
  secondaryLabel: string | null;
  orderCount: number;
  unitsSold: number;
  revenue: number;
}

export interface SalesSummaryPayload {
  currency?: string;
  basis?: "booked" | "pending" | "non_cancelled" | "all";
  organizationId: string;
  groupBy: SummaryGroupBy;
  includeCancelled: boolean;
  totals: {
    orderCount: number;
    unitsSold: number;
    revenue: number;
  };
  groups: SalesSummaryGroup[];
  totalAvailableGroups: number;
  truncated: boolean;
  summary: string;
}

export interface CustomerOption {
  customerId: string;
  name: string;
  city: string;
}

export interface ProductOption {
  productId: string;
  sku: string;
  name: string;
  catalogPrice: number;
}

export interface OrderFormInitPayload {
  organizationId?: string;
  organizationName?: string;
  currency?: string;
  customers: CustomerOption[];
  products: ProductOption[];
  prefill?: {
    customerId?: string;
    orderDate?: string;
    status?: CreateOrderStatus;
    note?: string;
  };
  truncatedForUi?: boolean;
  summary: string;
}

export interface CreateOrderPayload {
  organizationId: string;
  order: OrderSummaryItem;
  summary: string;
}

export type TaskStatusName =
  | "working"
  | "input_required"
  | "completed"
  | "failed"
  | "cancelled";

/** Flat seed returned by `tools/call` for a task (the Tasks extension shape). */
export interface TaskHandlePayload {
  resultType: "task";
  taskId: string;
  status: TaskStatusName;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
  inputRequests?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

export interface SalesReportSummaryPayload {
  year: number;
  endYear: number;
  generatedAt: string;
  totals: {
    orderCount: number;
    lineCount: number;
    unitsSold: number;
    revenue: number;
    cancelledOrders: number;
  };
  byMonth: Array<{
    month: string;
    orderCount: number;
    unitsSold: number;
    revenue: number;
  }>;
  topProducts: Array<{ productId: string; unitsSold: number; revenue: number }>;
  topCustomers: Array<{
    customerId: string;
    orderCount: number;
    revenue: number;
  }>;
}

/** The payload `get_report_status` returns, reused as a task's final result. */
export interface ReportStatusPayload {
  currency?: string;
  organizationId: string;
  reportId: string;
  year: number;
  endYear: number;
  status: string;
  workflowStatus: string;
  currentStep: string | null;
  published: boolean;
  summary: SalesReportSummaryPayload | null;
  summaryText: string | null;
  error: string | null;
  updatedAt: string;
  awaitingConfirmation?: boolean;
  pendingInputMessage?: string | null;
}

export interface ToolCallResultLike {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
}

/** What the TaskStatus widget can receive: a task seed or a report status. */
export type TaskStatusPayload =
  | { kind: "task"; task: TaskHandlePayload }
  | { kind: "report"; report: ReportStatusPayload };
