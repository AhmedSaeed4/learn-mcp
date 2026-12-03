import type { PgClientLike } from "./client.ts";

export const DEMO_ORG_ID = "org_stockroom_demo";

export interface SeedCompanyResult {
  orgId: string;
  alreadySeeded: boolean;
  rowsCopied: {
    stagingFlatSales: number;
    categories: number;
    customers: number;
    products: number;
    orders: number;
    orderItems: number;
  };
}

/**
 * Idempotently copies Stockroom's 1-year demo wholesale dataset (`org_stockroom_demo`)
 * into `targetOrgId` so a signed-in tenant sees realistic isolated data (including staging anomalies).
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
        stagingFlatSales: 0,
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
    const stagingRes = await client.query(
      `INSERT INTO staging.flat_sales (
         row_id, org_id, order_id, order_date, order_status,
         customer_id, customer_name, customer_email, customer_city,
         product_codes, product_names, category_name, category_margin_pct,
         quantity_text, catalog_unit_price_text, sold_unit_price_text, line_total
       )
       SELECT
         row_id, $1, order_id, order_date, order_status,
         customer_id, customer_name, customer_email, customer_city,
         product_codes, product_names, category_name, category_margin_pct,
         quantity_text, catalog_unit_price_text, sold_unit_price_text, line_total
       FROM staging.flat_sales
       WHERE org_id = $2
       ON CONFLICT (org_id, row_id) DO NOTHING`,
      [orgId, DEMO_ORG_ID],
    );

    const categoriesRes = await client.query(
      `INSERT INTO public.categories (org_id, category_id, name, target_margin_pct)
       SELECT $1, category_id, name, target_margin_pct
       FROM public.categories
       WHERE org_id = $2
       ON CONFLICT (org_id, category_id) DO NOTHING`,
      [orgId, DEMO_ORG_ID],
    );

    const customersRes = await client.query(
      `INSERT INTO public.customers (org_id, customer_id, name, email, city, created_at)
       SELECT $1, customer_id, name, email, city, created_at
       FROM public.customers
       WHERE org_id = $2
       ON CONFLICT (org_id, customer_id) DO NOTHING`,
      [orgId, DEMO_ORG_ID],
    );

    const productsRes = await client.query(
      `INSERT INTO public.products (org_id, product_id, category_id, sku, name, catalog_price, active)
       SELECT $1, product_id, category_id, sku, name, catalog_price, active
       FROM public.products
       WHERE org_id = $2
       ON CONFLICT (org_id, product_id) DO NOTHING`,
      [orgId, DEMO_ORG_ID],
    );

    const ordersRes = await client.query(
      `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
       SELECT $1, order_id, customer_id, order_date, status
       FROM public.orders
       WHERE org_id = $2
       ON CONFLICT (org_id, order_id) DO NOTHING`,
      [orgId, DEMO_ORG_ID],
    );

    const itemsRes = await client.query(
      `INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       SELECT $1, order_id, line_no, product_id, quantity, unit_price
       FROM public.order_items
       WHERE org_id = $2
       ON CONFLICT (org_id, order_id, line_no) DO NOTHING`,
      [orgId, DEMO_ORG_ID],
    );

    await client.query("COMMIT");

    const rowsCopied = {
      stagingFlatSales: stagingRes.rowCount ?? 0,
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
