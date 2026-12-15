-- Migration 0005: Minimum `stockroom_app` privileges, append-only ledger guards,
-- forced Row-Level Security, and TRUNCATE protection across all Prompt 4 business tables.

CREATE OR REPLACE FUNCTION public.prevent_append_only_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'UPDATE is prohibited on append-only inventory audit table "%.%".',
      TG_TABLE_SCHEMA,
      TG_TABLE_NAME
      USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'DELETE' AND current_user = 'stockroom_app' THEN
    RAISE EXCEPTION 'DELETE is prohibited for runtime role stockroom_app on append-only table "%.%".',
      TG_TABLE_SCHEMA,
      TG_TABLE_NAME
      USING ERRCODE = '42501';
  END IF;
  RETURN OLD;
END;
$$;

REVOKE ALL ON FUNCTION public.prevent_append_only_mutation() FROM PUBLIC, stockroom_app;

-- Least-privilege runtime table grants (`stockroom_app` only; zero TRUNCATE, zero ledger UPDATE/DELETE).
REVOKE ALL ON TABLE
  public.company_holidays,
  public.units,
  public.categories,
  public.suppliers,
  public.products,
  public.supplier_products,
  public.warehouse_stock,
  public.stock_movements,
  public.warehouse_minimum_audit,
  public.stock_correction_requests,
  public.transfers,
  public.transfer_lines,
  public.purchase_orders,
  public.purchase_order_lines,
  public.inventory_receipts,
  public.inventory_receipt_lines
FROM PUBLIC, stockroom_app;

GRANT SELECT, INSERT, DELETE ON TABLE
  public.company_holidays
TO stockroom_app;

GRANT SELECT, INSERT, UPDATE ON TABLE
  public.units,
  public.categories,
  public.suppliers,
  public.products,
  public.supplier_products,
  public.warehouse_stock,
  public.stock_correction_requests,
  public.transfers,
  public.transfer_lines,
  public.purchase_orders,
  public.purchase_order_lines
TO stockroom_app;

GRANT SELECT, INSERT ON TABLE
  public.stock_movements,
  public.warehouse_minimum_audit,
  public.inventory_receipts,
  public.inventory_receipt_lines
TO stockroom_app;

-- Enforce append-only guarantees on audit/movement/receipt tables.
DO $$
DECLARE
  v_append_table TEXT;
BEGIN
  FOREACH v_append_table IN ARRAY ARRAY[
    'stock_movements',
    'warehouse_minimum_audit',
    'inventory_receipts',
    'inventory_receipt_lines'
  ]
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_append_only ON public.%I', v_append_table);
    EXECUTE format(
      'CREATE TRIGGER trg_append_only BEFORE UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.prevent_append_only_mutation()',
      v_append_table
    );
  END LOOP;
END $$;

-- Enable & force tenant isolation RLS + block TRUNCATE on every Prompt 4 table.
DO $$
DECLARE
  v_table TEXT;
BEGIN
  FOREACH v_table IN ARRAY ARRAY[
    'company_holidays',
    'units',
    'categories',
    'suppliers',
    'products',
    'supplier_products',
    'warehouse_stock',
    'stock_movements',
    'warehouse_minimum_audit',
    'stock_correction_requests',
    'transfers',
    'transfer_lines',
    'purchase_orders',
    'purchase_order_lines',
    'inventory_receipts',
    'inventory_receipt_lines'
  ]
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_table);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', v_table);

    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON public.%I', v_table);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON public.%I FOR ALL USING (org_id = NULLIF(current_setting(''app.tenant_id'', true), '''')) WITH CHECK (org_id = NULLIF(current_setting(''app.tenant_id'', true), ''''))',
      v_table
    );

    EXECUTE format(
      'REVOKE TRUNCATE ON TABLE public.%I FROM PUBLIC, stockroom_app, CURRENT_USER',
      v_table
    );

    EXECUTE format('DROP TRIGGER IF EXISTS trg_prevent_truncate ON public.%I', v_table);
    EXECUTE format(
      'CREATE TRIGGER trg_prevent_truncate BEFORE TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_business_table_truncate()',
      v_table
    );
  END LOOP;
END $$;
