import type { PgClientLike } from "./client.ts";

export const DEMO_ORG_ID = "org_stockroom_demo";

export interface SeedCompanyResult {
  orgId: string;
  alreadySeeded: boolean;
  rowsCopied: {
    categories: number;
    customers: number;
    products: number;
    orders: number;
    orderItems: number;
  };
}

interface DemoCategoryRow {
  category_id: string;
  name: string;
  target_margin_pct: string;
}

interface DemoCustomerRow {
  customer_id: string;
  name: string;
  email: string;
  city: string;
  created_at: string;
}

interface DemoProductRow {
  product_id: string;
  category_id: string;
  sku: string;
  name: string;
  description: string;
  description_embedding: string | null;
  catalog_price: string;
  active: boolean;
}

interface DemoOrderRow {
  order_id: string;
  customer_id: string;
  order_date: string;
  status: string;
}

interface DemoOrderItemRow {
  order_id: string;
  line_no: number;
  product_id: string;
  quantity: number;
  unit_price: string;
}

/**
 * Idempotently copies Stockroom's 1-year demo wholesale 3NF dataset (`org_stockroom_demo`)
 * into `targetOrgId`. Explicitly sets `app.tenant_id` via `set_config` so it works cleanly
 * even under `FORCE ROW LEVEL SECURITY`.
 */
export async function seedCompanySalesData(
  client: PgClientLike,
  targetOrgId: string,
): Promise<SeedCompanyResult> {
  const orgId = targetOrgId.trim();
  if (!orgId || /\s/.test(orgId) || /[\u0000-\u001F\u007F]/.test(orgId)) {
    throw new Error(
      "Target organization ID must be a non-empty identifier without whitespace or control characters.",
    );
  }

  if (orgId === DEMO_ORG_ID) {
    return {
      orgId,
      alreadySeeded: true,
      rowsCopied: {
        categories: 0,
        customers: 0,
        products: 0,
        orders: 0,
        orderItems: 0,
      },
    };
  }

  await client.query("BEGIN");
  try {
    // Switch transaction-local tenant to demo org first so FORCE RLS lets us read the demo dataset.
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [
      DEMO_ORG_ID,
    ]);

    const demoCategories = await client.query<DemoCategoryRow>(
      "SELECT category_id, name, target_margin_pct::text FROM public.categories WHERE org_id = $1 ORDER BY category_id",
      [DEMO_ORG_ID],
    );
    const demoCustomers = await client.query<DemoCustomerRow>(
      "SELECT customer_id, name, email, city, created_at::text FROM public.customers WHERE org_id = $1 ORDER BY customer_id",
      [DEMO_ORG_ID],
    );
    const demoProducts = await client.query<DemoProductRow>(
      "SELECT product_id, category_id, sku, name, description, description_embedding::text AS description_embedding, catalog_price::text, active FROM public.products WHERE org_id = $1 ORDER BY product_id",
      [DEMO_ORG_ID],
    );
    const demoOrders = await client.query<DemoOrderRow>(
      "SELECT order_id, customer_id, order_date::text, status FROM public.orders WHERE org_id = $1 ORDER BY order_id",
      [DEMO_ORG_ID],
    );
    const demoOrderItems = await client.query<DemoOrderItemRow>(
      "SELECT order_id, line_no, product_id, quantity, unit_price::text FROM public.order_items WHERE org_id = $1 ORDER BY order_id, line_no",
      [DEMO_ORG_ID],
    );

    if (demoCategories.rows.length === 0 || demoOrders.rows.length === 0) {
      throw new Error(
        `Demo template org "${DEMO_ORG_ID}" is missing from public tables. Run migrations first.`,
      );
    }

    // Switch transaction-local tenant to targetOrgId before inserting so RLS WITH CHECK permits the writes.
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

    const categoriesRes = await client.query(
      `INSERT INTO public.categories (org_id, category_id, name, target_margin_pct)
       SELECT $1, r.category_id, r.name, r.target_margin_pct::numeric(5, 2)
       FROM jsonb_to_recordset($2::jsonb) AS r(category_id text, name text, target_margin_pct text)
       ON CONFLICT (org_id, category_id) DO NOTHING`,
      [orgId, JSON.stringify(demoCategories.rows)],
    );

    const customersRes = await client.query(
      `INSERT INTO public.customers (org_id, customer_id, name, email, city, created_at)
       SELECT $1, r.customer_id, r.name, r.email, r.city, r.created_at::timestamptz
       FROM jsonb_to_recordset($2::jsonb) AS r(customer_id text, name text, email text, city text, created_at text)
       ON CONFLICT (org_id, customer_id) DO NOTHING`,
      [orgId, JSON.stringify(demoCustomers.rows)],
    );

    const productsRes = await client.query(
      `INSERT INTO public.products (org_id, product_id, category_id, sku, name, description, description_embedding, catalog_price, active)
       SELECT $1, r.product_id, r.category_id, r.sku, r.name, r.description, NULLIF(r.description_embedding, '')::vector(1024), r.catalog_price::numeric(10, 2), r.active
       FROM jsonb_to_recordset($2::jsonb) AS r(product_id text, category_id text, sku text, name text, description text, description_embedding text, catalog_price text, active boolean)
       ON CONFLICT (org_id, product_id) DO UPDATE SET
         description = CASE
           WHEN BTRIM(public.products.description) = '' THEN EXCLUDED.description
           ELSE public.products.description
         END,
         description_embedding = COALESCE(
           public.products.description_embedding,
           EXCLUDED.description_embedding
         )`,
      [orgId, JSON.stringify(demoProducts.rows)],
    );

    const ordersRes = await client.query(
      `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
       SELECT $1, r.order_id, r.customer_id, r.order_date::date, r.status
       FROM jsonb_to_recordset($2::jsonb) AS r(order_id text, customer_id text, order_date text, status text)
       ON CONFLICT (org_id, order_id) DO NOTHING`,
      [orgId, JSON.stringify(demoOrders.rows)],
    );

    const itemsRes = await client.query(
      `INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       SELECT $1, r.order_id, r.line_no, r.product_id, r.quantity, r.unit_price::numeric(10, 2)
       FROM jsonb_to_recordset($2::jsonb) AS r(order_id text, line_no integer, product_id text, quantity integer, unit_price text)
       ON CONFLICT (org_id, order_id, line_no) DO NOTHING`,
      [orgId, JSON.stringify(demoOrderItems.rows)],
    );

    await client.query("COMMIT");

    const rowsCopied = {
      categories: categoriesRes.rowCount ?? 0,
      customers: customersRes.rowCount ?? 0,
      products: productsRes.rowCount ?? 0,
      orders: ordersRes.rowCount ?? 0,
      orderItems: itemsRes.rowCount ?? 0,
    };
    const totalCopied = Object.values(rowsCopied).reduce((a, b) => a + b, 0);

    return {
      orgId,
      alreadySeeded: totalCopied === 0,
      rowsCopied,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}
