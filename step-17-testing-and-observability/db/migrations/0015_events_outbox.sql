-- Migration 0015: MCP Events support (Step 15).
--
-- Three tenant-scoped tables, all under forced RLS like every business table:
--   event_outbox         - transactional outbox AND recent-events store. Rows are
--                          inserted in the same transaction as the order change that
--                          caused them, so a rolled-back order can never emit an
--                          event and a committed order can never lose one. `seq`
--                          (identity) is the opaque poll cursor. `published_at`
--                          tracks the relay to EVENTS_QUEUE (NULL = sweep will retry).
--   sales_threshold_state - monthly threshold ledger. PK (org_id, month) makes
--                          "fire sales.threshold_reached once per month" atomic:
--                          exactly one concurrent crossing order inserts the row
--                          (and only that order inserts the outbox event).
--   event_deliveries     - webhook delivery ledger keyed (org, subscription, event).
--                          Makes at-least-once queue delivery idempotent and keeps
--                          only categorized error strings (never raw response bodies).
-- No foreign keys by design: outbox rows must outlive order rows, and subscriptions
-- live in the CompanyEvents Durable Object, not in Postgres.

CREATE TABLE IF NOT EXISTS public.event_outbox (
  org_id TEXT NOT NULL CHECK (BTRIM(org_id) <> ''),
  event_id TEXT NOT NULL CHECK (BTRIM(event_id) <> ''),
  seq BIGINT GENERATED ALWAYS AS IDENTITY,
  name TEXT NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  data JSONB NOT NULL,
  actor_user_id TEXT,
  request_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_event_outbox_org_seq
  ON public.event_outbox (org_id, seq);

CREATE INDEX IF NOT EXISTS idx_event_outbox_unpublished
  ON public.event_outbox (org_id, seq)
  WHERE published_at IS NULL;

CREATE TABLE IF NOT EXISTS public.sales_threshold_state (
  org_id TEXT NOT NULL CHECK (BTRIM(org_id) <> ''),
  month TEXT NOT NULL CHECK (month ~ '^\d{4}-\d{2}$'),
  threshold NUMERIC(12, 2) NOT NULL CHECK (threshold >= 0),
  total NUMERIC(14, 2) NOT NULL,
  event_id TEXT NOT NULL CHECK (BTRIM(event_id) <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, month)
);

CREATE TABLE IF NOT EXISTS public.event_deliveries (
  org_id TEXT NOT NULL CHECK (BTRIM(org_id) <> ''),
  subscription_id TEXT NOT NULL CHECK (BTRIM(subscription_id) <> ''),
  event_id TEXT NOT NULL CHECK (BTRIM(event_id) <> ''),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  delivered_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, subscription_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_event_deliveries_org_event
  ON public.event_deliveries (org_id, event_id);

DO $$
DECLARE
  v_table TEXT;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['event_outbox', 'sales_threshold_state', 'event_deliveries']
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
