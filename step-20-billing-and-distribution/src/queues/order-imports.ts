import { credits } from "../durable-objects/credits";
import { reconcile, jobStillAllowed } from "../billing/recovery";
import { recordOperation } from "../billing/operation";
import { queueNames } from "./names";
import { logDiagnostic } from "../telemetry/diagnostics";
import { traceCarrierField } from "../telemetry/trace-context";
import { captureTrace, inSpan } from "../telemetry/spans";
import { z } from "zod";
import { type PgClientLike, sanitizeDbError } from "../db/client";
import { ToolInputError, tenantEntityIdSchema } from "../db/queries";
import {
  type TenantRoutingTarget,
  resolveImportAuthority,
  resolveTenantRoutingForOrg,
} from "../tenant/context";
import {
  type TenantContext,
  type TenantEnvelope,
  createTenantEnvelope,
} from "../tenant/helpers";
import { withTenantDb } from "../tenant/router";
import {
  IMPORT_BATCH_SIZE,
  MAX_IMPORT_CSV_BYTES,
  MAX_IMPORT_ROWS,
  type ParsedCsvImport,
  type QueuedOrderRow,
  type ValidatedImportRow,
  chunkOrderImportRows,
  deriveDeterministicImportOrderId,
  importIdSchema,
  isTransientQueueError,
  parseOrderImportCsv,
  queuedOrderRowSchema,
  sanitizeErrorSnippet,
  validateQueuedRowShape,
} from "./csv";

export {
  IMPORT_BATCH_SIZE,
  MAX_IMPORT_CSV_BYTES,
  MAX_IMPORT_ROWS,
  type ParsedCsvImport,
  type QueuedOrderRow,
  chunkOrderImportRows,
  deriveDeterministicImportOrderId,
  importIdSchema,
  isTransientQueueError,
  parseOrderImportCsv,
  queuedOrderRowSchema,
  sanitizeErrorSnippet,
};

export const MAX_STATUS_FAILURE_DETAILS = 20;
export const MAX_STATUS_FAILURE_GROUPS = 10;
export const MAX_QUEUE_MESSAGE_BYTES = 128_000;
export const MAX_QUEUE_SEND_BATCH_BYTES = 256_000;
export const MAX_QUEUE_SEND_BATCH_MESSAGES = 100;
export const STALE_IMPORT_THRESHOLD_MS = 5 * 60 * 1000;
export const DLQ_FAILURE_REASON =
  "Message exhausted main-queue retries and was moved to the dead-letter queue.";

export const IMPORT_STATUSES = [
  "queued",
  "processing",
  "completed",
  "completed_with_errors",
  "refused",
] as const;
export type ImportStatus = (typeof IMPORT_STATUSES)[number];

export const tenantEnvelopeSchema = z.object({
  orgId: z.string().trim().min(1),
  userId: z.string().trim().min(1),
  requestId: z.string().trim().min(1),
});

export const orderImportMessageSchema = z.object({
  traceContext: traceCarrierField,
  version: z.literal(1),
  importId: tenantEntityIdSchema,
  envelope: tenantEnvelopeSchema,
  batchIndex: z.number().int().nonnegative(),
  rows: z
    .array(queuedOrderRowSchema)
    .min(1)
    .max(IMPORT_BATCH_SIZE)
    .refine(
      (rows) => new Set(rows.map((r) => r.rowNumber)).size === rows.length,
      "Queue batch rows must have unique rowNumber values.",
    ),
});

export type OrderImportMessage = z.infer<typeof orderImportMessageSchema>;

export interface CreateImportJobInput {
  importId: string;
  startedByUserId: string;
  totalRows: number;
}

/** Inserts a new `public.imports` tracking row inside the caller's tenant transaction. */
export async function createImportJob(
  tx: PgClientLike,
  orgId: string,
  input: CreateImportJobInput,
): Promise<void> {
  await recordOperation(tx, orgId);
  await tx.query(
    `INSERT INTO public.imports (
       org_id,
       import_id,
       started_by_user_id,
       status,
       total_rows,
       rows_done,
       rows_failed
     )
     VALUES ($1, $2, $3, 'queued', $4, 0, 0)`,
    [orgId, input.importId, input.startedByUserId, input.totalRows],
  );
}

