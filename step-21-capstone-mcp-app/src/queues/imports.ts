import { z } from "zod";
import { authorizeWarehouseAction } from "../access/guard";
import type { InventoryRole } from "../access/rules";
import type { PgClientLike } from "../db/client";
import { ToolInputError } from "../db/queries";
import {
  formatDbPkr,
  formatDbQuantity,
  formatUnitQuantity,
  parsePkrToPaisa,
  parseUnitQuantityMillis,
} from "../inventory/money";
import { logAsyncJobTelemetry } from "../telemetry/diagnostics";
import { captureTrace, inSpan } from "../telemetry/spans";
import { diagnosticErrorType, traceCarrierField } from "../telemetry/trace-context";
import { resolveTenantRoutingForOrg } from "../tenant/context";
import type { TenantContext } from "../tenant/helpers";
import { withTenantDb } from "../tenant/router";
import {
  CSV_IMPORT_BATCH_SIZE,
  CSV_PREVIEW_TTL_SECONDS,
  MAX_PREVIEW_ERRORS_SHOWN,
  type CsvRowIssue,
  type ParsedInventoryCsvPreview,
  type ValidatedInventoryCsvRow,
  chunkInventoryCsvRows,
  csvImportIdSchema,
  sanitizeCsvMessageText,
  validatedInventoryCsvRowSchema,
} from "./csv";
import { queueNames } from "./names";

export const CSV_IMPORT_STATUSES = [
  "queued",
  "dispatch_unconfirmed", // Read projection until broker acknowledgement.
  "enqueue_failed",
  "processing",
  "completed",
  "completed_with_errors",
  "refused",
  "dead_lettered",
] as const;

export type CsvImportStatus = (typeof CSV_IMPORT_STATUSES)[number];

export const csvImportQueueMessageSchema = z.object({
  version: z.literal(1),
  importId: csvImportIdSchema,
  batchIndex: z.number().int().nonnegative(),
  envelope: z.object({
    orgId: z.string().trim().min(1),
    userId: z.string().trim().min(1),
    membershipId: z.string().trim().min(1),
    role: z.enum(["supervisor", "manager"]),
    requestId: z.string().trim().min(1),
  }),
  traceContext: traceCarrierField,
});

export type CsvImportQueueMessage = z.infer<typeof csvImportQueueMessageSchema>;

export interface CsvImportBatchDispatchRecord {
  batchIndex: number;
}

export interface PreviewCsvDbResult {
  previewId: string | null;
  expiresAt: string | null;
  csvSha256: string;
  totalRows: number;
  validCount: number;
  errorCount: number;
  canStartImport: boolean;
  issues: CsvRowIssue[];
}

export interface StartCsvImportDbResult {
  importId: string;
  warehouseCode: string;
  status: CsvImportStatus;
  totalRows: number;
  batchesTotal: number;
  idempotentReplay: boolean;
  needsDispatch: boolean;
  batches: CsvImportBatchDispatchRecord[];
}

export interface CsvImportStatusView {
  importId: string;
  warehouseCode: string;
  status: CsvImportStatus;
  finished: boolean;
  totalRows: number;
  appliedRows: number;
  failedRows: number;
  pendingRows: number;
  batchesTotal: number;
  batchesCompleted: number;
  batchesFailed: number;
  batchesPending: number;
  refusedReason: string | null;
  failures: Array<{
    rowNumber: number;
    sku: string | null;
    reason: string;
  }>;
  recoveryGuidance: string | null;
  createdAt: string;
  completedAt: string | null;
}

function isNonRetryableDbError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = "code" in error ? String((error as { code?: unknown }).code ?? "") : "";
  return (
    code === "22P02" ||
    code === "23502" ||
    code === "23503" ||
    code === "23505" ||
    code === "23514" ||
    code === "42501"
  );
}

/**
 * Validates parsed CSV rows against Neon units, catalog products, supplier pricing rules,
 * and existing `(org_id, warehouse_id, product_id)` stock/movement history without making
 * any inventory mutations. Stores short-lived valid preview rows when errorCount === 0.
 */
