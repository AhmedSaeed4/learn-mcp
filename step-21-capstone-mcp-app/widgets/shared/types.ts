export type InventoryRole = "staff" | "supervisor" | "manager";
export type PriceVisibility = "visible" | "redacted_for_staff";
export type ScopeStatus = "ok" | "no_assigned_warehouses";

export interface ToolCallResultLike {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
}

export interface AccessibleWarehouseOption {
  warehouseCode: string;
  warehouseName: string;
  canWrite: boolean;
}

export interface StockBalanceItem {
  warehouseId: string;
  warehouseCode: string;
  warehouseName: string;
  sku: string;
  productName: string;
  categoryCode: string;
  unitCode: string;
  decimalPlaces: number;
  qtyOnHand: number;
  qtyInTransitIn: number;
  minQty: number;
  isLowStock: boolean;
  isZeroStock: boolean;
  isAtMinimum: boolean;
  agreedUnitPricePkr: number | null;
  stockValuePkr: number | null;
}

export interface StockListPayload {
  organizationId: string;
  effectiveRole: InventoryRole;
  priceVisibility: PriceVisibility;
  scopeStatus: ScopeStatus;
  accessibleWarehouses: AccessibleWarehouseOption[];
  totalCount: number;
  returnedCount: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  nextOffset: number | null;
  items: StockBalanceItem[];
  summary: string;
}

export interface ReorderCandidateItem {
  sku: string;
  productName: string;
  unitCode: string;
  decimalPlaces: number;
  qtyOnHand: number;
  qtyInTransitIn: number;
  minQty: number;
  shortfallQty: number;
  projectedShortfallQty?: number;
  incomingTransferQty?: number;
  overdueTransferQty?: number;
  outstandingPurchaseQty?: number;
  overduePurchaseQty?: number;
  suggestedBuyQty?: number | null;
  preferredSupplierCode: string | null;
  preferredSupplierName: string | null;
  preferredUnitPricePkr: number | null;
  internalTransferRecommended: boolean;
  sourceDetailsVisible: boolean;
  sourceWarehouseCode: string | null;
  sourceWarehouseName: string | null;
  sourceSpareQty: number | null;
  suggestedTransferQty: number | null;
  guidance: string;
}

export interface ReorderProductOption {
  sku: string;
  productName: string;
  unitCode: string;
  decimalPlaces: number;
}

export interface ReorderSupplierProductOption {
  sku: string;
  agreedUnitPricePkr: number | null;
  minOrderQty: number;
  isPreferred: boolean;
}

export interface ReorderSupplierOption {
  code: string;
  name: string;
  leadTimeDays: number;
  products: ReorderSupplierProductOption[];
}

export interface ReorderFormPayload {
  organizationId: string;
  warehouseCode: string;
  warehouseName: string;
  effectiveRole: InventoryRole;
  priceVisibility: PriceVisibility;
  canWriteToDestination: boolean;
  companyToday?: string;
  poManagerThresholdPkr: number | null;
  authorizedWarehouses: AccessibleWarehouseOption[];
  products: ReorderProductOption[];
  suppliers: ReorderSupplierOption[];
  prefill: {
    warehouseCode: string;
    supplierCode: string | null;
    dueDate: string;
    lines: Array<{ sku: string; qty: number; automatic?: boolean }>;
  };
  items: ReorderCandidateItem[];
  summary: string;
}

export interface CreatePurchaseOrderPayload {
  organizationId: string;
  poId: string;
  poNumber: string;
  warehouseCode: string;
  supplierCode: string;
  status: string;
  dueDate: string;
  requiresManager: boolean;
  totalPkr: number | null;
  idempotentReplay: boolean;
  summary: string;
}

export interface PurchaseOrderLineView {
  lineNo: number;
  sku: string;
  productName: string;
  unitCode: string;
  qtyOrdered: number;
  qtyUsableReceived: number;
  qtyDamaged: number;
  qtyShortage: number;
  qtyRemaining: number;
  agreedUnitPricePkr: number | null;
  lineTotalPkr: number | null;
  outstandingAmountPkr: number | null;
}