/** Fence late deliveries under the same header lock used by consumers. */
export async function stopDispatch(tx: PgClientLike, org: string, job: string) {
  const row = (
    await tx.query<{ total_rows: number }>(
      "UPDATE imports SET status='refused',refused_reason='Dispatch recovery stopped',finished_at=now() WHERE org_id=$1 AND import_id=$2 AND status IN ('queued','processing') RETURNING total_rows",
      [org, job],
    )
  ).rows[0];
  if (row)
    await markAllRemainingRowsRefusedAndRecompute(
      tx,
      org,
      job,
      row.total_rows,
      "Dispatch recovery stopped",
    );
}

export const getImportStatusOutputSchema = z.object({
  organizationId: z.string(),
  importId: z.string(),
  status: z.enum(IMPORT_STATUSES),
  finished: z.boolean(),
  stalled: z.boolean(),
  totalRows: z.number().int().positive(),
  rowsDone: z.number().int().nonnegative(),
  rowsFailed: z.number().int().nonnegative(),
  unsavedRows: z.array(z.number().int().positive()).optional(),
  rowsPending: z.number().int().nonnegative(),
  refusedReason: z.string().nullable(),
  failureDetails: z.array(
    z.object({
      rowNumber: z.number().int().positive(),
      status: z.enum(["failed", "refused"]),
      reason: z.string(),
    }),
  ),
  failureSummaryByReason: z.array(
    z.object({
      reason: z.string(),
      count: z.number().int().positive(),
    }),
  ),
  failuresTruncated: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  finishedAt: z.string().nullable(),
  summary: z.string(),
});

export type ImportStatusResult = z.infer<typeof getImportStatusOutputSchema>;

/**
 * Reads import progress and summarized failure reasons scoped strictly to `orgId` and
 * `startedByUserId`. Returns `null` if the import belongs to another user or company.
 */
export async function getImportStatusForUser(
  tx: PgClientLike,
  orgId: string,
  startedByUserId: string,
  rawImportId: string,
  nowMs: number = Date.now(),
): Promise<ImportStatusResult | null> {
  const parsedImportId = importIdSchema.safeParse(rawImportId);
  if (!parsedImportId.success) {
    throw new ToolInputError(
      parsedImportId.error.issues[0]?.message ?? "Invalid importId format.",
    );
  }
  const importId = parsedImportId.data.toUpperCase();

  const importRes = await tx.query<{
    import_id: string;
    status: ImportStatus;
    total_rows: number;
    rows_done: number;
    rows_failed: number;
    refused_reason: string | null;
    created_at: string;
    updated_at: string;
    finished_at: string | null;
  }>(
    `SELECT
       import_id,
       status,
       total_rows::INTEGER AS total_rows,
       rows_done::INTEGER AS rows_done,
       rows_failed::INTEGER AS rows_failed,
       refused_reason,
       created_at::text AS created_at,
       updated_at::text AS updated_at,
       finished_at::text AS finished_at
     FROM public.imports
     WHERE org_id = $1 AND import_id = $2 AND started_by_user_id = $3
     LIMIT 1`,
    [orgId, importId, startedByUserId],
  );

  const header = importRes.rows[0];
  if (!header) {
    return null;
  }

  const failuresRes = await tx.query<{
    row_number: number;
    status: "failed" | "refused";
    error_reason: string | null;
  }>(
    `SELECT
       row_number::INTEGER AS row_number,
       status,
       error_reason
     FROM public.import_rows
     WHERE org_id = $1 AND import_id = $2 AND status IN ('failed', 'refused')
     ORDER BY row_number ASC
     LIMIT ${MAX_STATUS_FAILURE_DETAILS + 1}`,
    [orgId, importId],
  );

  const failuresTruncated =
    failuresRes.rows.length > MAX_STATUS_FAILURE_DETAILS;
  const failureDetails = failuresRes.rows
    .slice(0, MAX_STATUS_FAILURE_DETAILS)
    .map((r) => ({
      rowNumber: r.row_number,
      status: r.status,
      reason: r.error_reason ?? "Row failed without an error reason.",
    }));

  const groupedRes = await tx.query<{
    reason: string;
    count: number;
  }>(
    `SELECT
       COALESCE(error_reason, 'Unknown error') AS reason,
       COUNT(*)::INTEGER AS count
     FROM public.import_rows
     WHERE org_id = $1 AND import_id = $2 AND status IN ('failed', 'refused')
     GROUP BY COALESCE(error_reason, 'Unknown error')
     ORDER BY count DESC, reason ASC
     LIMIT ${MAX_STATUS_FAILURE_GROUPS}`,
    [orgId, importId],
  );

  const finished =
    header.status === "completed" ||
    header.status === "completed_with_errors" ||
    header.status === "refused";
  const rowsPending = finished
    ? 0
    : Math.max(0, header.total_rows - header.rows_done - header.rows_failed);
  const updatedAtMs = Date.parse(header.updated_at);
  const stalled =
    !finished &&
    rowsPending > 0 &&
    Number.isFinite(updatedAtMs) &&
    nowMs - updatedAtMs > STALE_IMPORT_THRESHOLD_MS;

  let summary = `Import ${header.import_id} (${header.status}): ${header.rows_done}/${header.total_rows} row(s) imported, ${header.rows_failed} failed, ${rowsPending} pending.`;
  if (header.status === "refused" && header.refused_reason) {
    summary += ` Refused reason: ${header.refused_reason}`;
  } else if (failureDetails.length > 0) {
    const topReasons = groupedRes.rows
      .slice(0, 3)
      .map((g) => `${g.count}x ${g.reason}`)
      .join("; ");
    summary += ` Failures: ${topReasons}${failuresTruncated ? ` (showing first ${failureDetails.length} row errors)` : ""}.`;
  }
  if (stalled) {
    summary +=
      " Note: no progress has been recorded for over 5 minutes; remaining batches may be retrying or awaiting dead-letter queue finalization.";
  }

  return {
    organizationId: orgId,
    importId: header.import_id,
    status: header.status,
    finished,
    stalled,
    totalRows: header.total_rows,
    rowsDone: header.rows_done,
    rowsFailed: header.rows_failed,
    rowsPending,
    ...(finished && header.rows_done < header.total_rows
      ? {
          unsavedRows: (
            await tx.query<{ n: number }>(
              "SELECT n FROM generate_series(1,$3::int) n WHERE NOT EXISTS (SELECT 1 FROM import_rows WHERE org_id=$1 AND import_id=$2 AND row_number=n AND status='succeeded') ORDER BY n",
              [orgId, importId, header.total_rows],
            )
          ).rows.map((r) => r.n),
        }
      : {}),
    refusedReason: header.refused_reason,
    failureDetails,
    failureSummaryByReason: groupedRes.rows,
    failuresTruncated,
    createdAt: header.created_at,
    updatedAt: header.updated_at,
    finishedAt: header.finished_at,
    summary,
  };
}

