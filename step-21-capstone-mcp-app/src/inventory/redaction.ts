import {
  canViewPurchasePrices,
  type InventoryRole,
} from "../access/rules";
import { visiblePkrOrNull } from "./money";

export interface StockValuationView {
  agreedUnitPricePkr: number | null;
  stockValuePkr: number | null;
}

export function buildStockValuationView(
  role: InventoryRole,
  unitPricePaisa: bigint | null,
  qtyMillis: bigint,
): StockValuationView {
  if (!canViewPurchasePrices(role) || unitPricePaisa === null) {
    return {
      agreedUnitPricePkr: null,
      stockValuePkr: null,
    };
  }
  const stockValuePaisa = (qtyMillis * unitPricePaisa + 500n) / 1000n;
  return {
    agreedUnitPricePkr: visiblePkrOrNull(role, unitPricePaisa),
    stockValuePkr: visiblePkrOrNull(role, stockValuePaisa),
  };
}

export interface TransferSuggestionItem {
  sku: string;
  productName: string;
  unitCode: string;
  decimalPlaces: number;
  shortfallQty: number;
  internalTransferRecommended: boolean;
  sourceDetailsVisible: boolean;
  sourceWarehouseCode: string | null;
  sourceWarehouseName: string | null;
  sourceSpareQty: number | null;
  suggestedTransferQty: number | null;
  guidance: string;
}

/**
 * Formats a transfer-before-buy suggestion while strictly enforcing warehouse
 * visibility: if the caller lacks read access to the source warehouse, source
 * warehouse code, name, and stock quantities are redacted.
 */
export function buildTransferSuggestionView(input: {
  sku: string;
  productName: string;
  unitCode: string;
  decimalPlaces: number;
  shortfallQty: number;
  bestSource: {
    warehouseId: string;
    warehouseCode: string;
    warehouseName: string;
    spareQty: number;
    suggestedQty: number;
  } | null;
  accessibleWarehouseIds: ReadonlySet<string>;
}): TransferSuggestionItem {
  if (!input.bestSource || input.shortfallQty <= 0) {
    return {
      sku: input.sku,
      productName: input.productName,
      unitCode: input.unitCode,
      decimalPlaces: input.decimalPlaces,
      shortfallQty: input.shortfallQty,
      internalTransferRecommended: false,
      sourceDetailsVisible: true,
      sourceWarehouseCode: null,
      sourceWarehouseName: null,
      sourceSpareQty: null,
      suggestedTransferQty: null,
      guidance: input.shortfallQty <= 0 ? "No additional transfer or purchase needed." :
        "No spare stock above minimum in other company warehouses; prepare a supplier purchase order.",
    };
  }

  const canSeeSource = input.accessibleWarehouseIds.has(
    input.bestSource.warehouseId,
  );
  if (!canSeeSource) {
    return {
      sku: input.sku,
      productName: input.productName,
      unitCode: input.unitCode,
      decimalPlaces: input.decimalPlaces,
      shortfallQty: input.shortfallQty,
      internalTransferRecommended: true,
      sourceDetailsVisible: false,
      sourceWarehouseCode: null,
      sourceWarehouseName: null,
      sourceSpareQty: null,
      suggestedTransferQty: null,
      guidance:
        "Another company warehouse holds spare stock above its minimum, but you do not have access to inspect that warehouse. Ask a manager or authorized warehouse user to dispatch an internal transfer before placing a supplier PO.",
    };
  }

  return {
    sku: input.sku,
    productName: input.productName,
    unitCode: input.unitCode,
    decimalPlaces: input.decimalPlaces,
    shortfallQty: input.shortfallQty,
    internalTransferRecommended: true,
    sourceDetailsVisible: true,
    sourceWarehouseCode: input.bestSource.warehouseCode,
    sourceWarehouseName: input.bestSource.warehouseName,
    sourceSpareQty: input.bestSource.spareQty,
    suggestedTransferQty: input.bestSource.suggestedQty,
    guidance: `Internal transfer recommended before buying: ${input.bestSource.warehouseCode} has ${input.bestSource.spareQty} ${input.unitCode} spare above minimum (suggest transferring ${input.bestSource.suggestedQty} ${input.unitCode}).`,
  };
}

export function correctionAuditView<T extends {reason:string;requestedBy:string;decidedBy:string|null}>(
  row:T, role:InventoryRole,
) {
  return canViewPurchasePrices(role) ? row :
    {...row, reason:"Restricted", requestedBy:"Restricted", decidedBy:null};
}