export interface PurchaseOrderDetailPayload {
  organizationId: string;
  poId: string;
  poNumber: string;
  warehouseCode: string;
  warehouseName: string;
  supplierCode: string;
  supplierName: string;
  status: string;
  dueDate: string;
  isOverdue: boolean;
  requiresManager: boolean;
  priceVisibility: PriceVisibility;
  totalPkr: number | null;
  outstandingPkr: number | null;
  note: string | null;
  decisionNote: string | null;
  createdAt: string;
  decidedAt: string | null;
  lines: PurchaseOrderLineView[];
  summary: string;
}

export interface InventoryDashboardPayload {
  warehouseOptions?: {code:string;name:string}[];
  selectedWarehouse?:string|null;
  stockLineCount?:number; healthyCount?:number; detailText?:string;
  page?:number; pages?:number; totals?:Record<string,number>; overdueRemindersCount?:number;
  organizationId: string;
  effectiveRole: InventoryRole;
  priceVisibility: PriceVisibility;
  scopeStatus: ScopeStatus;
  timezone: string;
  accessibleWarehouseCodes: string[];
  zeroStockCount: number;
  lowStockCount: number;
  totalValuationPkr: number | null;
  unpricedStockItemsCount: number;
  valuationComplete: boolean | null;
  inTransitTransfersCount: number;
  lowAndZeroStockItems: Array<{
    warehouseCode: string;
    sku: string;
    productName: string;
    unitCode: string;
    decimalPlaces: number;
    qtyOnHand: number;
    qtyInTransitIn: number;
    minQty: number;
    isZeroStock: boolean;
    isAtMinimum: boolean;
  }>;
  inTransitTransfers: Array<{
    sku?:string;unitCode?:string;dispatchedQty?:number;outstandingQty?:number;sourceWarehouseCode?:string|null;arrivalLocal?:string;
    transferId: string;
    transferNumber: string;
    destWarehouseCode: string;
    status: string;
    expectedArrivalAt: string;
    isOverdue: boolean;
  }>;
  overdueTransfers: Array<{
    transferId: string;
    transferNumber: string;
    destWarehouseCode: string;
    status: string;
    expectedArrivalAt: string;
  }>;
  pendingPurchaseOrders: Array<{
    poNumber: string;
    warehouseCode: string;
    supplierCode: string;
    status: string;
    totalPkr: number | null;
    dueDate: string;
    requiresManager: boolean;
  }>;
  outstandingDeliveries: Array<{
    poNumber: string;
    warehouseCode: string;
    supplierCode: string;
    status: string;
    totalPkr: number | null;
    dueDate: string;
    isOverdue: boolean;
  }>;
  overduePurchaseOrders: Array<{
    poNumber: string;
    warehouseCode: string;
    supplierCode: string;
    status: string;
    totalPkr: number | null;
    dueDate: string;
  }>;
  recentDiscrepancies: Array<{
    receiptId: string;
    targetType: "transfer" | "purchase_order";
    targetNumber: string;
    warehouseCode: string;
    sku: string;
    unitCode: string;
    damagedQty: number;
    shortageQty: number;
    note: string | null;
    receivedAt: string;
  }>;
  pendingCorrections: Array<{
    unitCode?:string; ownRequest?:boolean;
    correctionId: string;
    warehouseCode: string;
    sku: string;
    correctionType: string;
    qtyDelta: number;
    estimatedValuePkr: number | null;
    requiresManager: boolean;
    requestedAt: string;
  }>;
  recentCorrections: Array<{
    unitCode?:string;
    correctionId: string;
    warehouseCode: string;
    sku: string;
    status: string;
    qtyDelta: number;
    reason: string;
    requestedBy: string;
    decidedBy: string | null;
    decidedAt: string | null;
  }>;
  summary: string;
}
