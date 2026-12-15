-- Migration 0004: Step 21 Stockroom Inventory normalized business schema (3NF, shared tables).
-- Leaves 0001-0003 unchanged. Enforces composite same-company foreign keys, exact PKR amounts,
-- per-unit quantity precision, non-negative stock, append-only ledger invariants, and no self-approval.

CREATE TABLE IF NOT EXISTS public.company_holidays (
  org_id TEXT NOT NULL,
  holiday_date DATE NOT NULL,
  label TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, holiday_date),
  FOREIGN KEY (org_id)
    REFERENCES public.company_settings (org_id)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS public.units (
  org_id TEXT NOT NULL,
  unit_code TEXT NOT NULL,
  label TEXT NOT NULL,
  decimal_places SMALLINT NOT NULL CHECK (decimal_places >= 0 AND decimal_places <= 3),
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, unit_code),
  FOREIGN KEY (org_id)
    REFERENCES public.company_settings (org_id)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS public.categories (
  org_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, code),
  FOREIGN KEY (org_id)
    REFERENCES public.company_settings (org_id)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS public.suppliers (
  org_id TEXT NOT NULL,
  supplier_id TEXT NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  contact_name TEXT,
  phone TEXT,
  city TEXT,
  lead_time_days INTEGER NOT NULL DEFAULT 2 CHECK (lead_time_days >= 0),
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, supplier_id),
  UNIQUE (org_id, code),
  FOREIGN KEY (org_id)
    REFERENCES public.company_settings (org_id)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS public.products (
  org_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  sku TEXT NOT NULL,
  name TEXT NOT NULL,
  category_id TEXT NOT NULL,
  unit_code TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, category_id)
    REFERENCES public.categories (org_id, category_id),
  FOREIGN KEY (org_id, unit_code)
    REFERENCES public.units (org_id, unit_code)
);

