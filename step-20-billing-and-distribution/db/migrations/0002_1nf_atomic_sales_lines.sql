-- Migration 0002: First Normal Form (1NF)
-- Rule: Every cell must hold a single atomic value (no repeating groups), and every row must have a primary key.
-- Violating columns in staging.flat_sales:
--   - product_codes, product_names, category_name, quantity_text, catalog_unit_price_text, sold_unit_price_text
--   (rows 6, 13, and 18 store comma-separated multi-product lists inside single cells).
-- Fix: Split repeating groups into atomic rows in stage_1nf.order_lines with typed numeric columns
--      and composite PK (org_id, order_id, line_no).

CREATE SCHEMA IF NOT EXISTS stage_1nf;

CREATE TABLE IF NOT EXISTS stage_1nf.order_lines (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  line_no INTEGER NOT NULL CHECK (line_no > 0),
  order_date DATE NOT NULL,
  order_status TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  sku TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category_name TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  catalog_unit_price NUMERIC(10, 2) NOT NULL CHECK (catalog_unit_price > 0),
  sold_unit_price NUMERIC(10, 2) NOT NULL CHECK (sold_unit_price > 0),
  PRIMARY KEY (org_id, order_id, line_no)
);

INSERT INTO stage_1nf.order_lines (
  org_id, order_id, line_no, order_date, order_status,
  customer_id, customer_name, customer_email, customer_city,
  sku, product_name, category_name,
  quantity, catalog_unit_price, sold_unit_price
)
SELECT
  fs.org_id,
  fs.order_id,
  ROW_NUMBER() OVER (
    PARTITION BY fs.org_id, fs.order_id
    ORDER BY fs.row_id, t.ordinality
  )::INTEGER AS line_no,
  fs.order_date,
  fs.order_status,
  fs.customer_id,
  fs.customer_name,
  fs.customer_email,
  fs.customer_city,
  BTRIM(t.sku),
  BTRIM(t.product_name),
  BTRIM(t.category_name),
  BTRIM(t.qty)::INTEGER,
  BTRIM(t.cat_price)::NUMERIC(10, 2),
  BTRIM(t.sold_price)::NUMERIC(10, 2)
FROM staging.flat_sales AS fs
CROSS JOIN LATERAL UNNEST(
  string_to_array(fs.product_codes, ','),
  string_to_array(fs.product_names, ','),
  string_to_array(fs.category_name, ','),
  string_to_array(fs.quantity_text, ','),
  string_to_array(fs.catalog_unit_price_text, ','),
  string_to_array(fs.sold_unit_price_text, ',')
) WITH ORDINALITY AS t(sku, product_name, category_name, qty, cat_price, sold_price, ordinality)
ON CONFLICT (org_id, order_id, line_no) DO NOTHING;
