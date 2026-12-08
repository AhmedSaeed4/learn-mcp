-- Migration 0008: Per-company settings table with forced Row-Level Security and TRUNCATE protection.
-- Applied uniformly to both the shared `neondb` database and the dedicated `stockroom_enterprise` database.

CREATE TABLE IF NOT EXISTS public.company_settings (
  org_id TEXT PRIMARY KEY,
  currency TEXT NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month INTEGER NOT NULL DEFAULT 1 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_alert_threshold NUMERIC(12, 2) NOT NULL DEFAULT 1000.00 CHECK (sales_alert_threshold >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

REVOKE ALL ON TABLE public.company_settings FROM PUBLIC, stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.company_settings TO stockroom_app;
REVOKE TRUNCATE ON TABLE public.company_settings FROM PUBLIC, stockroom_app, CURRENT_USER;

ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.company_settings;
CREATE POLICY tenant_isolation ON public.company_settings
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP TRIGGER IF EXISTS trg_prevent_truncate ON public.company_settings;
CREATE TRIGGER trg_prevent_truncate
  BEFORE TRUNCATE ON public.company_settings
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.prevent_business_table_truncate();
