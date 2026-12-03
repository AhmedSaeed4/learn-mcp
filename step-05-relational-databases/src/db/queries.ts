import { z } from "zod";
import type { PgClientLike } from "./client";

export const BUSINESS_QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "order_status_breakdown",
  "average_order_value",
  "price_drift_check",
  "unordered_catalog_products",
  "repeat_customer_rate",
] as const;

export type BusinessQuestion = (typeof BUSINESS_QUESTIONS)[number];

export const COMPARE_FOCUSES = [
  "all",
  "update_anomaly_cities",
  "1nf_repeating_groups",
  "insert_anomaly_catalog",
  "price_drift_3nf",
] as const;

export type CompareFocus = (typeof COMPARE_FOCUSES)[number];

export const schemaColumnInfoSchema = z.object({
  name: z.string(),
  dataType: z.string(),
  nullable: z.boolean(),
  defaultValue: z.string().nullable(),
});

export const schemaForeignKeySchema = z.object({
  name: z.string(),
  columns: z.array(z.string()),
  referencesTable: z.string(),
  referencesColumns: z.array(z.string()),
  onDelete: z.string(),
});

export const schemaUniqueSchema = z.object({
  name: z.string(),
  columns: z.array(z.string()),
});

export const schemaCheckSchema = z.object({
  name: z.string(),
  definition: z.string(),
});

export const schemaTableInfoSchema = z.object({
  schema: z.string(),
  tableName: z.string(),
  role: z.enum(["staging_flat", "normalized_3nf"]),
  columns: z.array(schemaColumnInfoSchema),
  primaryKey: z.array(z.string()),
  uniqueConstraints: z.array(schemaUniqueSchema),
  foreignKeys: z.array(schemaForeignKeySchema),
  checkConstraints: z.array(schemaCheckSchema),
});

export type SchemaTableInfo = z.infer<typeof schemaTableInfoSchema>;

const TARGET_TABLES: ReadonlyArray<{
  schema: string;
  tableName: string;
  role: "staging_flat" | "normalized_3nf";
}> = [
  { schema: "public", tableName: "categories", role: "normalized_3nf" },
  { schema: "public", tableName: "customers", role: "normalized_3nf" },
  { schema: "public", tableName: "products", role: "normalized_3nf" },
  { schema: "public", tableName: "orders", role: "normalized_3nf" },
  { schema: "public", tableName: "order_items", role: "normalized_3nf" },
  { schema: "staging", tableName: "flat_sales", role: "staging_flat" },
];

