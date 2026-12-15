import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  authorizeWarehouseAction,
  listAuthorizedWarehousesForCaller,
} from "../access/guard";
import { canViewPurchasePrices } from "../access/rules";
import {
  DEFAULT_COMPANY_INVENTORY_SETTINGS,
  getCompanySettingsFromDb,
  getWarehouseInDb,
} from "../db/access";
import {
  confirmReceiptInDb,
  createWarehouseTransferInDb,
  getReorderCandidatesFromDb,
  listProductsFromDb,
  listSuppliersFromDb,
  resolveReceiptTargetWarehouseFromDb,
} from "../db/inventory";
import { addDaysToDateStr, getLocalDateTimeParts } from "../inventory/calendar";
import { formatUnitQuantity, visiblePkrOrNull } from "../inventory/money";
import { buildTransferSuggestionView } from "../inventory/redaction";
import {
  confirmationInputFields,
  confirmationRequiredOutputSchema,
  requireConfirmation,
} from "../security/confirmations";
import { requireToolScope, SCOPE_READ, SCOPE_WRITE } from "../security/scopes";
import { withTenantDb } from "../tenant/router";
import { WIDGET_URIS } from "../widgets/registry";
import {
  signalTrackedWorkflow,
  startTrackedWorkflowForEntity,
} from "../workflows/service";
import {
  getRuntimeEnv,
  handleTenantToolError,
  requireReadCallerForTool,
  requireWriteCallerForTool,
  toolError,
} from "./context";
import {
  entityCodeSchema,
  fingerprintPayload,
  idempotencyKeySchema,
  isoDateSchema,
  referenceCodeSchema,
  skuSchema,
  warehouseCodeSchema,
} from "./schemas";

const openReorderFormInputSchema = z.strictObject({
  warehouseCode: warehouseCodeSchema.optional(),
  sku: skuSchema.optional(),
  supplierCode: entityCodeSchema.optional(),
  requestedQty: z.number().positive().optional(),
});

const openReorderFormOutputSchema = z.object({
  organizationId: z.string(),
  warehouseCode: z.string(),
  warehouseName: z.string(),
  effectiveRole: z.enum(["staff", "supervisor", "manager"]),
  priceVisibility: z.enum(["visible", "redacted_for_staff"]),
  canWriteToDestination: z.boolean(),
  poManagerThresholdPkr: z.number().int().positive().nullable(),
  authorizedWarehouses: z.array(
    z.object({
      warehouseCode: z.string(),
      warehouseName: z.string(),
      canWrite: z.boolean(),
    }),
  ),
  products: z.array(
    z.object({
      sku: z.string(),
      productName: z.string(),
      unitCode: z.string(),
      decimalPlaces: z.number().int(),
    }),
  ),
  suppliers: z.array(
    z.object({
      code: z.string(),
      name: z.string(),
      leadTimeDays: z.number().int(),
      products: z.array(
        z.object({
          sku: z.string(),
          agreedUnitPricePkr: z.number().nullable(),
          minOrderQty: z.number(),
          isPreferred: z.boolean(),
        }),
      ),
    }),
  ),
  prefill: z.object({
    warehouseCode: z.string(),
    supplierCode: z.string().nullable(),
    dueDate: z.string(),
    lines: z.array(
      z.object({
        sku: z.string(),
        qty: z.number(),
      }),
    ),
  }),
  items: z.array(
    z.object({
      sku: z.string(),
      productName: z.string(),
      unitCode: z.string(),
      decimalPlaces: z.number().int(),
      qtyOnHand: z.number(),
      qtyInTransitIn: z.number(),
      minQty: z.number(),
      shortfallQty: z.number(),
      preferredSupplierCode: z.string().nullable(),
      preferredSupplierName: z.string().nullable(),
      preferredUnitPricePkr: z.number().nullable(),
      internalTransferRecommended: z.boolean(),
      sourceDetailsVisible: z.boolean(),
      sourceWarehouseCode: z.string().nullable(),
      sourceWarehouseName: z.string().nullable(),
      sourceSpareQty: z.number().nullable(),
      suggestedTransferQty: z.number().nullable(),
      guidance: z.string(),
    }),
  ),
  summary: z.string(),
});

