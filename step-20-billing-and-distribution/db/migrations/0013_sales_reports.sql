-- Migration 0013: Durable sales reports (`public.reports`) for the
-- generate_sales_report Workflow, plus the keyset-pagination index it reads.
-- Applied uniformly to both `neondb` and `stockroom_enterprise` with forced RLS
-- and TRUNCATE protection, so every company only ever sees its own reports.

CREATE TABLE IF NOT EXISTS public.reports (
  org_id TEXT NOT NULL CHECK (BTRIM(org_id) <> ''),
  report_id TEXT NOT NULL CHECK (BTRIM(report_id) <> ''),
  started_by_user_id TEXT NOT NULL CHECK (BTRIM(started_by_user_id) <> ''),
  report_year INTEGER NOT NULL CHECK (report_year BETWEEN 2000 AND 2100),
  status TEXT NOT NULL CHECK (
    status IN ('queued', 'running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')
  ),
  current_step TEXT,
  summary JSONB,
  refused_reason TEXT,
  error_reason TEXT,
  approved_by_user_id TEXT,
  approved_at TIMESTAMPTZ,
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, report_id),
  CHECK (published_at IS NULL OR status = 'published')
);

CREATE INDEX IF NOT EXISTS idx_reports_org_user_created
  ON public.reports (org_id, started_by_user_id, created_at DESC);

-- Keyset pagination for the Workflow's year-by-year order reads
-- (ordered by order_date, order_id, then order_items.line_no).
CREATE INDEX IF NOT EXISTS idx_orders_org_date_id
  ON public.orders (org_id, order_date, order_id);

DO $$
DECLARE
  v_table TEXT;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['reports']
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
