import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { authorizeWarehouseAction } from "../access/guard";
import { evaluateCorrectionApprovalPolicy } from "../access/rules";
import {
  DEFAULT_COMPANY_INVENTORY_SETTINGS,
  getCompanySettingsFromDb,
} from "../db/access";
import {
  decideStockCorrectionInDb,
  getPreferredProductPricePaisaFromDb,
  getProductBySkuFromDb,
  getStockCorrectionFromDb,
  listWarehouseStockFromDb,
  requestStockCorrectionInDb,
} from "../db/inventory";
import {
  formatDbQuantity,
  formatUnitQuantity,
  parseUnitQuantityMillis,
  visiblePkrOrNull,
  visiblePkrText,
} from "../inventory/money";
import {
  confirmationInputFields,
  confirmationRequiredOutputSchema,
  requireConfirmation,
} from "../security/confirmations";
import { requireToolScope, SCOPE_WRITE } from "../security/scopes";
import { withTenantDb } from "../tenant/router";
import {
  signalTrackedWorkflow,
  startTrackedWorkflowForEntity,
} from "../workflows/service";
import {
  getRuntimeEnv,
  handleTenantToolError,
  requireWriteCallerForTool,
  toolError,
} from "./context";
import {
  fingerprintPayload,
  idempotencyKeySchema,
  reasonTextSchema,
  referenceCodeSchema,
  skuSchema,
  warehouseCodeSchema,
} from "./schemas";

const requestCorrectionInputSchema = z.strictObject({
  warehouseCode: warehouseCodeSchema,
  sku: skuSchema,
  correctionType: z.enum([
    "count_adjustment",
    "spoilage",
    "write_off",
    "damage",
  ]),
  targetQty: z.number().nonnegative(),
  reason: reasonTextSchema,
  idempotencyKey: idempotencyKeySchema.optional(),
  ...confirmationInputFields,
});

const requestCorrectionOutputSchema = z.object({
  organizationId: z.string(),
  correctionId: z.string(),
  warehouseCode: z.string(),
  idempotentReplay: z.boolean(),
  sku: z.string(),
  productName: z.string(),
  unitCode: z.string(),
  recordedQtyBefore: z.number(),
  targetQty: z.number(),
  qtyDelta: z.number(),
  absUnits: z.number(),
  estimatedValuePkr: z.number().nullable(),
  requiresManager: z.boolean(),
  status: z.string(),
  summary: z.string(),
});

const approveCorrectionInputSchema = z.strictObject({
  correctionId: referenceCodeSchema,
  decision: z.enum(["approve", "reject"]).optional().default("approve"),
  decisionNote: z.string().trim().max(240).optional(),
  ...confirmationInputFields,
});

const approveCorrectionOutputSchema = z.object({
  organizationId: z.string(),
  correctionId: z.string(),
  warehouseCode: z.string(),
  sku: z.string(),
  status: z.enum(["approved", "rejected"]),
  qtyDelta: z.number(),
  balanceBefore: z.number().nullable(),
  balanceAfter: z.number().nullable(),
  estimatedValuePkr: z.number().nullable(),
  movementId: z.string().nullable(),
  summary: z.string(),
});