async function recomputeImportHeader(
  tx: PgClientLike,
  orgId: string,
  importId: string,
  totalRows: number,
  currentStatus: ImportStatus,
): Promise<void> {
  const countsRes = await tx.query<{
    rows_done: number;
    rows_failed: number;
  }>(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'succeeded')::INTEGER AS rows_done,
       COUNT(*) FILTER (WHERE status IN ('failed', 'refused'))::INTEGER AS rows_failed
     FROM public.import_rows
     WHERE org_id = $1 AND import_id = $2`,
    [orgId, importId],
  );
  const rowsDone = countsRes.rows[0]?.rows_done ?? 0;
  const rowsFailed = countsRes.rows[0]?.rows_failed ?? 0;

  if (currentStatus === "refused") {
    await tx.query(
      `UPDATE public.imports
       SET rows_done = $3,
           rows_failed = $4,
           updated_at = now(),
           finished_at = COALESCE(finished_at, now())
       WHERE org_id = $1 AND import_id = $2`,
      [orgId, importId, rowsDone, rowsFailed],
    );
    return;
  }

  const finished = rowsDone + rowsFailed >= totalRows;
  const nextStatus: ImportStatus = !finished
    ? "processing"
    : rowsFailed > 0
      ? "completed_with_errors"
      : "completed";

  await tx.query(
    `UPDATE public.imports
     SET status = $3,
         rows_done = $4,
         rows_failed = $5,
         updated_at = now(),
         finished_at = CASE WHEN $6 THEN COALESCE(finished_at, now()) ELSE NULL END
     WHERE org_id = $1 AND import_id = $2`,
    [orgId, importId, nextStatus, rowsDone, rowsFailed, finished],
  );
}

/**
 * Marks all remaining unrecorded rows `1..totalRows` as `'refused'` under the `FOR UPDATE`
 * header lock so `rowsPending` immediately becomes 0 even when other batches are still in flight.
 */
async function markAllRemainingRowsRefusedAndRecompute(
  tx: PgClientLike,
  orgId: string,
  importId: string,
  totalRows: number,
  reason: string,
): Promise<void> {
  if (totalRows > 0) {
    await tx.query(
      `INSERT INTO public.import_rows (org_id, import_id, row_number, status, order_id, error_reason)
       SELECT $1, $2, gs, 'refused', NULL, $4
       FROM generate_series(1, $3::integer) AS gs
       ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
      [orgId, importId, totalRows, reason],
    );
  }
  await recomputeImportHeader(tx, orgId, importId, totalRows, "refused");
}

