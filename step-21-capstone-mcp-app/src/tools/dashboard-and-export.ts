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

const openDashboardInputSchema = z.strictObject({});

const openDashboardOutputSchema = z.object({
  organizationId: z.string(),
  effectiveRole: z.enum(["staff", "supervisor", "manager"]),
  priceVisibility: z.enum(["visible", "redacted_for_staff"]),
  scopeStatus: z.enum(["ok", "no_assigned_warehouses"]),
  timezone: z.string(),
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
      correctionId: z.string(),
      warehouseCode: z.string(),
      sku: z.string(),
      correctionType: z.string(),
      qtyDelta: z.number(),
      estimatedValuePkr: z.number().nullable(),
      requiresManager: z.boolean(),
      requestedAt: z.string(),
    }),
  ),
  recentCorrections: z.array(
    z.object({
      correctionId: z.string(),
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
          "Show today's warehouse attention summary: low and zero stock, overdue and outstanding deliveries, in-transit and overdue transfers, receipt mismatches (damage/shortage), recent corrections, and completeness-checked stock valuation within your authorized warehouses. Use this for questions like 'What needs attention across my warehouses today?'. Opens the Summary Dashboard widget and provides a plain-text summary; hides valuation from staff.",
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
      async () => {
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
        const warehouseIds = access.warehouses.map((w) => w.warehouse.warehouseId);
        const warehouseCodes = access.warehouses.map((w) => w.warehouse.code);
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
                warehouseIds,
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
          const summary =
            scopeStatus === "no_assigned_warehouses"
              ? `No assigned warehouses in "${access.tenant.orgName}". Ask a manager for warehouse access before checking stock attention items.`
              : `Dashboard for "${access.tenant.orgName}" (${warehouseCodes.join(", ")}): ${dash.zeroStockCount} zero-stock, ${dash.lowStockCount} low-stock${lowListNote}, ${dash.overdueTransfers.length} overdue transfer(s) (${dash.inTransitTransfersCount} in-transit), ${dash.overduePurchaseOrders.length} overdue PO(s) (${dash.outstandingDeliveries.length} open delivery PO(s)), ${dash.recentDiscrepancies.length} recent receipt discrepancy row(s), ${dash.pendingCorrections.length} pending correction(s) in the latest 30 requests${valuationNote}${reminderNote}.`;

          return {
            content: [{ type: "text", text: summary }],
            structuredContent: {
              organizationId: access.tenant.orgId,
              effectiveRole: role,
              priceVisibility,
              scopeStatus,
              timezone: dash.timezone,
              accessibleWarehouseCodes: warehouseCodes,
              zeroStockCount: dash.zeroStockCount,
              lowStockCount: dash.lowStockCount,
              totalValuationPkr,
              unpricedStockItemsCount: dash.unpricedStockItemsCount,
              valuationComplete,
              inTransitTransfersCount: dash.inTransitTransfersCount,
              lowAndZeroStockItems: dash.lowAndZeroStockItems,
              inTransitTransfers: dash.inTransitTransfers,
              overdueTransfers: dash.overdueTransfers,
              pendingPurchaseOrders: pendingPurchaseOrders.map(
                ({ totalPaisa: _ignored, ...rest }) => rest,
              ),
              outstandingDeliveries: outstandingDeliveries.map(
                ({ totalPaisa: _ignored, ...rest }) => rest,
              ),
              overduePurchaseOrders: overduePurchaseOrders.map(
                ({ totalPaisa: _ignored, ...rest }) => rest,
              ),
              recentDiscrepancies: dash.recentDiscrepancies.map(row => ({
                ...row, note: canViewPurchasePrices(role) ? row.note : null,
              })),
              pendingCorrections: pendingCorrections.map(
                ({ estimatedValuePaisa: _ignored, ...rest }) => rest,
              ),
              recentCorrections: dash.recentCorrections.map(row => ({
                ...row, reason: canViewPurchasePrices(role) ? row.reason : "Restricted",
              })),
              summary,
            },
          };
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