/** Inspects Neon `information_schema` and `pg_constraint` metadata for the 3NF tables and `staging.flat_sales`. */
export async function describeSalesSchema(client: PgClientLike): Promise<{
  tables: SchemaTableInfo[];
}> {
  const columnsRes = await client.query<{
    table_schema: string;
    table_name: string;
    column_name: string;
    data_type: string;
    is_nullable: string;
    column_default: string | null;
  }>(
    `SELECT table_schema, table_name, column_name, data_type, is_nullable, column_default
     FROM information_schema.columns
     WHERE (table_schema = 'public' AND table_name IN ('categories', 'customers', 'products', 'orders', 'order_items'))
        OR (table_schema = 'staging' AND table_name = 'flat_sales')
     ORDER BY table_schema, table_name, ordinal_position`,
  );

  const constraintsRes = await client.query<{
    table_schema: string;
    table_name: string;
    constraint_name: string;
    constraint_type: "p" | "u" | "f" | "c";
    definition: string;
    columns: string[] | null;
    ref_table: string | null;
    ref_columns: string[] | null;
    on_delete_code: string | null;
  }>(
    `SELECT
       ns.nspname AS table_schema,
       cls.relname AS table_name,
       con.conname AS constraint_name,
       con.contype AS constraint_type,
       pg_get_constraintdef(con.oid) AS definition,
       CASE
         WHEN con.contype IN ('p', 'u', 'f') THEN (
           SELECT ARRAY_AGG(att.attname::text ORDER BY ord.pos)
           FROM UNNEST(con.conkey) WITH ORDINALITY AS ord(attnum, pos)
           INNER JOIN pg_attribute AS att
             ON att.attrelid = cls.oid AND att.attnum = ord.attnum
         )
         ELSE NULL
       END AS columns,
       CASE
         WHEN con.contype = 'f' THEN ref_ns.nspname || '.' || ref_cls.relname
         ELSE NULL
       END AS ref_table,
       CASE
         WHEN con.contype = 'f' THEN (
           SELECT ARRAY_AGG(att.attname::text ORDER BY ord.pos)
           FROM UNNEST(con.confkey) WITH ORDINALITY AS ord(attnum, pos)
           INNER JOIN pg_attribute AS att
             ON att.attrelid = con.confrelid AND att.attnum = ord.attnum
         )
         ELSE NULL
       END AS ref_columns,
       CASE
         WHEN con.contype = 'f' THEN con.confdeltype::text
         ELSE NULL
       END AS on_delete_code
     FROM pg_constraint AS con
     INNER JOIN pg_class AS cls ON cls.oid = con.conrelid
     INNER JOIN pg_namespace AS ns ON ns.oid = cls.relnamespace
     LEFT JOIN pg_class AS ref_cls ON ref_cls.oid = con.confrelid
     LEFT JOIN pg_namespace AS ref_ns ON ref_ns.oid = ref_cls.relnamespace
     WHERE con.contype IN ('p', 'u', 'f', 'c')
       AND (
         (ns.nspname = 'public' AND cls.relname IN ('categories', 'customers', 'products', 'orders', 'order_items'))
         OR (ns.nspname = 'staging' AND cls.relname = 'flat_sales')
       )
     ORDER BY ns.nspname, cls.relname, con.contype, con.conname`,
  );

  const deleteCodeMap = new Map<string, string>([
    ["a", "NO ACTION"],
    ["r", "RESTRICT"],
    ["c", "CASCADE"],
    ["n", "SET NULL"],
    ["d", "SET DEFAULT"],
  ]);

  const tables: SchemaTableInfo[] = [];
  for (const target of TARGET_TABLES) {
    const cols = columnsRes.rows
      .filter(
        (c) =>
          c.table_schema === target.schema && c.table_name === target.tableName,
      )
      .map((c) => ({
        name: c.column_name,
        dataType: c.data_type,
        nullable: c.is_nullable === "YES",
        defaultValue: c.column_default,
      }));

    if (cols.length === 0) {
      continue;
    }

    const tableCons = constraintsRes.rows.filter(
      (c) =>
        c.table_schema === target.schema && c.table_name === target.tableName,
    );

    const pk =
      tableCons.find((c) => c.constraint_type === "p")?.columns ?? [];

    const uniqueConstraints = tableCons
      .filter((c) => c.constraint_type === "u")
      .map((c) => ({
        name: c.constraint_name,
        columns: c.columns ?? [],
      }));

    const foreignKeys = tableCons
      .filter((c) => c.constraint_type === "f")
      .map((c) => ({
        name: c.constraint_name,
        columns: c.columns ?? [],
        referencesTable: c.ref_table ?? "",
        referencesColumns: c.ref_columns ?? [],
        onDelete: deleteCodeMap.get(c.on_delete_code ?? "") ?? "NO ACTION",
      }));

    const checkConstraints = tableCons
      .filter((c) => c.constraint_type === "c")
      .map((c) => ({
        name: c.constraint_name,
        definition: c.definition,
      }));

    tables.push({
      schema: target.schema,
      tableName: target.tableName,
      role: target.role,
      columns: cols,
      primaryKey: pk,
      uniqueConstraints,
      foreignKeys,
      checkConstraints,
    });
  }

  return { tables };
}

export const answerBusinessQuestionOutputSchema = z.object({
  question: z.enum(BUSINESS_QUESTIONS),
  organizationId: z.string(),
  hasCompanyData: z.boolean(),
  summary: z.string(),
  truncated: z.boolean(),
  totalAvailableRows: z.number(),
  rows: z.array(
    z.record(
      z.string(),
      z.union([z.string(), z.number(), z.boolean(), z.null()]),
    ),
  ),
});

export type BusinessQuestionAnswer = z.infer<
  typeof answerBusinessQuestionOutputSchema
>;

function toNumericRecord(
  row: Record<string, unknown>,
): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [key, val] of Object.entries(row)) {
    if (key === "__total_rows") {
      continue;
    }
    if (
      val === null ||
      typeof val === "string" ||
      typeof val === "number" ||
      typeof val === "boolean"
    ) {
      out[key] = val;
    } else if (val instanceof Date) {
      out[key] = val.toISOString().slice(0, 10);
    } else {
      out[key] = String(val);
    }
  }
  return out;
}