async function recordImportRefusal(
  env: Env,
  routing: TenantRoutingTarget,
  message: OrderImportMessage,
  reason: string,
): Promise<void> {
  await withTenantDb(env, routing, async (tx) => {
    const headerRes = await tx.query<{
      import_id: string;
      started_by_user_id: string;
      status: ImportStatus;
      total_rows: number;
      refused_reason: string | null;
    }>(
      `SELECT import_id, started_by_user_id, status, total_rows::INTEGER AS total_rows, refused_reason
       FROM public.imports
       WHERE org_id = $1 AND import_id = $2
       FOR UPDATE`,
      [routing.orgId, message.importId],
    );

    const header = headerRes.rows[0];
    if (!header || header.started_by_user_id !== message.envelope.userId) {
      return;
    }

    // Never overwrite an already-finished import on a late or duplicate delivery.
    if (
      header.status === "completed" ||
      header.status === "completed_with_errors"
    ) {
      return;
    }

    const effectiveReason = header.refused_reason ?? reason;

    await tx.query(
      `UPDATE public.imports
       SET status = 'refused',
           refused_reason = COALESCE(refused_reason, $3),
           updated_at = now(),
           finished_at = COALESCE(finished_at, now())
       WHERE org_id = $1 AND import_id = $2`,
      [routing.orgId, message.importId, effectiveReason],
    );

    await markAllRemainingRowsRefusedAndRecompute(
      tx,
      routing.orgId,
      message.importId,
      header.total_rows,
      effectiveReason,
    );
  });
}

