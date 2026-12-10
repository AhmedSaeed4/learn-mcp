-- Migration 0014: Task support for durable sales reports.
--
-- Adds the multi-year span, the pending client input (Tasks `input_required`),
-- and a terminal `cancelled` status. The existing RLS policy, grants and
-- truncate trigger cover the whole table, so the new columns inherit them.

ALTER TABLE public.reports
  ADD COLUMN IF NOT EXISTS report_end_year INTEGER,
  ADD COLUMN IF NOT EXISTS pending_input JSONB,
  ADD COLUMN IF NOT EXISTS pending_input_updated_at TIMESTAMPTZ;

-- Backfill existing single-year reports before making the span explicit.
UPDATE public.reports
SET report_end_year = report_year
WHERE report_end_year IS NULL;

ALTER TABLE public.reports
  ALTER COLUMN report_end_year SET NOT NULL;

ALTER TABLE public.reports
  DROP CONSTRAINT IF EXISTS reports_year_range_check;
ALTER TABLE public.reports
  ADD CONSTRAINT reports_year_range_check CHECK (report_end_year >= report_year);

-- A task can be cancelled by the user, so the row needs a terminal status for it.
ALTER TABLE public.reports
  DROP CONSTRAINT IF EXISTS reports_status_check;
ALTER TABLE public.reports
  ADD CONSTRAINT reports_status_check CHECK (
    status IN (
      'queued',
      'running',
      'awaiting_approval',
      'published',
      'refused',
      'expired',
      'failed',
      'cancelled'
    )
  );
