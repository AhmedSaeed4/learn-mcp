-- Migration 0001: Step 21 Stockroom Inventory access foundation (shared tables, 3NF).
-- Role assignments and warehouse grants bind to the live D1 organization `membership_id` generation,
-- so removing a member and re-inviting the same user starts clean without reviving old grants.
-- Deferred to Prompt 4: products, suppliers, warehouse_stock, ledger, transfers, purchase orders.

CREATE TABLE IF NOT EXISTS public.company_settings (
  org_id TEXT PRIMARY KEY,
  timezone TEXT NOT NULL DEFAULT 'Asia/Karachi',
  working_days TEXT NOT NULL DEFAULT 'mon-sat' CHECK (working_days IN ('mon-sat', 'mon-fri')),
  cutoff_hour INTEGER NOT NULL DEFAULT 18 CHECK (cutoff_hour >= 0 AND cutoff_hour <= 23),
  po_manager_threshold_pkr INTEGER NOT NULL DEFAULT 50000 CHECK (po_manager_threshold_pkr > 0),
  supervisor_max_units INTEGER NOT NULL DEFAULT 10 CHECK (supervisor_max_units >= 0),
  supervisor_max_value_pkr INTEGER NOT NULL DEFAULT 10000 CHECK (supervisor_max_value_pkr >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.warehouses (
  org_id TEXT NOT NULL,
  warehouse_id TEXT NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  is_pilot BOOLEAN NOT NULL DEFAULT false,
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, warehouse_id),
  UNIQUE (org_id, code)
);

CREATE TABLE IF NOT EXISTS public.inventory_user_roles (
  org_id TEXT NOT NULL,
  membership_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('staff', 'supervisor', 'manager')),
  assigned_by TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, membership_id)
);

CREATE TABLE IF NOT EXISTS public.warehouse_access (
  org_id TEXT NOT NULL,
  access_id TEXT NOT NULL,
  membership_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  warehouse_id TEXT NOT NULL,
  access_kind TEXT NOT NULL CHECK (access_kind IN ('permanent', 'temporary')),
  can_write BOOLEAN NOT NULL DEFAULT false,
  granted_by TEXT NOT NULL,
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  revoked_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, access_id),
  FOREIGN KEY (org_id, warehouse_id)
    REFERENCES public.warehouses (org_id, warehouse_id)
    ON DELETE CASCADE,
  CHECK (
    (access_kind = 'permanent' AND expires_at IS NULL)
    OR (
      access_kind = 'temporary'
      AND expires_at IS NOT NULL
      AND expires_at > created_at
      AND expires_at <= created_at + INTERVAL '7 days'
    )
  )
);

CREATE INDEX IF NOT EXISTS idx_warehouses_org_active
  ON public.warehouses (org_id, active, code);

CREATE INDEX IF NOT EXISTS idx_inventory_user_roles_user
  ON public.inventory_user_roles (org_id, user_id, updated_at);

CREATE INDEX IF NOT EXISTS idx_warehouse_access_lookup
  ON public.warehouse_access (org_id, membership_id, warehouse_id, revoked_at);
