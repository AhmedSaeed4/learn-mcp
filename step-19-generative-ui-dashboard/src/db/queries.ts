import { z } from "zod";
import {
  ORDER_CREATED_CUSTOMER_NAME_MAX,
  truncateUtf16Safe,
} from "../events/types.ts";
import type { PgClientLike } from "./client.ts";

export const ORDER_STATUSES = [
  "pending",
  "confirmed",
  "shipped",
  "delivered",
  "cancelled",
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const CREATE_ORDER_STATUSES = ["pending", "confirmed"] as const;
export type CreateOrderStatus = (typeof CREATE_ORDER_STATUSES)[number];

export const SUMMARY_GROUP_BY = ["month", "product", "customer"] as const;
export type SummaryGroupBy = (typeof SUMMARY_GROUP_BY)[number];

export const currencyCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{3}$/, "Currency must be a 3-letter ISO code (e.g. 'USD', 'PKR', 'EUR').");

export const SALES_BASES = ["booked", "pending", "non_cancelled", "all"] as const;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const IDENTIFIER_RE = /^[^\s\u0000-\u001F\u007F]+$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

export class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolInputError";
  }
}

export const MIN_ORDER_DATE = "2000-01-01";
export const MAX_ORDER_DATE = "2099-12-31";

export const isoDateSchema = z
  .string()
  .regex(ISO_DATE_RE, "Date must be in YYYY-MM-DD format.")
  .refine(isValidIsoCalendarDate, "Date must be a valid calendar date.");

export const orderDateSchema = isoDateSchema.refine(
  (value) => value >= MIN_ORDER_DATE && value <= MAX_ORDER_DATE,
  `Order date must be between ${MIN_ORDER_DATE} and ${MAX_ORDER_DATE}.`,
);

export const tenantEntityIdSchema = z
  .string()
  .trim()
  .min(1, "Identifier cannot be empty.")
  .max(64, "Identifier must be 64 characters or fewer.")
  .regex(IDENTIFIER_RE, "Identifier cannot contain whitespace or control characters.");

function isValidIsoCalendarDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) {
    return false;
  }
  const [yearStr, monthStr, dayStr] = value.split("-");
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

const cursorPayloadSchema = z.object({
  orderDate: isoDateSchema,
  orderId: tenantEntityIdSchema,
});

export function encodeCursor(orderDate: string, orderId: string): string {
  const json = JSON.stringify({ orderDate, orderId });
  const bytes = new TextEncoder().encode(json);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/** Builds a keyset pagination cursor directly from the last kept order row. */
export function buildOrderCursor(order: {
  orderDate: string;
  orderId: string;
}): string {
  return encodeCursor(order.orderDate, order.orderId);
}

function decodeCursor(rawCursor: string): { orderDate: string; orderId: string } {
  if (!BASE64URL_RE.test(rawCursor)) {
    throw new ToolInputError(
      "Invalid pagination cursor. Omit cursor to start from the newest orders.",
    );
  }
  try {
    const padded = rawCursor.replace(/-/g, "+").replace(/_/g, "/");
    const mod = padded.length % 4;
    if (mod === 1) {
      throw new ToolInputError(
        "Invalid pagination cursor. Omit cursor to start from the newest orders.",
      );
    }
    const base64 = mod === 0 ? padded : padded + "=".repeat(4 - mod);
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const decodedJson = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const parsed = JSON.parse(decodedJson) as unknown;
    const result = cursorPayloadSchema.safeParse(parsed);
    if (!result.success) {
      throw new ToolInputError("Invalid pagination cursor. Omit cursor to start from the newest orders.");
    }
    return result.data;
  } catch (error) {
    if (error instanceof ToolInputError) {
      throw error;
    }
    throw new ToolInputError(
      "Invalid pagination cursor. Omit cursor to start from the newest orders.",
    );
  }
}

export function validateDateRange(dateFrom?: string, dateTo?: string): void {
  if (dateFrom && dateTo && dateFrom > dateTo) {
    throw new ToolInputError(
      `Invalid date range: dateFrom (${dateFrom}) cannot be after dateTo (${dateTo}).`,
    );
  }
}

export function validateLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw new ToolInputError("Limit must be a whole number between 1 and 50.");
  }
}

export function validateListOrdersInput(input: ListOrdersInput): {
  decodedCursor: { orderDate: string; orderId: string } | null;
} {
  validateLimit(input.limit);
  validateDateRange(input.dateFrom, input.dateTo);
  const decodedCursor = input.cursor ? decodeCursor(input.cursor) : null;
  return { decodedCursor };
}

export function validateGetSalesSummaryInput(input: GetSalesSummaryInput): void {
  validateLimit(input.limit);
  validateDateRange(input.dateFrom, input.dateTo);
}

export function validateCreateOrderInput(input: CreateOrderInput): {
  orderDate: string;
} {
  const orderDate = input.orderDate ?? new Date().toISOString().slice(0, 10);
  if (!isValidIsoCalendarDate(orderDate)) {
    throw new ToolInputError(`Invalid orderDate "${orderDate}".`);
  }
  if (orderDate < MIN_ORDER_DATE || orderDate > MAX_ORDER_DATE) {
    throw new ToolInputError(
      `Order date must be between ${MIN_ORDER_DATE} and ${MAX_ORDER_DATE}.`,
    );
  }
  const seenProducts = new Set<string>();
  for (const item of input.items) {
    if (seenProducts.has(item.productId)) {
      throw new ToolInputError(
        `Duplicate productId "${item.productId}" in items. Combine quantities for the same product into one line.`,
      );
    }
    seenProducts.add(item.productId);
  }
  return { orderDate };
}

export const orderLineOutputSchema = z.object({
  lineNo: z.number().int().positive(),
  productId: z.string(),
  sku: z.string(),
  productName: z.string(),
  quantity: z.number().int().positive(),
  unitPrice: z.number().positive(),
  lineTotal: z.number().nonnegative(),
});