export function registerCorrectionTools(server: McpServer): void {
  requireToolScope(
    server.registerTool(
      "request_stock_correction",
      {
        title: "Request Stock Correction",
        description:
          "Request a physical count adjustment, spoilage, damage, or write-off for a product in an assigned write-enabled warehouse. Requires confirmation and separate supervisor/manager approval (supervisors up to company limits AND active agreed price; larger or unpriced items escalate permanently to a manager).",
        inputSchema: requestCorrectionInputSchema,
        outputSchema: z.union([
          requestCorrectionOutputSchema,
          confirmationRequiredOutputSchema,
        ]),
        annotations: {
          title: "Request Stock Correction",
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

        let snapshot: {
          productId: string;
          sku: string;
          unitCode: string;
          decimalPlaces: number;
          qtyBeforeMillis: bigint;
          targetMillis: bigint;
          unitPricePaisa: bigint | null;
        };
        try {
          snapshot = await withTenantDb(env, caller, async (tx) => {
            const prod = await getProductBySkuFromDb(
              tx,
              caller.orgId,
              input.sku,
            );
            if (!prod || !prod.active) {
              throw new Error(`NOT_FOUND:${input.sku}`);
            }
            const targetMillis = parseUnitQuantityMillis(
              input.targetQty,
              prod.decimalPlaces,
              `Target quantity for ${prod.sku}`,
            );
            const stock = await listWarehouseStockFromDb(
              tx,
              caller.orgId,
              [preAuth.warehouse.warehouseId],
              { search: prod.sku },
            );
            const matched = stock.find((s) => s.productId === prod.productId);
            const qtyBeforeMillis = matched ? matched.qtyOnHandMillis : 0n;
            const pref = await getPreferredProductPricePaisaFromDb(
              tx,
              caller.orgId,
              prod.productId,
            );
            return {
              productId: prod.productId,
              sku: prod.sku,
              unitCode: prod.unitCode,
              decimalPlaces: prod.decimalPlaces,
              qtyBeforeMillis,
              targetMillis,
              unitPricePaisa: pref ? pref.unitPricePaisa : null,
            };
          });
        } catch (error) {
          if (error instanceof Error && error.message.startsWith("NOT_FOUND:")) {
            return toolError(`Active product SKU "${input.sku}" was not found.`);
          }
          return handleTenantToolError(
            caller,
            "request_stock_correction",
            "Could not prepare stock correction right now.",
            error,
          );
        }

        const boundArgs = {
          callerMembershipId: caller.membershipId,
          effectiveRole: preAuth.decision.effectiveRole,
          warehouseId: preAuth.warehouse.warehouseId,
          productId: snapshot.productId,
          correctionType: input.correctionType,
          recordedQtyBeforeMillis: formatDbQuantity(snapshot.qtyBeforeMillis),
          targetQtyMillis: formatDbQuantity(snapshot.targetMillis),
          unitPricePaisa:
            snapshot.unitPricePaisa !== null
              ? snapshot.unitPricePaisa.toString()
              : null,
          reason: input.reason,
          idempotencyKey: input.idempotencyKey ?? null,
        };

        const qtyBeforeDisplay = formatUnitQuantity(
          snapshot.qtyBeforeMillis,
          snapshot.decimalPlaces,
        );
        const targetDisplay = formatUnitQuantity(
          snapshot.targetMillis,
          snapshot.decimalPlaces,
        );
        const gate = await requireConfirmation({
          caller,
          ctx,
          tool: "request_stock_correction",
          boundArgs,
          summary: `Submit ${input.correctionType} request for ${snapshot.sku} in ${preAuth.warehouse.code} (current ${qtyBeforeDisplay} -> target ${targetDisplay} ${snapshot.unitCode}, reason: "${input.reason}")?`,
          typedValue: snapshot.sku,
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
        if (
          postAuth.tenant.membershipId !== caller.membershipId ||
          postAuth.decision.effectiveRole !== preAuth.decision.effectiveRole
        ) {
          return toolError(
            "Company membership or role changed after confirmation; request a fresh confirmation.",
          );
        }

        try {
          // Canonical request fingerprint excludes mutable live stock/price so idempotent replays still succeed cleanly.
          const requestFingerprint = await fingerprintPayload({
            warehouseId: postAuth.warehouse.warehouseId,
            productId: snapshot.productId,
            correctionType: input.correctionType,
            targetQtyMillis: formatDbQuantity(snapshot.targetMillis),
            reason: input.reason,
            idempotencyKey: input.idempotencyKey ?? null,
          });
          const created = await withTenantDb(env, postAuth.tenant, (tx) =>
            requestStockCorrectionInDb(tx, {
              orgId: postAuth.tenant.orgId,
              warehouseId: postAuth.warehouse.warehouseId,
              sku: input.sku,
              correctionType: input.correctionType,
              targetQty: input.targetQty,
              reason: input.reason,
              confirmedSnapshot: {
                productId: snapshot.productId,
                warehouseId: preAuth.warehouse.warehouseId,
                expectedQtyBeforeMillis: snapshot.qtyBeforeMillis,
                expectedUnitPricePaisa: snapshot.unitPricePaisa,
              },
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
            workflowKind: "correction_escalation",
            entityId: created.correctionId,
            entityNumber: created.correctionId,
            warehouseId: postAuth.warehouse.warehouseId,
            initialStatus: "waiting_approval",
            deadlineIso: new Date(
              Date.now() + 7 * 24 * 60 * 60 * 1000,
            ).toISOString(),
          });
          const role = postAuth.decision.effectiveRole;
          const estimatedValuePkr = visiblePkrOrNull(
            role,
            created.estimatedValuePaisa,
          );
          const valueNote =
            role === "staff"
              ? ""
              : ` | valuation: ${visiblePkrText(role, created.estimatedValuePaisa)}`;
          const summary = (`${created.idempotentReplay ? "Idempotent replay: " : ""}Submitted correction ${created.correctionId} for ${created.sku} in ${postAuth.warehouse.code} (${created.recordedQtyBefore} -> ${created.targetQty} ${created.unitCode}, delta ${created.qtyDelta}${valueNote}; requires ${created.requiresManager ? "manager" : "supervisor or manager"} approval).`) +
            (tracking.launched ? "" : input.idempotencyKey
              ? " Reminder launch unconfirmed. Check get_workflow_status and retry with the same key."
              : " Reminder launch unconfirmed. Check get_workflow_status manually. Do not resubmit.");

          return {
            content: [{ type: "text", text: summary }],
            structuredContent: {
              organizationId: postAuth.tenant.orgId,
              correctionId: created.correctionId,
              warehouseCode: postAuth.warehouse.code,
              idempotentReplay: created.idempotentReplay,
              sku: created.sku,
              productName: created.productName,
              unitCode: created.unitCode,
              recordedQtyBefore: created.recordedQtyBefore,
              targetQty: created.targetQty,
              qtyDelta: created.qtyDelta,
              absUnits: created.absUnits,
              estimatedValuePkr,
              requiresManager: created.requiresManager,
              status: created.status,
              summary,
            },
          };
        } catch (error) {
          return handleTenantToolError(
            postAuth.tenant,
            "request_stock_correction",
            "Could not submit stock correction right now.",
            error,
          );
        }
      },
    ),
    SCOPE_WRITE,
  );

  requireToolScope(
    server.registerTool(
      "approve_stock_correction",
      {
        title: "Approve or Reject Stock Correction",
        description:
          "Approve or reject a pending stock correction. Never allows self-approval. Uses the current active supplier price (never substituting old request-time prices if unpriced) and preserves original manager escalation even if prices fall. Supervisors need write access on the warehouse and both abs(units) and current PKR value within company limits.",
        inputSchema: approveCorrectionInputSchema,
        outputSchema: z.union([
          approveCorrectionOutputSchema,
          confirmationRequiredOutputSchema,
        ]),
        annotations: {
          title: "Approve or Reject Stock Correction",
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
        let meta: Awaited<ReturnType<typeof getStockCorrectionFromDb>>;
        try {
          meta = await withTenantDb(env, writeAuth.caller, (tx) =>
            getStockCorrectionFromDb(
              tx,
              writeAuth.caller.orgId,
              input.correctionId,
            ),
          );
        } catch (error) {
          return handleTenantToolError(
            writeAuth.caller,
            "approve_stock_correction",
            "Could not look up stock correction right now.",
            error,
          );
        }

        if (!meta) {
          return toolError(
            `Correction request "${input.correctionId}" was not found in your company.`,
          );
        }

        const preAuth = await authorizeWarehouseAction({
          env,
          caller: writeAuth.caller,
          warehouseIdOrCode: meta.warehouseId,
          accessMode: "write",
        });
        if (!preAuth.ok) return toolError(preAuth.reason);

        const role = preAuth.decision.effectiveRole;
        if (role === "staff") {
          return toolError("Staff cannot approve or reject stock corrections.");
        }
        if (meta.status !== "pending_approval") {
          return toolError(
            `Correction "${meta.correctionId}" is already ${meta.status}.`,
          );
        }
        if (meta.requestedBy === preAuth.tenant.userId) {
          return toolError(
            "Self-approval is not allowed. A different authorized user must decide this correction.",
          );
        }

        let livePriceAndSettings: {
          currentUnitPricePaisa: bigint | null;
          maxUnits: number;
          maxValuePkr: number;
        };
        try {
          livePriceAndSettings = await withTenantDb(env, preAuth.tenant, async (tx) => {
            const [liveCheck, settings] = await Promise.all([
              getPreferredProductPricePaisaFromDb(
                tx,
                preAuth.tenant.orgId,
                meta.productId,
              ),
              getCompanySettingsFromDb(tx, preAuth.tenant.orgId),
            ]);
            const resolvedSettings = settings ?? {
              ...DEFAULT_COMPANY_INVENTORY_SETTINGS,
              orgId: preAuth.tenant.orgId,
              updatedAt: null,
            };
            return {
              currentUnitPricePaisa: liveCheck?.unitPricePaisa ?? null,
              maxUnits: resolvedSettings.supervisorMaxUnits,
              maxValuePkr: resolvedSettings.supervisorMaxValuePkr,
            };
          });
        } catch (error) {
          return handleTenantToolError(
            preAuth.tenant,
            "approve_stock_correction",
            "Could not load current supplier pricing and approval limits right now.",
            error,
          );
        }

        const policy = evaluateCorrectionApprovalPolicy({
          role,
          absUnitsMillis: meta.absUnitsMillis,
          currentUnitPricePaisa: livePriceAndSettings.currentUnitPricePaisa,
          originallyRequiresManager: meta.requiresManager,
          requestedBy: meta.requestedBy,
          approverId: preAuth.tenant.userId,
          maxUnits: livePriceAndSettings.maxUnits,
          maxValuePkr: livePriceAndSettings.maxValuePkr,
        });

        if (input.decision === "approve" && !policy.allowed) {
          return toolError(policy.reason);
        }

        const caller = preAuth.tenant;
        const boundArgs = {
          callerMembershipId: caller.membershipId,
          effectiveRole: role,
          correctionId: meta.correctionId,
          decision: input.decision,
          decisionNote: input.decisionNote ?? null,
          productId: meta.productId,
          warehouseId: meta.warehouseId,
          qtyDeltaStr: meta.qtyDeltaMillis.toString(),
          currentUnitPricePaisa:
            livePriceAndSettings.currentUnitPricePaisa !== null
              ? livePriceAndSettings.currentUnitPricePaisa.toString()
              : null,
          originallyRequiresManager: meta.requiresManager,
          maxUnits: livePriceAndSettings.maxUnits,
          maxValuePkr: livePriceAndSettings.maxValuePkr,
        };

        const currentValueSummary =
          policy.currentEstimatedValuePaisa === null
            ? "current estimated value unavailable (no active supplier price)"
            : `current estimated value ${visiblePkrText(role, policy.currentEstimatedValuePaisa)}`;

        const gate = await requireConfirmation({
          caller,
          ctx,
          tool: "approve_stock_correction",
          boundArgs,
          summary: `${input.decision === "approve" ? "Approve" : "Reject"} stock correction ${meta.correctionId} for ${meta.sku} in ${meta.warehouseCode} (delta ${formatUnitQuantity(meta.qtyDeltaMillis, meta.decimalPlaces)} ${meta.unitCode}, ${currentValueSummary})?`,
          typedValue: meta.correctionId,
          typedNoun: "the correction ID shown above",
          confirmationToken: input.confirmationToken,
          confirmation: input.confirmation,
        });
        if (!gate.confirmed) return gate.response;


        const postAuth = await authorizeWarehouseAction({
          env,
          caller,
          warehouseIdOrCode: meta.warehouseId,
          accessMode: "write",
        });
        if (!postAuth.ok) return toolError(postAuth.reason);
        if (
          postAuth.tenant.membershipId !== caller.membershipId ||
          postAuth.decision.effectiveRole !== role
        ) {
          return toolError(
            "Your membership, role, or warehouse access changed after confirmation; request a fresh confirmation.",
          );
        }

        try {
          const decided = await withTenantDb(env, postAuth.tenant, (tx) =>
            decideStockCorrectionInDb(tx, {
              orgId: postAuth.tenant.orgId,
              correctionId: meta.correctionId,
              decision: input.decision,
              decisionNote: input.decisionNote,
              expectedApprovalSnapshot: {
                currentUnitPricePaisa:
                  livePriceAndSettings.currentUnitPricePaisa,
                originallyRequiresManager: meta.requiresManager,
                maxUnits: livePriceAndSettings.maxUnits,
                maxValuePkr: livePriceAndSettings.maxValuePkr,
              },
              actorUserId: postAuth.tenant.userId,
              actorMembershipId: postAuth.tenant.membershipId,
              actorRole: postAuth.decision.effectiveRole,
            }),
          );
          await signalTrackedWorkflow({
            env,
            caller: postAuth.tenant,
            workflowKind: "correction_escalation",
            entityId: decided.correctionId,
            eventType: "correction_decision",
            eventPayload: { status: decided.status },
          });
          const estimatedValuePkr = visiblePkrOrNull(
            postAuth.decision.effectiveRole,
            decided.estimatedValuePaisa,
          );
          const valueLabel =
            decided.estimatedValuePaisa === null
              ? "current value unavailable"
              : visiblePkrText(
                  postAuth.decision.effectiveRole,
                  decided.estimatedValuePaisa,
                );
          const summary =
            decided.status === "approved"
              ? `Approved correction ${decided.correctionId} (${decided.sku} in ${decided.warehouseCode}, delta ${decided.qtyDelta}, balance ${decided.balanceBefore} -> ${decided.balanceAfter}, ${valueLabel}, movement ${decided.movementId}).`
              : `Rejected correction ${decided.correctionId} (${decided.sku} in ${decided.warehouseCode}, ${valueLabel}).`;

          return {
            content: [{ type: "text", text: summary }],
            structuredContent: {
              organizationId: postAuth.tenant.orgId,
              correctionId: decided.correctionId,
              warehouseCode: decided.warehouseCode,
              sku: decided.sku,
              status: decided.status,
              qtyDelta: decided.qtyDelta,
              balanceBefore: decided.balanceBefore,
              balanceAfter: decided.balanceAfter,
              estimatedValuePkr,
              movementId: decided.movementId,
              summary,
            },
          };
        } catch (error) {
          return handleTenantToolError(
            postAuth.tenant,
            "approve_stock_correction",
            "Could not decide stock correction right now.",
            error,
          );
        }
      },
    ),
    SCOPE_WRITE,
  );
}