export async function previewInventoryCsvInDb(
  tx: PgClientLike,
  input: {
    orgId: string;
    warehouseId: string;
    warehouseCode: string;
    actorUserId: string;
    actorMembershipId: string;
    actorRole: "supervisor" | "manager";
    parsed: ParsedInventoryCsvPreview;
  },
): Promise<PreviewCsvDbResult> {
  const { parsed } = input;
  const issues: CsvRowIssue[] = [...parsed.issues];

  const [unitsRes, catsRes, prodsRes, supsRes, supProdRes, stockRes, movRes, dupImportRes] =
    await Promise.all([
      tx.query<{ unit_code: string; decimal_places: number }>(
        `SELECT unit_code, decimal_places FROM public.units WHERE org_id = $1`,
        [input.orgId],
      ),
      tx.query<{ category_id: string; code: string }>(
        `SELECT category_id, code FROM public.categories WHERE org_id = $1`,
        [input.orgId],
      ),
      tx.query<{
        product_id: string;
        sku: string;
        name: string;
        unit_code: string;
        category_id: string;
        active: boolean;
      }>(
        `SELECT product_id, sku, name, unit_code, category_id, active
         FROM public.products
         WHERE org_id = $1`,
        [input.orgId],
      ),
      tx.query<{ supplier_id: string; code: string; active: boolean }>(
        `SELECT supplier_id, code, active FROM public.suppliers WHERE org_id = $1`,
        [input.orgId],
      ),
      tx.query<{
        supplier_id: string;
        product_id: string;
        agreed_unit_price_pkr: string;
        active: boolean;
      }>(
        `SELECT supplier_id, product_id, agreed_unit_price_pkr::text, active
         FROM public.supplier_products
         WHERE org_id = $1`,
        [input.orgId],
      ),
      tx.query<{ product_id: string }>(
        `SELECT product_id
         FROM public.warehouse_stock
         WHERE org_id = $1 AND warehouse_id = $2`,
        [input.orgId, input.warehouseId],
      ),
      tx.query<{ product_id: string }>(
        `SELECT DISTINCT product_id
         FROM public.stock_movements
         WHERE org_id = $1 AND warehouse_id = $2`,
        [input.orgId, input.warehouseId],
      ),
      tx.query<{ import_id: string; status: string }>(
        `SELECT import_id, status
         FROM public.inventory_csv_imports
         WHERE org_id = $1
           AND warehouse_id = $2
           AND csv_sha256 = $3
           AND status IN ('queued', 'enqueue_failed', 'processing', 'completed', 'completed_with_errors')
         LIMIT 1`,
        [input.orgId, input.warehouseId, parsed.csvSha256],
      ),
    ]);

  const existingDup = dupImportRes.rows[0];
  if (existingDup) {
    issues.push({
      rowNumber: 1,
      sku: null,
      reason: `Duplicate CSV upload refused: exact file was already submitted for warehouse ${input.warehouseCode} (${existingDup.import_id}, status: ${existingDup.status}).`,
    });
  }

  const unitMap = new Map(
    unitsRes.rows.map((u) => [u.unit_code.toUpperCase(), Number(u.decimal_places)]),
  );
  const categoryCodeById = new Map(
    catsRes.rows.map((c) => [c.category_id, c.code.toUpperCase()]),
  );
  const productBySku = new Map(
    prodsRes.rows.map((p) => [p.sku.toUpperCase(), p]),
  );
  const supplierByCode = new Map(
    supsRes.rows.map((s) => [s.code.toUpperCase(), s]),
  );
  const supplierPriceMap = new Map(
    supProdRes.rows.map((sp) => [`${sp.supplier_id}:${sp.product_id}`, sp]),
  );
  const existingBalanceProducts = new Set<string>([
    ...stockRes.rows.map((r) => r.product_id),
    ...movRes.rows.map((r) => r.product_id),
  ]);

  let validCount = 0;

  for (const row of parsed.validRows) {
    let rowHasError = false;
    const dbUnitDecimals = unitMap.get(row.unitCode);
    if (dbUnitDecimals !== undefined && dbUnitDecimals !== row.decimalPlaces) {
      issues.push({
        rowNumber: row.rowNumber,
        sku: row.sku,
        reason: `Unit ${row.unitCode} is already registered with decimal_places=${dbUnitDecimals} (got ${row.decimalPlaces}).`,
      });
      rowHasError = true;
    }

    const effectiveDecimals = dbUnitDecimals ?? row.decimalPlaces;
    try {
      parseUnitQuantityMillis(row.openingQty, effectiveDecimals, "opening_qty");
      parseUnitQuantityMillis(row.minQty, effectiveDecimals, "min_qty");
    } catch (err) {
      issues.push({
        rowNumber: row.rowNumber,
        sku: row.sku,
        reason: err instanceof Error ? err.message : "Invalid unit decimal precision.",
      });
      rowHasError = true;
    }

    const existingProduct = productBySku.get(row.sku);
    if (existingProduct) {
      if (!existingProduct.active) {
        issues.push({
          rowNumber: row.rowNumber,
          sku: row.sku,
          reason: `SKU ${row.sku} exists in inactive state; reactivate via manager catalog before importing.`,
        });
        rowHasError = true;
      }
      const existingCatCode = categoryCodeById.get(existingProduct.category_id) ?? "";
      if (existingProduct.unit_code.toUpperCase() !== row.unitCode) {
        issues.push({
          rowNumber: row.rowNumber,
          sku: row.sku,
          reason: `SKU ${row.sku} conflicts with existing unit ${existingProduct.unit_code} (got ${row.unitCode}).`,
        });
        rowHasError = true;
      }
      if (existingCatCode && existingCatCode !== row.categoryCode) {
        issues.push({
          rowNumber: row.rowNumber,
          sku: row.sku,
          reason: `SKU ${row.sku} conflicts with existing category ${existingCatCode} (got ${row.categoryCode}).`,
        });
        rowHasError = true;
      }
      if (
        existingProduct.name.trim().toLowerCase() !==
        row.productName.trim().toLowerCase()
      ) {
        issues.push({
          rowNumber: row.rowNumber,
          sku: row.sku,
          reason: `SKU ${row.sku} conflicts with existing product name in catalog.`,
        });
        rowHasError = true;
      }
      if (existingBalanceProducts.has(existingProduct.product_id)) {
        issues.push({
          rowNumber: row.rowNumber,
          sku: row.sku,
          reason: `Warehouse ${input.warehouseCode} already has an existing balance or movement history for SKU ${row.sku} (including used items now at 0); CSV import cannot overwrite balances.`,
        });
        rowHasError = true;
      }
    }

    if (row.supplierCode !== null || row.agreedUnitPricePkr !== null) {
      if (input.actorRole !== "manager") {
        issues.push({
          rowNumber: row.rowNumber,
          sku: row.sku,
          reason: "Supplier catalog and purchase price changes are manager-only.",
        });
        rowHasError = true;
      } else if (row.supplierCode) {
        const supplier = supplierByCode.get(row.supplierCode);
        if (!supplier || !supplier.active) {
          issues.push({
            rowNumber: row.rowNumber,
            sku: row.sku,
            reason: `Active supplier ${row.supplierCode} does not exist yet (register suppliers before importing).`,
          });
          rowHasError = true;
        } else if (existingProduct && row.agreedUnitPricePkr !== null) {
          const existingLink = supplierPriceMap.get(
            `${supplier.supplier_id}:${existingProduct.product_id}`,
          );
          if (existingLink) {
            const existingPaisa = parsePkrToPaisa(
              existingLink.agreed_unit_price_pkr,
              "Existing supplier price",
            );
            const rowPaisa = parsePkrToPaisa(
              row.agreedUnitPricePkr,
              "Row agreed price",
            );
            if (!existingLink.active || existingPaisa !== rowPaisa) {
              issues.push({
                rowNumber: row.rowNumber,
                sku: row.sku,
                reason: `Conflicting agreed supplier price for ${row.sku} + ${row.supplierCode}; use upsert_supplier for explicit price changes.`,
              });
              rowHasError = true;
            }
          }
        }
      }
    }

    if (!rowHasError) {
      validCount += 1;
    }
  }

  // Prune expired, unconsumed preview rows for this tenant.
  await tx.query(
    `DELETE FROM public.inventory_csv_previews
     WHERE org_id = $1 AND consumed_at IS NULL AND expires_at < now()`,
    [input.orgId],
  );

  const errorCount = issues.length;
  if (errorCount > 0 || parsed.validRows.length === 0) {
    return {
      previewId: null,
      expiresAt: null,
      csvSha256: parsed.csvSha256,
      totalRows: parsed.totalRows,
      validCount,
      errorCount: Math.max(errorCount, parsed.totalRows - validCount),
      canStartImport: false,
      issues: issues.slice(0, MAX_PREVIEW_ERRORS_SHOWN),
    };
  }

  const previewId = `PRV-${crypto.randomUUID().replace(/-/g, "").slice(0, 16).toUpperCase()}`;
  const expiresAt = new Date(
    Date.now() + CSV_PREVIEW_TTL_SECONDS * 1000,
  ).toISOString();

  await tx.query(
    `INSERT INTO public.inventory_csv_previews (
       org_id, preview_id, warehouse_id, created_by, created_by_membership_id,
       created_role, csv_sha256, total_rows, valid_rows_json, expires_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::timestamptz)`,
    [
      input.orgId,
      previewId,
      input.warehouseId,
      input.actorUserId,
      input.actorMembershipId,
      input.actorRole,
      parsed.csvSha256,
      parsed.validRows.length,
      JSON.stringify(parsed.validRows),
      expiresAt,
    ],
  );

  return {
    previewId,
    expiresAt,
    csvSha256: parsed.csvSha256,
    totalRows: parsed.totalRows,
    validCount: parsed.validRows.length,
    errorCount: 0,
    canStartImport: true,
    issues: [],
  };
}

