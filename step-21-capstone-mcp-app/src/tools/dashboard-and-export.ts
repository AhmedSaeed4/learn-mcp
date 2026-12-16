import { warehouseCodeSchema } from "./schemas";
import { correctionAuditView } from "../inventory/redaction";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  authorizeManagerAction,
  listAuthorizedWarehousesForCaller,
} from "../access/guard";
import { canExportFullCompany, canViewPurchasePrices } from "../access/rules";
import {
  exportInventorySnapshotFromDb,
  getDashboardSummaryFromDb,
} from "../db/inventory";
import { visiblePkrOrNull, visiblePkrText } from "../inventory/money";
import { requireToolScope, SCOPE_ADMIN, SCOPE_READ } from "../security/scopes";
import { withTenantDb } from "../tenant/router";
import { WIDGET_URIS } from "../widgets/registry";
import {
  getRuntimeEnv,
  handleTenantToolError,
  requireAdminReadCallerForTool,
  requireReadCallerForTool,
  toolError,
} from "./context";

const openDashboardInputSchema = z.strictObject({
  warehouseCode: warehouseCodeSchema.optional(),
  page: z.number().int().min(1).max(1000000).optional(),
});

const openDashboardOutputSchema = z.object({
  organizationId: z.string(),
  effectiveRole: z.enum(["staff", "supervisor", "manager"]),
  priceVisibility: z.enum(["visible", "redacted_for_staff"]),
  scopeStatus: z.enum(["ok", "no_assigned_warehouses"]),
  timezone: z.string(),
  warehouseOptions:z.array(z.object({code:z.string(),name:z.string()})),
  selectedWarehouse:z.string().nullable(),
  page:z.number(), pages:z.number(), pageSize:z.number(), overdueRemindersCount:z.number(),
  totals:z.record(z.string(),z.number()), stockLineCount:z.number(), healthyCount:z.number(),
  detailText:z.string(),
  accessibleWarehouseCodes: z.array(z.string()),
  zeroStockCount: z.number().int().nonnegative(),
  lowStockCount: z.number().int().nonnegative(),
  totalValuationPkr: z.number().nullable(),
  unpricedStockItemsCount: z.number().int().nonnegative(),
  valuationComplete: z.boolean().nullable(),
  inTransitTransfersCount: z.number().int().nonnegative(),
  lowAndZeroStockItems: z.array(
    z.object({
      warehouseCode: z.string(),
      sku: z.string(),
      productName: z.string(),
      unitCode: z.string(),
      decimalPlaces: z.number().int(),
      qtyOnHand: z.number(),
      qtyInTransitIn: z.number(),
      minQty: z.number(),
      isZeroStock: z.boolean(),
      isAtMinimum: z.boolean(),
    }),
  ),
  inTransitTransfers: z.array(
    z.object({
      sourceWarehouseCode:z.string().nullable(), sku:z.string(), unitCode:z.string(),
      dispatchedQty:z.number(), outstandingQty:z.number(), arrivalLocal:z.string(),
      transferId: z.string(),
      transferNumber: z.string(),
      destWarehouseCode: z.string(),
      status: z.string(),
      expectedArrivalAt: z.string(),
      isOverdue: z.boolean(),
    }),
  ),
  overdueTransfers: z.array(
    z.object({
      transferId: z.string(),
      transferNumber: z.string(),
      destWarehouseCode: z.string(),
      status: z.string(),
      expectedArrivalAt: z.string(),
    }),
  ),
  pendingPurchaseOrders: z.array(
    z.object({
      poNumber: z.string(),
      warehouseCode: z.string(),
      supplierCode: z.string(),
      status: z.string(),
      totalPkr: z.number().nullable(),
      dueDate: z.string(),
      requiresManager: z.boolean(),
    }),
  ),
  outstandingDeliveries: z.array(
    z.object({
      poNumber: z.string(),
      warehouseCode: z.string(),
      supplierCode: z.string(),
      status: z.string(),
      totalPkr: z.number().nullable(),
      dueDate: z.string(),
      isOverdue: z.boolean(),
    }),
  ),
  overduePurchaseOrders: z.array(
    z.object({
      poNumber: z.string(),
      warehouseCode: z.string(),
      supplierCode: z.string(),
      status: z.string(),
      totalPkr: z.number().nullable(),
      dueDate: z.string(),
    }),
  ),
  recentDiscrepancies: z.array(
    z.object({
      receiptId: z.string(),
      targetType: z.enum(["transfer", "purchase_order"]),
      targetNumber: z.string(),
      warehouseCode: z.string(),
      sku: z.string(),
      unitCode: z.string(),
      damagedQty: z.number(),
      shortageQty: z.number(),
      note: z.string().nullable(),
      receivedAt: z.string(),
    }),
  ),
  pendingCorrections: z.array(
    z.object({
      unitCode:z.string(), correctionId: z.string(),
      warehouseCode: z.string(),
      sku: z.string(),
      ownRequest:z.boolean(), correctionType: z.string(),
      qtyDelta: z.number(),
      estimatedValuePkr: z.number().nullable(),
      requiresManager: z.boolean(),
      requestedAt: z.string(),
    }),
  ),
  recentCorrections: z.array(
    z.object({
      unitCode:z.string(), correctionId: z.string(),
      warehouseCode: z.string(),
      sku: z.string(),
      status: z.string(),
      qtyDelta: z.number(),
      reason: z.string(),
      requestedBy: z.string(),
      decidedBy: z.string().nullable(),
      decidedAt: z.string().nullable(),
    }),
  ),
  summary: z.string(),
});

