import { type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { authorizeWarehouseAction } from "../access/guard";
import {
  CSV_COLUMN_GUIDE,
  SAMPLE_INVENTORY_CSV_EXAMPLE,
  csvImportIdSchema,
  csvPreviewIdSchema,
  parseInventoryCsv,
} from "../queues/csv";
import {
  CSV_IMPORT_STATUSES,
  buildCsvQueueMessages,
  createCsvImportJobAndBatchesInDb,
  getCsvImportStatusFromDb,
  loadCsvPreviewForStart,
  markCsvImportDispatchedInDb,
  markCsvImportEnqueueFailedInDb,
  previewInventoryCsvInDb,
} from "../queues/imports";
import {
  confirmationInputFields,
  confirmationRequiredOutputSchema,
  requireConfirmation,
} from "../security/confirmations";
import { requireToolScope, SCOPE_READ, SCOPE_WRITE } from "../security/scopes";
import { logAsyncJobTelemetry } from "../telemetry/diagnostics";
import { withTenantDb } from "../tenant/router";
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
  warehouseCodeSchema,
} from "./schemas";

const previewCsvInputSchema = z.strictObject({
  warehouseCode: warehouseCodeSchema.describe(
    "Destination warehouse code (e.g. WH-LHR-1) where opening balances will be imported.",
  ),
  csv: z
    .string()
    .min(1)
    .max(300_000)
    .describe(
      `Raw CSV content with header row. ${CSV_COLUMN_GUIDE} Example:\n${SAMPLE_INVENTORY_CSV_EXAMPLE}`,
    ),
});

const previewCsvOutputSchema = z.object({
  organizationId: z.string(),
  warehouseCode: z.string(),
  previewId: z.string().nullable(),
  expiresAt: z.string().nullable(),
  csvSha256: z.string(),
  totalRows: z.number().int().nonnegative(),
  validCount: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  canStartImport: z.boolean(),
  issues: z.array(
    z.object({
      rowNumber: z.number().int().positive(),
      sku: z.string().nullable(),
      reason: z.string(),
    }),
  ),
  columnGuide: z.string(),
  exampleCsv: z.string(),
  summary: z.string(),
});

const startCsvImportInputSchema = z.strictObject({
  previewId: csvPreviewIdSchema,
  warehouseCode: warehouseCodeSchema,
  idempotencyKey: idempotencyKeySchema.optional(),
  ...confirmationInputFields,
});

const startCsvImportOutputSchema = z.object({
  organizationId: z.string(),
  importId: z.string(),
  warehouseCode: z.string(),
  status: z.enum(CSV_IMPORT_STATUSES),
  totalRows: z.number().int().positive(),
  batchesTotal: z.number().int().positive(),
  idempotentReplay: z.boolean(),
  summary: z.string(),
});

const getImportStatusInputSchema = z.strictObject({
  importId: csvImportIdSchema,
});

const getImportStatusOutputSchema = z.object({
  organizationId: z.string(),
  importId: z.string(),
  warehouseCode: z.string(),
  status: z.enum(CSV_IMPORT_STATUSES),
  finished: z.boolean(),
  totalRows: z.number().int().positive(),
  appliedRows: z.number().int().nonnegative(),
  failedRows: z.number().int().nonnegative(),
  pendingRows: z.number().int().nonnegative(),
  batchesTotal: z.number().int().positive(),
  batchesCompleted: z.number().int().nonnegative(),
  batchesFailed: z.number().int().nonnegative(),
  batchesPending: z.number().int().nonnegative(),
  refusedReason: z.string().nullable(),
  failures: z.array(
    z.object({
      rowNumber: z.number().int().positive(),
      sku: z.string().nullable(),
      reason: z.string(),
    }),
  ),
  recoveryGuidance: z.string().nullable(),
  createdAt: z.string(),
  completedAt: z.string().nullable(),
  summary: z.string(),
});