export const orderSummaryOutputSchema = z.object({
  currency: currencyCodeSchema.optional(),
  orderId: z.string(),
  orderDate: z.string(),
  status: z.enum(ORDER_STATUSES),
  customerId: z.string(),
  customerName: z.string(),
  customerCity: z.string(),
  lineCount: z.number().int().nonnegative(),
  totalUnits: z.number().int().nonnegative(),
  orderTotal: z.number().nonnegative(),
  items: z.array(orderLineOutputSchema),
});

export const listOrdersOutputSchema = z.object({
  currency: currencyCodeSchema.optional(),
  organizationId: z.string(),
  orders: z.array(orderSummaryOutputSchema),
  returned: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  nextCursor: z.string().nullable(),
  summary: z.string(),
  truncatedForUi: z.boolean().optional(),
});

export type ListOrdersInput = {
  customerId?: string;
  productId?: string;
  status?: OrderStatus;
  dateFrom?: string;
  dateTo?: string;
  limit: number;
  cursor?: string;
};

export type ListOrdersResult = z.infer<typeof listOrdersOutputSchema>;

/** Lists orders for one verified company using optional filters and keyset cursor pagination. */
export async function listOrders(
  tx: PgClientLike,
  orgId: string,
  input: ListOrdersInput,
): Promise<ListOrdersResult> {
  const { decodedCursor } = validateListOrdersInput(input);

  const params: unknown[] = [orgId];
  const conditions: string[] = ["o.org_id = $1"];

  if (input.customerId) {
    params.push(input.customerId);
    conditions.push(`o.customer_id = $${params.length}`);
  }
  if (input.status) {
    params.push(input.status);
    conditions.push(`o.status = $${params.length}`);
  }
  if (input.dateFrom) {
    params.push(input.dateFrom);
    conditions.push(`o.order_date >= $${params.length}::date`);
  }
  if (input.dateTo) {
    params.push(input.dateTo);
    conditions.push(`o.order_date <= $${params.length}::date`);
  }
  if (input.productId) {
    params.push(input.productId);
    const productParam = `$${params.length}`;
    conditions.push(
      `EXISTS (SELECT 1 FROM public.order_items AS f WHERE f.org_id = o.org_id AND f.order_id = o.order_id AND f.product_id = ${productParam})`,
    );
  }
  if (decodedCursor) {
    params.push(decodedCursor.orderDate);
    const cursorDateParam = `$${params.length}`;
    params.push(decodedCursor.orderId);
    const cursorIdParam = `$${params.length}`;
    conditions.push(
      `(o.order_date < ${cursorDateParam}::date OR (o.order_date = ${cursorDateParam}::date AND o.order_id < ${cursorIdParam}))`,
    );
  }

  params.push(input.limit + 1);
  const limitParam = `$${params.length}`;

  const headerRes = await tx.query<{
    order_id: string;
    order_date: string;
    status: OrderStatus;
    customer_id: string;
    customer_name: string;
    customer_city: string;
  }>(
    `SELECT
       o.order_id,
       o.order_date::text AS order_date,
       o.status,
       cu.customer_id,
       cu.name AS customer_name,
       cu.city AS customer_city
     FROM public.orders AS o
     INNER JOIN public.customers AS cu
       ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
     WHERE ${conditions.join(" AND ")}
     ORDER BY o.order_date DESC, o.order_id DESC
     LIMIT ${limitParam}`,
    params,
  );

  const hasMore = headerRes.rows.length > input.limit;
  const pageHeaders = headerRes.rows.slice(0, input.limit);
  const lastHeader = pageHeaders.at(-1);
  const nextCursor =
    hasMore && lastHeader
      ? encodeCursor(lastHeader.order_date, lastHeader.order_id)
      : null;

  const orderIds = pageHeaders.map((r) => r.order_id);
  const itemsByOrder = new Map<
    string,
    Array<z.infer<typeof orderLineOutputSchema>>
  >();

  if (orderIds.length > 0) {
    const itemsRes = await tx.query<{
      order_id: string;
      line_no: number;
      product_id: string;
      sku: string;
      product_name: string;
      quantity: number;
      unit_price: number;
      line_total: number;
    }>(
      `SELECT
         oi.order_id,
         oi.line_no::INTEGER AS line_no,
         p.product_id,
         p.sku,
         p.name AS product_name,
         oi.quantity::INTEGER AS quantity,
         oi.unit_price::DOUBLE PRECISION AS unit_price,
         ROUND(oi.quantity * oi.unit_price, 2)::DOUBLE PRECISION AS line_total
       FROM public.order_items AS oi
       INNER JOIN public.products AS p
         ON p.org_id = oi.org_id AND p.product_id = oi.product_id
       WHERE oi.org_id = $1 AND oi.order_id = ANY($2::text[])
       ORDER BY oi.order_id ASC, oi.line_no ASC`,
      [orgId, orderIds],
    );

    for (const item of itemsRes.rows) {
      const list = itemsByOrder.get(item.order_id) ?? [];
      list.push({
        lineNo: item.line_no,
        productId: item.product_id,
        sku: item.sku,
        productName: item.product_name,
        quantity: item.quantity,
        unitPrice: item.unit_price,
        lineTotal: item.line_total,
      });
      itemsByOrder.set(item.order_id, list);
    }
  }

  const orders = pageHeaders.map((header) => {
    const items = itemsByOrder.get(header.order_id) ?? [];
    const totalUnits = items.reduce((acc, item) => acc + item.quantity, 0);
    const orderTotal = Number(
      items.reduce((acc, item) => acc + item.lineTotal, 0).toFixed(2),
    );
    return {
      orderId: header.order_id,
      orderDate: header.order_date,
      status: header.status,
      customerId: header.customer_id,
      customerName: header.customer_name,
      customerCity: header.customer_city,
      lineCount: items.length,
      totalUnits,
      orderTotal,
      items,
    };
  });

  const summary =
    orders.length === 0
      ? `No matching orders found for company ${orgId}.`
      : hasMore
        ? `Returned ${orders.length} order(s) for company ${orgId}. More orders available; pass nextCursor to continue.`
        : `Returned ${orders.length} order(s) for company ${orgId} (end of results).`;

  return {
    organizationId: orgId,
    orders,
    returned: orders.length,
    hasMore,
    nextCursor,
    summary,
  };
}