CREATE TABLE IF NOT EXISTS public.supplier_products (
  org_id TEXT NOT NULL,
  supplier_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  supplier_sku TEXT,
  agreed_unit_price_pkr NUMERIC(14, 2) NOT NULL CHECK (agreed_unit_price_pkr > 0),
  min_order_qty NUMERIC(14, 3) NOT NULL DEFAULT 1 CHECK (min_order_qty > 0),
  lead_time_days INTEGER CHECK (lead_time_days IS NULL OR lead_time_days >= 0),
  is_preferred BOOLEAN NOT NULL DEFAULT false,
  active BOOLEAN NOT NULL DEFAULT true,
  updated_by TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, supplier_id, product_id),
  FOREIGN KEY (org_id, supplier_id)
    REFERENCES public.suppliers (org_id, supplier_id)
    ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id)
    REFERENCES public.products (org_id, product_id)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS public.warehouse_stock (
  org_id TEXT NOT NULL,
  warehouse_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  qty_on_hand NUMERIC(14, 3) NOT NULL DEFAULT 0 CHECK (qty_on_hand >= 0),
  qty_in_transit_in NUMERIC(14, 3) NOT NULL DEFAULT 0 CHECK (qty_in_transit_in >= 0),
  min_qty NUMERIC(14, 3) NOT NULL DEFAULT 0 CHECK (min_qty >= 0),
  version BIGINT NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, warehouse_id, product_id),
  FOREIGN KEY (org_id, warehouse_id)
    REFERENCES public.warehouses (org_id, warehouse_id)
    ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id)
    REFERENCES public.products (org_id, product_id)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS public.stock_movements (
  org_id TEXT NOT NULL,
  movement_id TEXT NOT NULL,
  warehouse_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  movement_kind TEXT NOT NULL CHECK (
    movement_kind IN (
      'opening_balance',
      'manual_receipt',
      'manual_dispatch',
      'correction_adjustment',
      'transfer_out',
      'transfer_in',
      'po_receipt'
    )
  ),
  qty_delta NUMERIC(14, 3) NOT NULL CHECK (qty_delta <> 0),
  balance_before NUMERIC(14, 3) NOT NULL CHECK (balance_before >= 0),
  balance_after NUMERIC(14, 3) NOT NULL CHECK (balance_after >= 0),
  unit_price_pkr NUMERIC(14, 2) CHECK (unit_price_pkr IS NULL OR unit_price_pkr >= 0),
  reference_type TEXT NOT NULL CHECK (
    reference_type IN ('manual', 'correction', 'transfer', 'purchase_order', 'seed')
  ),
  reference_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  actor_membership_id TEXT NOT NULL,
  idempotency_key TEXT,
  request_fingerprint TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, movement_id),
  UNIQUE (org_id, idempotency_key),
  CHECK (balance_after = balance_before + qty_delta),
  FOREIGN KEY (org_id, warehouse_id, product_id)
    REFERENCES public.warehouse_stock (org_id, warehouse_id, product_id)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS public.warehouse_minimum_audit (
  org_id TEXT NOT NULL,
  audit_id TEXT NOT NULL,
  warehouse_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  min_qty_before NUMERIC(14, 3) NOT NULL CHECK (min_qty_before >= 0),
  min_qty_after NUMERIC(14, 3) NOT NULL CHECK (min_qty_after >= 0),
  reason TEXT NOT NULL,
  changed_by TEXT NOT NULL,
  changed_by_membership_id TEXT NOT NULL,
  idempotency_key TEXT,
  request_fingerprint TEXT,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, audit_id),
  UNIQUE (org_id, idempotency_key),
  FOREIGN KEY (org_id, warehouse_id, product_id)
    REFERENCES public.warehouse_stock (org_id, warehouse_id, product_id)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS public.stock_correction_requests (
  org_id TEXT NOT NULL,
  correction_id TEXT NOT NULL,
  warehouse_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  correction_type TEXT NOT NULL CHECK (
    correction_type IN ('count_adjustment', 'spoilage', 'write_off', 'damage')
  ),
  recorded_qty_before NUMERIC(14, 3) NOT NULL CHECK (recorded_qty_before >= 0),
  target_qty NUMERIC(14, 3) NOT NULL CHECK (target_qty >= 0),
  qty_delta NUMERIC(14, 3) NOT NULL CHECK (qty_delta <> 0),
  abs_units NUMERIC(14, 3) NOT NULL CHECK (abs_units > 0),
  unit_price_pkr NUMERIC(14, 2) CHECK (unit_price_pkr IS NULL OR unit_price_pkr > 0),
  estimated_value_pkr NUMERIC(14, 2) CHECK (estimated_value_pkr IS NULL OR estimated_value_pkr > 0),
  requires_manager BOOLEAN NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_approval' CHECK (
    status IN ('pending_approval', 'approved', 'rejected')
  ),
  requested_by TEXT NOT NULL,
  requested_by_membership_id TEXT NOT NULL,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_by TEXT,
  decided_by_membership_id TEXT,
  decided_at TIMESTAMPTZ,
  decision_note TEXT,
  movement_id TEXT,
  idempotency_key TEXT,
  request_fingerprint TEXT,
  PRIMARY KEY (org_id, correction_id),
  UNIQUE (org_id, idempotency_key),
  CHECK (qty_delta = target_qty - recorded_qty_before),
  CHECK (abs_units = ABS(qty_delta)),
  CHECK (decided_by IS NULL OR decided_by <> requested_by),
  FOREIGN KEY (org_id, warehouse_id, product_id)
    REFERENCES public.warehouse_stock (org_id, warehouse_id, product_id)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS public.transfers (
  org_id TEXT NOT NULL,
  transfer_id TEXT NOT NULL,
  transfer_number TEXT NOT NULL,
  source_warehouse_id TEXT NOT NULL,
  dest_warehouse_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'in_transit' CHECK (
    status IN (
      'in_transit',
      'partially_received',
      'received',
      'received_with_discrepancy'
    )
  ),
  dispatched_by TEXT NOT NULL,
  dispatched_by_membership_id TEXT NOT NULL,
  dispatched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expected_arrival_at TIMESTAMPTZ NOT NULL,
  agreed_later_arrival BOOLEAN NOT NULL DEFAULT false,
  note TEXT,
  idempotency_key TEXT,
  request_fingerprint TEXT,
  PRIMARY KEY (org_id, transfer_id),
  UNIQUE (org_id, transfer_number),
  UNIQUE (org_id, idempotency_key),
  CHECK (source_warehouse_id <> dest_warehouse_id),
  FOREIGN KEY (org_id, source_warehouse_id)
    REFERENCES public.warehouses (org_id, warehouse_id),
  FOREIGN KEY (org_id, dest_warehouse_id)
    REFERENCES public.warehouses (org_id, warehouse_id)
);

