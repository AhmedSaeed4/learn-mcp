-- Migration 0006: Durable CSV bulk import tables (previews, jobs, bounded batches, row failures)
-- and Cloudflare Workflows lifecycle/reminder state, all org_id-scoped for forced RLS.

ALTER TABLE public.stock_movements
  DROP CONSTRAINT IF EXISTS stock_movements_reference_type_check;

ALTER TABLE public.stock_movements
  ADD CONSTRAINT stock_movements_reference_type_check CHECK (
    reference_type IN (
      'manual',
      'correction',
      'transfer',
      'purchase_order',
      'seed',
      'csv_import'
    )
  );

CREATE TABLE IF NOT EXISTS public.inventory_csv_previews (
  org_id TEXT NOT NULL,
  preview_id TEXT NOT NULL,
  warehouse_id TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_by_membership_id TEXT NOT NULL,
  created_role TEXT NOT NULL CHECK (created_role IN ('supervisor', 'manager')),
  csv_sha256 TEXT NOT NULL,
  total_rows INTEGER NOT NULL CHECK (total_rows > 0),
  valid_rows_json JSONB NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  consumed_import_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, preview_id),
  FOREIGN KEY (org_id, warehouse_id)
    REFERENCES public.warehouses (org_id, warehouse_id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_csv_previews_expires
  ON public.inventory_csv_previews (org_id, expires_at);

CREATE TABLE IF NOT EXISTS public.inventory_csv_imports (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  preview_id TEXT NOT NULL,
  warehouse_id TEXT NOT NULL,
  csv_sha256 TEXT NOT NULL,
  idempotency_key TEXT,
  request_fingerprint TEXT,
  started_by TEXT NOT NULL,
  started_by_membership_id TEXT NOT NULL,
  started_role TEXT NOT NULL CHECK (started_role IN ('supervisor', 'manager')),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (
    status IN (
      'queued',
      'enqueue_failed',
      'processing',
      'completed',
      'completed_with_errors',
      'refused',
      'dead_lettered'
    )
  ),
  total_rows INTEGER NOT NULL CHECK (total_rows > 0),
  batches_total INTEGER NOT NULL CHECK (batches_total > 0),
  applied_rows INTEGER NOT NULL DEFAULT 0 CHECK (applied_rows >= 0),
  failed_rows INTEGER NOT NULL DEFAULT 0 CHECK (failed_rows >= 0),
  refused_reason TEXT,
  queue_dispatched_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, import_id),
  UNIQUE (org_id, idempotency_key),
  FOREIGN KEY (org_id, preview_id)
    REFERENCES public.inventory_csv_previews (org_id, preview_id),
  FOREIGN KEY (org_id, warehouse_id)
    REFERENCES public.warehouses (org_id, warehouse_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_csv_imports_active_or_done_file
  ON public.inventory_csv_imports (org_id, warehouse_id, csv_sha256)
  WHERE status IN ('queued', 'processing', 'completed', 'completed_with_errors');

CREATE INDEX IF NOT EXISTS idx_csv_imports_updated
  ON public.inventory_csv_imports (org_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS public.inventory_csv_import_batches (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  batch_index INTEGER NOT NULL CHECK (batch_index >= 0),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (
    status IN (
      'pending',
      'queued',
      'processing',
      'applied',
      'failed',
      'dead_lettered',
      'refused'
    )
  ),
  rows_json JSONB NOT NULL,
  row_count INTEGER NOT NULL CHECK (row_count > 0),
  applied_count INTEGER NOT NULL DEFAULT 0 CHECK (applied_count >= 0),
  failed_count INTEGER NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
  error_summary TEXT,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  trace_context JSONB,
  processed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, batch_index),
  FOREIGN KEY (org_id, import_id)
    REFERENCES public.inventory_csv_imports (org_id, import_id)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS public.inventory_csv_import_failures (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  batch_index INTEGER NOT NULL,
  row_number INTEGER NOT NULL CHECK (row_number > 1),
  sku TEXT,
  error_reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id, batch_index)
    REFERENCES public.inventory_csv_import_batches (org_id, import_id, batch_index)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS public.inventory_workflows (
  org_id TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  workflow_kind TEXT NOT NULL CHECK (
    workflow_kind IN (
      'purchase_order_lifecycle',
      'transfer_receipt_monitor',
      'correction_escalation'
    )
  ),
  entity_id TEXT NOT NULL,
  entity_number TEXT NOT NULL,
  warehouse_id TEXT NOT NULL,
  cf_instance_id TEXT,
  status TEXT NOT NULL CHECK (
    status IN (
      'waiting_approval',
      'waiting_delivery',
      'completed',
      'rejected',
      'overdue',
      'discrepancy',
      'refused',
      'launch_failed'
    )
  ),
  next_deadline_at TIMESTAMPTZ,
  last_signal_at TIMESTAMPTZ,
  reminder_flagged_at TIMESTAMPTZ,
  reminder_reason TEXT,
  last_error TEXT,
  created_by TEXT NOT NULL,
  created_by_membership_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, workflow_id),
  UNIQUE (org_id, workflow_kind, entity_id),
  FOREIGN KEY (org_id, warehouse_id)
    REFERENCES public.warehouses (org_id, warehouse_id)
);

CREATE INDEX IF NOT EXISTS idx_inventory_workflows_lookup
  ON public.inventory_workflows (org_id, status, updated_at DESC);