export const salesSummaryGroupRowSchema = z.object({
  key: z.string(),
  label: z.string(),
  secondaryLabel: z.string().nullable(),
  orderCount: z.number().int().nonnegative(),
  unitsSold: z.number().int().nonnegative(),
  revenue: z.number().nonnegative(),
});

export const getSalesSummaryOutputSchema = z.object({
  currency: currencyCodeSchema.optional(),
  organizationId: z.string(),
  groupBy: z.enum(SUMMARY_GROUP_BY),
  basis: z.enum(SALES_BASES).optional(),
  includeCancelled: z.boolean(),
  totals: z.object({
    orderCount: z.number().int().nonnegative(),
    unitsSold: z.number().int().nonnegative(),
    revenue: z.number().nonnegative(),
  }),
  groups: z.array(salesSummaryGroupRowSchema),
  totalAvailableGroups: z.number().int().nonnegative(),
  truncated: z.boolean(),
  summary: z.string(),
});

export type GetSalesSummaryInput = {
  groupBy: SummaryGroupBy;
  dateFrom?: string;
  dateTo?: string;
  includeCancelled: boolean;
  basis?: (typeof SALES_BASES)[number];
  limit: number;
};

export type GetSalesSummaryResult = z.infer<typeof getSalesSummaryOutputSchema>;

/** Computes aggregate totals and grouped sales breakdowns (by month, product, or customer) for one company. */
export async function getSalesSummary(
  tx: PgClientLike,
  orgId: string,
  input: GetSalesSummaryInput,
): Promise<GetSalesSummaryResult> {
  validateGetSalesSummaryInput(input);

  const params: unknown[] = [orgId];
  const conditions: string[] = ["o.org_id = $1"];
  const basis = input.basis ?? (input.includeCancelled ? "all" : "non_cancelled");
  if (basis === "booked") conditions.push("o.status IN ('confirmed', 'shipped', 'delivered')");
  if (basis === "pending") conditions.push("o.status = 'pending'");
  if (basis === "non_cancelled") conditions.push("o.status <> 'cancelled'");
  if (input.dateFrom) {
    params.push(input.dateFrom);
    conditions.push(`o.order_date >= $${params.length}::date`);
  }
  if (input.dateTo) {
    params.push(input.dateTo);
    conditions.push(`o.order_date <= $${params.length}::date`);
  }
  const whereClause = conditions.join(" AND ");

  const totalsRes = await tx.query<{
    order_count: number;
    units_sold: number;
    revenue: number;
  }>(
    `SELECT
       COUNT(DISTINCT o.order_id)::INTEGER AS order_count,
       COALESCE(SUM(oi.quantity), 0)::INTEGER AS units_sold,
       ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::DOUBLE PRECISION AS revenue
     FROM public.orders AS o
     INNER JOIN public.order_items AS oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE ${whereClause}`,
    params,
  );

  const totalsRow = totalsRes.rows[0] ?? {
    order_count: 0,
    units_sold: 0,
    revenue: 0,
  };

  const groupParams = [...params, input.limit];
  const limitParam = `$${groupParams.length}`;

  let groupSql: string;
  switch (input.groupBy) {
    case "month":
      groupSql = `
        WITH monthly AS (
          SELECT
            TO_CHAR(o.order_date, 'YYYY-MM') AS group_key,
            TO_CHAR(o.order_date, 'YYYY-MM') AS group_label,
            NULL::text AS secondary_label,
            COUNT(DISTINCT o.order_id)::INTEGER AS order_count,
            SUM(oi.quantity)::INTEGER AS units_sold,
            ROUND(SUM(oi.quantity * oi.unit_price), 2)::DOUBLE PRECISION AS revenue
          FROM public.orders AS o
          INNER JOIN public.order_items AS oi
            ON oi.org_id = o.org_id AND oi.order_id = o.order_id
          WHERE ${whereClause}
          GROUP BY TO_CHAR(o.order_date, 'YYYY-MM')
        ),
        latest AS (
          SELECT
            group_key,
            group_label,
            secondary_label,
            order_count,
            units_sold,
            revenue,
            COUNT(*) OVER()::INTEGER AS total_groups
          FROM monthly
          ORDER BY group_key DESC
          LIMIT ${limitParam}
        )
        SELECT group_key, group_label, secondary_label, order_count, units_sold, revenue, total_groups
        FROM latest
        ORDER BY group_key ASC`;
      break;

    case "product":
      groupSql = `
        SELECT
          p.product_id AS group_key,
          p.name AS group_label,
          p.sku AS secondary_label,
          COUNT(DISTINCT o.order_id)::INTEGER AS order_count,
          SUM(oi.quantity)::INTEGER AS units_sold,
          ROUND(SUM(oi.quantity * oi.unit_price), 2)::DOUBLE PRECISION AS revenue,
          COUNT(*) OVER()::INTEGER AS total_groups
        FROM public.order_items AS oi
        INNER JOIN public.orders AS o
          ON o.org_id = oi.org_id AND o.order_id = oi.order_id
        INNER JOIN public.products AS p
          ON p.org_id = oi.org_id AND p.product_id = oi.product_id
        WHERE ${whereClause}
        GROUP BY p.product_id, p.name, p.sku
        ORDER BY revenue DESC, units_sold DESC, p.product_id ASC
        LIMIT ${limitParam}`;
      break;

    case "customer":
      groupSql = `
        SELECT
          cu.customer_id AS group_key,
          cu.name AS group_label,
          cu.city AS secondary_label,
          COUNT(DISTINCT o.order_id)::INTEGER AS order_count,
          SUM(oi.quantity)::INTEGER AS units_sold,
          ROUND(SUM(oi.quantity * oi.unit_price), 2)::DOUBLE PRECISION AS revenue,
          COUNT(*) OVER()::INTEGER AS total_groups
        FROM public.orders AS o
        INNER JOIN public.customers AS cu
          ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
        INNER JOIN public.order_items AS oi
          ON oi.org_id = o.org_id AND oi.order_id = o.order_id
        WHERE ${whereClause}
        GROUP BY cu.customer_id, cu.name, cu.city
        ORDER BY revenue DESC, order_count DESC, cu.customer_id ASC
        LIMIT ${limitParam}`;
      break;
  }

  const groupRes = await tx.query<{
    group_key: string;
    group_label: string;
    secondary_label: string | null;
    order_count: number;
    units_sold: number;
    revenue: number;
    total_groups: number;
  }>(groupSql, groupParams);

  const totalAvailableGroups =
    groupRes.rows[0]?.total_groups ?? groupRes.rows.length;
  const groups = groupRes.rows.map((row) => ({
    key: row.group_key,
    label: row.group_label,
    secondaryLabel: row.secondary_label,
    orderCount: row.order_count,
    unitsSold: row.units_sold,
    revenue: row.revenue,
  }));
  const truncated = totalAvailableGroups > groups.length;
  const statusLabel = {
    all: "all statuses", non_cancelled: "excluding cancelled orders",
    booked: "confirmed, shipped, and delivered orders", pending: "pending orders",
  }[basis];

  const summary =
    groups.length === 0
      ? `Sales summary by ${input.groupBy} (${statusLabel}): 0 matching groups for company ${orgId}.`
      : truncated
        ? `Sales summary by ${input.groupBy} (${statusLabel}): showing ${groups.length} of ${totalAvailableGroups} group(s), total ${totalsRow.revenue.toFixed(2)} across ${totalsRow.order_count} order(s) for company ${orgId}.`
        : `Sales summary by ${input.groupBy} (${statusLabel}): returned all ${groups.length} group(s), total ${totalsRow.revenue.toFixed(2)} across ${totalsRow.order_count} order(s) for company ${orgId}.`;

  return {
    organizationId: orgId,
    groupBy: input.groupBy,
    includeCancelled: basis === "all",
    ...(input.basis && { basis }),
    totals: {
      orderCount: totalsRow.order_count,
      unitsSold: totalsRow.units_sold,
      revenue: totalsRow.revenue,
    },
    groups,
    totalAvailableGroups,
    truncated,
    summary,
  };
}