CREATE TABLE IF NOT EXISTS public.transfer_lines (
  org_id TEXT NOT NULL,
  transfer_id TEXT NOT NULL,
  line_no INTEGER NOT NULL CHECK (line_no >= 1),
  product_id TEXT NOT NULL,
  qty_dispatched NUMERIC(14, 3) NOT NULL CHECK (qty_dispatched > 0),
  qty_usable_received NUMERIC(14, 3) NOT NULL DEFAULT 0 CHECK (qty_usable_received >= 0),
  qty_damaged NUMERIC(14, 3) NOT NULL DEFAULT 0 CHECK (qty_damaged >= 0),
  qty_shortage NUMERIC(14, 3) NOT NULL DEFAULT 0 CHECK (qty_shortage >= 0),
  PRIMARY KEY (org_id, transfer_id, line_no),
  UNIQUE (org_id, transfer_id, product_id),
  CHECK (qty_usable_received + qty_damaged + qty_shortage <= qty_dispatched),
  FOREIGN KEY (org_id, transfer_id)
    REFERENCES public.transfers (org_id, transfer_id)
    ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id)
    REFERENCES public.products (org_id, product_id)
);

CREATE TABLE IF NOT EXISTS public.purchase_orders (
  org_id TEXT NOT NULL,
  po_id TEXT NOT NULL,
  po_number TEXT NOT NULL,
  supplier_id TEXT NOT NULL,
  warehouse_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_approval' CHECK (
    status IN (
      'pending_approval',
      'approved',
      'rejected',
      'partially_received',
      'received',
      'received_with_discrepancy'
    )
  ),
  total_pkr NUMERIC(14, 2) NOT NULL CHECK (total_pkr > 0),
  requires_manager BOOLEAN NOT NULL,
  due_date DATE NOT NULL,
  note TEXT,
  created_by TEXT NOT NULL,
  created_by_membership_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_by TEXT,
  decided_by_membership_id TEXT,
  decided_at TIMESTAMPTZ,
  decision_note TEXT,
  idempotency_key TEXT,
  request_fingerprint TEXT,
  PRIMARY KEY (org_id, po_id),
  UNIQUE (org_id, po_number),
  UNIQUE (org_id, idempotency_key),
  CHECK (decided_by IS NULL OR decided_by <> created_by),
  FOREIGN KEY (org_id, supplier_id)
    REFERENCES public.suppliers (org_id, supplier_id),
  FOREIGN KEY (org_id, warehouse_id)
    REFERENCES public.warehouses (org_id, warehouse_id)
);

CREATE TABLE IF NOT EXISTS public.purchase_order_lines (
  org_id TEXT NOT NULL,
  po_id TEXT NOT NULL,
  line_no INTEGER NOT NULL CHECK (line_no >= 1),
  product_id TEXT NOT NULL,
  qty_ordered NUMERIC(14, 3) NOT NULL CHECK (qty_ordered > 0),
  agreed_unit_price_pkr NUMERIC(14, 2) NOT NULL CHECK (agreed_unit_price_pkr > 0),
  line_total_pkr NUMERIC(14, 2) NOT NULL CHECK (line_total_pkr > 0),
  qty_usable_received NUMERIC(14, 3) NOT NULL DEFAULT 0 CHECK (qty_usable_received >= 0),
  qty_damaged NUMERIC(14, 3) NOT NULL DEFAULT 0 CHECK (qty_damaged >= 0),
  qty_shortage NUMERIC(14, 3) NOT NULL DEFAULT 0 CHECK (qty_shortage >= 0),
  PRIMARY KEY (org_id, po_id, line_no),
  UNIQUE (org_id, po_id, product_id),
  CHECK (qty_usable_received + qty_damaged + qty_shortage <= qty_ordered),
  FOREIGN KEY (org_id, po_id)
    REFERENCES public.purchase_orders (org_id, po_id)
    ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id)
    REFERENCES public.products (org_id, product_id)
);

