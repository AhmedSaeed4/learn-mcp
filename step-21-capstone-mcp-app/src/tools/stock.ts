import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  authorizeWarehouseAction,
  listAuthorizedWarehousesForCaller,
} from "../access/guard";
import { canViewPurchasePrices } from "../access/rules";
import {
  listWarehouseStockFromDb,
  authorizeVoucher,
  recordManualStockMovementInDb,
  updateWarehouseMinimumsInDb,
} from "../db/inventory";
import {
  formatUnitQuantity,
  visiblePkrText,
} from "../inventory/money";
import { buildStockValuationView } from "../inventory/redaction";
import {
  confirmationInputFields,
  confirmationRequiredOutputSchema,
  requireConfirmation,
} from "../security/confirmations";
import { requireToolScope, SCOPE_READ, SCOPE_WRITE } from "../security/scopes";
import { withTenantDb } from "../tenant/router";
import { WIDGET_URIS } from "../widgets/registry";
import {
  getRuntimeEnv,
  handleTenantToolError,
  requireReadCallerForTool,
  requireWriteCallerForTool,
  toolError,
} from "./context";
import {
  fingerprintPayload,
  idempotencyKeySchema,
  reasonTextSchema,
  skuSchema,
  warehouseCodeSchema,
} from "./schemas";

const listWarehouseStockInputSchema = z.strictObject({
  warehouseCode: warehouseCodeSchema.optional(),
  lowStockOnly: z.boolean().optional().default(false),
  zeroStockOnly: z.boolean().optional().default(false),
  search: z.string().trim().max(80).optional(),
  limit: z.number().int().min(1).max(100).optional().default(50),
  offset: z.number().int().min(0).optional().default(0),
});

const listWarehouseStockOutputSchema = z.object({
  organizationId: z.string(),
  effectiveRole: z.enum(["staff", "supervisor", "manager"]),
  priceVisibility: z.enum(["visible", "redacted_for_staff"]),
  scopeStatus: z.enum(["ok", "no_assigned_warehouses"]),
  accessibleWarehouses: z.array(
    z.object({
      warehouseCode: z.string(),
      warehouseName: z.string(),
      canWrite: z.boolean(),
    }),
  ),
  totalCount: z.number().int().nonnegative(),
  returnedCount: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  hasMore: z.boolean(),
  nextOffset: z.number().int().nullable(),
  items: z.array(
    z.object({
      warehouseId: z.string(),
      warehouseCode: z.string(),
      warehouseName: z.string(),
      sku: z.string(),
      productName: z.string(),
      categoryCode: z.string(),
      unitCode: z.string(),
      decimalPlaces: z.number().int(),
      qtyOnHand: z.number(),
      qtyInTransitIn: z.number(),
      minQty: z.number(),
      isLowStock: z.boolean(),
      isZeroStock: z.boolean(),
      isAtMinimum: z.boolean(),
      agreedUnitPricePkr: z.number().nullable(),
      stockValuePkr: z.number().nullable(),
    }),
  ),
  summary: z.string(),
});

const updateWarehouseMinimumsInputSchema = z.strictObject({
  warehouseCode: warehouseCodeSchema,
  reason: reasonTextSchema,
  items: z
    .array(
      z.strictObject({
        sku: skuSchema,
        minQty: z.number().nonnegative(),
      }),
    )
    .min(1)
    .max(50),
  idempotencyKey: idempotencyKeySchema.optional(),
  ...confirmationInputFields,
});

const updateWarehouseMinimumsOutputSchema = z.object({
  organizationId: z.string(),
  warehouseCode: z.string(),
  idempotentReplay: z.boolean(),
  updates: z.array(
    z.object({
      sku: z.string(),
      productName: z.string(),
      unitCode: z.string(),
      decimalPlaces: z.number().int(),
      minQtyBefore: z.number(),
      minQtyAfter: z.number(),
    }),
  ),
  summary: z.string(),
});