export async function loadCsvPreviewForStart(
  tx: PgClientLike,
  input: {
    orgId: string;
    previewId: string;
    warehouseId: string;
    callerUserId: string;
    callerMembershipId: string;
    callerRole: "supervisor" | "manager";
    idempotencyKey?: string;
  },
): Promise<{
  previewId: string;
  csvSha256: string;
  totalRows: number;
  existingImport: {
    importId: string;
    status: CsvImportStatus;
    batchesTotal: number;
    requestFingerprint: string | null;
  } | null;
}> {
  const prevRes = await tx.query<{
    preview_id: string;
    warehouse_id: string;
    created_by: string;
    created_by_membership_id: string;
    created_role: string;
    csv_sha256: string;
    total_rows: number;
    expires_at: string;
    consumed_at: string | null;
    consumed_import_id: string | null;
  }>(
    `SELECT preview_id, warehouse_id, created_by, created_by_membership_id,
            created_role, csv_sha256, total_rows, expires_at::text,
            consumed_at::text, consumed_import_id
     FROM public.inventory_csv_previews
     WHERE org_id = $1 AND preview_id = $2
     LIMIT 1`,
    [input.orgId, input.previewId],
  );
  const preview = prevRes.rows[0];
  if (!preview) {
    throw new ToolInputError(
      `CSV preview "${input.previewId}" was not found or already expired. Run preview_inventory_csv again.`,
    );
  }
  if (preview.warehouse_id !== input.warehouseId) {
    throw new ToolInputError(
      `Preview "${input.previewId}" belongs to a different warehouse; run preview_inventory_csv for the destination warehouse.`,
    );
  }
  if (
    preview.created_by !== input.callerUserId ||
    preview.created_by_membership_id !== input.callerMembershipId ||
    preview.created_role !== input.callerRole
  ) {
    throw new ToolInputError(
      "CSV preview does not match your current signed-in membership or role; run preview_inventory_csv again.",
    );
  }

  let existingImport: {
    importId: string;
    status: CsvImportStatus;
    batchesTotal: number;
    requestFingerprint: string | null;
  } | null = null;

  if (!existingImport && preview.consumed_import_id) {
    const prevJobRes = await tx.query<{
      import_id: string;
      status: string;
      batches_total: number;
      request_fingerprint: string | null;
    }>(
      `SELECT import_id, status, batches_total, request_fingerprint
       FROM public.inventory_csv_imports
       WHERE org_id = $1 AND import_id = $2
       LIMIT 1`,
      [input.orgId, preview.consumed_import_id],
    );
    const prevJob = prevJobRes.rows[0];
    if (prevJob) {
      existingImport = {
        importId: prevJob.import_id,
        status: prevJob.status as CsvImportStatus,
        batchesTotal: Number(prevJob.batches_total),
        requestFingerprint: prevJob.request_fingerprint,
      };
    }
  }

  if (preview.consumed_at && !existingImport) {
    throw new ToolInputError(
      `CSV preview "${input.previewId}" has already been started (${preview.consumed_import_id ?? "existing import"}). Check get_import_status instead of starting twice.`,
    );
  }

  if (Date.parse(preview.expires_at) <= Date.now() && !existingImport) {
    throw new ToolInputError(
      `CSV preview "${input.previewId}" expired. Run preview_inventory_csv again to refresh validation.`,
    );
  }

  return {
    previewId: preview.preview_id,
    csvSha256: preview.csv_sha256,
    totalRows: Number(preview.total_rows),
    existingImport,
  };
}

export async function createCsvImportJobAndBatchesInDb(
  tx: PgClientLike,
  input: {
    orgId: string;
    previewId: string;
    warehouseId: string;
    warehouseCode: string;
    actorUserId: string;
    actorMembershipId: string;
    actorRole: "supervisor" | "manager";
    idempotencyKey?: string;
    requestFingerprint: string;
  },
): Promise<StartCsvImportDbResult> {
  const prevRes = await tx.query<{
    warehouse_id: string;
    created_by: string;
    created_by_membership_id: string;
    created_role: string;
    csv_sha256: string;
    valid_rows_json: unknown;
    expires_at: string;
    consumed_at: string | null;
    consumed_import_id: string | null;
  }>(
    `SELECT warehouse_id, created_by, created_by_membership_id, created_role,
            csv_sha256, valid_rows_json, expires_at::text, consumed_at::text, consumed_import_id
     FROM public.inventory_csv_previews
     WHERE org_id = $1 AND preview_id = $2
     FOR UPDATE`,
    [input.orgId, input.previewId],
  );
  const preview = prevRes.rows[0];
  if (!preview) {
    throw new ToolInputError(`CSV preview "${input.previewId}" is missing.`);
  }
  if (
    preview.warehouse_id !== input.warehouseId ||
    preview.created_by !== input.actorUserId ||
    preview.created_by_membership_id !== input.actorMembershipId ||
    preview.created_role !== input.actorRole
  ) {
    throw new ToolInputError(
      "CSV preview does not match your current warehouse, membership, or role.",
    );
  }
  if (preview.consumed_at && preview.consumed_import_id) {
    // The consumed preview is the durable retry handle, even after its TTL.
    // Serialize against consumers before selecting any work left unacknowledged.
    const { rows: [job] } = await tx.query<{
      import_id: string; status: CsvImportStatus; request_fingerprint: string;
      total_rows: number; batches_total: number;
    }>(
      `SELECT import_id, status, request_fingerprint, total_rows, batches_total
       FROM public.inventory_csv_imports
       WHERE org_id = $1 AND import_id = $2 AND preview_id = $3
       FOR UPDATE`,
      [input.orgId, preview.consumed_import_id, input.previewId],
    );
    if (!job || job.request_fingerprint !== input.requestFingerprint) {
      throw new ToolInputError("Retry with the original preview and identical idempotency key.");
    }
    // At most 20 batches per confirmed attempt (500 rows / 25).
    const batches = ["queued", "processing", "enqueue_failed"].includes(job.status)
      ? (await tx.query<{ batch_index: number }>(
          `SELECT batch_index FROM public.inventory_csv_import_batches
           WHERE org_id = $1 AND import_id = $2 AND status = 'pending'
           ORDER BY batch_index ASC`,
          [input.orgId, job.import_id],
        )).rows.map(r => ({ batchIndex: Number(r.batch_index) }))
      : [];
    if (batches.length && job.status === "enqueue_failed") {
      await tx.query(
        `UPDATE public.inventory_csv_imports
         SET status = 'queued', refused_reason = NULL, updated_at = now()
         WHERE org_id = $1 AND import_id = $2`,
        [input.orgId, job.import_id],
      );
      job.status = "queued";
    }
    return {
      importId: job.import_id,
      warehouseCode: input.warehouseCode,
      status: job.status,
      totalRows: Number(job.total_rows),
      batchesTotal: Number(job.batches_total),
      idempotentReplay: true,
      needsDispatch: batches.length > 0,
      batches,
    };
  }
  if (input.idempotencyKey) {
    const used = await tx.query(
      "SELECT import_id FROM public.inventory_csv_imports WHERE org_id = $1 AND idempotency_key = $2",
      [input.orgId, input.idempotencyKey],
    );
    if (used.rows.length) throw new ToolInputError("Idempotency key already used for another preview.");
  }
  if (preview.consumed_at || Date.parse(preview.expires_at) <= Date.now()) {
    throw new ToolInputError(
      `CSV preview "${input.previewId}" is missing, expired, or already used.`,
    );
  }

  const rowsParsed = z
    .array(validatedInventoryCsvRowSchema)
    .min(1)
    .parse(preview.valid_rows_json);

  // Prevent concurrent duplicate import of identical CSV into the same warehouse.
  const dupRes = await tx.query<{ import_id: string }>(
    `SELECT import_id
     FROM public.inventory_csv_imports
     WHERE org_id = $1
       AND warehouse_id = $2
       AND csv_sha256 = $3
       AND status IN ('queued', 'enqueue_failed', 'processing', 'completed', 'completed_with_errors')
     LIMIT 1`,
    [input.orgId, input.warehouseId, preview.csv_sha256],
  );
  if (dupRes.rows[0]) {
    throw new ToolInputError(
      `Duplicate CSV import refused: this exact file was already started (${dupRes.rows[0].import_id}).`,
    );
  }

  const batches = chunkInventoryCsvRows(rowsParsed, CSV_IMPORT_BATCH_SIZE);
  const importId = `IMP-${crypto.randomUUID().replace(/-/g, "").slice(0, 16).toUpperCase()}`;

  await tx.query(
    `UPDATE public.inventory_csv_previews
     SET consumed_at = now(), consumed_import_id = $3
     WHERE org_id = $1 AND preview_id = $2`,
    [input.orgId, input.previewId, importId],
  );

  await tx.query(
    `INSERT INTO public.inventory_csv_imports (
       org_id, import_id, preview_id, warehouse_id, csv_sha256,
       idempotency_key, request_fingerprint, started_by, started_by_membership_id,
       started_role, status, total_rows, batches_total
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'queued', $11, $12)`,
    [
      input.orgId,
      importId,
      input.previewId,
      input.warehouseId,
      preview.csv_sha256,
      input.idempotencyKey ?? null,
      input.requestFingerprint,
      input.actorUserId,
      input.actorMembershipId,
      input.actorRole,
      rowsParsed.length,
      batches.length,
    ],
  );

  for (let idx = 0; idx < batches.length; idx++) {
    const batchRows = batches[idx]!;
    await tx.query(
      `INSERT INTO public.inventory_csv_import_batches (
         org_id, import_id, batch_index, status, rows_json, row_count
       )
       VALUES ($1, $2, $3, 'pending', $4::jsonb, $5)`,
      [input.orgId, importId, idx, JSON.stringify(batchRows), batchRows.length],
    );
  }

  return {
    importId,
    warehouseCode: input.warehouseCode,
    status: "queued",
    totalRows: rowsParsed.length,
    batchesTotal: batches.length,
    idempotentReplay: false,
    needsDispatch: true,
    batches: batches.map((_, idx) => ({ batchIndex: idx })),
  };
}