CREATE TABLE IF NOT EXISTS public.inventory_receipts (
  org_id TEXT NOT NULL,
  receipt_id TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('transfer', 'purchase_order')),
  transfer_id TEXT,
  po_id TEXT,
  warehouse_id TEXT NOT NULL,
  reference_note TEXT,
  received_by TEXT NOT NULL,
  received_by_membership_id TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  idempotency_key TEXT,
  request_fingerprint TEXT,
  PRIMARY KEY (org_id, receipt_id),
  UNIQUE (org_id, idempotency_key),
  CHECK (
    (source_kind = 'transfer' AND transfer_id IS NOT NULL AND po_id IS NULL)
    OR (source_kind = 'purchase_order' AND po_id IS NOT NULL AND transfer_id IS NULL)
  ),
  FOREIGN KEY (org_id, warehouse_id)
    REFERENCES public.warehouses (org_id, warehouse_id),
  FOREIGN KEY (org_id, transfer_id)
    REFERENCES public.transfers (org_id, transfer_id)
    ON DELETE CASCADE,
  FOREIGN KEY (org_id, po_id)
    REFERENCES public.purchase_orders (org_id, po_id)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS public.inventory_receipt_lines (
  org_id TEXT NOT NULL,
  receipt_id TEXT NOT NULL,
  line_no INTEGER NOT NULL CHECK (line_no >= 1),
  product_id TEXT NOT NULL,
  usable_qty NUMERIC(14, 3) NOT NULL DEFAULT 0 CHECK (usable_qty >= 0),
  damaged_qty NUMERIC(14, 3) NOT NULL DEFAULT 0 CHECK (damaged_qty >= 0),
  shortage_qty NUMERIC(14, 3) NOT NULL DEFAULT 0 CHECK (shortage_qty >= 0),
  damage_or_shortage_note TEXT,
  PRIMARY KEY (org_id, receipt_id, line_no),
  CHECK (usable_qty + damaged_qty + shortage_qty > 0),
  FOREIGN KEY (org_id, receipt_id)
    REFERENCES public.inventory_receipts (org_id, receipt_id)
    ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id)
    REFERENCES public.products (org_id, product_id)
);

CREATE INDEX IF NOT EXISTS idx_products_org_sku
  ON public.products (org_id, active, sku);

CREATE INDEX IF NOT EXISTS idx_supplier_products_lookup
  ON public.supplier_products (org_id, product_id, active, is_preferred);

CREATE INDEX IF NOT EXISTS idx_warehouse_stock_low
  ON public.warehouse_stock (org_id, warehouse_id, qty_on_hand, min_qty);

CREATE INDEX IF NOT EXISTS idx_stock_movements_wh_prod_time
  ON public.stock_movements (org_id, warehouse_id, product_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_corrections_org_status
  ON public.stock_correction_requests (org_id, warehouse_id, status, requested_at DESC);

CREATE INDEX IF NOT EXISTS idx_transfers_org_status_due
  ON public.transfers (org_id, dest_warehouse_id, status, expected_arrival_at);

CREATE INDEX IF NOT EXISTS idx_purchase_orders_org_status_due
  ON public.purchase_orders (org_id, warehouse_id, status, due_date);

CREATE INDEX IF NOT EXISTS idx_receipts_org_ref
  ON public.inventory_receipts (org_id, source_kind, received_at DESC);
