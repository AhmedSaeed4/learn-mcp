import {recordOperation} from "../billing/operation";
import { traceCarrierField } from "../telemetry/trace-context";
import { z } from "zod";
import type { PgClientLike } from "../db/client";
import { pendingInputSchema } from "../tasks/types";
import {
  TENANT_ROLES,
  type TenantContext,
  type TenantDbBinding,
  type TenantRole,
  type TenantTier,
} from "../tenant/helpers";

/** Orders read per durable Workflow step (each page is complete orders, never split lines). */
export const REPORT_PAGE_SIZE = 200;
/** Upper bound on pages, so a year of data can never exhaust the Workflow's step limit. */
export const MAX_REPORT_PAGES = 100;
/** Upper bound on lines across all pages, so one huge order cannot blow past the cap. */
export const MAX_REPORT_LINES = 20_000;
export const APPROVAL_EVENT_TYPE = "report-approved";
export const APPROVAL_TIMEOUT = "7 days";
export const APPROVAL_TIMEOUT_REASON =
  "No manager approval arrived within 7 days, so nothing was published.";
/** Event and input key for the large-report confirmation (Tasks `input_required`). */
export const REPORT_SIZE_EVENT_TYPE = "report-size-confirmed";
export const REPORT_SIZE_INPUT_KEY = "confirm-report-size";
export const REPORT_SIZE_CONFIRM_TIMEOUT = "24 hours";
export const REPORT_SIZE_TIMEOUT_REASON =
  "No confirmation arrived within 24 hours, so the report was cancelled.";
/** How many rows of each breakdown the saved summary keeps, to keep tool payloads small. */
export const MAX_SUMMARY_GROUPS = 10;

export const REPORT_STATUSES = [
  "queued",
  "running",
  "awaiting_approval",
  "published",
  "refused",
  "expired",
  "failed",
  "cancelled",
] as const;

export const reportStatusSchema = z.enum(REPORT_STATUSES);
export type ReportStatus = z.infer<typeof reportStatusSchema>;

export function isTerminalReportStatus(status: ReportStatus): boolean {
  return (
    status === "published" ||
    status === "refused" ||
    status === "expired" ||
    status === "failed" ||
    status === "cancelled"
  );
}

export const reportIdSchema = z
  .string()
  .trim()
  .uuid("reportId must be the UUID returned by start_sales_report.");

/**
 * Immutable Workflow params: the Step 7 tenant envelope plus the report identity.
 * The Workflow instance ID is the report ID, so status and approval map a report to its run.
 */
export const salesReportParamsSchema = z.strictObject({
  traceContext: traceCarrierField,
  orgId: z.string().trim().min(1).max(128),
  userId: z.string().trim().min(1).max(128),
  requestId: z.string().trim().min(1).max(128),
  reportId: z.string().trim().min(1).max(100),
  year: z.number().int().min(2000).max(2100),
  endYear: z.number().int().min(2000).max(2100),
  /**
   * The task-based tool sets this so a multi-year span asks the user first.
   * The plain start tool leaves it false and keeps the old behaviour.
   */
  confirmLargeReport: z.boolean(),
}).refine((params) => params.endYear >= params.year, {
  message: "endYear must be the same as or later than year.",
  path: ["endYear"],
});

export type SalesReportParams = z.infer<typeof salesReportParamsSchema>;

/** Payload the `approve_report` tool sends to the running instance. Claims are re-checked later. */
export const approvalPayloadSchema = z.strictObject({
  requestId: z.string().optional(),
  traceContext: traceCarrierField,
  approvedByUserId: z.string().trim().min(1).max(128),
  approvedByRole: z.enum(TENANT_ROLES).optional(),
  approvedAt: z.string().trim().min(1).max(64),
});

export type ApprovalPayload = z.infer<typeof approvalPayloadSchema>;

/** Cursor over complete orders, so an order's lines can never straddle two pages. */
export const orderCursorSchema = z.object({
  orderDate: z.string(),
  orderId: z.string(),
});

export type OrderCursor = z.infer<typeof orderCursorSchema>;

export function emptyOrderCursor(): OrderCursor {
  return { orderDate: "1900-01-01", orderId: "" };
}