/** Runs one of 10 fixed, parameterized SQL queries scoped strictly to `orgId`. */
export async function answerBusinessQuestion(
  client: PgClientLike,
  orgId: string,
  question: BusinessQuestion,
  limit: number,
): Promise<BusinessQuestionAnswer> {
  const existenceRes = await client.query<{ total_count: string }>(
    `SELECT (
       (SELECT COUNT(*) FROM public.orders WHERE org_id = $1) +
       (SELECT COUNT(*) FROM public.products WHERE org_id = $1) +
       (SELECT COUNT(*) FROM public.customers WHERE org_id = $1) +
       (SELECT COUNT(*) FROM public.categories WHERE org_id = $1)
     )::text AS total_count`,
    [orgId],
  );
  const hasCompanyData = Number(existenceRes.rows[0]?.total_count ?? "0") > 0;

  if (!hasCompanyData) {
    return {
      question,
      organizationId: orgId,
      hasCompanyData: false,
      summary: `No sales data is seeded yet for your company (${orgId}). Run \`npm run db:seed -- --org-id ${orgId}\` in step-05-relational-databases/ (uses DATABASE_URL in .dev.vars, e.g. dev branch) to load sample sales data for this workspace.`,
      truncated: false,
      totalAvailableRows: 0,
      rows: [],
    };
  }

  let sql: string;
  let params: unknown[];
  let summaryPrefix: string;

  switch (question) {
    case "monthly_revenue":
      sql = `
        WITH monthly AS (
          SELECT
            TO_CHAR(o.order_date, 'YYYY-MM') AS month,
            COUNT(DISTINCT o.order_id)::INTEGER AS order_count,
            SUM(oi.quantity)::INTEGER AS units_sold,
            ROUND(SUM(oi.quantity * oi.unit_price), 2)::DOUBLE PRECISION AS revenue
          FROM public.orders AS o
          INNER JOIN public.order_items AS oi
            ON oi.org_id = o.org_id AND oi.order_id = o.order_id
          WHERE o.org_id = $1 AND o.status <> 'cancelled'
          GROUP BY TO_CHAR(o.order_date, 'YYYY-MM')
        ),
        latest AS (
          SELECT
            month,
            order_count,
            units_sold,
            revenue,
            COUNT(*) OVER()::INTEGER AS __total_rows
          FROM monthly
          ORDER BY month DESC
          LIMIT $2
        )
        SELECT month, order_count, units_sold, revenue, __total_rows
        FROM latest
        ORDER BY month ASC`;
      params = [orgId, limit];
      summaryPrefix = "Monthly revenue (excluding cancelled orders)";
      break;

    case "top_products":
      sql = `
        SELECT
          p.product_id,
          p.sku,
          p.name,
          c.name AS category,
          p.catalog_price::DOUBLE PRECISION AS current_catalog_price,
          SUM(oi.quantity)::INTEGER AS units_sold,
          ROUND(SUM(oi.quantity * oi.unit_price), 2)::DOUBLE PRECISION AS revenue,
          COUNT(*) OVER()::INTEGER AS __total_rows
        FROM public.order_items AS oi
        INNER JOIN public.orders AS o
          ON o.org_id = oi.org_id AND o.order_id = oi.order_id
        INNER JOIN public.products AS p
          ON p.org_id = oi.org_id AND p.product_id = oi.product_id
        INNER JOIN public.categories AS c
          ON c.org_id = p.org_id AND c.category_id = p.category_id
        WHERE o.org_id = $1 AND o.status <> 'cancelled'
        GROUP BY p.product_id, p.sku, p.name, c.name, p.catalog_price
        ORDER BY revenue DESC, units_sold DESC, p.sku ASC
        LIMIT $2`;
      params = [orgId, limit];
      summaryPrefix =
        "Top products by historical order revenue (excluding cancelled orders)";
      break;

    case "best_customers":
      sql = `
        SELECT
          cu.customer_id,
          cu.name,
          cu.city AS canonical_city,
          COUNT(DISTINCT o.order_id)::INTEGER AS order_count,
          SUM(oi.quantity)::INTEGER AS units_bought,
          ROUND(SUM(oi.quantity * oi.unit_price), 2)::DOUBLE PRECISION AS total_spend,
          COUNT(*) OVER()::INTEGER AS __total_rows
        FROM public.customers AS cu
        INNER JOIN public.orders AS o
          ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
        INNER JOIN public.order_items AS oi
          ON oi.org_id = o.org_id AND oi.order_id = o.order_id
        WHERE o.org_id = $1 AND o.status <> 'cancelled'
        GROUP BY cu.customer_id, cu.name, cu.city
        ORDER BY total_spend DESC, order_count DESC, cu.customer_id ASC
        LIMIT $2`;
      params = [orgId, limit];
      summaryPrefix =
        "Best customers by total spend (excluding cancelled orders)";
      break;

    case "revenue_by_category":
      sql = `
        SELECT
          c.category_id,
          c.name AS category,
          c.target_margin_pct::DOUBLE PRECISION AS target_margin_pct,
          COUNT(DISTINCT p.product_id)::INTEGER AS catalog_skus,
          COALESCE(SUM(CASE WHEN o.status <> 'cancelled' THEN oi.quantity ELSE 0 END), 0)::INTEGER AS units_sold,
          ROUND(COALESCE(SUM(CASE WHEN o.status <> 'cancelled' THEN oi.quantity * oi.unit_price ELSE 0 END), 0), 2)::DOUBLE PRECISION AS revenue,
          COUNT(*) OVER()::INTEGER AS __total_rows
        FROM public.categories AS c
        LEFT JOIN public.products AS p
          ON p.org_id = c.org_id AND p.category_id = c.category_id
        LEFT JOIN public.order_items AS oi
          ON oi.org_id = p.org_id AND oi.product_id = p.product_id
        LEFT JOIN public.orders AS o
          ON o.org_id = oi.org_id AND o.order_id = oi.order_id
        WHERE c.org_id = $1
        GROUP BY c.category_id, c.name, c.target_margin_pct
        ORDER BY revenue DESC, c.category_id ASC
        LIMIT $2`;
      params = [orgId, limit];
      summaryPrefix = "Revenue by category (excluding cancelled orders)";
      break;

    case "revenue_by_city":
      sql = `
        SELECT
          cu.city,
          COUNT(DISTINCT cu.customer_id)::INTEGER AS customer_count,
          COUNT(DISTINCT o.order_id)::INTEGER AS order_count,
          ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::DOUBLE PRECISION AS revenue,
          COUNT(*) OVER()::INTEGER AS __total_rows
        FROM public.customers AS cu
        LEFT JOIN public.orders AS o
          ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id AND o.status <> 'cancelled'
        LEFT JOIN public.order_items AS oi
          ON oi.org_id = o.org_id AND oi.order_id = o.order_id
        WHERE cu.org_id = $1
        GROUP BY cu.city
        ORDER BY revenue DESC, cu.city ASC
        LIMIT $2`;
      params = [orgId, limit];
      summaryPrefix =
        "Revenue by customer canonical city (excluding cancelled orders)";
      break;

    case "order_status_breakdown":
      sql = `
        SELECT
          o.status,
          COUNT(DISTINCT o.order_id)::INTEGER AS order_count,
          COALESCE(SUM(oi.quantity), 0)::INTEGER AS total_units,
          ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::DOUBLE PRECISION AS total_amount,
          COUNT(*) OVER()::INTEGER AS __total_rows
        FROM public.orders AS o
        INNER JOIN public.order_items AS oi
          ON oi.org_id = o.org_id AND oi.order_id = o.order_id
        WHERE o.org_id = $1
        GROUP BY o.status
        ORDER BY order_count DESC, o.status ASC
        LIMIT $2`;
      params = [orgId, limit];
      summaryPrefix = "Order breakdown across all statuses (including cancelled)";
      break;

    case "average_order_value":
      sql = `
        WITH order_totals AS (
          SELECT
            o.order_id,
            COUNT(oi.line_no)::INTEGER AS line_count,
            SUM(oi.quantity * oi.unit_price) AS order_total
          FROM public.orders AS o
          INNER JOIN public.order_items AS oi
            ON oi.org_id = o.org_id AND oi.order_id = o.order_id
          WHERE o.org_id = $1 AND o.status <> 'cancelled'
          GROUP BY o.order_id
        )
        SELECT
          COUNT(*)::INTEGER AS order_count,
          ROUND(COALESCE(SUM(order_total), 0), 2)::DOUBLE PRECISION AS total_revenue,
          ROUND(COALESCE(AVG(order_total), 0), 2)::DOUBLE PRECISION AS avg_order_value,
          ROUND(COALESCE(MIN(order_total), 0), 2)::DOUBLE PRECISION AS min_order_value,
          ROUND(COALESCE(MAX(order_total), 0), 2)::DOUBLE PRECISION AS max_order_value,
          ROUND(COALESCE(AVG(line_count), 0), 2)::DOUBLE PRECISION AS avg_lines_per_order,
          1::INTEGER AS __total_rows
        FROM order_totals`;
      params = [orgId];
      summaryPrefix = "Average order value summary (excluding cancelled orders)";
      break;

    case "price_drift_check":
      sql = `
        SELECT
          p.sku,
          p.name,
          p.catalog_price::DOUBLE PRECISION AS current_catalog_price,
          oi.unit_price::DOUBLE PRECISION AS historical_unit_price,
          SUM(oi.quantity)::INTEGER AS units_sold_at_price,
          ROUND(SUM(oi.quantity * oi.unit_price), 2)::DOUBLE PRECISION AS recorded_revenue,
          ROUND(SUM(oi.quantity * p.catalog_price), 2)::DOUBLE PRECISION AS repriced_at_catalog,
          ROUND(SUM(oi.quantity * (p.catalog_price - oi.unit_price)), 2)::DOUBLE PRECISION AS variance_if_not_copied,
          COUNT(*) OVER()::INTEGER AS __total_rows
        FROM public.order_items AS oi
        INNER JOIN public.orders AS o
          ON o.org_id = oi.org_id AND o.order_id = oi.order_id
        INNER JOIN public.products AS p
          ON p.org_id = oi.org_id AND p.product_id = oi.product_id
        WHERE o.org_id = $1
          AND o.status <> 'cancelled'
          AND oi.unit_price <> p.catalog_price
        GROUP BY p.sku, p.name, p.catalog_price, oi.unit_price
        ORDER BY p.sku ASC, oi.unit_price ASC
        LIMIT $2`;
      params = [orgId, limit];
      summaryPrefix =
        "Historical sale prices vs current catalog prices (excluding cancelled orders)";
      break;

    case "unordered_catalog_products":
      sql = `
        SELECT
          p.product_id,
          p.sku,
          p.name,
          c.name AS category,
          p.catalog_price::DOUBLE PRECISION AS catalog_price,
          p.active,
          COUNT(*) OVER()::INTEGER AS __total_rows
        FROM public.products AS p
        INNER JOIN public.categories AS c
          ON c.org_id = p.org_id AND c.category_id = p.category_id
        LEFT JOIN public.order_items AS oi
          ON oi.org_id = p.org_id AND oi.product_id = p.product_id
        WHERE p.org_id = $1 AND oi.product_id IS NULL
        ORDER BY p.product_id ASC
        LIMIT $2`;
      params = [orgId, limit];
      summaryPrefix = "Catalog products with zero order lines (all statuses)";
      break;

    case "repeat_customer_rate":
      sql = `
        WITH customer_orders AS (
          SELECT
            cu.customer_id,
            COUNT(DISTINCT o.order_id)::INTEGER AS order_count,
            COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS spend
          FROM public.customers AS cu
          LEFT JOIN public.orders AS o
            ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id AND o.status <> 'cancelled'
          LEFT JOIN public.order_items AS oi
            ON oi.org_id = o.org_id AND oi.order_id = o.order_id
          WHERE cu.org_id = $1
          GROUP BY cu.customer_id
        )
        SELECT
          COUNT(*)::INTEGER AS total_customers,
          COUNT(*) FILTER (WHERE order_count >= 1)::INTEGER AS active_ordering_customers,
          COUNT(*) FILTER (WHERE order_count >= 2)::INTEGER AS repeat_customers,
          COUNT(*) FILTER (WHERE order_count = 1)::INTEGER AS single_order_customers,
          COUNT(*) FILTER (WHERE order_count = 0)::INTEGER AS zero_order_customers,
          COALESCE(
            ROUND(
              100.0 * COUNT(*) FILTER (WHERE order_count >= 2) / NULLIF(COUNT(*) FILTER (WHERE order_count >= 1), 0),
              2
            ),
            0
          )::DOUBLE PRECISION AS repeat_rate_pct,
          COALESCE(
            ROUND(
              100.0 * COALESCE(SUM(spend) FILTER (WHERE order_count >= 2), 0) / NULLIF(SUM(spend), 0),
              2
            ),
            0
          )::DOUBLE PRECISION AS repeat_revenue_share_pct,
          1::INTEGER AS __total_rows
        FROM customer_orders`;
      params = [orgId];
      summaryPrefix =
        "Repeat customer rate and revenue share (denominator: non-cancelled ordering customers)";
      break;
  }

  const res = await client.query<Record<string, unknown>>(sql, params);
  const rawTotalRows = res.rows[0]?.__total_rows;
  const totalAvailableRows =
    rawTotalRows === undefined || rawTotalRows === null
      ? res.rows.length
      : Number(rawTotalRows);
  const rows = res.rows.map(toNumericRecord);
  const truncated = totalAvailableRows > rows.length;

  let summary: string;
  if (rows.length === 0) {
    summary = `${summaryPrefix}: 0 matching rows for company ${orgId}.`;
  } else if (truncated) {
    const guidance =
      question === "monthly_revenue"
        ? " (most recent months shown; pass limit up to 50 for full history)"
        : " (pass a higher limit up to 50 to see all)";
    summary = `${summaryPrefix}: showing ${rows.length} of ${totalAvailableRows} available row(s)${guidance} for company ${orgId}.`;
  } else {
    summary = `${summaryPrefix}: returned all ${rows.length} row(s) for company ${orgId}.`;
  }

  return {
    question,
    organizationId: orgId,
    hasCompanyData: true,
    summary,
    truncated,
    totalAvailableRows,
    rows,
  };
}

