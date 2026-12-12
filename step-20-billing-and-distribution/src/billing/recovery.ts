import { salesReportParamsSchema, markReportFailed } from "../reports/queries";
import {
  stopDispatch,
  sendPreparedOrderImportBatches,
} from "../queues/order-imports";
import { resolveTenantContext } from "../tenant/context";
import type { TenantRoutingTarget } from "../tenant/context";
import { withTenantDb } from "../tenant/router";
import { credits } from "../durable-objects/credits";
import { importCost } from "./pricing";

export async function reconcile(
  env: Env,
  tenant: Omit<TenantRoutingTarget, "orgName">,
  job?: string,
  id?: string,
  recoverDispatch = false,
) {
  const stub = credits(env, tenant.orgId);
  for (const hold of await stub.outstanding(job, id)) {
    const receipt = hold.receipt ?? hold.id;
    if (recoverDispatch && hold.job) {
      const dispatch = await stub.dispatchRecord(hold.job);
      if (
        !dispatch ||
        dispatch.org !== tenant.orgId ||
        dispatch.binding !== tenant.dbBinding
      )
        continue;
      const jobId = hold.job;
      // Only a committed job with the exact receipt is eligible for replay.
      const row = await withTenantDb(
        env,
        tenant,
        async (tx) =>
          (
            await tx.query<{
              starter: string;
              state: string;
              stalled: boolean;
            }>(
              `
       SELECT coalesce(i.started_by_user_id,r.started_by_user_id) starter, coalesce(i.status,r.status) state,
       coalesce(i.updated_at,r.updated_at)<now()-interval '30 minutes' stalled
       FROM billing_operations b LEFT JOIN imports i ON i.org_id=b.org_id AND i.import_id=b.job
       LEFT JOIN reports r ON r.org_id=b.org_id AND r.report_id=b.job
       WHERE b.org_id=$1 AND b.operation=$2 AND b.job=$3`,
              [tenant.orgId, receipt, jobId],
            )
          ).rows[0],
      );
      if (
        row &&
        ["queued", "processing", "running", "awaiting_approval"].includes(
          row.state,
        )
      ) {
        const live = await resolveTenantContext(
          env.AUTH_DB,
          row.starter,
          tenant.orgId,
          tenant.requestId,
        );
        const csv = jobId.startsWith("IMP-");
        const authorized =
          live &&
          live.dbBinding === tenant.dbBinding &&
          (!csv || live.role === "admin") &&
          (await stub.authorized(jobId));
        if (csv) {
          if (dispatch.acknowledged && !row.stalled && authorized) continue;
          if (!authorized || dispatch.attempts >= 3)
            await withTenantDb(env, tenant, (tx) =>
              stopDispatch(tx, tenant.orgId, jobId),
            );
          else {
            await stub.countRecovery(jobId);
            await sendPreparedOrderImportBatches(
              env.ORDER_IMPORTS_QUEUE,
              JSON.parse(dispatch.payload),
            );
            await stub.dispatched(jobId);
            continue;
          }
        } else {
          const state = await env.SALES_REPORT_WORKFLOW.get(jobId)
            .then((w) => w.status())
            .then((s) => s.status)
            .catch(() => null);
          const missing = !state || state === "unknown";
          if (
            (state && ["errored", "terminated", "complete"].includes(state)) ||
            !authorized ||
            (missing && dispatch.attempts >= 3)
          ) {
            await withTenantDb(env, tenant, (tx) =>
              markReportFailed(
                tx,
                tenant.orgId,
                jobId,
                "Workflow dispatch or authorization ended",
              ),
            );
          } else if (missing && row.state === "queued") {
            const params = salesReportParamsSchema.parse(
              JSON.parse(dispatch.payload),
            );
            if (
              params.orgId !== tenant.orgId ||
              params.reportId !== jobId ||
              params.userId !== row.starter
            )
              throw Error("Report dispatch mismatch");
            await stub.countRecovery(jobId);
            await env.SALES_REPORT_WORKFLOW.create({ id: jobId, params });
            await stub.dispatched(jobId);
            continue;
          } else {
            if (missing && row.stalled) await stub.countRecovery(jobId);
            continue;
          }
        }
      }
    }
    const charge = await withTenantDb(env, tenant, async (tx) => {
      // Uncertain writes must race a unique tombstone before releasing the hold.
      const args = [tenant.orgId, receipt];
      if (!job || id || recoverDispatch)
        await tx.query(
          "INSERT INTO billing_operations(org_id,operation,cost) VALUES($1,$2,0) ON CONFLICT DO NOTHING",
          args,
        );
      const {
        rows: [r],
      } = await tx.query<{
        cost: number;
        job: string | null;
        imported: string | null;
        rows_done: number;
        report: string | null;
        delivered: boolean;
      }>(
        `SELECT b.cost,b.job,i.status imported,i.rows_done,r.status report, r.summary IS NOT NULL delivered
         FROM billing_operations b LEFT JOIN imports i ON i.org_id=b.org_id AND i.import_id=b.job
         LEFT JOIN reports r ON r.org_id=b.org_id AND r.report_id=b.job
         WHERE b.org_id=$1 AND b.operation=$2`,
        args,
      );
      if (!r) return null;
      if (!r.job) return r.cost;
      if (r.imported)
        return ["queued", "processing"].includes(r.imported)
          ? null
          : importCost(r.rows_done);
      // get_report_status exposes a committed draft. Cancellation cannot undo delivery.
      if (r.report)
        return r.report === "published"
          ? r.cost
          : ["expired", "refused", "cancelled", "failed"].includes(r.report)
            ? r.delivered
              ? r.cost
              : 0
            : null;
      return 0;
    });
    if (charge !== null) await stub.settle(hold.id, charge, receipt);
  }
}

// Serialize the final job write against a concurrent Stripe transition.
// If delivery stopped between Neon commit and DO projection, repair it here.
export async function jobStillAllowed(
  tx: import("../db/client").PgClientLike,
  env: Env,
  orgId: string,
  job: string,
) {
  const ledger = credits(env, orgId);
  const {
    rows: [row],
  } = await tx.query<{ state: import("./pricing").Grant }>(
    "SELECT state FROM billing_accounts WHERE org_id=$1 AND environment=$2 FOR SHARE",
    [orgId, env.QUEUE_NAME_PREFIX],
  );
  if (row?.state.revision) await ledger.sync(row.state);
  return ledger.authorized(job);
}