export const createOrderOutputSchema = z.object({
  organizationId: z.string(),
  order: orderSummaryOutputSchema,
  summary: z.string(),
});

export type CreateOrderInput = {
  customerId: string;
  orderDate?: string;
  status: CreateOrderStatus;
  items: Array<{ productId: string; quantity: number }>;
};

export type CreateOrderResult = z.infer<typeof createOrderOutputSchema>;

/** One outbox event inserted by `createOrder` in the caller's transaction (Step 18). */
export interface PendingOutboxEvent {
  eventId: string;
  name: "order.created" | "sales.threshold_reached";
}

/**
 * True when a month total has reached the company's alert threshold.
 * `sales_threshold_state` (PK org_id+month) is what makes the actual
 * send-once decision atomic; this pure check is the crossing condition.
 */
export function isThresholdCrossed(total: number, threshold: number): boolean {
  return Number.isFinite(total) && Number.isFinite(threshold) && total >= threshold;
}

function nextMonthStart(month: string): string {
  const year = Number(month.slice(0, 4));
  const monthNumber = Number(month.slice(5, 7));
  const nextYear = monthNumber === 12 ? year + 1 : year;
  const nextMonth = monthNumber === 12 ? 1 : monthNumber + 1;
  return `${nextYear}-${String(nextMonth).padStart(2, "0")}-01`;
}

/**
 * Validates customer & active products inside the caller's tenant transaction,
 * inserts into `public.orders` and `public.order_items`, and copies `products.catalog_price`
 * into `order_items.unit_price`. Returns uniform "not found" errors for missing or
 * cross-company IDs so existence of another tenant's records is never leaked.
 *
 * Step 18: still inside the same transaction, inserts the `order.created`
 * outbox row and — when this order first crosses the company's monthly
 * `sales_alert_threshold` — the `sales_threshold_state` ledger row plus the
 * `sales.threshold_reached` outbox row. Atomicity is the point: a rolled-back
 * order rolls its events back with it, and the ledger PK lets exactly one of
 * two concurrent crossing orders emit the threshold event. Events actually
 * inserted are appended to `options.pendingEvents` (when supplied) so the
 * caller can publish them to `EVENTS_QUEUE` after COMMIT; unpublished rows
 * are picked up later by the outbox sweep. Payloads carry IDs/totals only —
 * `customerName` is business text treated as untrusted data downstream.
 */
