-- Migration 0001: Messy 1-year Stockroom wholesale mart supply spreadsheet in staging.flat_sales.
-- Deliberate spreadsheet flaws included for Step 05 normalization walkthroughs:
--   1. 1NF violation: rows 6, 13, and 18 pack multiple SKUs, quantities, and prices into comma-separated cells.
--   2. Update anomaly: CUST-001 ("Al-Noor Supermart") lists city 'Lahore' in H1 2025 and 'Islamabad' in H2 2025.
--   3. Catalog drift / update anomaly: SKU-RICE-25, SKU-OIL-05, and SKU-TEA-01 change catalog prices or category labels mid-year.
--   4. Insert & delete anomalies: products only exist via orders; deleting ORD-2025-018 removes CUST-006 and SKU-BLCH-10 completely.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE IF NOT EXISTS staging.flat_sales (
  row_id INTEGER NOT NULL,
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  order_status TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  product_codes TEXT NOT NULL,
  product_names TEXT NOT NULL,
  category_name TEXT NOT NULL,
  category_margin_pct NUMERIC(5, 2) NOT NULL,
  quantity_text TEXT NOT NULL,
  catalog_unit_price_text TEXT NOT NULL,
  sold_unit_price_text TEXT NOT NULL,
  line_total NUMERIC(12, 2) NOT NULL,
  PRIMARY KEY (org_id, row_id)
);

