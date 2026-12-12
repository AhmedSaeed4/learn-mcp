import type { PgClientLike } from "../db/client";
import { getReportForOrg, type ReportRecord } from "../reports/queries";
import type { TenantContext } from "../tenant/helpers";
import { withTenantDb } from "../tenant/router";
import { pendingInputSchema, type PendingInput } from "./types";

/**
 * The narrow slice `withTenantDb` needs. Tools pass a full `TenantContext`;
 * the Workflow passes its routing target (same org, no user identity).
 */
export type TenantDbTarget = Pick<
  TenantContext,
  "orgId" | "tier" | "dbBinding" | "requestId"
>;

/** Reads one task's report row under RLS, so another company's task looks missing. */
export async function getTaskRecord(
  env: Env,
  caller: TenantDbTarget,
  taskId: string,
): Promise<ReportRecord | null> {
  return withTenantDb(env, caller, (tx) =>
    getReportForOrg(tx, caller.orgId, taskId),
  );
}

/** Stores the elicitation the Workflow is about to wait on. */
export async function setPendingInput(
  env: Env,
  target: TenantDbTarget,
  reportId: string,
  pendingInput: PendingInput,
): Promise<boolean> {
  return withTenantDb(env, target, async (tx) => {
    const result = await tx.query(
      `UPDATE public.reports
       SET pending_input = $3::jsonb,
           pending_input_updated_at = now(),
           current_step = 'waiting for report size confirmation',
           updated_at = now()
       WHERE org_id = $1 AND report_id = $2
         AND status NOT IN ('published', 'refused', 'expired', 'failed', 'cancelled')`,
      [target.orgId, reportId, JSON.stringify(pendingInput)],
    );
    return (result.rowCount ?? 0) > 0;
  });
}

/** Clears a pending input without checking its key (used by the Workflow after the answer). */
export async function clearPendingInput(
  env: Env,
  target: TenantDbTarget,
  reportId: string,
): Promise<void> {
  await withTenantDb(env, target, (tx) =>
    tx.query(
      `UPDATE public.reports
       SET pending_input = NULL, pending_input_updated_at = now(), updated_at = now()
       WHERE org_id = $1 AND report_id = $2`,
      [target.orgId, reportId],
    ),
  );
}

/**
 * Atomically removes the pending input only when its key matches, returning
 * what was removed. Two racing `tasks/update` calls can therefore never both
 * send the Workflow event.
 */
export async function takePendingInput(
  env: Env,
  target: TenantDbTarget,
  reportId: string,
  key: string,
): Promise<PendingInput | null> {
  return withTenantDb(env, target, async (tx) => {
    const result = await tx.query<{ pending_input: unknown }>(
      `WITH taken AS (
         SELECT org_id, report_id, pending_input
         FROM public.reports
         WHERE org_id = $1 AND report_id = $2
           AND pending_input->>'key' = $3
         FOR UPDATE
       )
       UPDATE public.reports r
       SET pending_input = NULL,
           pending_input_updated_at = now(),
           updated_at = now()
       FROM taken
       WHERE r.org_id = taken.org_id AND r.report_id = taken.report_id
       RETURNING taken.pending_input`,
      [target.orgId, reportId, key],
    );
    const parsed = pendingInputSchema.safeParse(result.rows[0]?.pending_input);
    return parsed.success ? parsed.data : null;
  });
}

/** Puts a taken input back if the Workflow event could not be sent. */
export async function restorePendingInput(
  env: Env,
  target: TenantDbTarget,
  reportId: string,
  pendingInput: PendingInput,
): Promise<void> {
  await withTenantDb(env, target, (tx) =>
    tx.query(
      `UPDATE public.reports
       SET pending_input = $3::jsonb, pending_input_updated_at = now(), updated_at = now()
       WHERE org_id = $1 AND report_id = $2 AND pending_input IS NULL`,
      [target.orgId, reportId, JSON.stringify(pendingInput)],
    ),
  );
}

/**
 * Marks a report cancelled. Guarded so a report that already published can
 * never be relabelled by a late cancel.
 */
export async function markReportCancelled(
  env: Env,
  target: TenantDbTarget,
  reportId: string,
  reason: string,
): Promise<boolean> {
  return withTenantDb(env, target, async (tx: PgClientLike) => {
    const result = await tx.query(
      `UPDATE public.reports
       SET status = 'cancelled',
           current_step = 'cancelled',
           refused_reason = $3,
           pending_input = NULL,
           pending_input_updated_at = now(),
           updated_at = now()
       WHERE org_id = $1 AND report_id = $2
         AND status NOT IN ('published', 'refused', 'expired', 'failed', 'cancelled')`,
      [target.orgId, reportId, reason.slice(0, 500)],
    );
    return (result.rowCount ?? 0) > 0;
  });
}