export async function createOrder(
  tx: PgClientLike,
  orgId: string,
  input: CreateOrderInput,
  options?: {
    orderIdOverride?: string;
    actorUserId?: string;
    requestId?: string;
    pendingEvents?: PendingOutboxEvent[];
  },
): Promise<CreateOrderResult> {
  const { orderDate } = validateCreateOrderInput(input);

  const customerRes = await tx.query<{
    customer_id: string;
    name: string;
    city: string;
  }>(
    `SELECT customer_id, name, city
     FROM public.customers
     WHERE org_id = $1 AND customer_id = $2
     LIMIT 1`,
    [orgId, input.customerId],
  );
  const customer = customerRes.rows[0];
  if (!customer) {
    throw new ToolInputError(`Customer "${input.customerId}" was not found.`);
  }

  const requestedProductIds = input.items.map((item) => item.productId);
  const productsRes = await tx.query<{
    product_id: string;
    sku: string;
    name: string;
    catalog_price: number;
  }>(
    `SELECT
       product_id,
       sku,
       name,
       catalog_price::DOUBLE PRECISION AS catalog_price
     FROM public.products
     WHERE org_id = $1 AND product_id = ANY($2::text[]) AND active = true`,
    [orgId, requestedProductIds],
  );

  const productMap = new Map(productsRes.rows.map((p) => [p.product_id, p]));
  for (const item of input.items) {
    const product = productMap.get(item.productId);
    if (!product) {
      // Uniform error whether missing, belonging to another company, or inactive.
      throw new ToolInputError(`Product "${item.productId}" was not found.`);
    }
  }

  const orderId = options?.orderIdOverride
    ? tenantEntityIdSchema.parse(options.orderIdOverride)
    : `ORD-${orderDate.slice(0, 4)}-${crypto
        .randomUUID()
        .replace(/-/g, "")
        .slice(0, 16)
        .toUpperCase()}`;

  await tx.query(
    `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
     VALUES ($1, $2, $3, $4::date, $5)`,
    [orgId, orderId, customer.customer_id, orderDate, input.status],
  );

  const numberedItems = input.items.map((item, idx) => ({
    line_no: idx + 1,
    product_id: item.productId,
    quantity: item.quantity,
  }));

  const insertedItemsRes = await tx.query<{
    line_no: number;
    product_id: string;
    quantity: number;
    unit_price: number;
    line_total: number;
  }>(
    `INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
     SELECT
       $1,
       $2,
       r.line_no,
       p.product_id,
       r.quantity,
       p.catalog_price
     FROM jsonb_to_recordset($3::jsonb) AS r(line_no integer, product_id text, quantity integer)
     INNER JOIN public.products AS p
       ON p.org_id = $1 AND p.product_id = r.product_id AND p.active = true
     RETURNING
       line_no::INTEGER AS line_no,
       product_id,
       quantity::INTEGER AS quantity,
       unit_price::DOUBLE PRECISION AS unit_price,
       ROUND(quantity * unit_price, 2)::DOUBLE PRECISION AS line_total`,
    [orgId, orderId, JSON.stringify(numberedItems)],
  );

  if (insertedItemsRes.rows.length !== numberedItems.length) {
    throw new ToolInputError("One or more requested products were not found.");
  }

  const items = insertedItemsRes.rows
    .sort((a, b) => a.line_no - b.line_no)
    .map((row) => {
      const product = productMap.get(row.product_id);
      if (!product) {
        throw new ToolInputError(`Product "${row.product_id}" was not found.`);
      }
      return {
        lineNo: row.line_no,
        productId: row.product_id,
        sku: product.sku,
        productName: product.name,
        quantity: row.quantity,
        unitPrice: row.unit_price,
        lineTotal: row.line_total,
      };
    });

  const totalUnits = items.reduce((acc, item) => acc + item.quantity, 0);
  const orderTotal = Number(
    items.reduce((acc, item) => acc + item.lineTotal, 0).toFixed(2),
  );

  // Step 18 transactional outbox (same tx — see the createOrder doc comment).
  const companySettings = await getCompanySettingsFromDb(tx, orgId);
  // A brand-new company may have no settings row yet: fall back to the
  // documented defaults instead of silently skipping threshold events.
  const currency = companySettings?.currency ?? DEFAULT_COMPANY_SETTINGS.currency;
  const orderCreatedEventId = `evt_${crypto.randomUUID()}`;
  const orderEventRes = await tx.query<{ event_id: string }>(
    `INSERT INTO public.event_outbox (org_id, event_id, name, data, actor_user_id, request_id)
     VALUES ($1, $2, 'order.created', $3::jsonb, $4, $5)
     ON CONFLICT (org_id, event_id) DO NOTHING
     RETURNING event_id`,
    [
      orgId,
      orderCreatedEventId,
      JSON.stringify({
        orderId,
        customerId: customer.customer_id,
        // Untrusted business text: clipped to the payload limit, carried as
        // data, never parsed as instructions.
        customerName: truncateUtf16Safe(
          customer.name,
          ORDER_CREATED_CUSTOMER_NAME_MAX,
        ),
        total: orderTotal,
        currency,
        status: input.status,
        orderDate,
        itemCount: items.length,
      }),
      options?.actorUserId ?? null,
      options?.requestId ?? null,
    ],
  );
  if (orderEventRes.rows.length > 0) {
    options?.pendingEvents?.push({
      eventId: orderCreatedEventId,
      name: "order.created",
    });

    const month = orderDate.slice(0, 7);
    const monthStart = `${month}-01`;
    const monthEnd = nextMonthStart(month);
    const monthTotalRes = await tx.query<{ total: number }>(
      `SELECT COALESCE(SUM(oi.quantity * oi.unit_price), 0)::DOUBLE PRECISION AS total
       FROM public.orders AS o
       INNER JOIN public.order_items AS oi
         ON oi.org_id = o.org_id AND oi.order_id = o.order_id
       WHERE o.org_id = $1
         AND o.status <> 'cancelled'
         AND o.order_date >= $2::date
         AND o.order_date < $3::date`,
      [orgId, monthStart, monthEnd],
    );
    const monthTotal = Number(monthTotalRes.rows[0]?.total ?? 0);
    const threshold =
      companySettings?.salesAlertThreshold ??
      DEFAULT_COMPANY_SETTINGS.salesAlertThreshold;
    if (isThresholdCrossed(monthTotal, threshold)) {
      const thresholdEventId = `evt_${crypto.randomUUID()}`;
      const ledgerRes = await tx.query<{ month: string }>(
        `INSERT INTO public.sales_threshold_state (org_id, month, threshold, total, event_id)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id, month) DO NOTHING
         RETURNING month`,
        [orgId, month, threshold, monthTotal, thresholdEventId],
      );
      if (ledgerRes.rows.length > 0) {
        const thresholdEventRes = await tx.query<{ event_id: string }>(
          `INSERT INTO public.event_outbox (org_id, event_id, name, data, actor_user_id, request_id)
           VALUES ($1, $2, 'sales.threshold_reached', $3::jsonb, $4, $5)
           ON CONFLICT (org_id, event_id) DO NOTHING
           RETURNING event_id`,
          [
            orgId,
            thresholdEventId,
            JSON.stringify({
              month,
              total: Number(monthTotal.toFixed(2)),
              threshold,
              currency,
              orderId,
            }),
            options?.actorUserId ?? null,
            options?.requestId ?? null,
          ],
        );
        if (thresholdEventRes.rows.length > 0) {
          options?.pendingEvents?.push({
            eventId: thresholdEventId,
            name: "sales.threshold_reached",
          });
        }
      }
    }
  }

  return {
    organizationId: orgId,
    order: {
      currency,
      orderId,
      orderDate,
      status: input.status,
      customerId: customer.customer_id,
      customerName: customer.name,
      customerCity: customer.city,
      lineCount: items.length,
      totalUnits,
      orderTotal,
      items,
    },
    summary: `Created order ${orderId} (${input.status}) for ${customer.name} (${customer.customer_id}) on ${orderDate}: ${items.length} line(s), ${totalUnits} unit(s), total ${currency} ${orderTotal.toFixed(2)}.`,
  };
}