const createTransferInputSchema = z.strictObject({
  sourceWarehouseCode: warehouseCodeSchema,
  destWarehouseCode: warehouseCodeSchema,
  lines: z
    .array(
      z.strictObject({
        sku: skuSchema,
        qty: z.number().positive(),
      }),
    )
    .min(1)
    .max(30),
  agreedArrivalDate: isoDateSchema
    .optional()
    .describe(
      "Optional later arrival date (YYYY-MM-DD) beyond the next-working-day 6 PM Asia/Karachi cutoff.",
    ),
  note: z.string().trim().max(240).optional(),
  idempotencyKey: idempotencyKeySchema.optional(),
  ...confirmationInputFields,
});

const createTransferOutputSchema = z.object({
  organizationId: z.string(),
  transferId: z.string(),
  transferNumber: z.string(),
  sourceWarehouseCode: z.string(),
  destWarehouseCode: z.string(),
  status: z.string(),
  expectedArrivalAt: z.string(),
  agreedLaterArrival: z.boolean(),
  idempotentReplay: z.boolean(),
  lines: z.array(
    z.object({
      sku: z.string(),
      productName: z.string(),
      unitCode: z.string(),
      qtyDispatched: z.number(),
    }),
  ),
  summary: z.string(),
});

const confirmReceiptInputSchema = z.strictObject({
  targetType: z.enum(["transfer", "purchase_order"]),
  targetIdOrNumber: referenceCodeSchema,
  lines: z
    .array(
      z
        .strictObject({
          sku: skuSchema,
          usableQty: z.number().nonnegative().default(0),
          damagedQty: z.number().nonnegative().optional().default(0),
          shortageQty: z.number().nonnegative().optional().default(0),
          damageOrShortageNote: z.string().trim().max(240).optional(),
        })
        .refine((l) => l.usableQty + l.damagedQty + l.shortageQty > 0, {
          message:
            "Each receipt line must report a positive usableQty, damagedQty, or shortageQty.",
        }),
    )
    .min(1)
    .max(50),
  referenceNote: z.string().trim().max(240).optional(),
  idempotencyKey: idempotencyKeySchema.optional(),
  ...confirmationInputFields,
});

const confirmReceiptOutputSchema = z.object({
  organizationId: z.string(),
  receiptId: z.string(),
  targetType: z.enum(["transfer", "purchase_order"]),
  targetNumber: z.string(),
  destWarehouseCode: z.string(),
  status: z.string(),
  idempotentReplay: z.boolean(),
  lines: z.array(
    z.object({
      sku: z.string(),
      productName: z.string(),
      unitCode: z.string(),
      usableQty: z.number(),
      damagedQty: z.number(),
      shortageQty: z.number(),
      remainingOpenQty: z.number(),
    }),
  ),
  summary: z.string(),
});

