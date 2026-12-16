import type { InventoryRole } from "../access/rules";
import type { ReorderCandidateRow } from "../db/inventory";
import { formatUnitQuantity, visiblePkrOrNull } from "./money";
import { buildTransferSuggestionView } from "./redaction";

export function reorderItem(c: ReorderCandidateRow, role: InventoryRole, accessibleWarehouseIds: ReadonlySet<string>) {
  const qty = (value: bigint) => formatUnitQuantity(value, c.decimalPlaces);
  const source = c.bestSource;
  const transfer = buildTransferSuggestionView({
    sku: c.sku, productName: c.productName, unitCode: c.unitCode, decimalPlaces: c.decimalPlaces,
    shortfallQty: qty(c.projectedShortfallMillis), accessibleWarehouseIds,
    bestSource: source && {
      warehouseId: source.warehouseId, warehouseCode: source.warehouseCode,
      warehouseName: source.warehouseName, spareQty: qty(source.spareQtyMillis),
      suggestedQty: qty(source.suggestedQtyMillis),
    },
  });
  // A remainder computed from a hidden source would disclose its spare stock.
  const suggestedBuyQty = transfer.sourceDetailsVisible
    ? qty(c.projectedShortfallMillis - (source?.suggestedQtyMillis ?? 0n)) : null;
  const notes = [
    c.qtyOnHandMillis === c.minQtyMillis ? "At minimum." : "",
    "Expected transfers " + qty(c.transfersDueMillis) + ", approved PO balance " + qty(c.purchasesDueMillis) +
      ". Projected shortage " + qty(c.projectedShortfallMillis) + " " + c.unitCode + ".",
    c.transfersLateMillis || c.purchasesLateMillis
      ? "Overdue and excluded: transfers " + qty(c.transfersLateMillis) + ", purchases " +
        qty(c.purchasesLateMillis) + ". Check arrival before committing more stock." : "",
    c.qtyInTransitInMillis !== c.transfersDueMillis + c.transfersLateMillis
      ? "Transit balance differs from open transfers. Verify receipts before acting." : "",
    transfer.guidance,
    suggestedBuyQty ? (source ? "After that transfer, buy " : "Suggested purchase: ") +
      suggestedBuyQty + " " + c.unitCode + "." : "",
  ];
  return {
    ...transfer,
    qtyOnHand: qty(c.qtyOnHandMillis), minQty: qty(c.minQtyMillis),
    qtyInTransitIn: qty(c.qtyInTransitInMillis), shortfallQty: qty(c.shortfallMillis),
    projectedShortfallQty: qty(c.projectedShortfallMillis),
    incomingTransferQty: qty(c.transfersDueMillis), overdueTransferQty: qty(c.transfersLateMillis),
    outstandingPurchaseQty: qty(c.purchasesDueMillis), overduePurchaseQty: qty(c.purchasesLateMillis),
    suggestedBuyQty, guidance: notes.filter(Boolean).join(" "),
    preferredSupplierCode: c.preferredSupplierCode, preferredSupplierName: c.preferredSupplierName,
    preferredUnitPricePkr: visiblePkrOrNull(role, c.preferredUnitPricePaisa),
  };
}

export function purchasePrefill(
  items: readonly {sku: string; suggestedBuyQty: number | null}[],
  catalog: readonly {sku:string; minOrderQty:number}[],
  sku?: string, requestedQty?: number,
) {
  if (sku && requestedQty !== undefined) return [{sku, qty: requestedQty, automatic: false}];
  return items.flatMap(item => {
    const link = catalog.find(p => p.sku === item.sku);
    if (!link || !item.suggestedBuyQty || item.suggestedBuyQty < link.minOrderQty) return [];
    return [{sku:item.sku, qty:item.suggestedBuyQty, automatic:true}];
  }).slice(0,5);
}

export function chooseSupplier(
  suppliers: readonly {code:string; products:readonly {sku:string;minOrderQty:number;isPreferred:boolean}[]}[],
  items: readonly {sku:string;suggestedBuyQty:number|null}[],
  explicit?:string, sku?:string, requestedQty?:number,
): string | null {
  if (explicit) return explicit;
  const targets = sku
    ? [{sku, qty: requestedQty ?? items.find(i=>i.sku===sku)?.suggestedBuyQty}]
    : items.filter(i=>i.suggestedBuyQty).map(i=>({sku:i.sku,qty:i.suggestedBuyQty}));
  for (const target of targets) {
    const eligible = suppliers.flatMap(s => s.products.filter(p =>
      p.sku === target.sku && (!target.qty || target.qty >= p.minOrderQty)
    ).map(p => ({code:s.code, preferred:p.isPreferred})));
    const match = eligible.find(p=>p.preferred) ?? eligible[0];
    if (match) return match.code;
  }
  return null;
}