export const orderFormCustomerOptionSchema = z.object({
  customerId: z.string(),
  name: z.string(),
  city: z.string(),
});

export const orderFormProductOptionSchema = z.object({
  productId: z.string(),
  sku: z.string(),
  name: z.string(),
  catalogPrice: z.number().positive(),
});

export const openOrderFormOutputSchema = z.object({
  currency: currencyCodeSchema.optional(),
  organizationId: z.string(),
  organizationName: z.string(),
  customers: z.array(orderFormCustomerOptionSchema),
  products: z.array(orderFormProductOptionSchema),
  prefill: z
    .object({
      customerId: z.string().optional(),
      orderDate: z.string().optional(),
      status: z.enum(CREATE_ORDER_STATUSES).optional(),
      note: z.string().optional(),
    })
    .optional(),
  truncatedForUi: z.boolean().optional(),
  summary: z.string(),
});

export interface OrderFormContextData {
  customers: Array<z.infer<typeof orderFormCustomerOptionSchema>>;
  products: Array<z.infer<typeof orderFormProductOptionSchema>>;
  customersTruncated: boolean;
  productsTruncated: boolean;
}

const ORDER_FORM_MAX_ROWS = 100;

/**
 * Loads the signed-in company's customers and active catalog products for `OrderForm`,
 * scoped strictly to `orgId` and querying `LIMIT 101` so truncation is detected cleanly.
 */
export async function getOrderFormContext(
  tx: PgClientLike,
  orgId: string,
  prefillCustomerId?: string,
): Promise<OrderFormContextData> {
  const customersRes = await tx.query<{
    customer_id: string;
    name: string;
    city: string;
  }>(
    `SELECT customer_id, name, city
     FROM public.customers
     WHERE org_id = $1
     ORDER BY name ASC, customer_id ASC
     LIMIT ${ORDER_FORM_MAX_ROWS + 1}`,
    [orgId],
  );

  const customersTruncated = customersRes.rows.length > ORDER_FORM_MAX_ROWS;
  const customers = customersRes.rows
    .slice(0, ORDER_FORM_MAX_ROWS)
    .map((r) => ({
      customerId: r.customer_id,
      name: r.name,
      city: r.city,
    }));

  if (
    prefillCustomerId &&
    !customers.some((c) => c.customerId === prefillCustomerId)
  ) {
    const prefillRes = await tx.query<{
      customer_id: string;
      name: string;
      city: string;
    }>(
      `SELECT customer_id, name, city
       FROM public.customers
       WHERE org_id = $1 AND customer_id = $2
       LIMIT 1`,
      [orgId, prefillCustomerId],
    );
    const matched = prefillRes.rows[0];
    if (matched) {
      if (customers.length >= ORDER_FORM_MAX_ROWS) {
        customers.pop();
      }
      customers.unshift({
        customerId: matched.customer_id,
        name: matched.name,
        city: matched.city,
      });
    }
  }

  const productsRes = await tx.query<{
    product_id: string;
    sku: string;
    name: string;
    catalog_price: number;
  }>(
    `SELECT
       product_id,
       sku,
       name,
       catalog_price::DOUBLE PRECISION AS catalog_price
     FROM public.products
     WHERE org_id = $1 AND active = true
     ORDER BY name ASC, product_id ASC
     LIMIT ${ORDER_FORM_MAX_ROWS + 1}`,
    [orgId],
  );

  const productsTruncated = productsRes.rows.length > ORDER_FORM_MAX_ROWS;
  const products = productsRes.rows
    .slice(0, ORDER_FORM_MAX_ROWS)
    .map((r) => ({
      productId: r.product_id,
      sku: r.sku,
      name: r.name,
      catalogPrice: r.catalog_price,
    }));

  return {
    customers,
    products,
    customersTruncated,
    productsTruncated,
  };
}

/** Fetches one order with its line items scoped strictly to `orgId`. Returns `null` if missing or owned by another company. */
export async function getOrderById(
  tx: PgClientLike,
  orgId: string,
  rawOrderId: string,
): Promise<z.infer<typeof orderSummaryOutputSchema> | null> {
  const parsedOrderId = tenantEntityIdSchema.safeParse(rawOrderId);
  if (!parsedOrderId.success) {
    return null;
  }
  const orderId = parsedOrderId.data;

  const headerRes = await tx.query<{
    order_id: string;
    order_date: string;
    status: OrderStatus;
    customer_id: string;
    customer_name: string;
    customer_city: string;
  }>(
    `SELECT
       o.order_id,
       o.order_date::text AS order_date,
       o.status,
       cu.customer_id,
       cu.name AS customer_name,
       cu.city AS customer_city
     FROM public.orders AS o
     INNER JOIN public.customers AS cu
       ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
     WHERE o.org_id = $1 AND o.order_id = $2
     LIMIT 1`,
    [orgId, orderId],
  );

  const header = headerRes.rows[0];
  if (!header) {
    return null;
  }

  const itemsRes = await tx.query<{
    line_no: number;
    product_id: string;
    sku: string;
    product_name: string;
    quantity: number;
    unit_price: number;
    line_total: number;
  }>(
    `SELECT
       oi.line_no::INTEGER AS line_no,
       p.product_id,
       p.sku,
       p.name AS product_name,
       oi.quantity::INTEGER AS quantity,
       oi.unit_price::DOUBLE PRECISION AS unit_price,
       ROUND(oi.quantity * oi.unit_price, 2)::DOUBLE PRECISION AS line_total
     FROM public.order_items AS oi
     INNER JOIN public.products AS p
       ON p.org_id = oi.org_id AND p.product_id = oi.product_id
     WHERE oi.org_id = $1 AND oi.order_id = $2
     ORDER BY oi.line_no ASC`,
    [orgId, orderId],
  );

  const items = itemsRes.rows.map((row) => ({
    lineNo: row.line_no,
    productId: row.product_id,
    sku: row.sku,
    productName: row.product_name,
    quantity: row.quantity,
    unitPrice: row.unit_price,
    lineTotal: row.line_total,
  }));

  const totalUnits = items.reduce((acc, item) => acc + item.quantity, 0);
  const orderTotal = Number(
    items.reduce((acc, item) => acc + item.lineTotal, 0).toFixed(2),
  );

  return {
    currency: await getCompanyCurrency(tx, orgId),
    orderId: header.order_id,
    orderDate: header.order_date,
    status: header.status,
    customerId: header.customer_id,
    customerName: header.customer_name,
    customerCity: header.customer_city,
    lineCount: items.length,
    totalUnits,
    orderTotal,
    items,
  };
}