export async function markCsvImportDispatchedInDb(
  tx: PgClientLike,
  orgId: string,
  importId: string,
): Promise<CsvImportStatus> {
  const result = await tx.query<{status: CsvImportStatus}>(
    `UPDATE public.inventory_csv_imports
     SET queue_dispatched_at = now(), updated_at = now(),
         status = CASE WHEN status = 'enqueue_failed' THEN 'queued' ELSE status END,
         refused_reason = CASE WHEN status = 'enqueue_failed' THEN NULL ELSE refused_reason END
     WHERE org_id = $1 AND import_id = $2 RETURNING status`,
    [orgId, importId],
  );
  await tx.query(
    `UPDATE public.inventory_csv_import_batches
     SET status = 'queued', updated_at = now()
     WHERE org_id = $1 AND import_id = $2 AND status = 'pending'`,
    [orgId, importId],
  );
  return result.rows[0]!.status;
}

export async function markCsvImportEnqueueFailedInDb(
  tx: PgClientLike,
  orgId: string,
  importId: string,
): Promise<void> {
  await tx.query(
    `UPDATE public.inventory_csv_imports
     SET status = 'enqueue_failed',
         refused_reason = $3,
         updated_at = now()
     WHERE org_id = $1 AND import_id = $2 AND status = 'queued' AND queue_dispatched_at IS NULL`,
    [orgId, importId, "Queue delivery unconfirmed."],
  );
}

async function recomputeImportJobProgress(
  tx: PgClientLike,
  orgId: string,
  importId: string,
): Promise<{ status: CsvImportStatus; appliedRows: number; failedRows: number }> {
  const aggRes = await tx.query<{
    applied_rows: string;
    failed_rows: string;
    total_batches: string;
    pending_batches: string;
    dead_letter_batches: string;
    refused_batches: string;
  }>(
    `SELECT
       COALESCE(SUM(applied_count), 0)::text AS applied_rows,
       COALESCE(SUM(failed_count), 0)::text AS failed_rows,
       COUNT(*)::text AS total_batches,
       COUNT(*) FILTER (WHERE status IN ('pending', 'queued', 'processing', 'failed'))::text AS pending_batches,
       COUNT(*) FILTER (WHERE status = 'dead_lettered')::text AS dead_letter_batches,
       COUNT(*) FILTER (WHERE status = 'refused')::text AS refused_batches
     FROM public.inventory_csv_import_batches
     WHERE org_id = $1 AND import_id = $2`,
    [orgId, importId],
  );
  const agg = aggRes.rows[0]!;
  const appliedRows = Number(agg.applied_rows);
  const failedRows = Number(agg.failed_rows);
  const pendingBatches = Number(agg.pending_batches);
  const deadLetterBatches = Number(agg.dead_letter_batches);
  const refusedBatches = Number(agg.refused_batches);

  let nextStatus: CsvImportStatus;
  if (pendingBatches > 0) {
    nextStatus = "processing";
  } else if (refusedBatches > 0 && appliedRows === 0) {
    nextStatus = "refused";
  } else if (deadLetterBatches > 0 && appliedRows === 0) {
    nextStatus = "dead_lettered";
  } else if (failedRows > 0 || deadLetterBatches > 0 || refusedBatches > 0) {
    nextStatus = "completed_with_errors";
  } else {
    nextStatus = "completed";
  }

  const finished = pendingBatches === 0;
  await tx.query(
    `UPDATE public.inventory_csv_imports
     SET applied_rows = $3,
         failed_rows = $4,
         status = $5,
         completed_at = CASE WHEN $6 THEN COALESCE(completed_at, now()) ELSE NULL END,
         updated_at = now()
     WHERE org_id = $1 AND import_id = $2`,
    [orgId, importId, appliedRows, failedRows, nextStatus, finished],
  );

  return { status: nextStatus, appliedRows, failedRows };
}

