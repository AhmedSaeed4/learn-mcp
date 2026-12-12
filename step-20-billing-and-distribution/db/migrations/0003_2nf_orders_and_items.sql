-- Migration 0003: Second Normal Form (2NF)
-- Rule: Must be in 1NF, and every non-key column must depend on the ENTIRE composite key (org_id, order_id, line_no).
-- Violating columns in stage_1nf.order_lines (partial dependencies on (org_id, order_id) alone):
--   - order_date, order_status, customer_id, customer_name, customer_email, customer_city
-- Fix: Separate order-level facts into stage_2nf.orders (PK: (org_id, order_id)) and
--      line-level facts into stage_2nf.order_items (PK: (org_id, order_id, line_no)).

CREATE SCHEMA IF NOT EXISTS stage_2nf;

CREATE TABLE IF NOT EXISTS stage_2nf.orders (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  order_status TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  PRIMARY KEY (org_id, order_id)
);

CREATE TABLE IF NOT EXISTS stage_2nf.order_items (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  line_no INTEGER NOT NULL CHECK (line_no > 0),
  sku TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category_name TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  catalog_unit_price NUMERIC(10, 2) NOT NULL CHECK (catalog_unit_price > 0),
  sold_unit_price NUMERIC(10, 2) NOT NULL CHECK (sold_unit_price > 0),
  PRIMARY KEY (org_id, order_id, line_no),
  FOREIGN KEY (org_id, order_id) REFERENCES stage_2nf.orders (org_id, order_id) ON DELETE CASCADE
);

INSERT INTO stage_2nf.orders (
  org_id, order_id, order_date, order_status,
  customer_id, customer_name, customer_email, customer_city
)
SELECT DISTINCT ON (org_id, order_id)
  org_id, order_id, order_date, order_status,
  customer_id, customer_name, customer_email, customer_city
FROM stage_1nf.order_lines
ORDER BY org_id, order_id, line_no ASC
ON CONFLICT (org_id, order_id) DO NOTHING;

INSERT INTO stage_2nf.order_items (
  org_id, order_id, line_no, sku, product_name, category_name,
  quantity, catalog_unit_price, sold_unit_price
)
SELECT
  org_id, order_id, line_no, sku, product_name, category_name,
  quantity, catalog_unit_price, sold_unit_price
FROM stage_1nf.order_lines
ON CONFLICT (org_id, order_id, line_no) DO NOTHING;