export const fiscalYearStartMonthSchema = z
  .number()
  .int("Fiscal year start month must be a whole number.")
  .min(1, "Fiscal year start month must be between 1 and 12.")
  .max(12, "Fiscal year start month must be between 1 and 12.");

export const salesAlertThresholdSchema = z
  .number()
  .finite("Sales threshold must be a finite number.")
  .min(0, "Sales threshold cannot be negative.")
  .max(100_000_000, "Sales threshold must be 100,000,000 or less.");

export const companySettingsValuesSchema = z.object({
  currency: currencyCodeSchema,
  fiscalYearStartMonth: fiscalYearStartMonthSchema,
  salesAlertThreshold: salesAlertThresholdSchema,
});

export type CompanySettingsValues = z.infer<typeof companySettingsValuesSchema>;

export const DEFAULT_COMPANY_SETTINGS: CompanySettingsValues = {
  currency: "USD",
  fiscalYearStartMonth: 1,
  salesAlertThreshold: 1000,
};

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

/** Formats a 1-based fiscal month number for human-readable tool responses. */
export function formatFiscalMonthLabel(month: number): string {
  const name = MONTH_NAMES[month - 1];
  return name ? `${name} (month ${month})` : `month ${month}`;
}

export interface CompanySettingsRecord extends CompanySettingsValues {
  organizationId: string;
  updatedAt: string;
}

/** Reads per-company settings from `public.company_settings` scoped to `orgId`. */
export async function getCompanySettingsFromDb(
  tx: PgClientLike,
  orgId: string,
): Promise<CompanySettingsRecord | null> {
  const res = await tx.query<{
    org_id: string;
    currency: string;
    fiscal_year_start_month: number;
    sales_alert_threshold: number;
    updated_at: string;
  }>(
    `SELECT
       org_id,
       currency,
       fiscal_year_start_month::INTEGER AS fiscal_year_start_month,
       sales_alert_threshold::DOUBLE PRECISION AS sales_alert_threshold,
       updated_at::text AS updated_at
     FROM public.company_settings
     WHERE org_id = $1
     LIMIT 1`,
    [orgId],
  );

  const row = res.rows[0];
  if (!row) {
    return null;
  }

  return {
    organizationId: row.org_id,
    currency: row.currency,
    fiscalYearStartMonth: row.fiscal_year_start_month,
    salesAlertThreshold: row.sales_alert_threshold,
    updatedAt: row.updated_at,
  };
}

export async function getCompanyCurrency(tx: PgClientLike, orgId: string): Promise<string> {
  return (await getCompanySettingsFromDb(tx, orgId))?.currency ?? DEFAULT_COMPANY_SETTINGS.currency;
}

/** Upserts partial or full per-company settings inside `public.company_settings` scoped to `orgId`. */
export async function upsertCompanySettingsInDb(
  tx: PgClientLike,
  orgId: string,
  values: Partial<CompanySettingsValues>,
): Promise<CompanySettingsRecord> {
  if (
    values.currency === undefined &&
    values.fiscalYearStartMonth === undefined &&
    values.salesAlertThreshold === undefined
  ) {
    throw new ToolInputError(
      "Provide at least one setting to update (currency, fiscalYearStartMonth, or salesAlertThreshold).",
    );
  }

  const existing = await getCompanySettingsFromDb(tx, orgId);
  const merged = companySettingsValuesSchema.parse({
    currency:
      values.currency ??
      existing?.currency ??
      DEFAULT_COMPANY_SETTINGS.currency,
    fiscalYearStartMonth:
      values.fiscalYearStartMonth ??
      existing?.fiscalYearStartMonth ??
      DEFAULT_COMPANY_SETTINGS.fiscalYearStartMonth,
    salesAlertThreshold:
      values.salesAlertThreshold ??
      existing?.salesAlertThreshold ??
      DEFAULT_COMPANY_SETTINGS.salesAlertThreshold,
  });

  const res = await tx.query<{
    org_id: string;
    currency: string;
    fiscal_year_start_month: number;
    sales_alert_threshold: number;
    updated_at: string;
  }>(
    `INSERT INTO public.company_settings (
       org_id,
       currency,
       fiscal_year_start_month,
       sales_alert_threshold,
       updated_at
     )
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (org_id) DO UPDATE SET
       currency = EXCLUDED.currency,
       fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
       sales_alert_threshold = EXCLUDED.sales_alert_threshold,
       updated_at = now()
     RETURNING
       org_id,
       currency,
       fiscal_year_start_month::INTEGER AS fiscal_year_start_month,
       sales_alert_threshold::DOUBLE PRECISION AS sales_alert_threshold,
       updated_at::text AS updated_at`,
    [
      orgId,
      merged.currency,
      merged.fiscalYearStartMonth,
      merged.salesAlertThreshold,
    ],
  );

  const row = res.rows[0];
  if (!row) {
    throw new ToolInputError("Failed to save company settings.");
  }

  return {
    organizationId: row.org_id,
    currency: row.currency,
    fiscalYearStartMonth: row.fiscal_year_start_month,
    salesAlertThreshold: row.sales_alert_threshold,
    updatedAt: row.updated_at,
  };
}