/**
 * One page's compact partial totals. Money is integer cents so sums are exact,
 * and only the maps (not the raw rows) are carried between steps.
 */
const monthPartialSchema = z.object({
  orderCount: z.number().int().nonnegative(),
  unitsSold: z.number().int().nonnegative(),
  revenueCents: z.number().int().nonnegative(),
});

const productPartialSchema = z.object({
  unitsSold: z.number().int().nonnegative(),
  revenueCents: z.number().int().nonnegative(),
});

const customerPartialSchema = z.object({
  orderCount: z.number().int().nonnegative(),
  revenueCents: z.number().int().nonnegative(),
});

export const reportPartialSchema = z.object({
  lineCount: z.number().int().nonnegative(),
  orderCount: z.number().int().nonnegative(),
  unitsSold: z.number().int().nonnegative(),
  revenueCents: z.number().int().nonnegative(),
  cancelledOrders: z.number().int().nonnegative(),
  byMonth: z.record(z.string(), monthPartialSchema),
  byProduct: z.record(z.string(), productPartialSchema),
  byCustomer: z.record(z.string(), customerPartialSchema),
});

export type ReportPartial = z.infer<typeof reportPartialSchema>;

export function emptyReportPartial(): ReportPartial {
  return {
    lineCount: 0,
    orderCount: 0,
    unitsSold: 0,
    revenueCents: 0,
    cancelledOrders: 0,
    byMonth: {},
    byProduct: {},
    byCustomer: {},
  };
}

export const monthTotalSchema = z.object({
  month: z.string(),
  orderCount: z.number().int().nonnegative(),
  unitsSold: z.number().int().nonnegative(),
  revenue: z.number().nonnegative(),
});

export const productTotalSchema = z.object({
  productId: z.string(),
  unitsSold: z.number().int().nonnegative(),
  revenue: z.number().nonnegative(),
});

export const customerTotalSchema = z.object({
  customerId: z.string(),
  orderCount: z.number().int().nonnegative(),
  revenue: z.number().nonnegative(),
});

export const salesReportSummarySchema = z.object({
  year: z.number().int(),
  endYear: z.number().int(),
  generatedAt: z.string(),
  totals: z.object({
    orderCount: z.number().int().nonnegative(),
    lineCount: z.number().int().nonnegative(),
    unitsSold: z.number().int().nonnegative(),
    revenue: z.number().nonnegative(),
    cancelledOrders: z.number().int().nonnegative(),
  }),
  byMonth: z.array(monthTotalSchema),
  topProducts: z.array(productTotalSchema),
  topCustomers: z.array(customerTotalSchema),
});

export type SalesReportSummary = z.infer<typeof salesReportSummarySchema>;