export const compareDesignsOutputSchema = z.object({
  organizationId: z.string(),
  hasCompanyData: z.boolean(),
  focus: z.enum(COMPARE_FOCUSES),
  parityCheck: z.object({
    flatRowCount: z.number(),
    flatNonCancelledOrderCount: z.number(),
    flatNonCancelledRevenue: z.number(),
    normalizedOrderCount: z.number(),
    normalizedLineCount: z.number(),
    normalizedNonCancelledRevenue: z.number(),
  }),
  anomalies: z.object({
    updateAnomalyCustomerCities: z
      .array(
        z.object({
          customerId: z.string(),
          customerName: z.string(),
          flatCities: z.array(z.string()),
          flatCityBreakdown: z.array(
            z.object({
              city: z.string(),
              rowCount: z.number(),
              revenue: z.number(),
            }),
          ),
          normalizedCanonicalCity: z.string(),
          normalizedCustomerRevenue: z.number(),
        }),
      )
      .optional(),
    firstNormalFormRepeatingGroups: z
      .object({
        multiProductFlatRows: z.number(),
        multiProductOrderIds: z.array(z.string()),
        naiveSingleSkuFlatRevenue: z.number(),
        exactNormalizedRevenue: z.number(),
        revenueOmittedByNaiveFlatQuery: z.number(),
        naiveSingleSkuFlatUnits: z.number(),
        exactNormalizedUnits: z.number(),
        unitsOmittedByNaiveFlatQuery: z.number(),
        miscategorizedFlatRows: z
          .number()
          .describe(
            "Count of single-SKU staging.flat_sales rows whose category_name disagrees with public.categories (multi-SKU rows store comma-joined category lists and are counted in multiProductFlatRows).",
          ),
      })
      .optional(),
    insertAnomalyCatalog: z
      .object({
        distinctSingleSkusInFlatOrders: z.number(),
        totalProductsInNormalizedCatalog: z.number(),
        unorderedCatalogProducts: z.array(
          z.object({
            productId: z.string(),
            sku: z.string(),
            name: z.string(),
            catalogPrice: z.number(),
          }),
        ),
      })
      .optional(),
    priceDriftIntentionalCopy: z
      .object({
        historicalOrderRevenue: z.number(),
        repricedAtCurrentCatalog: z.number(),
        totalRevenueDriftIfOverwritten: z.number(),
        affectedLineGroups: z.array(
          z.object({
            sku: z.string(),
            name: z.string(),
            historicalUnitPrice: z.number(),
            currentCatalogPrice: z.number(),
            unitsSold: z.number(),
            recordedRevenue: z.number(),
            repricedRevenue: z.number(),
          }),
        ),
      })
      .optional(),
  }),
  summary: z.string(),
});

