import { credits } from "../durable-objects/credits";
import { jobId } from "../billing/operation";
import { logDiagnostic } from "../telemetry/diagnostics";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  IMPORT_BATCH_SIZE,
  MAX_IMPORT_CSV_BYTES,
  MAX_IMPORT_ROWS,
  buildOrderImportQueueMessages,
  createImportJob,
  getImportStatusForUser,
  parseOrderImportCsv,
  sendPreparedOrderImportBatches,
} from "../queues/order-imports";
import {
  confirmationInputFields,
  confirmationRequiredOutputSchema,
  requireConfirmation,
} from "../security/confirmations";
import { requireToolScope, SCOPE_ADMIN } from "../security/scopes";
import { withTenantDb } from "../tenant/router";
import {
  enforceWriteRateLimit,
  getRuntimeEnv,
  handleTenantToolError,
  requireAdminCallerForTool,
  toolError,
} from "./context";

const bulkImportOrdersInputSchema = z.strictObject({
  csv: z
    .string()
    .min(1, "CSV text is required.")
    .max(
      MAX_IMPORT_CSV_BYTES,
      `CSV text must be ${MAX_IMPORT_CSV_BYTES} characters/bytes or fewer.`,
    )
    .describe(
      `CSV text (max ${MAX_IMPORT_CSV_BYTES / 1024} KB and ${MAX_IMPORT_ROWS} rows) with required header columns customer_id,order_date,product_id,quantity and optional status,unit_price. Company scope is always derived from your verified session, never from CSV columns.`,
    ),
  ...confirmationInputFields,
});

const bulkImportOrdersOutputSchema = z.object({
  organizationId: z.string(),
  importId: z.string(),
  status: z.literal("queued"),
  totalRows: z.number().int().positive(),
  batchesQueued: z.number().int().positive(),
  batchSize: z.number().int().positive(),
  summary: z.string(),
});

/**
 * Registers admin-only `bulk_import_orders`: validates CSV structure and limits, records the job
 * in `public.imports`, queues batches of 50 rows wrapped in the verified `TenantEnvelope`, and
 * returns the `importId` immediately so `get_import_status` can track background progress.
 */