export interface ReportRecord {
  reportId: string;
  startedByUserId: string;
  year: number;
  endYear: number;
  status: ReportStatus;
  currentStep: string | null;
  summary: SalesReportSummary | null;
  refusedReason: string | null;
  errorReason: string | null;
  approvedByUserId: string | null;
  publishedAt: string | null;
  pendingInput: z.infer<typeof pendingInputSchema> | null;
  pendingInputUpdatedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type TenantRoutingTarget = {
  orgId: string;
  tier: TenantTier;
  dbBinding: TenantDbBinding;
  requestId: string;
};

/** Narrows a resolved routing record to what `withTenantDb` needs (no user identity required). */
export function tenantTargetForRouting(
  orgId: string,
  routing: { tier: TenantTier; dbBinding: TenantDbBinding; requestId: string },
): TenantRoutingTarget {
  return {
    orgId,
    tier: routing.tier,
    dbBinding: routing.dbBinding,
    requestId: routing.requestId,
  };
}

function yearRange(
  year: number,
  endYear: number = year,
): { start: string; end: string } {
  return { start: `${year}-01-01`, end: `${endYear + 1}-01-01` };
}

function centsToDollars(cents: number): number {
  return Math.round(cents) / 100;
}

/** Creates the durable tracking row before the Workflow instance is started. */
export async function createQueuedReport(
  tx: PgClientLike,
  orgId: string,
  input: {
    reportId: string;
    startedByUserId: string;
    year: number;
    endYear: number;
  },
): Promise<{ createdAt: string; updatedAt: string } | null> {
  await recordOperation(tx,orgId);
  const result = await tx.query<{ created_at: string; updated_at: string }>(
    `INSERT INTO public.reports
       (org_id, report_id, started_by_user_id, report_year, report_end_year, status, current_step)
     VALUES ($1, $2, $3, $4, $5, 'queued', 'queued')
     ON CONFLICT (org_id, report_id) DO NOTHING
     RETURNING created_at::text AS created_at, updated_at::text AS updated_at`,
    [
      orgId,
      input.reportId,
      input.startedByUserId,
      input.year,
      input.endYear,
    ],
  );
  const row = result.rows[0];
  return row ? { createdAt: row.created_at, updatedAt: row.updated_at } : null;
}

function mapReportRow(row: Record<string, unknown>): ReportRecord {
  const summary = salesReportSummarySchema.safeParse(row.summary);
  const pendingInput = pendingInputSchema.safeParse(row.pending_input);
  return {
    reportId: String(row.report_id),
    startedByUserId: String(row.started_by_user_id),
    year: Number(row.report_year),
    endYear: Number(row.report_end_year ?? row.report_year),
    status: reportStatusSchema.parse(row.status),
    currentStep: row.current_step === null ? null : String(row.current_step),
    summary: summary.success ? summary.data : null,
    refusedReason:
      row.refused_reason === null ? null : String(row.refused_reason),
    errorReason: row.error_reason === null ? null : String(row.error_reason),
    approvedByUserId:
      row.approved_by_user_id === null
        ? null
        : String(row.approved_by_user_id),
    publishedAt: row.published_at === null ? null : String(row.published_at),
    pendingInput: pendingInput.success ? pendingInput.data : null,
    pendingInputUpdatedAt:
      row.pending_input_updated_at === null ||
      row.pending_input_updated_at === undefined
        ? null
        : String(row.pending_input_updated_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

/** Reads one report by ID under row-level security, so another company's report looks missing. */
export async function getReportForOrg(
  tx: PgClientLike,
  orgId: string,
  reportId: string,
): Promise<ReportRecord | null> {
  const result = await tx.query<Record<string, unknown>>(
    `SELECT report_id, started_by_user_id, report_year, report_end_year, status,
            current_step, summary, refused_reason, error_reason,
            approved_by_user_id, published_at, pending_input,
            pending_input_updated_at, created_at, updated_at
     FROM public.reports
     WHERE org_id = $1 AND report_id = $2
     LIMIT 1`,
    [orgId, reportId],
  );
  const row = result.rows[0];
  return row ? mapReportRow(row) : null;
}

async function updateReport(
  tx: PgClientLike,
  orgId: string,
  reportId: string,
  setClause: string,
  params: unknown[],
  guardClause = "TRUE",
): Promise<boolean> {
  const result = await tx.query(
    `UPDATE public.reports
     SET ${setClause}, updated_at = now()
     WHERE org_id = $1 AND report_id = $2 AND (${guardClause})`,
    [orgId, reportId, ...params],
  );
  return (result.rowCount ?? 0) > 0;
}

const NOT_TERMINAL_GUARD =
  "status NOT IN ('published', 'refused', 'expired', 'failed', 'cancelled')";

export async function setReportCurrentStep(
  tx: PgClientLike,
  orgId: string,
  reportId: string,
  currentStep: string,
): Promise<boolean> {
  return updateReport(
    tx,
    orgId,
    reportId,
    "status = 'running', current_step = $3",
    [currentStep],
    NOT_TERMINAL_GUARD,
  );
}

/** Updates the progress label without changing the report's status. */
export async function setReportProgress(
  tx: PgClientLike,
  orgId: string,
  reportId: string,
  currentStep: string,
): Promise<boolean> {
  return updateReport(
    tx,
    orgId,
    reportId,
    "current_step = $3",
    [currentStep],
    NOT_TERMINAL_GUARD,
  );
}

export async function markReportAwaitingApproval(
  tx: PgClientLike,
  orgId: string,
  reportId: string,
  summary: SalesReportSummary,
): Promise<boolean> {
  return updateReport(
    tx,
    orgId,
    reportId,
    "status = 'awaiting_approval', current_step = 'waiting for manager approval', summary = $3::jsonb",
    [JSON.stringify(summary)],
    NOT_TERMINAL_GUARD,
  );
}

export async function markReportPublished(
  tx: PgClientLike,
  orgId: string,
  reportId: string,
  input: { approvedByUserId: string; approvedAt: string },
): Promise<boolean> {
  return updateReport(
    tx,
    orgId,
    reportId,
    `status = 'published',
     current_step = 'published',
     published_at = COALESCE(published_at, now()),
     approved_by_user_id = $3,
     approved_at = COALESCE(approved_at, $4::timestamptz)`,
    [input.approvedByUserId, input.approvedAt],
    "status NOT IN ('refused', 'expired', 'failed', 'cancelled')",
  );
}

export async function markReportRefused(
  tx: PgClientLike,
  orgId: string,
  reportId: string,
  reason: string,
): Promise<boolean> {
  return updateReport(
    tx,
    orgId,
    reportId,
    "status = 'refused', current_step = 'refused', refused_reason = $3",
    [reason],
    "status NOT IN ('published', 'expired', 'failed', 'cancelled')",
  );
}

export async function markReportExpired(
  tx: PgClientLike,
  orgId: string,
  reportId: string,
  reason: string,
): Promise<boolean> {
  return updateReport(
    tx,
    orgId,
    reportId,
    "status = 'expired', current_step = 'expired', refused_reason = $3",
    [reason],
    "status NOT IN ('published', 'refused', 'failed', 'cancelled')",
  );
}

export async function markReportFailed(
  tx: PgClientLike,
  orgId: string,
  reportId: string,
  reason: string,
): Promise<boolean> {
  return updateReport(
    tx,
    orgId,
    reportId,
    "status = 'failed', current_step = 'failed', error_reason = $3",
    [reason],
    "status NOT IN ('published', 'refused', 'expired', 'cancelled')",
  );
}

/** Counts the orders a report will read, so the Workflow knows its page count up front. */
export async function countOrdersForYear(
  tx: PgClientLike,
  orgId: string,
  year: number,
  endYear: number = year,
): Promise<number> {
  const { start, end } = yearRange(year, endYear);
  const result = await tx.query<{ order_count: number }>(
    `SELECT COUNT(*)::INTEGER AS order_count
     FROM public.orders
     WHERE org_id = $1
       AND order_date >= $2::date AND order_date < $3::date`,
    [orgId, start, end],
  );
  return result.rows[0]?.order_count ?? 0;
}

export interface PageOrder {
  orderId: string;
  orderDate: string;
  status: string;
  customerId: string;
}

export interface PageLine {
  orderId: string;
  productId: string;
  quantity: number;
  unitPriceCents: number;
}

/**
 * Aggregates one page of complete orders into a compact partial in integer cents.
 * Runs inside the page step, so the saved step result is a small summary, not raw rows.
 */
export function aggregateOrderPage(
  orders: PageOrder[],
  lines: PageLine[],
): ReportPartial {
  const partial = emptyReportPartial();
  const orderById = new Map(orders.map((order) => [order.orderId, order]));

  // Counts come from complete orders, so they never double-count across pages.
  for (const order of orders) {
    partial.orderCount += 1;
    if (order.status === "cancelled") {
      partial.cancelledOrders += 1;
      continue;
    }
    const monthKey = order.orderDate.slice(0, 7);
    (partial.byMonth[monthKey] ??= {
      orderCount: 0,
      unitsSold: 0,
      revenueCents: 0,
    }).orderCount += 1;
    (partial.byCustomer[order.customerId] ??= {
      orderCount: 0,
      revenueCents: 0,
    }).orderCount += 1;
  }

  for (const line of lines) {
    partial.lineCount += 1;
    const order = orderById.get(line.orderId);
    if (!order || order.status === "cancelled") {
      continue;
    }
    const revenueCents = line.quantity * line.unitPriceCents;
    partial.unitsSold += line.quantity;
    partial.revenueCents += revenueCents;

    const month = (partial.byMonth[order.orderDate.slice(0, 7)] ??= {
      orderCount: 0,
      unitsSold: 0,
      revenueCents: 0,
    });
    month.unitsSold += line.quantity;
    month.revenueCents += revenueCents;

    const product = (partial.byProduct[line.productId] ??= {
      unitsSold: 0,
      revenueCents: 0,
    });
    product.unitsSold += line.quantity;
    product.revenueCents += revenueCents;

    (partial.byCustomer[order.customerId] ??= {
      orderCount: 0,
      revenueCents: 0,
    }).revenueCents += revenueCents;
  }

  return partial;
}

/**
 * Reads one keyset-paginated page of complete orders for a year, plus their lines,
 * and returns the compact partial. A retry with the same cursor reads the same page.
 */
export async function readOrderPage(
  tx: PgClientLike,
  orgId: string,
  year: number,
  endYear: number,
  cursor: OrderCursor,
  limit: number = REPORT_PAGE_SIZE,
): Promise<{ partial: ReportPartial; nextCursor: OrderCursor | null }> {
  const { start, end } = yearRange(year, endYear);
  const ordersResult = await tx.query<{
    order_id: string;
    order_date: string;
    customer_id: string;
    status: string;
  }>(
    `SELECT order_id, order_date::text AS order_date, customer_id, status
     FROM public.orders
     WHERE org_id = $1
       AND order_date >= $2::date AND order_date < $3::date
       AND (order_date, order_id) > ($4::date, $5::text)
     ORDER BY order_date, order_id
     LIMIT $6`,
    [orgId, start, end, cursor.orderDate, cursor.orderId, limit],
  );

  const orders: PageOrder[] = ordersResult.rows.map((row) => ({
    orderId: row.order_id,
    orderDate: row.order_date,
    status: row.status,
    customerId: row.customer_id,
  }));

  if (orders.length === 0) {
    return { partial: emptyReportPartial(), nextCursor: null };
  }

  const linesResult = await tx.query<{
    order_id: string;
    product_id: string;
    quantity: number;
    unit_price_cents: number;
  }>(
    `SELECT order_id, product_id, quantity,
            (unit_price * 100)::INTEGER AS unit_price_cents
     FROM public.order_items
     WHERE org_id = $1 AND order_id = ANY($2::text[])`,
    [orgId, orders.map((order) => order.orderId)],
  );

  const lines: PageLine[] = linesResult.rows.map((row) => ({
    orderId: row.order_id,
    productId: row.product_id,
    quantity: row.quantity,
    unitPriceCents: row.unit_price_cents,
  }));

  const last = orders.at(-1)!;
  return {
    partial: aggregateOrderPage(orders, lines),
    nextCursor: { orderDate: last.orderDate, orderId: last.orderId },
  };
}

/**
 * Merges the saved page partials into the final summary. All sums stay in integer
 * cents; dollars appear only here, once, for display and storage.
 */
export function mergeReportPartials(input: {
  year: number;
  endYear: number;
  generatedAt: string;
  partials: ReportPartial[];
}): SalesReportSummary {
  const totals = {
    orderCount: 0,
    lineCount: 0,
    unitsSold: 0,
    revenueCents: 0,
    cancelledOrders: 0,
  };
  const byMonth: Record<
    string,
    { orderCount: number; unitsSold: number; revenueCents: number }
  > = {};
  const byProduct: Record<
    string,
    { unitsSold: number; revenueCents: number }
  > = {};
  const byCustomer: Record<
    string,
    { orderCount: number; revenueCents: number }
  > = {};

  for (const partial of input.partials) {
    totals.orderCount += partial.orderCount;
    totals.lineCount += partial.lineCount;
    totals.unitsSold += partial.unitsSold;
    totals.revenueCents += partial.revenueCents;
    totals.cancelledOrders += partial.cancelledOrders;
    for (const [key, value] of Object.entries(partial.byMonth)) {
      const current = (byMonth[key] ??= {
        orderCount: 0,
        unitsSold: 0,
        revenueCents: 0,
      });
      current.orderCount += value.orderCount;
      current.unitsSold += value.unitsSold;
      current.revenueCents += value.revenueCents;
    }
    for (const [key, value] of Object.entries(partial.byProduct)) {
      const current = (byProduct[key] ??= { unitsSold: 0, revenueCents: 0 });
      current.unitsSold += value.unitsSold;
      current.revenueCents += value.revenueCents;
    }
    for (const [key, value] of Object.entries(partial.byCustomer)) {
      const current = (byCustomer[key] ??= {
        orderCount: 0,
        revenueCents: 0,
      });
      current.orderCount += value.orderCount;
      current.revenueCents += value.revenueCents;
    }
  }

  const monthRows = Object.entries(byMonth)
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(0, 12)
    .map(([month, value]) => ({
      month,
      orderCount: value.orderCount,
      unitsSold: value.unitsSold,
      revenue: centsToDollars(value.revenueCents),
    }));

  const productRows = Object.entries(byProduct)
    .map(([productId, value]) => ({
      productId,
      unitsSold: value.unitsSold,
      revenue: centsToDollars(value.revenueCents),
    }))
    .sort(
      (a, b) => b.revenue - a.revenue || a.productId.localeCompare(b.productId),
    )
    .slice(0, MAX_SUMMARY_GROUPS);

  const customerRows = Object.entries(byCustomer)
    .map(([customerId, value]) => ({
      customerId,
      orderCount: value.orderCount,
      revenue: centsToDollars(value.revenueCents),
    }))
    .sort(
      (a, b) =>
        b.revenue - a.revenue || a.customerId.localeCompare(b.customerId),
    )
    .slice(0, MAX_SUMMARY_GROUPS);

  return {
    year: input.year,
    endYear: input.endYear,
    generatedAt: input.generatedAt,
    totals: {
      orderCount: totals.orderCount,
      lineCount: totals.lineCount,
      unitsSold: totals.unitsSold,
      revenue: centsToDollars(totals.revenueCents),
      cancelledOrders: totals.cancelledOrders,
    },
    byMonth: monthRows,
    topProducts: productRows,
    topCustomers: customerRows,
  };
}

export type PublishAuthorityDecision =
  | { allowed: true; reason: null }
  | { allowed: false; reason: string };

/** One definition of who may approve: only a company admin. */
export function isApproverRole(role: TenantRole): boolean {
  return role === "admin";
}

/**
 * Runtime authority for publishing: both people are re-read from D1 immediately before the
 * write, because roles can change while a Workflow waits days for approval.
 */
export function evaluateReportPublishAuthority(input: {
  starter: Pick<TenantContext, "role"> | null;
  approver: Pick<TenantContext, "role"> | null;
}): PublishAuthorityDecision {
  if (!input.starter) {
    return {
      allowed: false,
      reason:
        "Report refused: the user who started it is no longer a member of this company.",
    };
  }
  if (!input.approver) {
    return {
      allowed: false,
      reason:
        "Report refused: the approving user is no longer a member of this company.",
    };
  }
  if (!isApproverRole(input.approver.role)) {
    return {
      allowed: false,
      reason: `Report refused: the approving user's role is now "${input.approver.role}" (admin required to publish).`,
    };
  }
  return { allowed: true, reason: null };
}

/** Short human-readable summary used by the status tool and tool text responses. */
export function formatReportSummary(summary: SalesReportSummary, currency?: string): string {
  const { totals } = summary;
  const period =
    summary.year === summary.endYear
      ? String(summary.year)
      : `${summary.year}-${summary.endYear}`;
  const lines = [
    `Sales report for ${period}: ${totals.orderCount} order(s), ${totals.lineCount} line(s), ${totals.unitsSold} unit(s), revenue ${currency ? currency + " " : ""}${totals.revenue.toFixed(2)} (cancelled orders excluded: ${totals.cancelledOrders}).`,
  ];
  if (summary.byMonth.length > 0) {
    lines.push(
      `Best month: ${summary.byMonth.reduce((best, m) => (m.revenue > best.revenue ? m : best)).month}.`,
    );
  }
  return lines.join(" ");
}