const recordStockMovementInputSchema = z.strictObject({
  authorizeOnly:z.boolean().default(false).describe("Manager checks a numbered paper voucher first. A different writer records identical details with authorizeOnly false."),
  warehouseCode: warehouseCodeSchema,
  sku: skuSchema,
  movementKind: z
    .enum(["manual_receipt", "manual_dispatch"])
    .describe(
      "Use 'manual_dispatch' for normal outgoing stock or 'manual_receipt' for ordinary non-PO/non-transfer stock entry. Count adjustments, spoilage, and write-offs MUST use request_stock_correction.",
    ),
  qty: z.number().positive(),
  reason: reasonTextSchema,
  idempotencyKey: idempotencyKeySchema.optional(),
  ...confirmationInputFields,
});

const recordStockMovementOutputSchema = z.object({
  organizationId: z.string(),
  warehouseCode: z.string(),
  movementId: z.string(),
  idempotentReplay: z.boolean(),
  sku: z.string(),
  productName: z.string(),
  unitCode: z.string(),
  qtyDelta: z.number(),
  balanceBefore: z.number(),
  balanceAfter: z.number(),
  summary: z.string(),
});

export function registerStockTools(server: McpServer): void {
  requireToolScope(
    registerAppTool(
      server,
      "list_warehouse_stock",
      {
        title: "Warehouse Stock Table",
        description:
          "Show live stock balances, available vs. in-transit quantities, minimum thresholds, and zero-stock or at-minimum alerts across your authorized warehouse(s). Use this whenever a user asks which products are in stock, at or below minimum, or out of stock. Opens the Stock Table widget and provides a plain-text table; hides purchase prices from staff.",
        inputSchema: listWarehouseStockInputSchema,
        outputSchema: listWarehouseStockOutputSchema,
        annotations: {
          title: "Warehouse Stock Table",
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        _meta: {
          ui: {
            resourceUri: WIDGET_URIS.stockTable,
          },
        },
      },
      async (input) => {
        const authResult = await requireReadCallerForTool();
        if (!authResult.ok) return authResult.response;

        const env = getRuntimeEnv();
        let tenant = authResult.caller;
        let effectiveRole: "staff" | "supervisor" | "manager";
        let warehouseIds: string[];

        const authList = await listAuthorizedWarehousesForCaller({
          env,
          caller: authResult.caller,
          accessMode: "read",
        });
        if (!authList.ok) return toolError(authList.reason);

        const accessibleWarehouses = authList.warehouses.map((w) => ({
          warehouseCode: w.warehouse.code,
          warehouseName: w.warehouse.name,
          canWrite: w.decision.canWrite,
        }));

        if (input.warehouseCode) {
          const authWh = await authorizeWarehouseAction({
            env,
            caller: authResult.caller,
            warehouseIdOrCode: input.warehouseCode,
            accessMode: "read",
          });
          if (!authWh.ok) return toolError(authWh.reason);
          tenant = authWh.tenant;
          effectiveRole = authWh.decision.effectiveRole;
          warehouseIds = [authWh.warehouse.warehouseId];
        } else {
          tenant = authList.tenant;
          effectiveRole = authList.effectiveRole;
          warehouseIds = authList.warehouses.map((w) => w.warehouse.warehouseId);
        }

        const scopeStatus: "ok" | "no_assigned_warehouses" =
          accessibleWarehouses.length === 0 ? "no_assigned_warehouses" : "ok";

        try {
          const rows = await withTenantDb(env, tenant, (tx) =>
            listWarehouseStockFromDb(tx, tenant.orgId, warehouseIds, {
              lowStockOnly: input.lowStockOnly,
              zeroStockOnly: input.zeroStockOnly,
              search: input.search,
            }),
          );
          const priceVisibility = canViewPurchasePrices(effectiveRole)
            ? "visible"
            : "redacted_for_staff";

          const totalCount = rows.length;
          const offset = Math.min(input.offset ?? 0, totalCount);
          const limit = input.limit ?? 50;
          const pageRows = rows.slice(offset, offset + limit);
          const hasMore = offset + pageRows.length < totalCount;
          const nextOffset = hasMore ? offset + pageRows.length : null;

          const items = pageRows.map((row) => {
            const val = buildStockValuationView(
              effectiveRole,
              row.preferredUnitPricePaisa,
              row.qtyOnHandMillis,
            );
            const isAtMinimum =
              !row.isZeroStock && row.qtyOnHandMillis === row.minQtyMillis;
            return {
              warehouseId: row.warehouseId,
              warehouseCode: row.warehouseCode,
              warehouseName: row.warehouseName,
              sku: row.sku,
              productName: row.productName,
              categoryCode: row.categoryCode,
              unitCode: row.unitCode,
              decimalPlaces: row.decimalPlaces,
              qtyOnHand: formatUnitQuantity(row.qtyOnHandMillis, row.decimalPlaces),
              qtyInTransitIn: formatUnitQuantity(
                row.qtyInTransitInMillis,
                row.decimalPlaces,
              ),
              minQty: formatUnitQuantity(row.minQtyMillis, row.decimalPlaces),
              isLowStock: row.isLowStock,
              isZeroStock: row.isZeroStock,
              isAtMinimum,
              agreedUnitPricePkr: val.agreedUnitPricePkr,
              stockValuePkr: val.stockValuePkr,
            };
          });

          const textLines = items.map((item, idx) => {
            const raw = pageRows[idx]!;
            const flag = item.isZeroStock
              ? " [ZERO STOCK]"
              : item.isAtMinimum
                ? " [AT MINIMUM]"
                : item.isLowStock
                  ? " [BELOW MINIMUM]"
                  : "";
            const transit =
              item.qtyInTransitIn > 0 ? `, in-transit ${item.qtyInTransitIn}` : "";
            const priceNote = canViewPurchasePrices(effectiveRole)
              ? ` | unit ${visiblePkrText(effectiveRole, raw.preferredUnitPricePaisa)}`
              : "";
            return `- ${item.warehouseCode} | ${item.sku} (${item.productName}): ${item.qtyOnHand} ${item.unitCode} (min ${item.minQty}${transit})${flag}${priceNote}`;
          });

          const pageNote = hasMore
            ? `\nShowing ${offset + 1}-${offset + items.length} of ${totalCount} item(s). Pass offset: ${nextOffset} to view more.`
            : totalCount > 0 && offset > 0
              ? `\nShowing ${offset + 1}-${offset + items.length} of ${totalCount} item(s).`
              : "";

          const summary =
            items.length === 0
              ? scopeStatus === "no_assigned_warehouses"
                ? `You have no assigned warehouses in "${tenant.orgName}".`
                : `No stock rows matched in "${tenant.orgName}".`
              : `Stock balances in "${tenant.orgName}" (${totalCount} total, showing ${items.length}):\n` +
                textLines.join("\n") +
                pageNote;

          return {
            content: [{ type: "text", text: summary }],
            structuredContent: {
              organizationId: tenant.orgId,
              effectiveRole,
              priceVisibility,
              scopeStatus,
              accessibleWarehouses,
              totalCount,
              returnedCount: items.length,
              offset,
              limit,
              hasMore,
              nextOffset,
              items,
              summary,
            },
          };
        } catch (error) {
          return handleTenantToolError(
            tenant,
            "list_warehouse_stock",
            "Could not load warehouse stock right now.",
            error,
          );
        }
      },
    ),
    SCOPE_READ,
  );

  requireToolScope(
    server.registerTool(
      "update_warehouse_minimums",
      {
        title: "Update Warehouse Minimums",
        description:
          "Update minimum stock reorder levels for one or more SKUs in an assigned warehouse (Supervisor with write access) or any warehouse (Manager). Requires confirmation and writes to the minimum audit log.",
        inputSchema: updateWarehouseMinimumsInputSchema,
        outputSchema: z.union([
          updateWarehouseMinimumsOutputSchema,
          confirmationRequiredOutputSchema,
        ]),
        annotations: {
          title: "Update Warehouse Minimums",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (input, ctx) => {
        const writeAuth = await requireWriteCallerForTool();
        if (!writeAuth.ok) return writeAuth.response;

        const env = getRuntimeEnv();
        const preAuth = await authorizeWarehouseAction({
          env,
          caller: writeAuth.caller,
          warehouseIdOrCode: input.warehouseCode,
          accessMode: "write",
        });
        if (!preAuth.ok) return toolError(preAuth.reason);
        if (
          preAuth.decision.effectiveRole !== "supervisor" &&
          preAuth.decision.effectiveRole !== "manager"
        ) {
          return toolError(
            "Only supervisors (with write access to the warehouse) or managers may change minimum stock thresholds.",
          );
        }

        const caller = preAuth.tenant;
        const boundArgs = {
          callerMembershipId: caller.membershipId,
          effectiveRole: preAuth.decision.effectiveRole,
          warehouseId: preAuth.warehouse.warehouseId,
          reason: input.reason,
          items: input.items,
          idempotencyKey: input.idempotencyKey ?? null,
        };
        const gate = await requireConfirmation({
          caller,
          ctx,
          tool: "update_warehouse_minimums",
          boundArgs,
          summary: `Update ${input.items.length} minimum threshold(s) in warehouse ${preAuth.warehouse.code} (${input.items.map((i) => `${i.sku}->${i.minQty}`).join(", ")}), reason: "${input.reason}"?`,
          typedValue: preAuth.warehouse.code,
          typedNoun: "the warehouse code shown above",
          confirmationToken: input.confirmationToken,
          confirmation: input.confirmation,
        });
        if (!gate.confirmed) return gate.response;


        const postAuth = await authorizeWarehouseAction({
          env,
          caller,
          warehouseIdOrCode: input.warehouseCode,
          accessMode: "write",
        });
        if (!postAuth.ok) return toolError(postAuth.reason);
        if (
          postAuth.tenant.membershipId !== caller.membershipId ||
          (postAuth.decision.effectiveRole !== "supervisor" &&
            postAuth.decision.effectiveRole !== "manager")
        ) {
          return toolError(
            "Your membership, role, or warehouse access changed after confirmation; request a fresh confirmation.",
          );
        }

        try {
          const requestFingerprint = await fingerprintPayload(boundArgs);
          const result = await withTenantDb(env, postAuth.tenant, (tx) =>
            updateWarehouseMinimumsInDb(tx, {
              orgId: postAuth.tenant.orgId,
              warehouseId: postAuth.warehouse.warehouseId,
              actorUserId: postAuth.tenant.userId,
              actorMembershipId: postAuth.tenant.membershipId,
              reason: input.reason,
              items: input.items,
              idempotencyKey: input.idempotencyKey,
              requestFingerprint,
            }),
          );
          const summary = result.idempotentReplay
            ? `Minimum threshold update for ${postAuth.warehouse.code} already recorded for idempotencyKey "${input.idempotencyKey}".`
            : `Updated ${result.updates.length} minimum threshold(s) in ${postAuth.warehouse.code}: ${result.updates.map((u) => `${u.sku} ${u.minQtyBefore}->${u.minQtyAfter}`).join(", ")}.`;

          return {
            content: [{ type: "text", text: summary }],
            structuredContent: {
              organizationId: postAuth.tenant.orgId,
              warehouseCode: postAuth.warehouse.code,
              idempotentReplay: result.idempotentReplay,
              updates: result.updates,
              summary,
            },
          };
        } catch (error) {
          return handleTenantToolError(
            postAuth.tenant,
            "update_warehouse_minimums",
            "Could not update warehouse minimums right now.",
            error,
          );
        }
      },
    ),
    SCOPE_WRITE,
  );

  requireToolScope(
    server.registerTool(
      "record_stock_movement",
      {
        title: "Record Stock Movement",
        description:
          "Use the numbered paper voucher as idempotencyKey. A manager must authorizeOnly first. A different writer records dispatch, or a supervisor/manager records receipt, in an assigned write-enabled warehouse. Never bypasses correction approvals (use request_stock_correction for spoilage, damage, write-offs, or count adjustments). Requires confirmation.",
        inputSchema: recordStockMovementInputSchema,
        outputSchema: z.union([
          z.object({authorizedVoucher:z.string(),summary:z.string()}),
          recordStockMovementOutputSchema,
          confirmationRequiredOutputSchema,
        ]),
        annotations: {
          title: "Record Stock Movement",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async (input, ctx) => {
        const writeAuth = await requireWriteCallerForTool();
        if (!writeAuth.ok) return writeAuth.response;

        const env = getRuntimeEnv();
        const preAuth = await authorizeWarehouseAction({
          env,
          caller: writeAuth.caller,
          warehouseIdOrCode: input.warehouseCode,
          accessMode: "write",
        });
        if (!preAuth.ok) return toolError(preAuth.reason);

        const caller = preAuth.tenant;
        const boundArgs = {
          callerMembershipId: caller.membershipId,
          effectiveRole: preAuth.decision.effectiveRole,
          warehouseId: preAuth.warehouse.warehouseId,
          sku: input.sku,
          authorizeOnly:input.authorizeOnly,
          movementKind: input.movementKind,
          qty: input.qty,
          reason: input.reason,
          idempotencyKey: input.idempotencyKey ?? null,
        };
        const key=input.idempotencyKey;
        if (!key) return toolError("Provide the reviewed voucher number as idempotencyKey. Use request_stock_correction for adjustments and losses.");
        if (input.authorizeOnly && caller.role!=="admin") return toolError("Only a manager can issue vouchers.");
        if (input.movementKind==="manual_receipt" && boundArgs.effectiveRole==="staff") return toolError("Supervisor or manager required.");
        const gate = await requireConfirmation({
          caller,
          ctx,
          tool: "record_stock_movement",
          boundArgs,
          summary: `${input.authorizeOnly?"Authorize paper voucher":"Record against voucher"} ${key}: ${input.movementKind} of ${input.qty} ${input.sku} in ${preAuth.warehouse.code} (reason: "${input.reason}")?`,
          typedValue: input.sku,
          typedNoun: "the SKU shown above",
          confirmationToken: input.confirmationToken,
          confirmation: input.confirmation,
        });
        if (!gate.confirmed) return gate.response;


        const postAuth = await authorizeWarehouseAction({
          env,
          caller,
          warehouseIdOrCode: input.warehouseCode,
          accessMode: "write",
        });
        if (!postAuth.ok) return toolError(postAuth.reason);
        if (postAuth.tenant.membershipId !== caller.membershipId || postAuth.decision.effectiveRole!==boundArgs.effectiveRole || postAuth.warehouse.warehouseId!==boundArgs.warehouseId) {
          return toolError(
            "Your membership changed after confirmation; request a fresh confirmation.",
          );
        }

        try {
          const requestFingerprint = await fingerprintPayload(boundArgs);
          if (input.authorizeOnly) {
            await withTenantDb(env,postAuth.tenant,tx=>authorizeVoucher(tx,{
              ...input,orgId:caller.orgId,warehouseId:boundArgs.warehouseId,idempotencyKey:key
            },caller.userId,caller.membershipId));
            const summary="Voucher authorized for 24 hours. A different writer must confirm the exact movement. No stock changed.";
            return {content:[{type:"text",text:summary}],structuredContent:{authorizedVoucher:key,summary}};
          }
          const result = await withTenantDb(env, postAuth.tenant, (tx) =>
            recordManualStockMovementInDb(tx, {
              actorRole:postAuth.decision.effectiveRole,
              verifyReviewer:async(user,membership)=>Boolean(await env.AUTH_DB.prepare(
                "SELECT 1 FROM member WHERE organizationId=? AND userId=? AND id=? AND role='admin'"
              ).bind(caller.orgId,user,membership).first()),
              orgId: postAuth.tenant.orgId,
              warehouseId: postAuth.warehouse.warehouseId,
              sku: input.sku,
              movementKind: input.movementKind,
              qty: input.qty,
              reason: input.reason,
              actorUserId: postAuth.tenant.userId,
              actorMembershipId: postAuth.tenant.membershipId,
              idempotencyKey: key,
              requestFingerprint,
            }),
          );
          const summary = `${result.idempotentReplay ? "Idempotent replay: " : ""}Recorded ${input.movementKind} of ${input.qty} ${result.unitCode} (${result.sku}) in ${postAuth.warehouse.code}. Balance ${result.balanceBefore} -> ${result.balanceAfter} (movement ${result.movementId}).`;

          return {
            content: [{ type: "text", text: summary }],
            structuredContent: {
              organizationId: postAuth.tenant.orgId,
              warehouseCode: postAuth.warehouse.code,
              movementId: result.movementId,
              idempotentReplay: result.idempotentReplay,
              sku: result.sku,
              productName: result.productName,
              unitCode: result.unitCode,
              qtyDelta: result.qtyDelta,
              balanceBefore: result.balanceBefore,
              balanceAfter: result.balanceAfter,
              summary,
            },
          };
        } catch (error) {
          return handleTenantToolError(
            postAuth.tenant,
            "record_stock_movement",
            "Could not record stock movement right now.",
            error,
          );
        }
      },
    ),
    SCOPE_WRITE,
  );
}
