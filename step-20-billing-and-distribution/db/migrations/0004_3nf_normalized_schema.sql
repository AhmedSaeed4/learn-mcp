-- Migration 0004: Third Normal Form (3NF) + Multi-Tenant Composite Keys
-- Rule: Must be in 2NF, and no non-key column may depend transitively on another non-key column.
-- Transitive dependencies removed from stage_2nf:
--   - In stage_2nf.orders: customer_name, customer_email, customer_city depend on customer_id -> public.customers
--   - In stage_2nf.order_items: product_name, catalog_unit_price, category_name depend on sku -> public.products & public.categories
-- Intentional denormalization kept on purpose:
--   - public.order_items.unit_price stores the historical sale price at order time so updating
--     public.products.catalog_price never alters historical revenue or invoice totals.
-- Multi-tenancy:
--   - Every table includes org_id in its PRIMARY KEY and every FOREIGN KEY includes org_id,
--     preventing cross-company references at the database constraint layer.

CREATE TABLE IF NOT EXISTS public.customers (
  org_id TEXT NOT NULL CHECK (BTRIM(org_id) <> ''),
  customer_id TEXT NOT NULL CHECK (BTRIM(customer_id) <> ''),
  name TEXT NOT NULL CHECK (BTRIM(name) <> ''),
  email TEXT NOT NULL CHECK (email LIKE '%@%.%'),
  city TEXT NOT NULL CHECK (BTRIM(city) <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE IF NOT EXISTS public.categories (
  org_id TEXT NOT NULL CHECK (BTRIM(org_id) <> ''),
  category_id TEXT NOT NULL CHECK (BTRIM(category_id) <> ''),
  name TEXT NOT NULL CHECK (BTRIM(name) <> ''),
  target_margin_pct NUMERIC(5, 2) NOT NULL CHECK (target_margin_pct >= 0 AND target_margin_pct <= 100),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS public.products (
  org_id TEXT NOT NULL CHECK (BTRIM(org_id) <> ''),
  product_id TEXT NOT NULL CHECK (BTRIM(product_id) <> ''),
  category_id TEXT NOT NULL,
  sku TEXT NOT NULL CHECK (BTRIM(sku) <> ''),
  name TEXT NOT NULL CHECK (BTRIM(name) <> ''),
  catalog_price NUMERIC(10, 2) NOT NULL CHECK (catalog_price > 0),
  active BOOLEAN NOT NULL DEFAULT true,
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, category_id) REFERENCES public.categories (org_id, category_id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS public.orders (
  org_id TEXT NOT NULL CHECK (BTRIM(org_id) <> ''),
  order_id TEXT NOT NULL CHECK (BTRIM(order_id) <> ''),
  customer_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'shipped', 'delivered', 'cancelled')),
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES public.customers (org_id, customer_id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS public.order_items (
  org_id TEXT NOT NULL CHECK (BTRIM(org_id) <> ''),
  order_id TEXT NOT NULL,
  line_no INTEGER NOT NULL CHECK (line_no > 0),
  product_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price > 0),
  PRIMARY KEY (org_id, order_id, line_no),
  FOREIGN KEY (org_id, order_id) REFERENCES public.orders (org_id, order_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, product_id) ON DELETE RESTRICT
);

-- 1. Load canonical categories for the demo company.
INSERT INTO public.categories (org_id, category_id, name, target_margin_pct) VALUES
  ('org_stockroom_demo', 'CAT-GRAINS', 'Staple Grains', 18.00),
  ('org_stockroom_demo', 'CAT-OILS', 'Cooking Oils & Ghee', 15.00),
  ('org_stockroom_demo', 'CAT-BEV', 'Tea & Beverages', 24.00),
  ('org_stockroom_demo', 'CAT-CLEAN', 'Cleaning & Hygiene', 28.00)
ON CONFLICT (org_id, category_id) DO NOTHING;

-- 2. Load canonical customers, picking the latest city on record (resolving CUST-001 Lahore -> Islamabad).
INSERT INTO public.customers (org_id, customer_id, name, email, city)
SELECT DISTINCT ON (o.org_id, o.customer_id)
  o.org_id,
  o.customer_id,
  o.customer_name,
  LOWER(o.customer_email),
  o.customer_city
FROM stage_2nf.orders AS o
ORDER BY o.org_id, o.customer_id, o.order_date DESC, o.order_id DESC
ON CONFLICT (org_id, customer_id) DO NOTHING;

-- 3. Load canonical products from the latest order entry per SKU (fixing SKU-TEA-01 category & keeping latest catalog_price).
INSERT INTO public.products (org_id, product_id, category_id, sku, name, catalog_price, active)
SELECT DISTINCT ON (oi.org_id, oi.sku)
  oi.org_id,
  CASE oi.sku
    WHEN 'SKU-RICE-25' THEN 'PROD-RICE25'
    WHEN 'SKU-FLOUR-20' THEN 'PROD-FLOUR20'
    WHEN 'SKU-OIL-05' THEN 'PROD-OIL05'
    WHEN 'SKU-TEA-01' THEN 'PROD-TEA01'
    WHEN 'SKU-DET-05' THEN 'PROD-DETER05'
    WHEN 'SKU-BLCH-10' THEN 'PROD-BLEACH10'
    ELSE 'PROD-' || REGEXP_REPLACE(oi.sku, '[^A-Za-z0-9]+', '', 'g')
  END AS product_id,
  c.category_id,
  oi.sku,
  oi.product_name,
  oi.catalog_unit_price,
  true
FROM stage_2nf.order_items AS oi
INNER JOIN stage_2nf.orders AS o
  ON o.org_id = oi.org_id AND o.order_id = oi.order_id
INNER JOIN public.categories AS c
  ON c.org_id = oi.org_id AND c.name = oi.category_name
ORDER BY oi.org_id, oi.sku, o.order_date DESC, o.order_id DESC, oi.line_no DESC
ON CONFLICT (org_id, product_id) DO NOTHING;

-- 4. Add two active catalog products with ZERO orders (impossible in staging.flat_sales, proving 3NF solves the insert anomaly).
INSERT INTO public.products (org_id, product_id, category_id, sku, name, catalog_price, active) VALUES
  ('org_stockroom_demo', 'PROD-SPICE05', 'CAT-GRAINS', 'SKU-SPICE-05', 'Whole Black Pepper 5kg', 44.00, true),
  ('org_stockroom_demo', 'PROD-SANIT05', 'CAT-CLEAN', 'SKU-SAN-05', 'Hand Sanitizer Refill 5L', 26.00, true)
ON CONFLICT (org_id, product_id) DO NOTHING;

-- 5. Load normalized orders.
INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
SELECT org_id, order_id, customer_id, order_date, order_status
FROM stage_2nf.orders
ON CONFLICT (org_id, order_id) DO NOTHING;

-- 6. Load normalized order_items keeping sold_unit_price as historical unit_price.
INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
SELECT
  oi.org_id,
  oi.order_id,
  oi.line_no,
  p.product_id,
  oi.quantity,
  oi.sold_unit_price
FROM stage_2nf.order_items AS oi
INNER JOIN public.products AS p
  ON p.org_id = oi.org_id AND p.sku = oi.sku
ON CONFLICT (org_id, order_id, line_no) DO NOTHING;

-- 7. Supporting indexes on foreign-key lookup paths used by analytics queries.
CREATE INDEX IF NOT EXISTS idx_orders_org_customer
  ON public.orders (org_id, customer_id);

CREATE INDEX IF NOT EXISTS idx_order_items_org_product
  ON public.order_items (org_id, product_id);

-- 8. Verify row-count and non-cancelled revenue parity across staging -> 1NF -> 2NF -> 3NF for the demo company.
DO $$
DECLARE
  v_flat_rows INTEGER;
  v_1nf_lines INTEGER;
  v_2nf_orders INTEGER;
  v_2nf_items INTEGER;
  v_3nf_categories INTEGER;
  v_3nf_customers INTEGER;
  v_3nf_products INTEGER;
  v_3nf_orders INTEGER;
  v_3nf_items INTEGER;
  v_flat_rev NUMERIC(12, 2);
  v_3nf_rev NUMERIC(12, 2);
BEGIN
  SELECT COUNT(*) INTO v_flat_rows FROM staging.flat_sales WHERE org_id = 'org_stockroom_demo';
  SELECT COUNT(*) INTO v_1nf_lines FROM stage_1nf.order_lines WHERE org_id = 'org_stockroom_demo';
  SELECT COUNT(*) INTO v_2nf_orders FROM stage_2nf.orders WHERE org_id = 'org_stockroom_demo';
  SELECT COUNT(*) INTO v_2nf_items FROM stage_2nf.order_items WHERE org_id = 'org_stockroom_demo';
  SELECT COUNT(*) INTO v_3nf_categories FROM public.categories WHERE org_id = 'org_stockroom_demo';
  SELECT COUNT(*) INTO v_3nf_customers FROM public.customers WHERE org_id = 'org_stockroom_demo';
  SELECT COUNT(*) INTO v_3nf_products FROM public.products WHERE org_id = 'org_stockroom_demo';
  SELECT COUNT(*) INTO v_3nf_orders FROM public.orders WHERE org_id = 'org_stockroom_demo';
  SELECT COUNT(*) INTO v_3nf_items FROM public.order_items WHERE org_id = 'org_stockroom_demo';

  SELECT COALESCE(SUM(line_total), 0) INTO v_flat_rev
  FROM staging.flat_sales
  WHERE org_id = 'org_stockroom_demo' AND order_status <> 'cancelled';

  SELECT COALESCE(SUM(oi.quantity * oi.unit_price), 0) INTO v_3nf_rev
  FROM public.order_items AS oi
  INNER JOIN public.orders AS o
    ON o.org_id = oi.org_id AND o.order_id = oi.order_id
  WHERE o.org_id = 'org_stockroom_demo' AND o.status <> 'cancelled';

  IF v_flat_rows <> 24
     OR v_1nf_lines <> 27
     OR v_2nf_orders <> 20
     OR v_2nf_items <> 27
     OR v_3nf_categories <> 4
     OR v_3nf_customers <> 6
     OR v_3nf_products <> 8
     OR v_3nf_orders <> v_2nf_orders
     OR v_3nf_items <> v_1nf_lines
     OR v_flat_rev <> v_3nf_rev THEN
    RAISE EXCEPTION
      '3NF migration parity check failed for org_stockroom_demo (flat=%, 1nf=%, 2nf_orders=%, 2nf_items=%, 3nf_orders=%, 3nf_items=%, flat_rev=%, 3nf_rev=%)',
      v_flat_rows, v_1nf_lines, v_2nf_orders, v_2nf_items, v_3nf_orders, v_3nf_items, v_flat_rev, v_3nf_rev;
  END IF;
END $$;