INSERT INTO staging.flat_sales (
  row_id, org_id, order_id, order_date, order_status,
  customer_id, customer_name, customer_email, customer_city,
  product_codes, product_names, category_name, category_margin_pct,
  quantity_text, catalog_unit_price_text, sold_unit_price_text, line_total
) VALUES
  -- January 2025 (note SKU-TEA-01 miscategorized as 'Staple Grains' and CUST-001 in 'Lahore')
  (1, 'org_stockroom_demo', 'ORD-2025-001', '2025-01-10', 'delivered', 'CUST-001', 'Al-Noor Supermart', 'buyer@alnoor.example', 'Lahore', 'SKU-RICE-25', 'Basmati Rice 25kg Sack', 'Staple Grains', 18.00, '10', '48.00', '48.00', 480.00),
  (2, 'org_stockroom_demo', 'ORD-2025-001', '2025-01-10', 'delivered', 'CUST-001', 'Al-Noor Supermart', 'buyer@alnoor.example', 'Lahore', 'SKU-TEA-01', 'Loose Leaf Black Tea 1kg', 'Staple Grains', 18.00, '15', '12.00', '12.00', 180.00),
  (3, 'org_stockroom_demo', 'ORD-2025-002', '2025-01-22', 'delivered', 'CUST-002', 'Karachi Cash & Carry', 'orders@karachicc.example', 'Karachi', 'SKU-OIL-05', 'Refined Canola Oil 5L', 'Cooking Oils & Ghee', 15.00, '24', '14.50', '14.50', 348.00),

  -- February 2025
  (4, 'org_stockroom_demo', 'ORD-2025-003', '2025-02-08', 'delivered', 'CUST-003', 'Rawal Mart Wholesale', 'procurement@rawalmart.example', 'Rawalpindi', 'SKU-FLOUR-20', 'Whole Wheat Flour 20kg', 'Staple Grains', 18.00, '20', '22.00', '22.00', 440.00),
  (5, 'org_stockroom_demo', 'ORD-2025-003', '2025-02-08', 'delivered', 'CUST-003', 'Rawal Mart Wholesale', 'procurement@rawalmart.example', 'Rawalpindi', 'SKU-DET-05', 'Bulk Laundry Detergent 5kg', 'Cleaning & Hygiene', 28.00, '12', '18.00', '18.00', 216.00),

  -- March 2025 (1NF violation: multi-product cell in ORD-2025-004)
  (6, 'org_stockroom_demo', 'ORD-2025-004', '2025-03-14', 'delivered', 'CUST-004', 'Faisalabad Grocers', 'supply@fsdgrocers.example', 'Faisalabad', 'SKU-RICE-25, SKU-OIL-05', 'Basmati Rice 25kg Sack, Refined Canola Oil 5L', 'Staple Grains, Cooking Oils & Ghee', 16.50, '4, 10', '48.00, 14.50', '48.00, 14.50', 337.00),
  (7, 'org_stockroom_demo', 'ORD-2025-005', '2025-03-27', 'delivered', 'CUST-002', 'Karachi Cash & Carry', 'orders@karachicc.example', 'Karachi', 'SKU-TEA-01', 'Loose Leaf Black Tea 1kg', 'Tea & Beverages', 24.00, '30', '12.00', '11.50', 345.00),

  -- April 2025
  (8, 'org_stockroom_demo', 'ORD-2025-006', '2025-04-09', 'delivered', 'CUST-001', 'Al-Noor Supermart', 'buyer@alnoor.example', 'Lahore', 'SKU-FLOUR-20', 'Whole Wheat Flour 20kg', 'Staple Grains', 18.00, '18', '22.00', '20.50', 369.00),
  (9, 'org_stockroom_demo', 'ORD-2025-007', '2025-04-21', 'delivered', 'CUST-005', 'Multan Family Store', 'buying@multanstore.example', 'Multan', 'SKU-DET-05', 'Bulk Laundry Detergent 5kg', 'Cleaning & Hygiene', 28.00, '16', '18.00', '18.00', 288.00),

  -- May 2025
  (10, 'org_stockroom_demo', 'ORD-2025-008', '2025-05-06', 'delivered', 'CUST-002', 'Karachi Cash & Carry', 'orders@karachicc.example', 'Karachi', 'SKU-RICE-25', 'Basmati Rice 25kg Sack', 'Staple Grains', 18.00, '12', '48.00', '48.00', 576.00),
  (11, 'org_stockroom_demo', 'ORD-2025-009', '2025-05-19', 'delivered', 'CUST-003', 'Rawal Mart Wholesale', 'procurement@rawalmart.example', 'Rawalpindi', 'SKU-OIL-05', 'Refined Canola Oil 5L', 'Cooking Oils & Ghee', 15.00, '20', '14.50', '14.50', 290.00),

  -- June 2025 (CUST-001 last Lahore order before H2 move)
  (12, 'org_stockroom_demo', 'ORD-2025-010', '2025-06-11', 'delivered', 'CUST-001', 'Al-Noor Supermart', 'buyer@alnoor.example', 'Lahore', 'SKU-OIL-05', 'Refined Canola Oil 5L', 'Cooking Oils & Ghee', 15.00, '14', '14.50', '14.50', 203.00),

  -- July 2025 (Update anomalies: CUST-001 moves to 'Islamabad'; SKU-RICE-25 & SKU-OIL-05 catalog prices increase; 1NF multi-product cell)
  (13, 'org_stockroom_demo', 'ORD-2025-011', '2025-07-15', 'delivered', 'CUST-001', 'Al-Noor Supermart', 'buyer@alnoor.example', 'Islamabad', 'SKU-RICE-25, SKU-DET-05', 'Basmati Rice 25kg Sack, Bulk Laundry Detergent 5kg', 'Staple Grains, Cleaning & Hygiene', 23.00, '8, 6', '52.00, 18.00', '52.00, 18.00', 524.00),
  (14, 'org_stockroom_demo', 'ORD-2025-012', '2025-07-28', 'delivered', 'CUST-004', 'Faisalabad Grocers', 'supply@fsdgrocers.example', 'Faisalabad', 'SKU-OIL-05', 'Refined Canola Oil 5L', 'Cooking Oils & Ghee', 15.00, '25', '16.00', '16.00', 400.00),

  -- August 2025
  (15, 'org_stockroom_demo', 'ORD-2025-013', '2025-08-12', 'delivered', 'CUST-002', 'Karachi Cash & Carry', 'orders@karachicc.example', 'Karachi', 'SKU-RICE-25', 'Basmati Rice 25kg Sack', 'Staple Grains', 18.00, '15', '52.00', '50.00', 750.00),
  (16, 'org_stockroom_demo', 'ORD-2025-014', '2025-08-25', 'delivered', 'CUST-005', 'Multan Family Store', 'buying@multanstore.example', 'Multan', 'SKU-TEA-01', 'Loose Leaf Black Tea 1kg', 'Tea & Beverages', 24.00, '22', '12.00', '12.00', 264.00),

  -- September 2025
  (17, 'org_stockroom_demo', 'ORD-2025-015', '2025-09-09', 'delivered', 'CUST-001', 'Al-Noor Supermart', 'buyer@alnoor.example', 'Islamabad', 'SKU-OIL-05', 'Refined Canola Oil 5L', 'Cooking Oils & Ghee', 15.00, '30', '16.00', '15.50', 465.00),
  (18, 'org_stockroom_demo', 'ORD-2025-016', '2025-09-22', 'shipped', 'CUST-003', 'Rawal Mart Wholesale', 'procurement@rawalmart.example', 'Rawalpindi', 'SKU-FLOUR-20, SKU-TEA-01', 'Whole Wheat Flour 20kg, Loose Leaf Black Tea 1kg', 'Staple Grains, Tea & Beverages', 21.00, '15, 10', '22.00, 12.00', '22.00, 12.00', 450.00),

  -- October 2025 (Cancelled order + Delete-anomaly sole order ORD-2025-018 for CUST-006 & SKU-BLCH-10)
  (19, 'org_stockroom_demo', 'ORD-2025-017', '2025-10-04', 'cancelled', 'CUST-004', 'Faisalabad Grocers', 'supply@fsdgrocers.example', 'Faisalabad', 'SKU-RICE-25', 'Basmati Rice 25kg Sack', 'Staple Grains', 18.00, '5', '52.00', '52.00', 260.00),
  (20, 'org_stockroom_demo', 'ORD-2025-018', '2025-10-18', 'delivered', 'CUST-006', 'Quetta Bazaar Mart', 'admin@quettabazaar.example', 'Quetta', 'SKU-BLCH-10', 'Commercial Disinfectant 10L', 'Cleaning & Hygiene', 28.00, '8', '25.00', '25.00', 200.00),

  -- November 2025
  (21, 'org_stockroom_demo', 'ORD-2025-019', '2025-11-12', 'confirmed', 'CUST-002', 'Karachi Cash & Carry', 'orders@karachicc.example', 'Karachi', 'SKU-DET-05', 'Bulk Laundry Detergent 5kg', 'Cleaning & Hygiene', 28.00, '20', '18.00', '18.00', 360.00),
  (22, 'org_stockroom_demo', 'ORD-2025-019', '2025-11-12', 'confirmed', 'CUST-002', 'Karachi Cash & Carry', 'orders@karachicc.example', 'Karachi', 'SKU-RICE-25', 'Basmati Rice 25kg Sack', 'Staple Grains', 18.00, '10', '52.00', '52.00', 520.00),

  -- December 2025
  (23, 'org_stockroom_demo', 'ORD-2025-020', '2025-12-08', 'pending', 'CUST-001', 'Al-Noor Supermart', 'buyer@alnoor.example', 'Islamabad', 'SKU-FLOUR-20', 'Whole Wheat Flour 20kg', 'Staple Grains', 18.00, '25', '22.00', '22.00', 550.00),
  (24, 'org_stockroom_demo', 'ORD-2025-020', '2025-12-08', 'pending', 'CUST-001', 'Al-Noor Supermart', 'buyer@alnoor.example', 'Islamabad', 'SKU-OIL-05', 'Refined Canola Oil 5L', 'Cooking Oils & Ghee', 15.00, '15', '16.00', '16.00', 240.00)
ON CONFLICT (org_id, row_id) DO NOTHING;
