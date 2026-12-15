-- Migration 0007: Minimum `stockroom_app` privileges, forced RLS, and TRUNCATE protection
-- for Prompt 6 CSV import and Workflow tracking tables.

REVOKE ALL ON TABLE
  public.inventory_csv_previews,
  public.inventory_csv_imports,
  public.inventory_csv_import_batches,
  public.inventory_csv_import_failures,
  public.inventory_workflows
FROM PUBLIC, stockroom_app;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.inventory_csv_previews
TO stockroom_app;

GRANT SELECT, INSERT, UPDATE ON TABLE
  public.inventory_csv_imports,
  public.inventory_csv_import_batches,
  public.inventory_workflows
TO stockroom_app;

GRANT SELECT, INSERT ON TABLE
  public.inventory_csv_import_failures
TO stockroom_app;

DROP TRIGGER IF EXISTS trg_append_only ON public.inventory_csv_import_failures;
CREATE TRIGGER trg_append_only
  BEFORE UPDATE OR DELETE ON public.inventory_csv_import_failures
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_append_only_mutation();

DO $$
DECLARE
  v_table TEXT;
BEGIN
  FOREACH v_table IN ARRAY ARRAY[
    'inventory_csv_previews',
    'inventory_csv_imports',
    'inventory_csv_import_batches',
    'inventory_csv_import_failures',
    'inventory_workflows'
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