async function processMainOrderImportMessage(
  env: Env,
  message: OrderImportMessage,
): Promise<void> {
  const authority = await resolveImportAuthority(
    env.AUTH_DB,
    message.envelope.userId,
    message.envelope.orgId,
    message.envelope.requestId,
  );

  if (!authority.allowed) {
    if (!authority.routing) {
      logDiagnostic(
        "warn",
        "import.authority_refused",
        undefined,
        message.envelope.requestId,
      );
      return;
    }
    await recordImportRefusal(
      env,
      authority.routing,
      message,
      authority.reason,
    );
    return;
  }

  const { tenant } = authority;
  if (!(await credits(env, tenant.orgId).authorized(message.importId))) {
    await recordImportRefusal(
      env,
      tenant,
      message,
      "Billing authorization ended. Import stopped.",
    );
    return;
  }
  await withTenantDb(env, tenant, async (tx) => {
    const headerRes = await tx.query<{
      import_id: string;
      started_by_user_id: string;
      status: ImportStatus;
      total_rows: number;
      refused_reason: string | null;
    }>(
      `SELECT
         import_id,
         started_by_user_id,
         status,
         total_rows::INTEGER AS total_rows,
         refused_reason
       FROM public.imports
       WHERE org_id = $1 AND import_id = $2
       FOR UPDATE`,
      [tenant.orgId, message.importId],
    );

    const header = headerRes.rows[0];
    if (!header) {
      // Cross-company or non-existent importId: never retry.
      logDiagnostic(
        "warn",
        "import.record_missing",
        undefined,
        tenant.requestId,
      );
      return;
    }

    if (header.started_by_user_id !== tenant.userId) {
      logDiagnostic(
        "warn",
        "import.owner_mismatch",
        undefined,
        tenant.requestId,
      );
      return;
    }

    if (header.status === "refused") {
      const reason =
        header.refused_reason ??
        "Import was refused because caller authority changed.";
      await markAllRemainingRowsRefusedAndRecompute(
        tx,
        tenant.orgId,
        message.importId,
        header.total_rows,
        reason,
      );
      return;
    }

    const boundedRows = message.rows.filter(
      (r) => r.rowNumber >= 1 && r.rowNumber <= header.total_rows,
    );
    const rowNumbers = boundedRows.map((r) => r.rowNumber);
    const existingRes =
      rowNumbers.length > 0
        ? await tx.query<{ row_number: number }>(
            `SELECT row_number::INTEGER AS row_number
             FROM public.import_rows
             WHERE org_id = $1 AND import_id = $2 AND row_number = ANY($3::int[])`,
            [tenant.orgId, message.importId, rowNumbers],
          )
        : { rows: [] };
    const alreadyProcessed = new Set(existingRes.rows.map((r) => r.row_number));

    const pendingRows = boundedRows.filter(
      (r) => !alreadyProcessed.has(r.rowNumber),
    );
    if (pendingRows.length === 0) {
      await recomputeImportHeader(
        tx,
        tenant.orgId,
        message.importId,
        header.total_rows,
        header.status,
      );
      return;
    }

    const shapeResults = pendingRows.map(validateQueuedRowShape);
    const candidateRows = shapeResults.filter(
      (r): r is Extract<ValidatedImportRow, { ok: true }> => r.ok,
    );

    const uniqueCustomerIds = Array.from(
      new Set(candidateRows.map((r) => r.customerId)),
    );
    const uniqueProductIds = Array.from(
      new Set(candidateRows.map((r) => r.productId)),
    );

    const validCustomers = new Set<string>();
    if (uniqueCustomerIds.length > 0) {
      const custRes = await tx.query<{ customer_id: string }>(
        `SELECT customer_id
         FROM public.customers
         WHERE org_id = $1 AND customer_id = ANY($2::text[])`,
        [tenant.orgId, uniqueCustomerIds],
      );
      for (const row of custRes.rows) {
        validCustomers.add(row.customer_id);
      }
    }

    const productPrices = new Map<string, number>();
    if (uniqueProductIds.length > 0) {
      const prodRes = await tx.query<{
        product_id: string;
        catalog_price: number;
      }>(
        `SELECT product_id, catalog_price::DOUBLE PRECISION AS catalog_price
         FROM public.products
         WHERE org_id = $1 AND product_id = ANY($2::text[]) AND active = true`,
        [tenant.orgId, uniqueProductIds],
      );
      for (const row of prodRes.rows) {
        productPrices.set(row.product_id, row.catalog_price);
      }
    }

    const validOrdersPayload: Array<{
      row_number: number;
      order_id: string;
      customer_id: string;
      order_date: string;
      status: string;
      product_id: string;
      quantity: number;
      unit_price: number;
    }> = [];

    const rowOutcomesPayload: Array<{
      row_number: number;
      status: "succeeded" | "failed";
      order_id: string | null;
      error_reason: string | null;
    }> = [];

    for (const item of shapeResults) {
      if (!item.ok) {
        rowOutcomesPayload.push({
          row_number: item.rowNumber,
          status: "failed",
          order_id: null,
          error_reason: item.reason,
        });
        continue;
      }

      if (!validCustomers.has(item.customerId)) {
        rowOutcomesPayload.push({
          row_number: item.rowNumber,
          status: "failed",
          order_id: null,
          error_reason: `Customer "${item.customerId}" was not found.`,
        });
        continue;
      }

      const catalogPrice = productPrices.get(item.productId);
      if (catalogPrice === undefined) {
        rowOutcomesPayload.push({
          row_number: item.rowNumber,
          status: "failed",
          order_id: null,
          error_reason: `Product "${item.productId}" was not found.`,
        });
        continue;
      }

      const orderId = await deriveDeterministicImportOrderId(
        tenant.orgId,
        message.importId,
        item.rowNumber,
      );
      const unitPrice = item.unitPrice ?? catalogPrice;

      validOrdersPayload.push({
        row_number: item.rowNumber,
        order_id: orderId,
        customer_id: item.customerId,
        order_date: item.orderDate,
        status: item.status,
        product_id: item.productId,
        quantity: item.quantity,
        unit_price: unitPrice,
      });

      rowOutcomesPayload.push({
        row_number: item.rowNumber,
        status: "succeeded",
        order_id: orderId,
        error_reason: null,
      });
    }

    if (validOrdersPayload.length > 0) {
      // Revalidate after taking the import lock and before the batch write.
      const latest = await resolveImportAuthority(
        env.AUTH_DB,
        tenant.userId,
        tenant.orgId,
        tenant.requestId,
      );
      if (
        !latest.allowed ||
        latest.tenant.dbBinding !== tenant.dbBinding ||
        !(await jobStillAllowed(tx, env, tenant.orgId, message.importId))
      ) {
        await tx.query(
          "UPDATE imports SET status='refused', refused_reason='Authorization ended during processing',finished_at=now() WHERE org_id=$1 AND import_id=$2",
          [tenant.orgId, message.importId],
        );
        await markAllRemainingRowsRefusedAndRecompute(
          tx,
          tenant.orgId,
          message.importId,
          header.total_rows,
          "Authorization ended during processing",
        );
        return;
      }
      const ordersJson = JSON.stringify(validOrdersPayload);

      await tx.query(
        `INSERT INTO public.orders (
           org_id,
           order_id,
           customer_id,
           order_date,
           status,
           import_id,
           import_row_number
         )
         SELECT
           $1,
           r.order_id,
           r.customer_id,
           r.order_date::date,
           r.status,
           $2,
           r.row_number
         FROM jsonb_to_recordset($3::jsonb) AS r(
           row_number integer,
           order_id text,
           customer_id text,
           order_date text,
           status text
         )
         ON CONFLICT DO NOTHING`,
        [tenant.orgId, message.importId, ordersJson],
      );

      await tx.query(
        `INSERT INTO public.order_items (
           org_id,
           order_id,
           line_no,
           product_id,
           quantity,
           unit_price
         )
         SELECT
           $1,
           r.order_id,
           1,
           r.product_id,
           r.quantity,
           r.unit_price
         FROM jsonb_to_recordset($2::jsonb) AS r(
           order_id text,
           product_id text,
           quantity integer,
           unit_price numeric
         )
         ON CONFLICT (org_id, order_id, line_no) DO NOTHING`,
        [tenant.orgId, ordersJson],
      );
    }

    if (rowOutcomesPayload.length > 0) {
      await tx.query(
        `INSERT INTO public.import_rows (
           org_id,
           import_id,
           row_number,
           status,
           order_id,
           error_reason
         )
         SELECT
           $1,
           $2,
           r.row_number,
           r.status,
           r.order_id,
           r.error_reason
         FROM jsonb_to_recordset($3::jsonb) AS r(
           row_number integer,
           status text,
           order_id text,
           error_reason text
         )
         ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
        [tenant.orgId, message.importId, JSON.stringify(rowOutcomesPayload)],
      );
    }

    await recomputeImportHeader(
      tx,
      tenant.orgId,
      message.importId,
      header.total_rows,
      header.status,
    );
  });
}

async function recordBatchPermanentFailure(
  env: Env,
  message: OrderImportMessage,
  safeErrorReason: string,
): Promise<void> {
  const routing = await resolveTenantRoutingForOrg(
    env.AUTH_DB,
    message.envelope.orgId,
    message.envelope.requestId,
  );
  if (!routing) {
    return;
  }

  const boundedReason = `Permanent batch processing error: ${sanitizeErrorSnippet(safeErrorReason, 180)}`;

  await withTenantDb(env, routing, async (tx) => {
    const headerRes = await tx.query<{
      import_id: string;
      started_by_user_id: string;
      status: ImportStatus;
      total_rows: number;
    }>(
      `SELECT import_id, started_by_user_id, status, total_rows::INTEGER AS total_rows
       FROM public.imports
       WHERE org_id = $1 AND import_id = $2
       FOR UPDATE`,
      [routing.orgId, message.importId],
    );

    const header = headerRes.rows[0];
    if (!header || header.started_by_user_id !== message.envelope.userId) {
      return;
    }
    if (
      header.status === "completed" ||
      header.status === "completed_with_errors" ||
      header.status === "refused"
    ) {
      return;
    }

    const boundedRows = message.rows.filter(
      (r) => r.rowNumber >= 1 && r.rowNumber <= header.total_rows,
    );
    if (boundedRows.length > 0) {
      const rowsPayload = boundedRows.map((r) => ({
        row_number: r.rowNumber,
        error_reason: boundedReason,
      }));
      await tx.query(
        `INSERT INTO public.import_rows (org_id, import_id, row_number, status, order_id, error_reason)
         SELECT $1, $2, r.row_number, 'failed', NULL, r.error_reason
         FROM jsonb_to_recordset($3::jsonb) AS r(row_number integer, error_reason text)
         ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
        [routing.orgId, message.importId, JSON.stringify(rowsPayload)],
      );
    }

    await recomputeImportHeader(
      tx,
      routing.orgId,
      message.importId,
      header.total_rows,
      header.status,
    );
  });
}