export function registerBulkImportOrdersTool(server: McpServer): void {
  requireToolScope(
    server.registerTool(
      "bulk_import_orders",
      {
        title: "Bulk Import Orders",
        description: `Queue a background CSV order import for your signed-in company (admin role required). Accepts inline CSV text (up to ${MAX_IMPORT_CSV_BYTES / 1024} KB / ${MAX_IMPORT_ROWS} rows) with header customer_id,order_date,product_id,quantity (optional: status, unit_price), creates a tracking record in Neon, enqueues batches of ${IMPORT_BATCH_SIZE} rows on Cloudflare Queues, and returns an importId immediately. Asks the user to confirm the exact CSV (bound by hash) before anything is imported. Use get_import_status to monitor progress and per-row failures.`,
        inputSchema: bulkImportOrdersInputSchema,
        outputSchema: z.union([
          bulkImportOrdersOutputSchema,
          confirmationRequiredOutputSchema,
        ]),
        annotations: {
          title: "Bulk Import Orders",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async (input, ctx) => {
        const { csv, confirmationToken, confirmation } = input;
        const authResult = requireAdminCallerForTool("bulk_import_orders");
        if (!authResult.ok) {
          return authResult.response;
        }
        const { caller } = authResult;
        const runtimeEnv = getRuntimeEnv();

        if (!runtimeEnv.ORDER_IMPORTS_QUEUE) {
          return toolError(
            "Order imports queue binding (ORDER_IMPORTS_QUEUE) is not configured.",
          );
        }

        let parsed: ReturnType<typeof parseOrderImportCsv>;
        try {
          parsed = parseOrderImportCsv(csv);
        } catch (error) {
          return handleTenantToolError(
            caller,
            "bulk_import_orders",
            "Could not parse CSV input.",
            error,
          );
        }

        // Bind the confirmation to a hash of the exact CSV text plus its
        // parsed size — never to the raw CSV, which stays out of the state.
        const csvBytes = new TextEncoder().encode(csv);
        const csvDigest = await crypto.subtle.digest("SHA-256", csvBytes);
        const csvSha256 = [...new Uint8Array(csvDigest)]
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("");
        const guard = caller.userId + ":" + csvSha256;
        const prior = await credits(runtimeEnv, caller.orgId).guardedImport(
          guard,
        );
        if (prior)
          return toolError(
            `This CSV already has an interrupted or pending import ${prior}. Check get_import_status. Submit only verified unsaved rows after it finishes.`,
          );
        const gate = await requireConfirmation({
          caller,
          ctx,
          tool: "bulk_import_orders",
          boundArgs: {
            csvSha256,
            totalRows: parsed.totalRows,
            byteLength: csvBytes.byteLength,
          },
          summary:
            `Import ${parsed.totalRows} order row(s) from the supplied CSV (${csvBytes.byteLength} bytes) into "${caller.orgName}"? ` +
            `Rows are validated in the background; invalid rows are reported per-row and create no orders.`,
          typedValue: "IMPORT",
          typedNoun: "the word IMPORT",
          confirmationToken,
          confirmation,
        });
        if (!gate.confirmed) {
          return gate.response;
        }
        const rateLimit = await enforceWriteRateLimit(caller);
        if (!rateLimit.ok) {
          return rateLimit.response;
        }

        const importId = jobId();

        let preparedMessages: ReturnType<typeof buildOrderImportQueueMessages>;
        try {
          preparedMessages = buildOrderImportQueueMessages(
            caller,
            importId,
            parsed.rows,
          );
        } catch (error) {
          return handleTenantToolError(
            caller,
            "bulk_import_orders",
            "Could not prepare order import queue messages.",
            error,
          );
        }

        try {
          await credits(runtimeEnv, caller.orgId).stage(
            importId,
            caller.orgId,
            caller.dbBinding,
            JSON.stringify(preparedMessages),
            guard,
          );
          await withTenantDb(runtimeEnv, caller, (tx) =>
            createImportJob(tx, caller.orgId, {
              importId,
              startedByUserId: caller.userId,
              totalRows: parsed.totalRows,
            }),
          );
        } catch (error) {
          return handleTenantToolError(
            caller,
            "bulk_import_orders",
            "Could not record the bulk order import in Neon Postgres right now.",
            error,
          );
        }

        let batchesQueued: number;
        try {
          batchesQueued = await sendPreparedOrderImportBatches(
            runtimeEnv.ORDER_IMPORTS_QUEUE,
            preparedMessages,
          );
        } catch (error) {
          logDiagnostic(
            "error",
            "import.enqueue_failed",
            error,
            caller.requestId,
          );
          const status = await withTenantDb(runtimeEnv, caller, (tx) =>
            getImportStatusForUser(tx, caller.orgId, caller.userId, importId),
          ).catch(() => null);
          return toolError(
            `Dispatch interrupted for ${importId}. ${status?.summary ?? "Counts pending."} Automatic recovery uses this same import ID. Do not resend the CSV. Check get_import_status for the final unsaved row numbers.`,
          );
        }

        const summary = `Queued bulk order import ${importId} for "${caller.orgName}": ${parsed.totalRows} row(s) split into ${batchesQueued} batch(es) of up to ${IMPORT_BATCH_SIZE} rows. Call get_import_status with importId "${importId}" to track completion and any failed rows.`;

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: {
            organizationId: caller.orgId,
            importId,
            status: "queued" as const,
            totalRows: parsed.totalRows,
            batchesQueued,
            batchSize: IMPORT_BATCH_SIZE,
            summary,
          },
        };
      },
    ),
    SCOPE_ADMIN,
  );
}