export const PLAYBOOK_FIELD_MAX_LENGTH = 500;

/**
 * Strips Unicode control (`\p{Cc}`) and format (`\p{Cf}`) characters—including C0/C1 controls
 * like `U+009B`, bidi overrides, zero-width characters, and tag characters—then collapses runs
 * of whitespace into single spaces.
 */
export function sanitizePlainTextField(value: string): string {
  return value
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Normalizes and validates a plain-text playbook field stored as data and enforces
 * tight length bounds so admin data cannot balloon skill size.
 */
export const playbookFieldSchema = z
  .string()
  .transform(sanitizePlainTextField)
  .pipe(
    z
      .string()
      .min(1, "Playbook field cannot be empty.")
      .max(
        PLAYBOOK_FIELD_MAX_LENGTH,
        `Playbook field must be ${PLAYBOOK_FIELD_MAX_LENGTH} characters or fewer.`,
      ),
  );

export const companyPlaybookValuesSchema = z.object({
  salesTargets: playbookFieldSchema,
  productTerms: playbookFieldSchema,
  signoffRules: playbookFieldSchema,
});

export type CompanyPlaybookValues = z.infer<typeof companyPlaybookValuesSchema>;

export const DEFAULT_COMPANY_PLAYBOOK: CompanyPlaybookValues = {
  salesTargets:
    "Target 10% month-over-month wholesale revenue growth with >= 95% on-time fulfillment.",
  productTerms:
    "Use standard Stockroom catalog SKUs and check search_sales_policy before quoting custom discounts or returns.",
  signoffRules:
    "Orders above the company sales alert threshold or with non-standard terms require admin review before confirmation.",
};

export interface CompanyPlaybookRecord extends CompanyPlaybookValues {
  organizationId: string;
  updatedByUserId: string | null;
  updatedAt: string;
}

/** Reads per-company playbook data from `public.company_playbooks` scoped to `orgId`. */
export async function getCompanyPlaybookFromDb(
  tx: PgClientLike,
  orgId: string,
): Promise<CompanyPlaybookRecord | null> {
  const res = await tx.query<{
    org_id: string;
    sales_targets: string;
    product_terms: string;
    signoff_rules: string;
    updated_by_user_id: string | null;
    updated_at: string;
  }>(
    `SELECT
       org_id,
       sales_targets,
       product_terms,
       signoff_rules,
       updated_by_user_id,
       updated_at::text AS updated_at
     FROM public.company_playbooks
     WHERE org_id = $1
     LIMIT 1`,
    [orgId],
  );

  const row = res.rows[0];
  if (!row) {
    return null;
  }

  return {
    organizationId: row.org_id,
    salesTargets: row.sales_targets,
    productTerms: row.product_terms,
    signoffRules: row.signoff_rules,
    updatedByUserId: row.updated_by_user_id,
    updatedAt: row.updated_at,
  };
}

/**
 * Atomically inserts or partially updates per-company playbook data inside `public.company_playbooks`
 * scoped to `orgId` using SQL `COALESCE` so concurrent partial updates never race.
 */
export async function upsertCompanyPlaybookInDb(
  tx: PgClientLike,
  orgId: string,
  updatedByUserId: string,
  values: Partial<CompanyPlaybookValues>,
): Promise<CompanyPlaybookRecord> {
  if (
    values.salesTargets === undefined &&
    values.productTerms === undefined &&
    values.signoffRules === undefined
  ) {
    throw new ToolInputError(
      "Provide at least one playbook field to update (salesTargets, productTerms, or signoffRules).",
    );
  }

  const salesTargets =
    values.salesTargets !== undefined
      ? playbookFieldSchema.parse(values.salesTargets)
      : null;
  const productTerms =
    values.productTerms !== undefined
      ? playbookFieldSchema.parse(values.productTerms)
      : null;
  const signoffRules =
    values.signoffRules !== undefined
      ? playbookFieldSchema.parse(values.signoffRules)
      : null;

  const res = await tx.query<{
    org_id: string;
    sales_targets: string;
    product_terms: string;
    signoff_rules: string;
    updated_by_user_id: string | null;
    updated_at: string;
  }>(
    `INSERT INTO public.company_playbooks (
       org_id,
       sales_targets,
       product_terms,
       signoff_rules,
       updated_by_user_id,
       updated_at
     )
     VALUES (
       $1,
       COALESCE($2::text, $6),
       COALESCE($3::text, $7),
       COALESCE($4::text, $8),
       $5,
       now()
     )
     ON CONFLICT (org_id) DO UPDATE SET
       sales_targets = COALESCE($2::text, public.company_playbooks.sales_targets),
       product_terms = COALESCE($3::text, public.company_playbooks.product_terms),
       signoff_rules = COALESCE($4::text, public.company_playbooks.signoff_rules),
       updated_by_user_id = $5,
       updated_at = now()
     RETURNING
       org_id,
       sales_targets,
       product_terms,
       signoff_rules,
       updated_by_user_id,
       updated_at::text AS updated_at`,
    [
      orgId,
      salesTargets,
      productTerms,
      signoffRules,
      updatedByUserId,
      DEFAULT_COMPANY_PLAYBOOK.salesTargets,
      DEFAULT_COMPANY_PLAYBOOK.productTerms,
      DEFAULT_COMPANY_PLAYBOOK.signoffRules,
    ],
  );

  const row = res.rows[0];
  if (!row) {
    throw new ToolInputError("Failed to save company playbook.");
  }

  return {
    organizationId: row.org_id,
    salesTargets: row.sales_targets,
    productTerms: row.product_terms,
    signoffRules: row.signoff_rules,
    updatedByUserId: row.updated_by_user_id,
    updatedAt: row.updated_at,
  };
}