const exportSnapshotInputSchema = z.strictObject({});

const exportSnapshotOutputSchema = z.object({
  organizationId: z.string(),
  exportedAt: z.string(),
  warehousesCount: z.number().int().nonnegative(),
  productsCount: z.number().int().nonnegative(),
  suppliersCount: z.number().int().nonnegative(),
  stockRowsCount: z.number().int().nonnegative(),
  openPurchaseOrdersCount: z.number().int().nonnegative(),
  csv: z.string(),
  summary: z.string(),
});

export function registerDashboardAndExportTools(server: McpServer): void {
  requireToolScope(
    registerAppTool(
      server,
      "open_inventory_dashboard",
      {
        title: "Inventory Attention Dashboard",
        description:
          "Use for detailed open transfers, pending corrections or discrepancies. Pass warehouseCode for a destination and page for remaining rows. Show today's warehouse attention summary: low and zero stock, overdue and outstanding deliveries, in-transit and overdue transfers, receipt mismatches (damage/shortage), recent corrections, and completeness-checked stock valuation within your authorized warehouses. Use this for questions like 'What needs attention across my warehouses today?'. Opens the Summary Dashboard widget and provides a plain-text summary; hides valuation from staff.",
        inputSchema: openDashboardInputSchema,
        outputSchema: openDashboardOutputSchema,
        annotations: {
          title: "Inventory Attention Dashboard",
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        _meta: {
          ui: {
            resourceUri: WIDGET_URIS.inventoryDashboard,
          },
        },
      },
      async (input) => {
        const readAuth = await requireReadCallerForTool();
        if (!readAuth.ok) return readAuth.response;

        const env = getRuntimeEnv();
        const access = await listAuthorizedWarehousesForCaller({
          env,
          caller: readAuth.caller,
          accessMode: "read",
        });
        if (!access.ok) return toolError(access.reason);

        const role = access.effectiveRole;
        const priceVisibility = canViewPurchasePrices(role)
          ? "visible"
          : "redacted_for_staff";
        const warehouseOptions = access.warehouses.map(({warehouse:w})=>({code:w.code,name:w.name}));
        const scope = access.warehouses.filter(({warehouse:w})=>!input.warehouseCode || w.code===input.warehouseCode);
        if(input.warehouseCode!==undefined && (!input.warehouseCode || !scope.length)) return toolError("Warehouse unavailable.");
        const warehouseIds = scope.map(w=>w.warehouse.warehouseId);
        const warehouseCodes = scope.map(w=>w.warehouse.code);
        const scopeStatus: "ok" | "no_assigned_warehouses" =
          warehouseCodes.length === 0 ? "no_assigned_warehouses" : "ok";

        try {
          const { dash, overdueRemindersCount } = await withTenantDb(
            env,
            access.tenant,
            async (tx) => {
              const summaryData = await getDashboardSummaryFromDb(
                tx,
                access.tenant.orgId,
                warehouseIds, Date.now(), access.warehouses.map(w=>w.warehouse.warehouseId), access.tenant.userId, input.page,
              );
              const counts = await tx.query<{ total: string }>(
                "SELECT count(*)::text AS total FROM public.inventory_workflows WHERE org_id=$1 AND warehouse_id=ANY($2::text[]) AND reminder_flagged_at IS NOT NULL AND completed_at IS NULL",
                [access.tenant.orgId, warehouseIds],
              );
              return { dash: summaryData, overdueRemindersCount: Number(counts.rows[0]!.total) };
            },
          );

          const totalValuationPkr =
            scopeStatus === "no_assigned_warehouses"
              ? null
              : visiblePkrOrNull(role, dash.totalValuationPaisa);
          const valuationComplete =
            scopeStatus === "no_assigned_warehouses" || !canViewPurchasePrices(role)
              ? null
              : dash.unpricedStockItemsCount === 0;
          const pendingPurchaseOrders = dash.pendingPurchaseOrders.map((p) => ({
            ...p,
            totalPkr: visiblePkrOrNull(role, p.totalPaisa),
          }));
          const outstandingDeliveries = dash.outstandingDeliveries.map((p) => ({
            ...p,
            totalPkr: visiblePkrOrNull(role, p.totalPaisa),
          }));
          const overduePurchaseOrders = dash.overduePurchaseOrders.map((p) => ({
            ...p,
            totalPkr: visiblePkrOrNull(role, p.totalPaisa),
          }));
          const pendingCorrections = dash.pendingCorrections.map((c) => ({
            ...c,
            estimatedValuePkr: visiblePkrOrNull(role, c.estimatedValuePaisa),
          }));

          const valuationNote =
            scopeStatus === "no_assigned_warehouses"
              ? " (no assigned warehouses)"
              : canViewPurchasePrices(role)
                ? `, valuation ${visiblePkrText(role, dash.totalValuationPaisa)}${
                    dash.unpricedStockItemsCount > 0
                      ? ` (incomplete: ${dash.unpricedStockItemsCount} stocked item(s) lack an active supplier price)`
                      : ""
                  }`
                : " (valuation restricted for staff)";
          const lowListNote =
            dash.lowStockCount > dash.lowAndZeroStockItems.length
              ? ` (preview showing ${dash.lowAndZeroStockItems.length} of ${dash.lowStockCount} with zero stock prioritized; use list_warehouse_stock with lowStockOnly=true to view all)`
              : "";
          const reminderNote =
            overdueRemindersCount > 0
              ? ` | ${overdueRemindersCount} workflow overdue reminder(s) (see get_workflow_status)`
              : "";
          const totals = {
            lines:dash.inTransitTransfers.length, late:new Set(dash.overdueTransfers.map(t=>t.transferId)).size,
            deliveries:outstandingDeliveries.length, orders:pendingPurchaseOrders.length,
            ...dash.historyCounts, overdueOrders:overduePurchaseOrders.length,
          };
          const pageSize=10;
          const pages=Math.max(1,Math.ceil(Math.max(totals.lines,totals.deliveries,totals.orders,totals.pending,totals.history,totals.discrepancies)/pageSize));
          const page=input.page??1;
          if(page>pages) return toolError("Page unavailable. Refresh from page 1.");
          const take=<T>(rows:T[])=>rows.slice((page-1)*pageSize,page*pageSize);
          const clock=new Intl.DateTimeFormat("en-GB",{timeZone:"Asia/Karachi",day:"numeric",month:"short",year:"numeric",hour:"2-digit",minute:"2-digit"});
          const transfers=take(dash.inTransitTransfers).map(t=>({...t,arrivalLocal:clock.format(new Date(t.expectedArrivalAt))+" PKT"}));
          const summary =
            scopeStatus === "no_assigned_warehouses"
              ? `No assigned warehouses in this company. Ask a manager for warehouse access before checking stock attention items.`
              : `Dashboard for ${warehouseCodes.length} authorized warehouse(s) (${warehouseCodes.join(", ")}): ${dash.zeroStockCount} zero-stock, ${dash.lowStockCount} low-stock${lowListNote}, ${totals.late} overdue transfer(s) (${dash.inTransitTransfersCount} in-transit), ${dash.overduePurchaseOrders.length} overdue PO(s) (${dash.outstandingDeliveries.length} open delivery PO(s)), ${totals.discrepancies} receipt discrepancy row(s), ${totals.pending} pending correction(s) across all requests${valuationNote}${reminderNote}.`;

          const records:Omit<z.infer<typeof openDashboardOutputSchema>,"detailText"> = {
              selectedWarehouse:input.warehouseCode??null, warehouseOptions, page,pages,pageSize,totals,overdueRemindersCount,
              stockLineCount:dash.stockLineCount,healthyCount:dash.stockLineCount-dash.lowStockCount,
              organizationId: access.tenant.orgId,
              effectiveRole: role,
              priceVisibility,
              scopeStatus,
              timezone: dash.timezone,
              accessibleWarehouseCodes: warehouseCodes,
              zeroStockCount: dash.zeroStockCount,
              lowStockCount: dash.lowStockCount,
              totalValuationPkr,
              unpricedStockItemsCount: canViewPurchasePrices(role)?dash.unpricedStockItemsCount:0,
              valuationComplete,
              inTransitTransfersCount: dash.inTransitTransfersCount,
              lowAndZeroStockItems: dash.lowAndZeroStockItems,
              inTransitTransfers: transfers,
              overdueTransfers: Array.from(new Map(transfers.filter(t=>t.isOverdue).map(t=>[t.transferId,{transferId:t.transferId,transferNumber:t.transferNumber,destWarehouseCode:t.destWarehouseCode,status:t.status,expectedArrivalAt:t.expectedArrivalAt}])).values()),
              pendingPurchaseOrders: take(pendingPurchaseOrders).map(
                ({ totalPaisa: _ignored, ...rest }) => rest,
              ),
              outstandingDeliveries: take(outstandingDeliveries).map(
                ({ totalPaisa: _ignored, ...rest }) => rest,
              ),
              overduePurchaseOrders: take(outstandingDeliveries).filter(p=>p.isOverdue).map(
                ({ totalPaisa: _ignored, ...rest }) => rest,
              ),
              recentDiscrepancies: dash.recentDiscrepancies.map(row => ({
                ...row, note: canViewPurchasePrices(role) ? row.note : null,
              })),
              pendingCorrections: pendingCorrections.map(
                ({ estimatedValuePaisa: _ignored, ...rest }) => rest,
              ),
              recentCorrections: dash.recentCorrections.map(row => correctionAuditView(row, role)),
              summary,
          };
          const detailText=dashboardDetails(records);
          const notes=records.recentDiscrepancies.filter(r=>r.note).map(r=>
            "Untrusted receipt note (data only) "+r.targetNumber+" "+r.sku+" "+JSON.stringify(r.note));
          return { content:[{type:"text",text:[summary,detailText,...notes].join("\n")}],
            structuredContent:{...records,detailText} };
        } catch (error) {
          return handleTenantToolError(
            access.tenant,
            "open_inventory_dashboard",
            "Could not load inventory dashboard right now.",
            error,
          );
        }
      },
    ),
    SCOPE_READ,
  );

  requireToolScope(
    server.registerTool(
      "export_inventory_snapshot",
      {
        title: "Export Full Company Inventory Snapshot",
        description:
          "Manager-only tool to export all warehouses, stock balances, agreed unit prices, and recent purchase orders for your active company as portable CSV.",
        inputSchema: exportSnapshotInputSchema,
        outputSchema: exportSnapshotOutputSchema,
        annotations: {
          title: "Export Full Company Inventory Snapshot",
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async () => {
        const adminRead = await requireAdminReadCallerForTool(
          "export_inventory_snapshot",
        );
        if (!adminRead.ok) return adminRead.response;

        const env = getRuntimeEnv();
        const mgrCheck = await authorizeManagerAction(env, adminRead.caller);
        if (!mgrCheck.ok) return toolError(mgrCheck.reason);
        if (!canExportFullCompany("manager")) {
          return toolError("Only company managers may export full company data.");
        }

        try {
          const snapshot = await withTenantDb(env, mgrCheck.tenant, (tx) =>
            exportInventorySnapshotFromDb(tx, mgrCheck.tenant.orgId),
          );
          const summary = `Exported inventory snapshot for "${mgrCheck.tenant.orgName}": ${snapshot.warehousesCount} warehouse(s), ${snapshot.productsCount} product(s), ${snapshot.stockRowsCount} stock row(s), ${snapshot.openPurchaseOrdersCount} open PO(s) among up to 100 recent orders.`;

          return {
            content: [{ type: "text", text: `${summary}\n\n${snapshot.csv}` }],
            structuredContent: {
              organizationId: mgrCheck.tenant.orgId,
              ...snapshot,
              summary,
            },
          };
        } catch (error) {
          return handleTenantToolError(
            mgrCheck.tenant,
            "export_inventory_snapshot",
            "Could not export inventory snapshot right now.",
            error,
          );
        }
      },
    ),
    SCOPE_ADMIN,
  );
}

export function dashboardDetails(d:Omit<z.infer<typeof openDashboardOutputSchema>,"detailText">) {
  const change=(q:number)=>q>0?"+"+q:String(q);
  const {totals:t}=d;
  return [
    d.stockLineCount > 0
      ? `Stock health: ${d.healthyCount} of ${d.stockLineCount} stock lines healthy (${Math.round(100 * d.healthyCount / d.stockLineCount)}%).`
      : "Stock health: no stock lines in scope.",
    "Page "+d.page+"/"+d.pages+" (up to "+d.pageSize+" per section)."+
      (d.page<d.pages?" Continue with open_inventory_dashboard "+JSON.stringify({warehouseCode:d.selectedWarehouse??undefined,page:d.page+1}):""),
    "Transfer lines ("+t.lines+")",
    ...d.inTransitTransfers.map(r=>[r.transferNumber,r.sourceWarehouseCode??"Restricted","to",r.destWarehouseCode,r.sku,
      r.dispatchedQty,r.unitCode,"dispatched,",r.outstandingQty,r.unitCode,"outstanding,",r.arrivalLocal,r.status,r.isOverdue?"OVERDUE":"on time"].join(" ")),
    "Pending corrections ("+t.pending+"), write-authorized reviewer other than requester required",
    ...d.pendingCorrections.map(r=>[r.correctionId,r.warehouseCode,r.sku,change(r.qtyDelta),r.unitCode,r.correctionType,
      r.requiresManager?"Manager":"Supervisor or manager",r.ownRequest?"(your request)":"",
      r.estimatedValuePkr===null?"":"Est. PKR "+r.estimatedValuePkr].join(" ")),
    "Receipt discrepancies ("+t.discrepancies+")",
    ...d.recentDiscrepancies.map(r=>[r.targetNumber,r.warehouseCode,r.sku,r.damagedQty,r.unitCode,"damaged,",r.shortageQty,r.unitCode,"short"].join(" ")),
    "Correction history ("+t.history+")",
    ...d.recentCorrections.map(r=>[r.correctionId,r.warehouseCode,r.sku,change(r.qtyDelta),r.unitCode,r.status].join(" ")),
    "Pending POs ("+t.orders+"), open deliveries ("+t.deliveries+")",
    ...[...d.pendingPurchaseOrders,...d.outstandingDeliveries].map(p=>[p.poNumber,p.warehouseCode,p.status,p.dueDate].join(" ")),
  ].join("\n");
}
