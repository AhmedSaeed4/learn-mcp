-- Migration 0007: Composite index supporting cursor-paginated order listings scoped by org_id.

CREATE INDEX IF NOT EXISTS idx_orders_org_date_id
  ON public.orders (org_id, order_date DESC, order_id DESC);
