-- Migration 0012: Bulk order imports tracking (`public.imports`, `public.import_rows`)
-- and idempotent import key (`import_id`, `import_row_number`) on `public.orders`.
-- Applied uniformly to both `neondb` and `stockroom_enterprise` with forced RLS and TRUNCATE protection.

CREATE TABLE IF NOT EXISTS public.imports (
  org_id TEXT NOT NULL CHECK (BTRIM(org_id) <> ''),
  import_id TEXT NOT NULL CHECK (BTRIM(import_id) <> ''),
  started_by_user_id TEXT NOT NULL CHECK (BTRIM(started_by_user_id) <> ''),
  status TEXT NOT NULL CHECK (
    status IN ('queued', 'processing', 'completed', 'completed_with_errors', 'refused')
  ),
  total_rows INTEGER NOT NULL CHECK (total_rows > 0),
  rows_done INTEGER NOT NULL DEFAULT 0 CHECK (rows_done >= 0),
  rows_failed INTEGER NOT NULL DEFAULT 0 CHECK (rows_failed >= 0),
  refused_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, import_id),
  CHECK (rows_done + rows_failed <= total_rows)
);

CREATE INDEX IF NOT EXISTS idx_imports_org_user_created
  ON public.imports (org_id, started_by_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.import_rows (
  org_id TEXT NOT NULL CHECK (BTRIM(org_id) <> ''),
  import_id TEXT NOT NULL,
  row_number INTEGER NOT NULL CHECK (row_number > 0),
  status TEXT NOT NULL CHECK (status IN ('succeeded', 'failed', 'refused')),
  order_id TEXT,
  error_reason TEXT,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id)
    REFERENCES public.imports (org_id, import_id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_import_rows_org_import_status
  ON public.import_rows (org_id, import_id, status, row_number);

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS import_id TEXT,
  ADD COLUMN IF NOT EXISTS import_row_number INTEGER
    CHECK (import_row_number IS NULL OR import_row_number > 0);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_orders_import_pair'
      AND conrelid = 'public.orders'::regclass
  ) THEN
    ALTER TABLE public.orders
      ADD CONSTRAINT chk_orders_import_pair
      CHECK ((import_id IS NULL) = (import_row_number IS NULL));
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'fk_orders_import'
      AND conrelid = 'public.orders'::regclass
  ) THEN
    ALTER TABLE public.orders
      ADD CONSTRAINT fk_orders_import
      FOREIGN KEY (org_id, import_id)
      REFERENCES public.imports (org_id, import_id);
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_org_import_row
  ON public.orders (org_id, import_id, import_row_number)
  WHERE import_id IS NOT NULL AND import_row_number IS NOT NULL;

DO $$
DECLARE
  v_table TEXT;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['imports', 'import_rows']
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, stockroom_app', v_table);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO stockroom_app', v_table);
    EXECUTE format('REVOKE TRUNCATE ON TABLE public.%I FROM PUBLIC, stockroom_app, CURRENT_USER', v_table);

    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_table);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', v_table);

    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON public.%I', v_table);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON public.%I FOR ALL USING (org_id = NULLIF(current_setting(''app.tenant_id'', true), '''')) WITH CHECK (org_id = NULLIF(current_setting(''app.tenant_id'', true), ''''))',
      v_table
    );

    EXECUTE format('DROP TRIGGER IF EXISTS trg_prevent_truncate ON public.%I', v_table);
    EXECUTE format(
      'CREATE TRIGGER trg_prevent_truncate BEFORE TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_business_table_truncate()',
      v_table
    );
  END LOOP;
END $$;
