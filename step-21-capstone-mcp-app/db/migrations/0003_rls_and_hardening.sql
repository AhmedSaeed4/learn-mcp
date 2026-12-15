-- Migration 0003: Force Row-Level Security on all Step 21 foundation tables and block TRUNCATE.

CREATE OR REPLACE FUNCTION public.prevent_business_table_truncate()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
BEGIN
  RAISE EXCEPTION 'TRUNCATE is prohibited on Stockroom business table "%.%" (use scoped DELETE inside a tenant transaction instead).',
    TG_TABLE_SCHEMA,
    TG_TABLE_NAME
    USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION public.prevent_business_table_truncate() FROM PUBLIC, stockroom_app;

DO $$
DECLARE
  v_table TEXT;
BEGIN
  FOREACH v_table IN ARRAY ARRAY[
    'company_settings',
    'warehouses',
    'inventory_user_roles',
    'warehouse_access'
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