export async function applyCsvImportBatchInDb(
  tx: PgClientLike,
  input: {
    orgId: string;
    importId: string;
    batchIndex: number;
    actorUserId: string;
    actorMembershipId: string;
    actorRole: InventoryRole;
    attempt: number;
  },
): Promise<{
  alreadyTerminal: boolean;
  appliedCount: number;
  failedCount: number;
  jobStatus: CsvImportStatus;
}> {
  const jobRes = await tx.query<{
    import_id: string;
    warehouse_id: string;
    status: string;
    started_by: string;
    started_by_membership_id: string;
    started_role: string;
  }>(
    `SELECT import_id, warehouse_id, status, started_by, started_by_membership_id, started_role
     FROM public.inventory_csv_imports
     WHERE org_id = $1 AND import_id = $2
     FOR UPDATE`,
    [input.orgId, input.importId],
  );
  const job = jobRes.rows[0];
  if (!job || job.started_by !== input.actorUserId ||
      job.started_by_membership_id !== input.actorMembershipId || job.started_role !== input.actorRole) {
    return {
      alreadyTerminal: true,
      appliedCount: 0,
      failedCount: 0,
      jobStatus: "refused",
    };
  }

  const batchRes = await tx.query<{
    status: string;
    rows_json: unknown;
    applied_count: number;
    failed_count: number;
  }>(
    `SELECT status, rows_json, applied_count, failed_count
     FROM public.inventory_csv_import_batches
     WHERE org_id = $1 AND import_id = $2 AND batch_index = $3
     FOR UPDATE`,
    [input.orgId, input.importId, input.batchIndex],
  );
  const batch = batchRes.rows[0];
  if (!batch) {
    return {
      alreadyTerminal: true,
      appliedCount: 0,
      failedCount: 0,
      jobStatus: job.status as CsvImportStatus,
    };
  }

  if (
    batch.status === "applied" ||
    batch.status === "dead_lettered" ||
    batch.status === "refused"
  ) {
    return {
      alreadyTerminal: true,
      appliedCount: Number(batch.applied_count),
      failedCount: Number(batch.failed_count),
      jobStatus: job.status as CsvImportStatus,
    };
  }

  const rows = z.array(validatedInventoryCsvRowSchema).parse(batch.rows_json);
  await tx.query(
    `UPDATE public.inventory_csv_import_batches
     SET status = 'processing', attempts = $4, updated_at = now()
     WHERE org_id = $1 AND import_id = $2 AND batch_index = $3`,
    [input.orgId, input.importId, input.batchIndex, input.attempt],
  );

  let appliedCount = 0;
  let failedCount = 0;

  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ["unit:"+input.orgId]);
  for (const row of rows) {
    await tx.query("SAVEPOINT sp_csv_row");
    try {
      // Recheck manager-only constraint on supplier/price fields at write time.
      if (
        (row.supplierCode !== null || row.agreedUnitPricePkr !== null) &&
        input.actorRole !== "manager"
      ) {
        throw new ToolInputError(
          "Supplier catalog changes require current manager role.",
        );
      }

      // 1. Unit check / creation
      const existingUnitRes = await tx.query<{ decimal_places: number }>(
        `SELECT decimal_places FROM public.units WHERE org_id = $1 AND unit_code = $2 LIMIT 1`,
        [input.orgId, row.unitCode],
      );
      let effectiveDecimals = row.decimalPlaces;
      if (existingUnitRes.rows[0]) {
        effectiveDecimals = Number(existingUnitRes.rows[0].decimal_places);
        if (effectiveDecimals !== row.decimalPlaces) {
          throw new ToolInputError(
            `Unit ${row.unitCode} decimal_places mismatch (expected ${effectiveDecimals}, got ${row.decimalPlaces}).`,
          );
        }
      } else {
        await tx.query(
          `INSERT INTO public.units (org_id, unit_code, label, decimal_places)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (org_id, unit_code) DO NOTHING`,
          [input.orgId, row.unitCode, row.unitCode, row.decimalPlaces],
        );
      }

      const openingMillis = parseUnitQuantityMillis(
        row.openingQty,
        effectiveDecimals,
        "opening_qty",
      );
      const minMillis = parseUnitQuantityMillis(
        row.minQty,
        effectiveDecimals,
        "min_qty",
      );

      // 2. Category lookup / creation
      let catRes = await tx.query<{ category_id: string }>(
        `SELECT category_id FROM public.categories WHERE org_id = $1 AND code = $2 LIMIT 1`,
        [input.orgId, row.categoryCode],
      );
      if (!catRes.rows[0]) {
        const catId = `cat_${crypto.randomUUID().slice(0, 12)}`;
        await tx.query(
          `INSERT INTO public.categories (org_id, category_id, code, name)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (org_id, code) DO NOTHING`,
          [input.orgId, catId, row.categoryCode, row.categoryCode],
        );
        catRes = await tx.query<{ category_id: string }>(
          `SELECT category_id FROM public.categories WHERE org_id = $1 AND code = $2 LIMIT 1`,
          [input.orgId, row.categoryCode],
        );
      }
      const categoryId = catRes.rows[0]!.category_id;

      // 3. Product lookup / creation
      let prodRes = await tx.query<{
        product_id: string;
        unit_code: string;
        category_id: string;
        name: string;
        active: boolean;
      }>(
        `SELECT product_id, unit_code, category_id, name, active
         FROM public.products
         WHERE org_id = $1 AND UPPER(sku) = UPPER($2)
         LIMIT 1`,
        [input.orgId, row.sku],
      );
      let productId: string;
      if (prodRes.rows[0]) {
        const prod = prodRes.rows[0];
        if (!prod.active) {
          throw new ToolInputError(`SKU ${row.sku} is inactive.`);
        }
        if (
          prod.unit_code.toUpperCase() !== row.unitCode ||
          prod.category_id !== categoryId ||
          prod.name.trim().toLowerCase() !== row.productName.trim().toLowerCase()
        ) {
          throw new ToolInputError(
            `SKU ${row.sku} conflicts with existing product attributes.`,
          );
        }
        productId = prod.product_id;
      } else {
        productId = `prod_${crypto.randomUUID().slice(0, 12)}`;
        await tx.query(
          `INSERT INTO public.products (
             org_id, product_id, sku, name, category_id, unit_code, active
           )
           VALUES ($1, $2, $3, $4, $5, $6, true)`,
          [input.orgId, productId, row.sku, row.productName, categoryId, row.unitCode],
        );
      }

      // 4. Optional manager-only supplier pricing link (first-time link only; never updates existing prices)
      let openingPricePaisa: bigint | null = null;
      if (row.supplierCode && row.agreedUnitPricePkr !== null) {
        const supRes = await tx.query<{ supplier_id: string; active: boolean }>(
          `SELECT supplier_id, active FROM public.suppliers WHERE org_id = $1 AND UPPER(code) = UPPER($2) LIMIT 1`,
          [input.orgId, row.supplierCode],
        );
        const sup = supRes.rows[0];
        if (!sup || !sup.active) {
          throw new ToolInputError(`Active supplier ${row.supplierCode} not found.`);
        }
        const rowPaisa = parsePkrToPaisa(
          row.agreedUnitPricePkr,
          "agreed_unit_price_pkr",
        );
        openingPricePaisa = rowPaisa;
        const linkRes = await tx.query<{
          agreed_unit_price_pkr: string;
          active: boolean;
        }>(
          `SELECT agreed_unit_price_pkr::text, active
           FROM public.supplier_products
           WHERE org_id = $1 AND supplier_id = $2 AND product_id = $3
           LIMIT 1`,
          [input.orgId, sup.supplier_id, productId],
        );
        if (linkRes.rows[0]) {
          const existingPaisa = parsePkrToPaisa(
            linkRes.rows[0].agreed_unit_price_pkr,
            "Existing supplier price",
          );
          if (!linkRes.rows[0].active || existingPaisa !== rowPaisa) {
            throw new ToolInputError(
              `Conflicting supplier price for ${row.sku}; CSV import does not change existing prices.`,
            );
          }
        } else {
          await tx.query(
            `INSERT INTO public.supplier_products (
               org_id, supplier_id, product_id, agreed_unit_price_pkr, min_order_qty, is_preferred, active, updated_by
             )
             VALUES ($1, $2, $3, $4::numeric(14, 2), 1.000, true, true, $5)`,
            [input.orgId, sup.supplier_id, productId, formatDbPkr(rowPaisa), input.actorUserId],
          );
        }
      }

      // 5. Critical invariant: never overwrite or top up an existing warehouse balance
      // or previously used balance (even if current qty_on_hand is 0).
      const existingStock = await tx.query<{ found: number }>(
        `SELECT 1 AS found
         FROM public.warehouse_stock
         WHERE org_id = $1 AND warehouse_id = $2 AND product_id = $3
         FOR UPDATE`,
        [input.orgId, job.warehouse_id, productId],
      );
      const priorMovements = await tx.query<{ found: number }>(
        `SELECT 1 AS found
         FROM public.stock_movements
         WHERE org_id = $1 AND warehouse_id = $2 AND product_id = $3
         LIMIT 1`,
        [input.orgId, job.warehouse_id, productId],
      );
      if (existingStock.rows[0] || priorMovements.rows[0]) {
        throw new ToolInputError(
          `Warehouse already has an existing balance or movement history for SKU ${row.sku}; CSV import refused.`,
        );
      }

      // 6. Insert initial warehouse_stock + minimum audit + opening_balance ledger atomically
      const qtyDb = formatDbQuantity(openingMillis);
      const minDb = formatDbQuantity(minMillis);
      await tx.query(
        `INSERT INTO public.warehouse_stock (
           org_id, warehouse_id, product_id, qty_on_hand, qty_in_transit_in, min_qty, version
         )
         VALUES ($1, $2, $3, $4::numeric(14, 3), 0, $5::numeric(14, 3), 1)`,
        [input.orgId, job.warehouse_id, productId, qtyDb, minDb],
      );

      await tx.query(
        `INSERT INTO public.warehouse_minimum_audit (
           org_id, audit_id, warehouse_id, product_id, min_qty_before, min_qty_after,
           reason, changed_by, changed_by_membership_id, idempotency_key
         )
         VALUES ($1, $2, $3, $4, 0, $5::numeric(14, 3), $6, $7, $8, $9)`,
        [
          input.orgId,
          `min_${crypto.randomUUID()}`,
          job.warehouse_id,
          productId,
          minDb,
          `CSV opening balance import ${input.importId} row ${row.rowNumber}`,
          input.actorUserId,
          input.actorMembershipId,
          `csvmin:${input.importId}:${row.rowNumber}`,
        ],
      );

      if (openingMillis > 0n) {
        await tx.query(
          `INSERT INTO public.stock_movements (
             org_id, movement_id, warehouse_id, product_id, movement_kind,
             qty_delta, balance_before, balance_after, unit_price_pkr,
             reference_type, reference_id, reason,
             actor_user_id, actor_membership_id, idempotency_key
           )
           VALUES (
             $1, $2, $3, $4, 'opening_balance',
             $5::numeric(14, 3), 0, $5::numeric(14, 3), $6::numeric(14, 2),
             'csv_import', $7, $8,
             $9, $10, $11
           )`,
          [
            input.orgId,
            `mov_${crypto.randomUUID()}`,
            job.warehouse_id,
            productId,
            qtyDb,
            openingPricePaisa !== null ? formatDbPkr(openingPricePaisa) : null,
            input.importId,
            `CSV opening balance row ${row.rowNumber}`,
            input.actorUserId,
            input.actorMembershipId,
            `csv:${input.importId}:${row.rowNumber}`,
          ],
        );
      }

      await tx.query("RELEASE SAVEPOINT sp_csv_row");
      appliedCount += 1;
    } catch (err) {
      await tx.query("ROLLBACK TO SAVEPOINT sp_csv_row");
      await tx.query("RELEASE SAVEPOINT sp_csv_row");
      if (!(err instanceof ToolInputError)) throw err;
      const reason = sanitizeCsvMessageText(
        err.message,
        180,
      );
      await tx.query(
        `INSERT INTO public.inventory_csv_import_failures (
           org_id, import_id, batch_index, row_number, sku, error_reason
         )
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
        [
          input.orgId,
          input.importId,
          input.batchIndex,
          row.rowNumber,
          row.sku,
          reason,
        ],
      );
      failedCount += 1;
    }
  }

  await tx.query(
    `UPDATE public.inventory_csv_import_batches
     SET status = 'applied',
         applied_count = $4,
         failed_count = $5,
         processed_at = now(),
         updated_at = now()
     WHERE org_id = $1 AND import_id = $2 AND batch_index = $3`,
    [input.orgId, input.importId, input.batchIndex, appliedCount, failedCount],
  );

  const progress = await recomputeImportJobProgress(tx, input.orgId, input.importId);
  return {
    alreadyTerminal: false,
    appliedCount,
    failedCount,
    jobStatus: progress.status,
  };
}

export async function markCsvImportBatchTerminalFailureInDb(
  tx: PgClientLike,
  input: {
    orgId: string;
    importId: string;
    batchIndex: number;
    status: "refused" | "dead_lettered";
    reason: string;
  },
): Promise<{ ignoredAlreadyApplied: boolean; jobStatus: CsvImportStatus | null }> {
  // Match the consumer lock order so parallel DLQ deliveries cannot lose counts.
  await tx.query("SELECT import_id FROM public.inventory_csv_imports WHERE org_id = $1 AND import_id = $2 FOR UPDATE", [input.orgId, input.importId]);
  const batchRes = await tx.query<{ status: string; rows_json: unknown }>(
    `SELECT status, rows_json
     FROM public.inventory_csv_import_batches
     WHERE org_id = $1 AND import_id = $2 AND batch_index = $3
     FOR UPDATE`,
    [input.orgId, input.importId, input.batchIndex],
  );
  const batch = batchRes.rows[0];
  if (!batch) {
    return { ignoredAlreadyApplied: true, jobStatus: null };
  }
  // Protect against late or out-of-order DLQ deliveries after an already committed batch!
  if (
    batch.status === "applied" ||
    batch.status === "refused" ||
    batch.status === "dead_lettered"
  ) {
    return { ignoredAlreadyApplied: true, jobStatus: null };
  }

  const rows = z.array(validatedInventoryCsvRowSchema).parse(batch.rows_json);
  const safeReason = sanitizeCsvMessageText(input.reason, 180);

  for (const row of rows) {
    await tx.query(
      `INSERT INTO public.inventory_csv_import_failures (
         org_id, import_id, batch_index, row_number, sku, error_reason
       )
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
      [input.orgId, input.importId, input.batchIndex, row.rowNumber, row.sku, safeReason],
    );
  }

  await tx.query(
    `UPDATE public.inventory_csv_import_batches
     SET status = $4,
         applied_count = 0,
         failed_count = $5,
         error_summary = $6,
         processed_at = now(),
         updated_at = now()
     WHERE org_id = $1 AND import_id = $2 AND batch_index = $3`,
    [
      input.orgId,
      input.importId,
      input.batchIndex,
      input.status,
      rows.length,
      safeReason,
    ],
  );

  if (input.status === "refused") {
    await tx.query(
      `UPDATE public.inventory_csv_imports
       SET refused_reason = COALESCE(refused_reason, $3), updated_at = now()
       WHERE org_id = $1 AND import_id = $2`,
      [input.orgId, input.importId, safeReason],
    );
  }

  const progress = await recomputeImportJobProgress(tx, input.orgId, input.importId);
  return { ignoredAlreadyApplied: false, jobStatus: progress.status };
}