export function registerCsvImportTools(server: McpServer): void {
  requireToolScope(
    server.registerTool(
      "preview_inventory_csv",
      {
        title: "Preview Inventory Opening CSV",
        description:
          `Supervisor/Manager tool to validate a warehouse opening-balance CSV before importing (no inventory changes occur). Checks UTF-8 BOM, quoted commas, duplicate SKUs, decimal precision, existing product/balance conflicts (never overwrites existing or zero-balance used stock), and manager-only supplier pricing. ${CSV_COLUMN_GUIDE}`,
        inputSchema: previewCsvInputSchema,
        outputSchema: previewCsvOutputSchema,
        annotations: {
          title: "Preview Inventory Opening CSV",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async (input) => {
        const writeAuth = await requireWriteCallerForTool();
        if (!writeAuth.ok) return writeAuth.response;

        const env = getRuntimeEnv();
        const whAuth = await authorizeWarehouseAction({
          env,
          caller: writeAuth.caller,
          warehouseIdOrCode: input.warehouseCode,
          accessMode: "write",
        });
        if (!whAuth.ok) return toolError(whAuth.reason);

        const role = whAuth.decision.effectiveRole;
        if (role !== "supervisor" && role !== "manager") {
          return toolError(
            "Only authorized supervisors and managers may preview inventory CSV imports (staff cannot bulk-import products or balances).",
          );
        }

        try {
          const parsed = await parseInventoryCsv({
            rawCsv: input.csv,
            role,
          });
          const preview = await withTenantDb(env, whAuth.tenant, (tx) =>
            previewInventoryCsvInDb(tx, {
              orgId: whAuth.tenant.orgId,
              warehouseId: whAuth.warehouse.warehouseId,
              warehouseCode: whAuth.warehouse.code,
              actorUserId: whAuth.tenant.userId,
              actorMembershipId: whAuth.tenant.membershipId,
              actorRole: role,
              parsed,
            }),
          );

          const issueLines = preview.issues
            .slice(0, 10)
            .map(
              (issue) =>
                `- Row ${issue.rowNumber}${issue.sku ? ` (${issue.sku})` : ""}: ${issue.reason}`,
            )
            .join("\n");
          const summary = preview.canStartImport
            ? `CSV preview ${preview.previewId} passed for ${whAuth.warehouse.code}: ${preview.validCount} valid row(s), 0 error(s), sha256 ${preview.csvSha256.slice(0, 12)}..., expires ${preview.expiresAt}. Call start_inventory_csv_import with this previewId and warehouseCode "${whAuth.warehouse.code}" to confirm and queue.`
            : `CSV preview rejected for ${whAuth.warehouse.code}: ${preview.validCount} valid row(s), ${preview.errorCount} error(s). Fix issues and preview again before importing.${issueLines ? `\n${issueLines}` : ""}`;

          return {
            content: [{ type: "text", text: summary }],
            structuredContent: {
              organizationId: whAuth.tenant.orgId,
              warehouseCode: whAuth.warehouse.code,
              ...preview,
              columnGuide: CSV_COLUMN_GUIDE,
              exampleCsv: SAMPLE_INVENTORY_CSV_EXAMPLE,
              summary,
            },
          };
        } catch (error) {
          return handleTenantToolError(
            whAuth.tenant,
            "preview_inventory_csv",
            "Could not preview CSV file right now.",
            error,
          );
        }
      },
    ),
    SCOPE_WRITE,
  );

  requireToolScope(
    server.registerTool(
      "start_inventory_csv_import",
      {
        title: "Start Queued Inventory CSV Import",
        description:
          "Supervisor/Manager tool to queue a previously validated CSV preview (`previewId`) for bounded asynchronous batch import into an assigned writable warehouse via Cloudflare Queues. Requires confirmation (type IMPORT); binds strictly to preview digest, caller membership, role, and company. For unconfirmed delivery retry the same preview and original key, even after preview expiry.",
        inputSchema: startCsvImportInputSchema,
        outputSchema: z.union([
          startCsvImportOutputSchema,
          confirmationRequiredOutputSchema,
        ]),
        annotations: {
          title: "Start Queued Inventory CSV Import",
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

        const role = preAuth.decision.effectiveRole;
        if (role !== "supervisor" && role !== "manager") {
          return toolError(
            "Only authorized supervisors and managers may start inventory CSV imports.",
          );
        }

        let previewInfo: Awaited<ReturnType<typeof loadCsvPreviewForStart>>;
        try {
          previewInfo = await withTenantDb(env, preAuth.tenant, (tx) =>
            loadCsvPreviewForStart(tx, {
              orgId: preAuth.tenant.orgId,
              previewId: input.previewId,
              warehouseId: preAuth.warehouse.warehouseId,
              callerUserId: preAuth.tenant.userId,
              callerMembershipId: preAuth.tenant.membershipId,
              callerRole: role,
              idempotencyKey: input.idempotencyKey,
            }),
          );
        } catch (error) {
          return handleTenantToolError(
            preAuth.tenant,
            "start_inventory_csv_import",
            "Could not validate CSV preview before confirmation.",
            error,
          );
        }

        const boundArgs = {
          callerMembershipId: preAuth.tenant.membershipId,
          effectiveRole: role,
          warehouseId: preAuth.warehouse.warehouseId,
          previewId: previewInfo.previewId,
          csvSha256: previewInfo.csvSha256,
          totalRows: previewInfo.totalRows,
          idempotencyKey: input.idempotencyKey ?? null,
        };

        const gate = await requireConfirmation({
          caller: preAuth.tenant,
          ctx,
          tool: "start_inventory_csv_import",
          boundArgs,
          summary: `${previewInfo.existingImport ? "Check import and retry unconfirmed batches for" : "Queue validated CSV import"} ${previewInfo.previewId} (${previewInfo.totalRows} row(s), sha256 ${previewInfo.csvSha256.slice(0, 12)}...) into warehouse ${preAuth.warehouse.code}?`,
          typedValue: "IMPORT",
          typedNoun: "the word IMPORT",
          confirmationToken: input.confirmationToken,
          confirmation: input.confirmation,
        });
        if (!gate.confirmed) return gate.response;


        const postAuth = await authorizeWarehouseAction({
          env,
          caller: preAuth.tenant,
          warehouseIdOrCode: input.warehouseCode,
          accessMode: "write",
        });
        if (!postAuth.ok) return toolError(postAuth.reason);
        if (
          postAuth.warehouse.warehouseId !== preAuth.warehouse.warehouseId ||
          postAuth.tenant.membershipId !== preAuth.tenant.membershipId ||
          postAuth.decision.effectiveRole !== role ||
          (postAuth.decision.effectiveRole !== "supervisor" &&
            postAuth.decision.effectiveRole !== "manager")
        ) {
          return toolError(
            "Your membership, role, or warehouse write access changed after confirmation; run preview_inventory_csv again.",
          );
        }

        try {
          const requestFingerprint = await fingerprintPayload(boundArgs);
          const created = await withTenantDb(env, postAuth.tenant, (tx) =>
            createCsvImportJobAndBatchesInDb(tx, {
              orgId: postAuth.tenant.orgId,
              previewId: previewInfo.previewId,
              warehouseId: postAuth.warehouse.warehouseId,
              warehouseCode: postAuth.warehouse.code,
              actorUserId: postAuth.tenant.userId,
              actorMembershipId: postAuth.tenant.membershipId,
              actorRole: role,
              idempotencyKey: input.idempotencyKey,
              requestFingerprint,
            }),
          );

          if (created.needsDispatch) {
            const queueBinding = (env as { CSV_IMPORTS_QUEUE?: Queue<unknown> })
              .CSV_IMPORTS_QUEUE;
            try {
              if (!queueBinding) {
                throw new Error("CSV_IMPORTS_QUEUE binding is not configured.");
              }
              const messages = buildCsvQueueMessages({
                importId: created.importId,
                batches: created.batches,
                caller: postAuth.tenant,
                role,
              });
              for (let i = 0; i < messages.length; i += 100) {
                await queueBinding.sendBatch(messages.slice(i, i + 100));
              }
              created.status = await withTenantDb(env, postAuth.tenant, (tx) =>
                markCsvImportDispatchedInDb(
                  tx,
                  postAuth.tenant.orgId,
                  created.importId,
                ),
              );
              logAsyncJobTelemetry({
                kind: "queue",
                operation: "csv_import.enqueued",
                outcome: "started",
                orgId: postAuth.tenant.orgId,
                jobId: created.importId,
                requestId: postAuth.tenant.requestId,
              });
            } catch {
              await withTenantDb(env, postAuth.tenant, (tx) =>
                markCsvImportEnqueueFailedInDb(
                  tx,
                  postAuth.tenant.orgId,
                  created.importId,
                ),
              ).catch(() => undefined); // Pending rows remain recoverable if the status update fails.
              logAsyncJobTelemetry({
                level: "error",
                kind: "queue",
                operation: "csv_import.enqueue",
                outcome: "error",
                orgId: postAuth.tenant.orgId,
                jobId: created.importId,
                requestId: postAuth.tenant.requestId,
                failureClass: "enqueue_failed",
              });
              return toolError(
                `Import ${created.importId} was recorded. Queue delivery is unconfirmed. Check get_import_status, then retry the same preview and key if needed.`,
              );
            }
          }

          const summary = `${created.idempotentReplay ? "Idempotent replay: " : ""}Import ${created.importId} for ${created.warehouseCode} (${created.totalRows} row(s) across ${created.batchesTotal} batch(es), status: ${created.status}). Poll progress with get_import_status.`;
          return {
            content: [{ type: "text", text: summary }],
            structuredContent: {
              organizationId: postAuth.tenant.orgId,
              importId: created.importId,
              warehouseCode: created.warehouseCode,
              status: created.status,
              totalRows: created.totalRows,
              batchesTotal: created.batchesTotal,
              idempotentReplay: created.idempotentReplay,
              summary,
            },
          };
        } catch (error) {
          return handleTenantToolError(
            postAuth.tenant,
            "start_inventory_csv_import",
            "Could not start CSV import right now.",
            error,
          );
        }
      },
    ),
    SCOPE_WRITE,
  );

  requireToolScope(
    server.registerTool(
      "get_import_status",
      {
        title: "Get CSV Import Job Status",
        description:
          "Read progress, applied/failed/pending row counts, batch status, and recovery guidance for an inventory CSV import job in an authorized warehouse. Rechecks caller role and live warehouse access.",
        inputSchema: getImportStatusInputSchema,
        outputSchema: getImportStatusOutputSchema,
        annotations: {
          title: "Get CSV Import Job Status",
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (input) => {
        const readAuth = await requireReadCallerForTool();
        if (!readAuth.ok) return readAuth.response;

        const env = getRuntimeEnv();

        try {
          const found = await withTenantDb(env, readAuth.caller, (tx) =>
            getCsvImportStatusFromDb(tx, {
              orgId: readAuth.caller.orgId,
              importId: input.importId,
            }),
          );
          if (!found) {
            return toolError(
              `Import job "${input.importId}" was not found in your company.`,
            );
          }

          // Recheck current role & warehouse access before returning job status or failure details.
          const whAuth = await authorizeWarehouseAction({
            env,
            caller: readAuth.caller,
            warehouseIdOrCode: found.warehouseId,
            accessMode: "read",
          });
          if (!whAuth.ok) return toolError(whAuth.reason);
          if (
            whAuth.decision.effectiveRole !== "supervisor" &&
            whAuth.decision.effectiveRole !== "manager"
          ) {
            return toolError(
              "Only authorized supervisors and managers may inspect bulk CSV import status and errors.",
            );
          }

          const v = found.view;
          const summary =
            `Import ${v.importId} (${v.warehouseCode}): status=${v.status}, ` +
            `applied=${v.appliedRows}/${v.totalRows}, failed=${v.failedRows}, pending=${v.pendingRows} ` +
            `(batches completed=${v.batchesCompleted}/${v.batchesTotal}, failed=${v.batchesFailed}, pending=${v.batchesPending})` +
            (v.refusedReason ? ` Reason: ${v.refusedReason}` : "") +
            (v.recoveryGuidance ? ` Next: ${v.recoveryGuidance}` : "");

          return {
            content: [{ type: "text", text: summary }],
            structuredContent: {
              organizationId: readAuth.caller.orgId,
              ...v,
              summary,
            },
          };
        } catch (error) {
          return handleTenantToolError(
            readAuth.caller,
            "get_import_status",
            "Could not load CSV import status right now.",
            error,
          );
        }
      },
    ),
    SCOPE_READ,
  );
}