export type DesignComparisonReport = z.infer<
  typeof compareDesignsOutputSchema
>;

/** Runs real side-by-side queries comparing `staging.flat_sales` against the `public.*` 3NF tables for `orgId`. */
export async function compareDesignsForCompany(
  client: PgClientLike,
  orgId: string,
  focus: CompareFocus,
): Promise<DesignComparisonReport> {
  const parityRes = await client.query<{
    flat_rows: string;
    flat_orders: string;
    flat_rev: string;
    norm_all_orders: string;
    norm_products: string;
    norm_orders: string;
    norm_lines: string;
    norm_rev: string;
  }>(
    `SELECT
       (SELECT COUNT(*) FROM staging.flat_sales WHERE org_id = $1)::text AS flat_rows,
       (SELECT COUNT(DISTINCT order_id) FROM staging.flat_sales WHERE org_id = $1 AND order_status <> 'cancelled')::text AS flat_orders,
       (SELECT COALESCE(ROUND(SUM(line_total), 2), 0) FROM staging.flat_sales WHERE org_id = $1 AND order_status <> 'cancelled')::text AS flat_rev,
       (SELECT COUNT(*) FROM public.orders WHERE org_id = $1)::text AS norm_all_orders,
       (SELECT COUNT(*) FROM public.products WHERE org_id = $1)::text AS norm_products,
       (SELECT COUNT(*) FROM public.orders WHERE org_id = $1 AND status <> 'cancelled')::text AS norm_orders,
       (SELECT COUNT(*) FROM public.order_items oi INNER JOIN public.orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id WHERE o.org_id = $1 AND o.status <> 'cancelled')::text AS norm_lines,
       (SELECT COALESCE(ROUND(SUM(oi.quantity * oi.unit_price), 2), 0) FROM public.order_items oi INNER JOIN public.orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id WHERE o.org_id = $1 AND o.status <> 'cancelled')::text AS norm_rev`,
    [orgId],
  );

  const pRow = parityRes.rows[0];
  const flatRowCount = Number(pRow?.flat_rows ?? "0");
  const totalNormOrders = Number(pRow?.norm_all_orders ?? "0");
  const totalNormProducts = Number(pRow?.norm_products ?? "0");
  const normalizedOrderCount = Number(pRow?.norm_orders ?? "0");

  const parityCheck = {
    flatRowCount,
    flatNonCancelledOrderCount: Number(pRow?.flat_orders ?? "0"),
    flatNonCancelledRevenue: Number(pRow?.flat_rev ?? "0"),
    normalizedOrderCount,
    normalizedLineCount: Number(pRow?.norm_lines ?? "0"),
    normalizedNonCancelledRevenue: Number(pRow?.norm_rev ?? "0"),
  };

  if (flatRowCount === 0 && totalNormOrders === 0 && totalNormProducts === 0) {
    return {
      organizationId: orgId,
      hasCompanyData: false,
      focus,
      parityCheck,
      anomalies: {},
      summary: `No sales data is seeded yet for company ${orgId}. Run \`npm run db:seed -- --org-id ${orgId}\` in step-05-relational-databases/ (uses DATABASE_URL in .dev.vars, e.g. dev branch) before running compare_designs.`,
    };
  }

  const anomalies: DesignComparisonReport["anomalies"] = {};
  const include = (section: Exclude<CompareFocus, "all">) =>
    focus === "all" || focus === section;

  if (include("update_anomaly_cities")) {
    const cityAnomalyRes = await client.query<{
      customer_id: string;
      customer_name: string;
      flat_cities: string[];
      canonical_city: string;
      norm_revenue: string;
    }>(
      `WITH conflicting AS (
         SELECT org_id, customer_id, ARRAY_AGG(DISTINCT customer_city ORDER BY customer_city) AS flat_cities
         FROM staging.flat_sales
         WHERE org_id = $1
         GROUP BY org_id, customer_id
         HAVING COUNT(DISTINCT customer_city) > 1
       )
       SELECT
         c.customer_id,
         cu.name AS customer_name,
         c.flat_cities,
         cu.city AS canonical_city,
         ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::text AS norm_revenue
       FROM conflicting AS c
       INNER JOIN public.customers AS cu
         ON cu.org_id = c.org_id AND cu.customer_id = c.customer_id
       LEFT JOIN public.orders AS o
         ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id AND o.status <> 'cancelled'
       LEFT JOIN public.order_items AS oi
         ON oi.org_id = o.org_id AND oi.order_id = o.order_id
       GROUP BY c.customer_id, cu.name, c.flat_cities, cu.city
       ORDER BY c.customer_id
       LIMIT 50`,
      [orgId],
    );

    const conflictingCustomerIds = cityAnomalyRes.rows.map(
      (row) => row.customer_id,
    );
    const breakdownRows =
      conflictingCustomerIds.length > 0
        ? (
            await client.query<{
              customer_id: string;
              customer_city: string;
              row_count: string;
              revenue: string;
            }>(
              `SELECT
                 customer_id,
                 customer_city,
                 COUNT(*)::text AS row_count,
                 ROUND(COALESCE(SUM(CASE WHEN order_status <> 'cancelled' THEN line_total ELSE 0 END), 0), 2)::text AS revenue
               FROM staging.flat_sales
               WHERE org_id = $1 AND customer_id = ANY($2::text[])
               GROUP BY customer_id, customer_city
               ORDER BY customer_id, customer_city
               LIMIT 200`,
              [orgId, conflictingCustomerIds],
            )
          ).rows
        : [];

    anomalies.updateAnomalyCustomerCities = cityAnomalyRes.rows.map((row) => ({
      customerId: row.customer_id,
      customerName: row.customer_name,
      flatCities: row.flat_cities,
      flatCityBreakdown: breakdownRows
        .filter((b) => b.customer_id === row.customer_id)
        .map((b) => ({
          city: b.customer_city,
          rowCount: Number(b.row_count),
          revenue: Number(b.revenue),
        })),
      normalizedCanonicalCity: row.canonical_city,
      normalizedCustomerRevenue: Number(row.norm_revenue),
    }));
  }

  if (include("1nf_repeating_groups")) {
    const oneNfRes = await client.query<{
      multi_rows: string;
      multi_orders: string[] | null;
      naive_flat_rev: string;
      exact_norm_rev: string;
      naive_flat_units: string;
      exact_norm_units: string;
      miscat_rows: string;
    }>(
      `SELECT
         (SELECT COUNT(*) FROM staging.flat_sales WHERE org_id = $1 AND product_codes LIKE '%,%')::text AS multi_rows,
         (SELECT (ARRAY_AGG(order_id ORDER BY row_id))[1:50] FROM staging.flat_sales WHERE org_id = $1 AND product_codes LIKE '%,%') AS multi_orders,
         (SELECT COALESCE(ROUND(SUM(line_total), 2), 0) FROM staging.flat_sales WHERE org_id = $1 AND order_status <> 'cancelled' AND product_codes NOT LIKE '%,%')::text AS naive_flat_rev,
         (SELECT COALESCE(ROUND(SUM(oi.quantity * oi.unit_price), 2), 0) FROM public.order_items oi INNER JOIN public.orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id WHERE o.org_id = $1 AND o.status <> 'cancelled')::text AS exact_norm_rev,
         (SELECT COALESCE(SUM(quantity_text::INTEGER), 0) FROM staging.flat_sales WHERE org_id = $1 AND order_status <> 'cancelled' AND quantity_text ~ '^[0-9]+$')::text AS naive_flat_units,
         (SELECT COALESCE(SUM(oi.quantity), 0) FROM public.order_items oi INNER JOIN public.orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id WHERE o.org_id = $1 AND o.status <> 'cancelled')::text AS exact_norm_units,
         -- Joins exact single-SKU flat rows (p.sku = fs.product_codes); comma-joined multi-SKU rows are counted in multi_rows.
         (SELECT COUNT(*) FROM staging.flat_sales fs INNER JOIN public.products p ON p.org_id = fs.org_id AND p.sku = fs.product_codes INNER JOIN public.categories c ON c.org_id = p.org_id AND c.category_id = p.category_id WHERE fs.org_id = $1 AND fs.category_name <> c.name)::text AS miscat_rows`,
      [orgId],
    );

    const row = oneNfRes.rows[0];
    const naiveRev = Number(row?.naive_flat_rev ?? "0");
    const exactRev = Number(row?.exact_norm_rev ?? "0");
    const naiveUnits = Number(row?.naive_flat_units ?? "0");
    const exactUnits = Number(row?.exact_norm_units ?? "0");

    anomalies.firstNormalFormRepeatingGroups = {
      multiProductFlatRows: Number(row?.multi_rows ?? "0"),
      multiProductOrderIds: row?.multi_orders ?? [],
      naiveSingleSkuFlatRevenue: naiveRev,
      exactNormalizedRevenue: exactRev,
      revenueOmittedByNaiveFlatQuery: Number((exactRev - naiveRev).toFixed(2)),
      naiveSingleSkuFlatUnits: naiveUnits,
      exactNormalizedUnits: exactUnits,
      unitsOmittedByNaiveFlatQuery: exactUnits - naiveUnits,
      miscategorizedFlatRows: Number(row?.miscat_rows ?? "0"),
    };
  }

  if (include("insert_anomaly_catalog")) {
    const insertRes = await client.query<{
      flat_skus: string;
      total_catalog: string;
    }>(
      `SELECT
         (SELECT COUNT(DISTINCT BTRIM(sku)) FROM staging.flat_sales fs CROSS JOIN LATERAL UNNEST(string_to_array(fs.product_codes, ',')) AS sku WHERE fs.org_id = $1)::text AS flat_skus,
         (SELECT COUNT(*) FROM public.products WHERE org_id = $1)::text AS total_catalog`,
      [orgId],
    );

    const unorderedRes = await client.query<{
      product_id: string;
      sku: string;
      name: string;
      catalog_price: string;
    }>(
      `SELECT p.product_id, p.sku, p.name, p.catalog_price::text
       FROM public.products AS p
       LEFT JOIN public.order_items AS oi
         ON oi.org_id = p.org_id AND oi.product_id = p.product_id
       WHERE p.org_id = $1 AND oi.product_id IS NULL
       ORDER BY p.product_id
       LIMIT 50`,
      [orgId],
    );

    anomalies.insertAnomalyCatalog = {
      distinctSingleSkusInFlatOrders: Number(
        insertRes.rows[0]?.flat_skus ?? "0",
      ),
      totalProductsInNormalizedCatalog: Number(
        insertRes.rows[0]?.total_catalog ?? "0",
      ),
      unorderedCatalogProducts: unorderedRes.rows.map((u) => ({
        productId: u.product_id,
        sku: u.sku,
        name: u.name,
        catalogPrice: Number(u.catalog_price),
      })),
    };
  }

  if (include("price_drift_3nf")) {
    const driftTotalsRes = await client.query<{
      historical_rev: string;
      repriced_rev: string;
    }>(
      `SELECT
         ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::text AS historical_rev,
         ROUND(COALESCE(SUM(oi.quantity * p.catalog_price), 0), 2)::text AS repriced_rev
       FROM public.order_items AS oi
       INNER JOIN public.orders AS o
         ON o.org_id = oi.org_id AND o.order_id = oi.order_id
       INNER JOIN public.products AS p
         ON p.org_id = oi.org_id AND p.product_id = oi.product_id
       WHERE o.org_id = $1 AND o.status <> 'cancelled'`,
      [orgId],
    );

    const affectedRes = await client.query<{
      sku: string;
      name: string;
      historical_unit_price: string;
      current_catalog_price: string;
      units_sold: string;
      recorded_revenue: string;
      repriced_revenue: string;
    }>(
      `SELECT
         p.sku,
         p.name,
         oi.unit_price::text AS historical_unit_price,
         p.catalog_price::text AS current_catalog_price,
         SUM(oi.quantity)::text AS units_sold,
         ROUND(SUM(oi.quantity * oi.unit_price), 2)::text AS recorded_revenue,
         ROUND(SUM(oi.quantity * p.catalog_price), 2)::text AS repriced_revenue
       FROM public.order_items AS oi
       INNER JOIN public.orders AS o
         ON o.org_id = oi.org_id AND o.order_id = oi.order_id
       INNER JOIN public.products AS p
         ON p.org_id = oi.org_id AND p.product_id = oi.product_id
       WHERE o.org_id = $1 AND o.status <> 'cancelled' AND oi.unit_price <> p.catalog_price
       GROUP BY p.sku, p.name, oi.unit_price, p.catalog_price
       ORDER BY p.sku, oi.unit_price
       LIMIT 50`,
      [orgId],
    );

    const hist = Number(driftTotalsRes.rows[0]?.historical_rev ?? "0");
    const rep = Number(driftTotalsRes.rows[0]?.repriced_rev ?? "0");

    anomalies.priceDriftIntentionalCopy = {
      historicalOrderRevenue: hist,
      repricedAtCurrentCatalog: rep,
      totalRevenueDriftIfOverwritten: Number((rep - hist).toFixed(2)),
      affectedLineGroups: affectedRes.rows.map((r) => ({
        sku: r.sku,
        name: r.name,
        historicalUnitPrice: Number(r.historical_unit_price),
        currentCatalogPrice: Number(r.current_catalog_price),
        unitsSold: Number(r.units_sold),
        recordedRevenue: Number(r.recorded_revenue),
        repricedRevenue: Number(r.repriced_revenue),
      })),
    };
  }

  return {
    organizationId: orgId,
    hasCompanyData: true,
    focus,
    parityCheck,
    anomalies,
    summary: `Compared staging.flat_sales (${parityCheck.flatRowCount} rows, $${parityCheck.flatNonCancelledRevenue.toFixed(2)} non-cancelled revenue) against 3NF tables (${parityCheck.normalizedLineCount} atomic lines across ${parityCheck.normalizedOrderCount} orders, $${parityCheck.normalizedNonCancelledRevenue.toFixed(2)} revenue) for company ${orgId}.`,
  };
}