export function registerTransferAndReceiptTools(server: McpServer): void {
  requireToolScope(
    registerAppTool(
      server,
      "open_reorder_form",
      {
        title: "Reorder & Transfer Plan Form",
        description:
          "Prepare a reorder plan or supplier purchase order for a warehouse. Checks spare stock in other authorized warehouses for internal transfers first (without exposing unauthorized warehouses or moving stock automatically), loads suppliers and active SKUs, highlights PKR 50,000+ manager approval to authorized reviewers (prices hidden for staff), and hands off to create_purchase_order via explicit user confirmation. Opens the Reorder Form widget and gives plain-text manual steps.",
        inputSchema: openReorderFormInputSchema,
        outputSchema: openReorderFormOutputSchema,
        annotations: {
          title: "Reorder & Transfer Plan Form",
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        _meta: {
          ui: {
            resourceUri: WIDGET_URIS.reorderForm,
          },
        },
      },
      async (input) => {
        const readAuth = await requireReadCallerForTool();
        if (!readAuth.ok) return readAuth.response;

        const env = getRuntimeEnv();
        const accessible = await listAuthorizedWarehousesForCaller({
          env,
          caller: readAuth.caller,
          accessMode: "read",
        });
        if (!accessible.ok) return toolError(accessible.reason);
        if (accessible.warehouses.length === 0) {
          return toolError(
            "You have no assigned warehouses in this company. Ask a manager for warehouse access before planning a reorder.",
          );
        }

        const defaultWarehouse =
          accessible.warehouses.find((w) => w.warehouse.isPilot && w.decision.canWrite) ??
          accessible.warehouses.find((w) => w.decision.canWrite) ??
          accessible.warehouses[0]!;

        const destAuth = await authorizeWarehouseAction({
          env,
          caller: accessible.tenant,
          warehouseIdOrCode: input.warehouseCode ?? defaultWarehouse.warehouse.code,
          accessMode: "read",
        });
        if (!destAuth.ok) return toolError(destAuth.reason);

        const accessibleIds = new Set(
          accessible.warehouses.map((w) => w.warehouse.warehouseId),
        );
        const authorizedWarehouses = accessible.warehouses.map((w) => ({
          warehouseCode: w.warehouse.code,
          warehouseName: w.warehouse.name,
          canWrite: w.decision.canWrite,
        }));

        try {
          const loaded = await withTenantDb(env, destAuth.tenant, async (tx) => {
            const [candidates, suppliers, products, settings] = await Promise.all([
              getReorderCandidatesFromDb(
                tx,
                destAuth.tenant.orgId,
                destAuth.warehouse.warehouseId,
                input.sku,
              ),
              listSuppliersFromDb(tx, destAuth.tenant.orgId),
              listProductsFromDb(tx, destAuth.tenant.orgId),
              getCompanySettingsFromDb(tx, destAuth.tenant.orgId),
            ]);
            return {
              candidates,
              suppliers,
              products,
              settings: settings ?? {
                ...DEFAULT_COMPANY_INVENTORY_SETTINGS,
                orgId: destAuth.tenant.orgId,
                updatedAt: null,
              },
            };
          });

          const role = destAuth.decision.effectiveRole;
          const showPrices = canViewPurchasePrices(role);
          const priceVisibility = showPrices ? "visible" : "redacted_for_staff";
          const items = loaded.candidates.map((c) => {
            const shortfallQty = formatUnitQuantity(c.shortfallMillis, c.decimalPlaces);
            const suggestion = buildTransferSuggestionView({
              sku: c.sku,
              productName: c.productName,
              unitCode: c.unitCode,
              decimalPlaces: c.decimalPlaces,
              shortfallQty,
              bestSource: c.bestSource
                ? {
                    warehouseId: c.bestSource.warehouseId,
                    warehouseCode: c.bestSource.warehouseCode,
                    warehouseName: c.bestSource.warehouseName,
                    spareQty: formatUnitQuantity(
                      c.bestSource.spareQtyMillis,
                      c.decimalPlaces,
                    ),
                    suggestedQty: formatUnitQuantity(
                      c.bestSource.suggestedQtyMillis,
                      c.decimalPlaces,
                    ),
                  }
                : null,
              accessibleWarehouseIds: accessibleIds,
            });
            return {
              sku: c.sku,
              productName: c.productName,
              unitCode: c.unitCode,
              decimalPlaces: c.decimalPlaces,
              qtyOnHand: formatUnitQuantity(c.qtyOnHandMillis, c.decimalPlaces),
              qtyInTransitIn: formatUnitQuantity(
                c.qtyInTransitInMillis,
                c.decimalPlaces,
              ),
              minQty: formatUnitQuantity(c.minQtyMillis, c.decimalPlaces),
              shortfallQty,
              preferredSupplierCode: c.preferredSupplierCode,
              preferredSupplierName: c.preferredSupplierName,
              preferredUnitPricePkr: visiblePkrOrNull(
                role,
                c.preferredUnitPricePaisa,
              ),
              internalTransferRecommended: suggestion.internalTransferRecommended,
              sourceDetailsVisible: suggestion.sourceDetailsVisible,
              sourceWarehouseCode: suggestion.sourceWarehouseCode,
              sourceWarehouseName: suggestion.sourceWarehouseName,
              sourceSpareQty: suggestion.sourceSpareQty,
              suggestedTransferQty: suggestion.suggestedTransferQty,
              guidance: suggestion.guidance,
            };
          });

          const supplierList = loaded.suppliers.map((s) => ({
            code: s.code,
            name: s.name,
            leadTimeDays: s.leadTimeDays,
            products: s.products
              .filter((p) => p.active)
              .map((p) => ({
                sku: p.sku,
                agreedUnitPricePkr: visiblePkrOrNull(role, p.agreedUnitPricePaisa),
                minOrderQty: formatUnitQuantity(p.minOrderQtyMillis, p.decimalPlaces),
                isPreferred: p.isPreferred,
              })),
          }));

          const productList = loaded.products.map((p) => ({
            sku: p.sku,
            productName: p.name,
            unitCode: p.unitCode,
            decimalPlaces: p.decimalPlaces,
          }));

          const preferredSupplier =
            (input.supplierCode &&
              supplierList.find((s) => s.code === input.supplierCode)?.code) ||
            items.find((i) => i.preferredSupplierCode)?.preferredSupplierCode ||
            supplierList[0]?.code ||
            null;

          const todayLocal = getLocalDateTimeParts(
            Date.now(),
            loaded.settings.timezone,
          ).dateStr;
          const defaultDueDate = addDaysToDateStr(todayLocal, 3);

          const prefillLines: Array<{ sku: string; qty: number }> = [];
          if (input.sku) {
            const matchedCandidate = items.find((i) => i.sku === input.sku);
            prefillLines.push({
              sku: input.sku,
              qty:
                input.requestedQty ??
                (matchedCandidate && matchedCandidate.shortfallQty > 0
                  ? matchedCandidate.shortfallQty
                  : 1),
            });
          } else {
            for (const c of items.slice(0, 5)) {
              prefillLines.push({
                sku: c.sku,
                qty: c.shortfallQty > 0 ? c.shortfallQty : 1,
              });
            }
            if (prefillLines.length === 0 && productList[0]) {
              prefillLines.push({
                sku: productList[0].sku,
                qty: input.requestedQty ?? 1,
              });
            }
          }

          const textLines = items.map(
            (item) =>
              `- ${item.sku} (${item.productName}): on hand ${item.qtyOnHand}/${item.minQty} ${item.unitCode} -> ${item.guidance}`,
          );
          const manualStep = destAuth.decision.canWrite
            ? `Manual next step: review lines and ask to run create_purchase_order for ${destAuth.warehouse.code} (due ${defaultDueDate}) with explicit confirmation.`
            : `Read-only access on ${destAuth.warehouse.code}: ask a manager or write-enabled user to submit create_purchase_order or an internal transfer.`;
          const summary =
            (items.length === 0
              ? `No low-stock reorder candidates in ${destAuth.warehouse.code}. `
              : `Reorder plan for ${destAuth.warehouse.code} (${items.length} item(s)):\n${textLines.join("\n")}\n`) +
            manualStep;

          return {
            content: [{ type: "text", text: summary }],
            structuredContent: {
              organizationId: destAuth.tenant.orgId,
              warehouseCode: destAuth.warehouse.code,
              warehouseName: destAuth.warehouse.name,
              effectiveRole: role,
              priceVisibility,
              canWriteToDestination: destAuth.decision.canWrite,
              poManagerThresholdPkr: showPrices
                ? loaded.settings.poManagerThresholdPkr
                : null,
              authorizedWarehouses,
              products: productList,
              suppliers: supplierList,
              prefill: {
                warehouseCode: destAuth.warehouse.code,
                supplierCode: preferredSupplier,
                dueDate: defaultDueDate,
                lines: prefillLines,
              },
              items,
              summary,
            },
          };
        } catch (error) {
          return handleTenantToolError(
            destAuth.tenant,
            "open_reorder_form",
            "Could not build reorder suggestions right now.",
            error,
          );
        }
      },
    ),
    SCOPE_READ,
  );

  requireToolScope(
    server.registerTool(
      "create_warehouse_transfer",
      {
        title: "Dispatch Warehouse Transfer",
        description:
          "Dispatch stock from an authorized write-enabled source warehouse to another active warehouse in the same company. Deducts source once into destination in-transit and sets the missing-receipt cutoff (next working day 6 PM Asia/Karachi excluding holidays, or an agreed later arrival date). Requires confirmation.",
        inputSchema: createTransferInputSchema,
        outputSchema: z.union([
          createTransferOutputSchema,
          confirmationRequiredOutputSchema,
        ]),
        annotations: {
          title: "Dispatch Warehouse Transfer",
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
        const sourceAuth = await authorizeWarehouseAction({
          env,
          caller: writeAuth.caller,
          warehouseIdOrCode: input.sourceWarehouseCode,
          accessMode: "write",
        });
        if (!sourceAuth.ok) return toolError(sourceAuth.reason);

        const destWarehouse = await withTenantDb(env, sourceAuth.tenant, (tx) =>
          getWarehouseInDb(tx, sourceAuth.tenant.orgId, input.destWarehouseCode),
        );
        if (!destWarehouse || !destWarehouse.active) {
          return toolError(
            `Active destination warehouse "${input.destWarehouseCode}" was not found in your company.`,
          );
        }
        if (destWarehouse.warehouseId === sourceAuth.warehouse.warehouseId) {
          return toolError("Source and destination warehouses must be different.");
        }

        const caller = sourceAuth.tenant;
        const boundArgs = {
          callerMembershipId: caller.membershipId,
          effectiveRole: sourceAuth.decision.effectiveRole,
          sourceWarehouseId: sourceAuth.warehouse.warehouseId,
          destWarehouseId: destWarehouse.warehouseId,
          lines: input.lines,
          agreedArrivalDate: input.agreedArrivalDate ?? null,
          note: input.note ?? null,
          idempotencyKey: input.idempotencyKey ?? null,
        };

        const gate = await requireConfirmation({
          caller,
          ctx,
          tool: "create_warehouse_transfer",
          boundArgs,
          summary: `Dispatch transfer from ${sourceAuth.warehouse.code} to ${destWarehouse.code} (${input.lines.map((l) => `${l.sku} x ${l.qty}`).join(", ")})?`,
          typedValue: sourceAuth.warehouse.code,
          typedNoun: "the source warehouse code shown above",
          confirmationToken: input.confirmationToken,
          confirmation: input.confirmation,
        });
        if (!gate.confirmed) return gate.response;


        const postAuth = await authorizeWarehouseAction({
          env,
          caller,
          warehouseIdOrCode: input.sourceWarehouseCode,
          accessMode: "write",
        });
        if (!postAuth.ok) return toolError(postAuth.reason);
        if (postAuth.tenant.membershipId !== caller.membershipId) {
          return toolError(
            "Company membership changed after confirmation; request a fresh confirmation.",
          );
        }

        try {
          const requestFingerprint = await fingerprintPayload(boundArgs);
          const created = await withTenantDb(env, postAuth.tenant, (tx) =>
            createWarehouseTransferInDb(tx, {
              orgId: postAuth.tenant.orgId,
              sourceWarehouseId: postAuth.warehouse.warehouseId,
              sourceWarehouseCode: postAuth.warehouse.code,
              destWarehouseId: destWarehouse.warehouseId,
              destWarehouseCode: destWarehouse.code,
              lines: input.lines,
              agreedArrivalDate: input.agreedArrivalDate,
              note: input.note,
              actorUserId: postAuth.tenant.userId,
              actorMembershipId: postAuth.tenant.membershipId,
              idempotencyKey: input.idempotencyKey,
              requestFingerprint,
            }),
          );

          // A confirmed same-key retry also repairs interrupted tracking.
          const tracking = await startTrackedWorkflowForEntity({
            env,
            caller: postAuth.tenant,
            workflowKind: "transfer_receipt_monitor",
            entityId: created.transferId,
            entityNumber: created.transferNumber,
            warehouseId: destWarehouse.warehouseId,
            initialStatus: "waiting_delivery",
            deadlineIso: new Date(created.expectedArrivalAt).toISOString(),
          });

          const summary = (`${created.idempotentReplay ? "Idempotent replay: " : ""}Dispatched transfer ${created.transferNumber} (${postAuth.warehouse.code} -> ${destWarehouse.code}), missing-receipt cutoff ${created.expectedArrivalAt}.`) +
            (tracking.launched ? "" : input.idempotencyKey
              ? " Reminder launch unconfirmed. Check get_workflow_status and retry with the same key."
              : " Reminder launch unconfirmed. Check get_workflow_status manually. Do not resubmit.");
          return {
            content: [{ type: "text", text: summary }],
            structuredContent: {
              organizationId: postAuth.tenant.orgId,
              transferId: created.transferId,
              transferNumber: created.transferNumber,
              sourceWarehouseCode: postAuth.warehouse.code,
              destWarehouseCode: destWarehouse.code,
              status: created.status,
              expectedArrivalAt: created.expectedArrivalAt,
              agreedLaterArrival: created.agreedLaterArrival,
              idempotentReplay: created.idempotentReplay,
              lines: created.lines.map((l) => ({
                sku: l.sku,
                productName: l.productName,
                unitCode: l.unitCode,
                qtyDispatched: l.qtyDispatched,
              })),
              summary,
            },
          };
        } catch (error) {
          return handleTenantToolError(
            postAuth.tenant,
            "create_warehouse_transfer",
            "Could not dispatch warehouse transfer right now.",
            error,
          );
        }
      },
    ),
    SCOPE_WRITE,
  );

  requireToolScope(
    server.registerTool(
      "confirm_receipt",
      {
        title: "Confirm Transfer or Purchase Order Receipt",
        description:
          "Confirm full or partial receipt of a warehouse transfer or approved purchase order at the destination warehouse (Supervisor with write access at destination or Manager only). Adds usable units to stock and preserves damaged/shortage counts visibly without granting source warehouse access.",
        inputSchema: confirmReceiptInputSchema,
        outputSchema: z.union([
          confirmReceiptOutputSchema,
          confirmationRequiredOutputSchema,
        ]),
        annotations: {
          title: "Confirm Transfer or Purchase Order Receipt",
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
        let target: Awaited<ReturnType<typeof resolveReceiptTargetWarehouseFromDb>>;
        try {
          target = await withTenantDb(env, writeAuth.caller, (tx) =>
            resolveReceiptTargetWarehouseFromDb(
              tx,
              writeAuth.caller.orgId,
              input.targetType,
              input.targetIdOrNumber,
            ),
          );
        } catch (error) {
          return handleTenantToolError(
            writeAuth.caller,
            "confirm_receipt",
            "Could not look up receipt target right now.",
            error,
          );
        }
        if (!target) {
          return toolError(
            `${input.targetType === "transfer" ? "Transfer" : "Purchase order"} "${input.targetIdOrNumber}" was not found in your company.`,
          );
        }

        const destAuth = await authorizeWarehouseAction({
          env,
          caller: writeAuth.caller,
          warehouseIdOrCode: target.destWarehouseId,
          accessMode: "write",
        });
        if (!destAuth.ok) return toolError(destAuth.reason);

        const role = destAuth.decision.effectiveRole;
        if (role !== "supervisor" && role !== "manager") {
          return toolError(
            "Only supervisors (with write access at the destination warehouse) or managers may confirm delivery receipts.",
          );
        }

        const caller = destAuth.tenant;
        const boundArgs = {
          callerMembershipId: caller.membershipId,
          effectiveRole: role,
          targetType: input.targetType,
          version:target.version,
          targetId: target.id,
          destWarehouseId: destAuth.warehouse.warehouseId,
          lines: input.lines,
          referenceNote: input.referenceNote ?? null,
          idempotencyKey: input.idempotencyKey ?? null,
        };
        const gate = await requireConfirmation({
          caller,
          ctx,
          tool: "confirm_receipt",
          boundArgs,
          summary: `Confirm ${input.targetType} receipt for ${target.number} into ${destAuth.warehouse.code} (${input.lines.map((l) => `${l.sku}: ${l.usableQty} usable, ${l.damagedQty} damaged, ${l.shortageQty} short`).join("; ")})?`,
          typedValue: target.number,
          typedNoun: "the order or transfer number shown above",
          confirmationToken: input.confirmationToken,
          confirmation: input.confirmation,
        });
        if (!gate.confirmed) return gate.response;


        const postAuth = await authorizeWarehouseAction({
          env,
          caller,
          warehouseIdOrCode: target.destWarehouseId,
          accessMode: "write",
        });
        if (!postAuth.ok) return toolError(postAuth.reason);
        if (
          postAuth.tenant.membershipId !== caller.membershipId ||
          (postAuth.decision.effectiveRole !== "supervisor" &&
            postAuth.decision.effectiveRole !== "manager")
        ) {
          return toolError(
            "Your membership, role, or destination warehouse access changed after confirmation; request a fresh confirmation.",
          );
        }

        try {
          const requestFingerprint = await fingerprintPayload({...boundArgs,version:undefined});
          const recorded = await withTenantDb(env, postAuth.tenant, (tx) =>
            confirmReceiptInDb(tx, {
              actorRole:postAuth.decision.effectiveRole, version:target.version,
              orgId: postAuth.tenant.orgId,
              targetType: input.targetType,
              targetIdOrNumber: target.id,
              warehouseId: postAuth.warehouse.warehouseId,
              referenceNote: input.referenceNote,
              lines: input.lines,
              actorUserId: postAuth.tenant.userId,
              actorMembershipId: postAuth.tenant.membershipId,
              idempotencyKey: input.idempotencyKey,
              requestFingerprint,
            }),
          );

          if (!recorded.idempotentReplay) {
            await signalTrackedWorkflow({
              env,
              caller: postAuth.tenant,
              workflowKind:
                recorded.targetType === "purchase_order"
                  ? "purchase_order_lifecycle"
                  : "transfer_receipt_monitor",
              entityId: target.id,
              eventType:
                recorded.targetType === "purchase_order"
                  ? "po_receipt"
                  : "transfer_receipt",
              eventPayload: { status: recorded.status },
            });
          }

          const summary = recorded.idempotentReplay
            ? `Idempotent replay: Receipt for ${recorded.targetNumber} already recorded (${recorded.receiptId}).`
            : `Recorded receipt ${recorded.receiptId} for ${recorded.targetNumber} into ${postAuth.warehouse.code} (status: ${recorded.status}).`;

          return {
            content: [{ type: "text", text: summary }],
            structuredContent: {
              organizationId: postAuth.tenant.orgId,
              receiptId: recorded.receiptId,
              targetType: recorded.targetType,
              targetNumber: recorded.targetNumber,
              destWarehouseCode: postAuth.warehouse.code,
              status: recorded.status,
              idempotentReplay: recorded.idempotentReplay,
              lines: recorded.lines.map((l) => ({
                sku: l.sku,
                productName: l.productName,
                unitCode: l.unitCode,
                usableQty: l.usableQty,
                damagedQty: l.damagedQty,
                shortageQty: l.shortageQty,
                remainingOpenQty: l.remainingOpenQty,
              })),
              summary,
            },
          };
        } catch (error) {
          return handleTenantToolError(
            postAuth.tenant,
            "confirm_receipt",
            "Could not confirm receipt right now.",
            error,
          );
        }
      },
    ),
    SCOPE_WRITE,
  );
}