export async function getCsvImportStatusFromDb(
  tx: PgClientLike,
  input: { orgId: string; importId: string },
): Promise<{ warehouseId: string; view: CsvImportStatusView } | null> {
  const jobRes = await tx.query<{
    import_id: string;
    warehouse_id: string;
    warehouse_code: string;
    status: string;
    total_rows: number;
    applied_rows: number;
    queue_dispatched_at: string | null;
    failed_rows: number;
    batches_total: number;
    refused_reason: string | null;
    created_at: string;
    completed_at: string | null;
  }>(
    `SELECT j.import_id, j.warehouse_id, w.code AS warehouse_code,
            j.queue_dispatched_at, j.status, j.total_rows, j.applied_rows, j.failed_rows,
            j.batches_total, j.refused_reason,
            j.created_at::text, j.completed_at::text
     FROM public.inventory_csv_imports j
     INNER JOIN public.warehouses w
       ON w.org_id = j.org_id AND w.warehouse_id = j.warehouse_id
     WHERE j.org_id = $1 AND j.import_id = $2
     LIMIT 1 FOR SHARE OF j`,
    [input.orgId, input.importId],
  );
  const job = jobRes.rows[0];
  if (!job) return null;

  const [batchCountsRes, failuresRes] = await Promise.all([
    tx.query<{
      completed_batches: string;
      failed_batches: string;
      pending_batches: string;
    }>(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'applied')::text AS completed_batches,
         COUNT(*) FILTER (WHERE status IN ('dead_lettered', 'refused'))::text AS failed_batches,
         COUNT(*) FILTER (WHERE status IN ('pending', 'queued', 'processing', 'failed'))::text AS pending_batches
       FROM public.inventory_csv_import_batches
       WHERE org_id = $1 AND import_id = $2`,
      [input.orgId, input.importId],
    ),
    tx.query<{ row_number: number; sku: string | null; error_reason: string }>(
      `SELECT row_number, sku, error_reason
       FROM public.inventory_csv_import_failures
       WHERE org_id = $1 AND import_id = $2
       ORDER BY row_number ASC`,
      [input.orgId, input.importId],
    ),
  ]);

  const counts = batchCountsRes.rows[0]!;
  const status = job.status === "queued" && !job.queue_dispatched_at
    ? "dispatch_unconfirmed" : job.status as CsvImportStatus;
  const totalRows = Number(job.total_rows);
  const appliedRows = Number(job.applied_rows);
  const failedRows = Number(job.failed_rows);
  const pendingRows = Math.max(0, totalRows - appliedRows - failedRows);
  const finished = ["completed", "completed_with_errors", "refused", "dead_lettered"].includes(
    status,
  );

  let recoveryGuidance: string | null = null;
  if (!finished && !job.queue_dispatched_at) {
    recoveryGuidance =
      "Queue delivery unconfirmed. Re-run start_inventory_csv_import with the same previewId and idempotencyKey to recover without duplicating applied rows.";
  } else if (status === "dead_lettered" || status === "completed_with_errors") {
    recoveryGuidance =
      "Review failed rows in 'failures', correct only unapplied rows in a new CSV, run preview_inventory_csv again, and do not re-upload rows that were already applied.";
  } else if (status === "refused") {
    recoveryGuidance =
      "An authorized active supervisor or manager with warehouse write access must run a fresh preview and import for remaining rows.";
  }

  return {
    warehouseId: job.warehouse_id,
    view: {
      importId: job.import_id,
      warehouseCode: job.warehouse_code,
      status,
      finished,
      totalRows,
      appliedRows,
      failedRows,
      pendingRows,
      batchesTotal: Number(job.batches_total),
      batchesCompleted: Number(counts.completed_batches),
      batchesFailed: Number(counts.failed_batches),
      batchesPending: Number(counts.pending_batches),
      refusedReason: status === "refused" || status === "dead_lettered" ? job.refused_reason : null,
      failures: failuresRes.rows.map((f) => ({
        rowNumber: Number(f.row_number),
        sku: f.sku,
        reason: f.error_reason,
      })),
      recoveryGuidance,
      createdAt: job.created_at,
      completedAt: job.completed_at,
    },
  };
}

/**
 * Queue consumer entrypoint for both `<worker>-csv-imports` and `<worker>-csv-imports-dlq`.
 * Validates message shape, rechecks live company membership + inventory role + warehouse
 * write access before every batch write, keeps raw CSV data out of logs, and isolates DLQs.
 */
export async function handleCsvImportQueueBatch(
  batch: MessageBatch<unknown>,
  env: Env,
): Promise<void> {
  const { csvImports, csvImportsDlq } = queueNames(env.QUEUE_NAME_PREFIX);
  const isMain = batch.queue === csvImports;
  const isDlq = batch.queue === csvImportsDlq;

  if (!isMain && !isDlq) {
    logAsyncJobTelemetry({
      level: "warn",
      kind: "queue",
      operation: "csv_import.unexpected_queue",
      outcome: "refused",
      failureClass: "unexpected_queue",
    });
    for (const msg of batch.messages) {
      msg.ack();
    }
    return;
  }

  for (const msg of batch.messages) {
    const started = performance.now();
    const parsed = csvImportQueueMessageSchema.safeParse(msg.body);
    if (!parsed.success) {
      logAsyncJobTelemetry({
        level: "warn",
        kind: "queue",
        operation: isDlq ? "csv_import.dlq.invalid" : "csv_import.consume.invalid",
        outcome: "refused",
        attempt: msg.attempts,
        durationMs: performance.now() - started,
        failureClass: "invalid_message",
      });
      msg.ack();
      continue;
    }

    const payload = parsed.data;
    const { orgId, userId, membershipId, role, requestId } = payload.envelope;
    const spanName = isDlq
      ? "stockroom.queue.csv_imports.dlq"
      : "stockroom.queue.csv_imports.consume";

    await inSpan(spanName, { requestId, traceContext: payload.traceContext }, async () => {
      const routing = await resolveTenantRoutingForOrg(env.AUTH_DB, orgId, requestId);
      if (!routing) {
        logAsyncJobTelemetry({
          level: "warn",
          kind: "queue",
          operation: isDlq ? "csv_import.dlq" : "csv_import.consume",
          outcome: "refused",
          orgId,
          jobId: payload.importId,
          requestId,
          batchIndex: payload.batchIndex,
          attempt: msg.attempts,
          durationMs: performance.now() - started,
          failureClass: "tenant_not_found",
        });
        msg.ack();
        return;
      }

      const bgTenantRef: TenantContext = {
        orgId: routing.orgId,
        orgName: routing.orgName,
        tier: routing.tier,
        dbBinding: routing.dbBinding,
        userId,
        membershipId,
        name: "",
        email: "",
        emailVerified: true,
        role: role === "manager" ? "admin" : "member",
        requestId,
      };

      if (isDlq) {
        try {
          await withTenantDb(env, bgTenantRef, (tx) =>
            markCsvImportBatchTerminalFailureInDb(tx, {
              orgId,
              importId: payload.importId,
              batchIndex: payload.batchIndex,
              status: "dead_lettered",
              reason:
                "Batch exhausted main queue retries and moved to the dead-letter queue.",
            }),
          );
          logAsyncJobTelemetry({
            level: "error",
            kind: "queue",
            operation: "csv_import.dlq",
            outcome: "dead_lettered",
            orgId,
            jobId: payload.importId,
            requestId,
            batchIndex: payload.batchIndex,
            attempt: msg.attempts,
            durationMs: performance.now() - started,
            failureClass: "dlq_exhausted",
          });
          msg.ack();
        } catch (err) {
          logAsyncJobTelemetry({
            level: "error",
            kind: "queue",
            operation: "csv_import.dlq",
            outcome: "retry",
            orgId,
            jobId: payload.importId,
            requestId,
            batchIndex: payload.batchIndex,
            attempt: msg.attempts,
            durationMs: performance.now() - started,
            failureClass: diagnosticErrorType(err),
          });
          msg.retry();
        }
        return;
      }

      // Main queue consumer: look up target warehouse, recheck live D1 membership, role,
      // and warehouse write access before applying any stock changes.
      let warehouseIdForJob: string | null = null;
      try {
        warehouseIdForJob = await withTenantDb(env, bgTenantRef, async (tx) => {
          const r = await tx.query<{ warehouse_id: string }>(
            `SELECT warehouse_id FROM public.inventory_csv_imports WHERE org_id = $1 AND import_id = $2
               AND started_by = $3 AND started_by_membership_id = $4 AND started_role = $5 LIMIT 1`,
            [orgId, payload.importId, userId, membershipId, role],
          );
          return r.rows[0]?.warehouse_id ?? null;
        });
      } catch (err) {
        logAsyncJobTelemetry({
          level: "error",
          kind: "queue",
          operation: "csv_import.lookup",
          outcome: "retry",
          orgId,
          jobId: payload.importId,
          requestId,
          batchIndex: payload.batchIndex,
          attempt: msg.attempts,
          durationMs: performance.now() - started,
          failureClass: diagnosticErrorType(err),
        });
        msg.retry();
        return;
      }

      if (!warehouseIdForJob) {
        logAsyncJobTelemetry({
          level: "warn",
          kind: "queue",
          operation: "csv_import.consume",
          outcome: "refused",
          orgId,
          jobId: payload.importId,
          requestId,
          batchIndex: payload.batchIndex,
          attempt: msg.attempts,
          durationMs: performance.now() - started,
          failureClass: "job_not_found",
        });
        msg.ack();
        return;
      }

      const auth = await authorizeWarehouseAction({
        env,
        caller: bgTenantRef,
        warehouseIdOrCode: warehouseIdForJob,
        accessMode: "write",
      });

      const liveRole: InventoryRole | null = auth.ok
        ? auth.decision.effectiveRole
        : null;
      const membershipChanged =
        auth.ok && auth.tenant.membershipId !== membershipId;
      const roleInsufficient =
        !auth.ok || liveRole !== role;

      if (!auth.ok || membershipChanged || roleInsufficient) {
        const reason = !auth.ok
          ? auth.reason
          : membershipChanged
            ? "Caller membership generation changed before CSV batch executed."
            : "Current role cannot execute warehouse CSV imports.";
        try {
          await withTenantDb(env, bgTenantRef, (tx) =>
            markCsvImportBatchTerminalFailureInDb(tx, {
              orgId,
              importId: payload.importId,
              batchIndex: payload.batchIndex,
              status: "refused",
              reason,
            }),
          );
          logAsyncJobTelemetry({
            level: "warn",
            kind: "queue",
            operation: "csv_import.consume",
            outcome: "refused",
            orgId,
            jobId: payload.importId,
            requestId,
            batchIndex: payload.batchIndex,
            attempt: msg.attempts,
            durationMs: performance.now() - started,
            failureClass: "authority_revoked",
          });
          msg.ack();
        } catch (err) {
          logAsyncJobTelemetry({
            level: "error",
            kind: "queue",
            operation: "csv_import.refusal_record",
            outcome: "retry",
            orgId,
            jobId: payload.importId,
            requestId,
            batchIndex: payload.batchIndex,
            attempt: msg.attempts,
            durationMs: performance.now() - started,
            failureClass: diagnosticErrorType(err),
          });
          msg.retry();
        }
        return;
      }

      try {
        const applied = await withTenantDb(env, auth.tenant, (tx) =>
          applyCsvImportBatchInDb(tx, {
            orgId,
            importId: payload.importId,
            batchIndex: payload.batchIndex,
            actorUserId: auth.tenant.userId,
            actorMembershipId: auth.tenant.membershipId,
            actorRole: auth.decision.effectiveRole,
            attempt: msg.attempts,
          }),
        );
        logAsyncJobTelemetry({
          kind: "queue",
          operation: "csv_import.consume",
          outcome: applied.alreadyTerminal ? "ok" : "applied",
          orgId,
          jobId: payload.importId,
          requestId,
          batchIndex: payload.batchIndex,
          attempt: msg.attempts,
          durationMs: performance.now() - started,
        });
        msg.ack();
      } catch (err) {
        if (isNonRetryableDbError(err)) {
          const recorded = await withTenantDb(env, auth.tenant, (tx) =>
            markCsvImportBatchTerminalFailureInDb(tx, {
              orgId,
              importId: payload.importId,
              batchIndex: payload.batchIndex,
              status: "refused",
              reason: "Database rejected this batch. Check catalog and warehouse constraints.",
            }),
          ).catch(() => undefined);
          if (!recorded) {
            msg.retry();
            return;
          }
          logAsyncJobTelemetry({
            level: "error",
            kind: "queue",
            operation: "csv_import.consume",
            outcome: "refused",
            orgId,
            jobId: payload.importId,
            requestId,
            batchIndex: payload.batchIndex,
            attempt: msg.attempts,
            durationMs: performance.now() - started,
            failureClass: "non_retryable_db",
          });
          msg.ack();
          return;
        }
        logAsyncJobTelemetry({
          level: "error",
          kind: "queue",
          operation: "csv_import.consume",
          outcome: "retry",
          orgId,
          jobId: payload.importId,
          requestId,
          batchIndex: payload.batchIndex,
          attempt: msg.attempts,
          durationMs: performance.now() - started,
          failureClass: diagnosticErrorType(err),
        });
        msg.retry();
      }
    });
  }
}

export function buildCsvQueueMessages(input: {
  importId: string;
  batches: readonly CsvImportBatchDispatchRecord[];
  caller: TenantContext;
  role: "supervisor" | "manager";
}): Array<{ body: CsvImportQueueMessage }> {
  const traceContext = captureTrace();
  return input.batches.map((b) => ({
    body: {
      version: 1 as const,
      importId: input.importId,
      batchIndex: b.batchIndex,
      envelope: {
        orgId: input.caller.orgId,
        userId: input.caller.userId,
        membershipId: input.caller.membershipId,
        role: input.role,
        requestId: input.caller.requestId,
      },
      traceContext,
    },
  }));
}
