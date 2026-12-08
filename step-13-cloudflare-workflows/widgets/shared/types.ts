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
  organizationId: string;
  organizationName: string;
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