async function processDeadLetterImportMessage(
  env: Env,
  message: OrderImportMessage,
): Promise<void> {
  const routing = await resolveTenantRoutingForOrg(
    env.AUTH_DB,
    message.envelope.orgId,
    message.envelope.requestId,
  );
  if (!routing) {
    logDiagnostic(
      "warn",
      "import.dlq_unknown_company",
      undefined,
      message.envelope.requestId,
    );
    return;
  }

  await withTenantDb(env, routing, async (tx) => {
    const headerRes = await tx.query<{
      import_id: string;
      started_by_user_id: string;
      status: ImportStatus;
      total_rows: number;
    }>(
      `SELECT
         import_id,
         started_by_user_id,
         status,
         total_rows::INTEGER AS total_rows
       FROM public.imports
       WHERE org_id = $1 AND import_id = $2
       FOR UPDATE`,
      [routing.orgId, message.importId],
    );

    const header = headerRes.rows[0];
    if (!header || header.started_by_user_id !== message.envelope.userId) {
      return;
    }

    const rowStatus = header.status === "refused" ? "refused" : "failed";
    const boundedRows = message.rows.filter(
      (r) => r.rowNumber >= 1 && r.rowNumber <= header.total_rows,
    );
    if (boundedRows.length > 0) {
      const rowsPayload = boundedRows.map((r) => ({
        row_number: r.rowNumber,
        status: rowStatus,
        error_reason: DLQ_FAILURE_REASON,
      }));

      await tx.query(
        `INSERT INTO public.import_rows (
           org_id,
           import_id,
           row_number,
           status,
           order_id,
           error_reason
         )
         SELECT
           $1,
           $2,
           r.row_number,
           r.status,
           NULL,
           r.error_reason
         FROM jsonb_to_recordset($3::jsonb) AS r(
           row_number integer,
           status text,
           error_reason text
         )
         ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
        [routing.orgId, message.importId, JSON.stringify(rowsPayload)],
      );
    }

    await recomputeImportHeader(
      tx,
      routing.orgId,
      message.importId,
      header.total_rows,
      header.status,
    );
  });
}

/**
 * Worker `queue()` entry point for the current mode's imports queue and its DLQ.
 * Retries transient infrastructure/unknown errors
 * (bounded by max_retries + DLQ); permanent errors record per-row failures before acking.
 */
export async function handleOrderImportQueueBatch(
  batch: MessageBatch<unknown>,
  env: Env,
  _ctx: ExecutionContext,
): Promise<void> {
  const { orderImports, orderImportsDlq } = queueNames(env.QUEUE_NAME_PREFIX);
  const isDlq = batch.queue === orderImportsDlq;
  const isMain = batch.queue === orderImports;

  if (!isMain && !isDlq) {
    logDiagnostic("warn", "import.unexpected_queue");
    batch.ackAll();
    return;
  }

  for (const msg of batch.messages) {
    const parsed = orderImportMessageSchema.safeParse(msg.body);
    if (!parsed.success) {
      logDiagnostic("warn", "import.malformed_message");
      msg.ack();
      continue;
    }

    await inSpan(
      isDlq ? "stockroom.queue.import.dlq" : "stockroom.queue.import.consume",
      {
        requestId: parsed.data.envelope.requestId,
        traceContext: parsed.data.traceContext,
      },
      async () => {
        try {
          if (isDlq) {
            await processDeadLetterImportMessage(env, parsed.data);
          } else {
            await processMainOrderImportMessage(env, parsed.data);
          }
          const routing = await resolveTenantRoutingForOrg(
            env.AUTH_DB,
            parsed.data.envelope.orgId,
          );
          if (routing) await reconcile(env, routing, parsed.data.importId);
          msg.ack();
        } catch (error) {
          const safeErr = sanitizeDbError(error);
          if (isTransientQueueError(error)) {
            logDiagnostic(
              "error",
              "import.processing_retry",
              error,
              parsed.data.envelope.requestId,
            );
            msg.retry();
          } else {
            logDiagnostic(
              "error",
              "import.processing_failure",
              error,
              parsed.data.envelope.requestId,
            );
            if (!isDlq) {
              try {
                await recordBatchPermanentFailure(env, parsed.data, safeErr);
                const route = await resolveTenantRoutingForOrg(
                  env.AUTH_DB,
                  parsed.data.envelope.orgId,
                );
                if (route) await reconcile(env, route, parsed.data.importId);
              } catch (recordError) {
                if (isTransientQueueError(recordError)) {
                  logDiagnostic(
                    "error",
                    "import.record_failure_retry",
                    recordError,
                    parsed.data.envelope.requestId,
                  );
                  msg.retry();
                  return;
                }
                logDiagnostic(
                  "error",
                  "import.record_failure",
                  recordError,
                  parsed.data.envelope.requestId,
                );
              }
            }
            msg.ack();
          }
        }
      },
    );
  }
}

export interface PreparedQueueMessage {
  request: MessageSendRequest<OrderImportMessage>;
  byteLength: number;
}

/**
 * Splits parsed CSV rows into 50-row messages wrapped in the verified `TenantEnvelope`
 * and validates that each serialized message stays within Cloudflare Queues' 128 KB limit.
 */
export function buildOrderImportQueueMessages(
  caller: Pick<TenantContext, "orgId" | "userId" | "requestId">,
  importId: string,
  rows: QueuedOrderRow[],
): PreparedQueueMessage[] {
  const envelope: TenantEnvelope = createTenantEnvelope(caller);
  const chunks = chunkOrderImportRows(rows, IMPORT_BATCH_SIZE);
  const encoder = new TextEncoder();

  return chunks.map((chunk, batchIndex) => {
    const body: OrderImportMessage = {
      version: 1,
      importId,
      envelope,
      batchIndex,
      rows: chunk,
    };
    // Reserve the exact encoded size of a valid trace carrier before creating the import.
    // Every carrier uses fixed-length hexadecimal IDs and is added in the send span.
    const byteLength = encoder.encode(
      JSON.stringify({
        ...body,
        traceContext: { traceId: "f".repeat(32), spanId: "f".repeat(16) },
      }),
    ).byteLength;
    if (byteLength > MAX_QUEUE_MESSAGE_BYTES) {
      throw new ToolInputError(
        `Import batch ${batchIndex + 1} serializes to ${byteLength} bytes, exceeding the ${MAX_QUEUE_MESSAGE_BYTES}-byte per-message queue limit. Split the CSV into smaller imports.`,
      );
    }
    return {
      request: { body },
      byteLength,
    };
  });
}

/** Publishes prepared messages respecting both Cloudflare Queues' 100-message and 256 KB `sendBatch` limits. */
export async function sendPreparedOrderImportBatches(
  queue: Queue,
  prepared: PreparedQueueMessage[],
): Promise<number> {
  let currentBatch: Array<MessageSendRequest<OrderImportMessage>> = [];
  let currentBytes = 0;
  const sendBatch = (batch: Array<MessageSendRequest<OrderImportMessage>>) =>
    inSpan(
      "stockroom.queue.import.send",
      { requestId: batch[0]?.body.envelope.requestId },
      () => {
        const traceContext = captureTrace();
        return queue.sendBatch(
          traceContext
            ? batch.map((request) => ({
                ...request,
                body: { ...request.body, traceContext },
              }))
            : batch,
        );
      },
    );

  for (const item of prepared) {
    const wouldExceedCount =
      currentBatch.length >= MAX_QUEUE_SEND_BATCH_MESSAGES;
    const wouldExceedBytes =
      currentBatch.length > 0 &&
      currentBytes + item.byteLength > MAX_QUEUE_SEND_BATCH_BYTES;

    if (wouldExceedCount || wouldExceedBytes) {
      await sendBatch(currentBatch);
      currentBatch = [];
      currentBytes = 0;
    }

    currentBatch.push(item.request);
    currentBytes += item.byteLength;
  }

  if (currentBatch.length > 0) {
    await sendBatch(currentBatch);
  }

  return prepared.length;
}

/** Helper to publish chunked `OrderImportMessage`s wrapped in the verified `TenantEnvelope`. */
export async function enqueueOrderImportBatches(
  queue: Queue,
  caller: TenantContext,
  importId: string,
  rows: QueuedOrderRow[],
): Promise<number> {
  const prepared = buildOrderImportQueueMessages(caller, importId, rows);
  return sendPreparedOrderImportBatches(queue, prepared);
}

/** Selects recent jobs from the caller's own import ledger. */
export async function listImportsForUser(
  tx: PgClientLike,
  orgId: string,
  userId: string,
  input: {
    state: "active" | "recent";
    period?: { dateFrom: string; dateTo: string };
    limit: number;
  },
) {
  const { rows } = await tx.query<{
    import_id: string;
    status: ImportStatus;
    total_rows: number;
    rows_done: number;
    rows_failed: number;
    updated_at: string;
  }>(
    `SELECT import_id, status, total_rows, rows_done, rows_failed, updated_at::text
       FROM public.imports
      WHERE org_id = $1 AND started_by_user_id = $2
        AND ($3::text = 'recent' OR status IN ('queued', 'processing'))
        AND ($4::date IS NULL OR created_at >= $4::date)
        AND ($5::date IS NULL OR created_at < $5::date + INTERVAL '1 day')
      ORDER BY created_at DESC, import_id
      LIMIT $6`,
    [
      orgId,
      userId,
      input.state,
      input.period?.dateFrom ?? null,
      input.period?.dateTo ?? null,
      input.limit,
    ],
  );
  return rows.map((row) => ({
    importId: row.import_id,
    status: row.status,
    totalRows: row.total_rows,
    rowsDone: row.rows_done,
    rowsFailed: row.rows_failed,
    updatedAt: new Date(row.updated_at).toISOString(),
  }));
}
