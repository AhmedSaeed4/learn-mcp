-- Migration 0011: Per-company sales playbook data table with forced Row-Level Security and TRUNCATE protection.
-- Applied uniformly to both the shared `neondb` database and the dedicated `stockroom_enterprise` database.

CREATE TABLE IF NOT EXISTS public.company_playbooks (
  org_id TEXT PRIMARY KEY,
  sales_targets TEXT NOT NULL CHECK (char_length(sales_targets) BETWEEN 1 AND 600),
  product_terms TEXT NOT NULL CHECK (char_length(product_terms) BETWEEN 1 AND 600),
  signoff_rules TEXT NOT NULL CHECK (char_length(signoff_rules) BETWEEN 1 AND 600),
  updated_by_user_id TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

REVOKE ALL ON TABLE public.company_playbooks FROM PUBLIC, stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.company_playbooks TO stockroom_app;
REVOKE TRUNCATE ON TABLE public.company_playbooks FROM PUBLIC, stockroom_app, CURRENT_USER;

ALTER TABLE public.company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_playbooks FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.company_playbooks;
CREATE POLICY tenant_isolation ON public.company_playbooks
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP TRIGGER IF EXISTS trg_prevent_truncate ON public.company_playbooks;
CREATE TRIGGER trg_prevent_truncate
  BEFORE TRUNCATE ON public.company_playbooks
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.prevent_business_table_truncate();
