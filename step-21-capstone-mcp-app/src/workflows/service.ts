import { z } from "zod";
import { verifyLiveCompanyMembership } from "../access/guard";
import { DEFAULT_COMPANY_INVENTORY_SETTINGS, getCompanySettingsFromDb } from "../db/access";
import type { PgClientLike } from "../db/client";
import {
  addDaysToDateStr,
  isPurchaseOrderOverdue,
  isTransferOverdue,
  localDateHourToUtcMs,
} from "../inventory/calendar";
import { logAsyncJobTelemetry } from "../telemetry/diagnostics";
import { captureTrace } from "../telemetry/spans";
import { diagnosticErrorType, traceCarrierField } from "../telemetry/trace-context";
import { resolveTenantRoutingForOrg } from "../tenant/context";
import type { TenantContext } from "../tenant/helpers";
import { withTenantDb } from "../tenant/router";

export const WORKFLOW_KINDS = [
  "purchase_order_lifecycle",
  "transfer_receipt_monitor",
  "correction_escalation",
] as const;

export type StockroomWorkflowKind = (typeof WORKFLOW_KINDS)[number];

export const WORKFLOW_STATUSES = [
  "waiting_approval",
  "waiting_delivery",
  "completed",
  "rejected",
  "overdue",
  "discrepancy",
  "refused",
  "launch_failed",
] as const;

export type StockroomWorkflowStatus = (typeof WORKFLOW_STATUSES)[number];

export type StockroomWorkflowEventType =
  | "po_decision"
  | "po_receipt"
  | "transfer_receipt"
  | "correction_decision";

export const stockroomWorkflowParamsSchema = z.object({
  version: z.literal(1),
  orgId: z.string().trim().min(1),
  workflowId: z.string().trim().min(1),
  workflowKind: z.enum(WORKFLOW_KINDS),
  entityId: z.string().trim().min(1),
  entityNumber: z.string().trim().min(1),
  warehouseId: z.string().trim().min(1),
  starterUserId: z.string().trim().min(1),
  starterMembershipId: z.string().trim().min(1),
  deadlineIso: z.string().trim().min(1),
  requestId: z.string().trim().min(1),
  traceContext: traceCarrierField,
});

export type StockroomWorkflowParams = z.infer<
  typeof stockroomWorkflowParamsSchema
>;

export interface WorkflowInstanceHandleLike {
  status(): Promise<{ status: string }>;
  sendEvent(options: { type: string; payload?: unknown }): Promise<void>;
}

export interface WorkflowBindingLike {
  create(options: {
    id?: string;
    params?: unknown;
  }): Promise<WorkflowInstanceHandleLike>;
  get(id: string): Promise<WorkflowInstanceHandleLike>;
}

export interface WorkflowRecordRow {
  overdueTotal:number;
  workflowId: string;
  workflowKind: StockroomWorkflowKind;
  entityId: string;
  entityNumber: string;
  warehouseId: string;
  warehouseCode: string;
  cfInstanceId: string | null;
  status: StockroomWorkflowStatus;
  nextDeadlineAt: string | null;
  reminderFlaggedAt: string | null;
  reminderReason: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface AuthoritativeReconcileResult {
  workflowId: string;
  status: StockroomWorkflowStatus;
  terminal: boolean;
  waitForEventType: StockroomWorkflowEventType | null;
  deadlineMs: number | null;
  reminderReason: string | null;
}

const TERMINAL_STATUSES = new Set<StockroomWorkflowStatus>([
  "completed",
  "rejected",
  "discrepancy",
  "refused",
]);

export function sanitizeWorkflowMessage(raw: string, maxLen = 180): string {
  const cleaned = raw.replace(/[\u0000-\u001F\u007F]+/g, " ").trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLen - 3))}...`;
}

/** Deterministic <= 64 char Cloudflare Workflow instance ID per (org, kind, entity). */
export async function deriveWorkflowInstanceId(
  orgId: string,
  kind: StockroomWorkflowKind,
  entityId: string,
): Promise<string> {
  const bytes = new TextEncoder().encode(`${orgId}:${kind}:${entityId}`);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hex = [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `wf-${hex.slice(0, 32)}`;
}

/** Computes exact PO overdue boundary (00:00 of the day after dueDate in company timezone). */
export function computePoDeadlineIso(
  dueDateStr: string,
  timezone: string,
): string {
  const dayAfter = addDaysToDateStr(dueDateStr, 1);
  return new Date(localDateHourToUtcMs(dayAfter, 0, timezone)).toISOString();
}

export function formatWaitTimeoutDuration(deadlineMs: number, nowMs = Date.now()): string {
  const remainingSec = Math.ceil((deadlineMs - nowMs) / 1000);
  const clamped = Math.max(60, Math.min(remainingSec, 30 * 24 * 60 * 60));
  return `${clamped} seconds`;
}

// A deterministic ID also covers a crash between create and database acknowledgement.
export async function ensureWorkflowStarted(binding: WorkflowBindingLike, id: string, params: StockroomWorkflowParams) {
  try {
    await binding.create({ id, params });
  } catch (error) {
    const instance = await binding.get(id);
    const { status } = await instance.status();
    if (!["queued", "running", "waiting", "waitingForPause", "paused"].includes(status)) throw error;
  }
}

/**
 * Inserts or returns the unique workflow tracking row for `(org_id, workflow_kind, entity_id)`,
 * then launches (or safely marks `launch_failed` on failure without rolling back the business commit).
 */
export async function startTrackedWorkflowForEntity(input: {
  env: Env;
  caller: TenantContext;
  workflowKind: StockroomWorkflowKind;
  entityId: string;
  entityNumber: string;
  warehouseId: string;
  initialStatus: "waiting_approval" | "waiting_delivery";
  deadlineIso: string;
}): Promise<{ workflowId: string; cfInstanceId: string; launched: boolean }> {
  const cfInstanceId = await deriveWorkflowInstanceId(
    input.caller.orgId,
    input.workflowKind,
    input.entityId,
  );
  const traceContext = captureTrace();

  const row = await withTenantDb(input.env, input.caller, async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[cfInstanceId]);
    const existing = await tx.query<{
      workflow_id: string;
      status: string;
      cf_instance_id: string | null;
    }>(
      `SELECT workflow_id, status, cf_instance_id
       FROM public.inventory_workflows
       WHERE org_id = $1 AND workflow_kind = $2 AND entity_id = $3
       LIMIT 1`,
      [input.caller.orgId, input.workflowKind, input.entityId],
    );
    if (existing.rows[0]) {
      return {
        workflowId: existing.rows[0].workflow_id,
        status: existing.rows[0].status as StockroomWorkflowStatus,
        alreadyExists: true,
      };
    }

    const workflowId = `wfl_${crypto.randomUUID()}`;
    await tx.query(
      `INSERT INTO public.inventory_workflows (
         org_id, workflow_id, workflow_kind, entity_id, entity_number, warehouse_id,
         cf_instance_id, status, next_deadline_at, created_by, created_by_membership_id
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz, $10, $11)`,
      [
        input.caller.orgId,
        workflowId,
        input.workflowKind,
        input.entityId,
        input.entityNumber,
        input.warehouseId,
        cfInstanceId,
        "launch_failed", // Unconfirmed until the binding acknowledges this deterministic ID.
        input.deadlineIso,
        input.caller.userId,
        input.caller.membershipId,
      ],
    );
    return { workflowId, status: input.initialStatus, alreadyExists: false };
  });

  if (row.alreadyExists && TERMINAL_STATUSES.has(row.status)) {
    return { workflowId: row.workflowId, cfInstanceId, launched: true };
  }

  const wfBinding = (
    input.env as unknown as { STOCKROOM_WORKFLOW?: WorkflowBindingLike }
  ).STOCKROOM_WORKFLOW;

  const params: StockroomWorkflowParams = {
    version: 1,
    orgId: input.caller.orgId,
    workflowId: row.workflowId,
    workflowKind: input.workflowKind,
    entityId: input.entityId,
    entityNumber: input.entityNumber,
    warehouseId: input.warehouseId,
    starterUserId: input.caller.userId,
    starterMembershipId: input.caller.membershipId,
    deadlineIso: input.deadlineIso,
    requestId: input.caller.requestId,
    traceContext,
  };

  try {
    if (!wfBinding) {
      throw new Error("STOCKROOM_WORKFLOW binding is unavailable.");
    }
    await ensureWorkflowStarted(wfBinding, cfInstanceId, params);
    await withTenantDb(input.env, input.caller, async (tx) => {
      await tx.query(
        `UPDATE public.inventory_workflows
         SET status = CASE WHEN status = 'launch_failed' THEN CASE WHEN reminder_flagged_at IS NULL THEN $3 ELSE 'overdue' END ELSE status END,
             last_error = NULL,
             updated_at = now()
         WHERE org_id = $1 AND workflow_id = $2`,
        [input.caller.orgId, row.workflowId, input.initialStatus],
      );
    });
    logAsyncJobTelemetry({
      kind: "workflow",
      operation: `${input.workflowKind}.started`,
      outcome: "started",
      orgId: input.caller.orgId,
      jobId: row.workflowId,
      requestId: input.caller.requestId,
    });
    return { workflowId: row.workflowId, cfInstanceId, launched: true };
  } catch {
    const reason = "Tracking launch unconfirmed. Retry the original request with the same key.";
    await withTenantDb(input.env, input.caller, async (tx) => {
      await tx.query(
        `UPDATE public.inventory_workflows
         SET last_error = $3,
             updated_at = now()
         WHERE org_id = $1 AND workflow_id = $2 AND status='launch_failed'`,
        [input.caller.orgId, row.workflowId, reason],
      );
    }).catch(() => undefined);
    logAsyncJobTelemetry({
      level: "warn",
      kind: "workflow",
      operation: `${input.workflowKind}.launch_failed`,
      outcome: "error",
      orgId: input.caller.orgId,
      jobId: row.workflowId,
      requestId: input.caller.requestId,
      failureClass: "workflow_launch_failed",
    });
    return { workflowId: row.workflowId, cfInstanceId, launched: false };
  }
}

/**
 * Best-effort event signaling from authoritative tools (`approve_purchase_order`,
 * `confirm_receipt`, `approve_stock_correction`) after Neon commit. If `sendEvent` fails
 * or arrives before the wait begins, authoritative DB reconciliation preserves integrity.
 */
export async function signalTrackedWorkflow(input: {
  env: Env;
  caller: TenantContext;
  workflowKind: StockroomWorkflowKind;
  entityId: string;
  eventType: StockroomWorkflowEventType;
  eventPayload?: Record<string, unknown>;
  nowMs?: number;
}): Promise<void> {
  const cfInstanceId = await deriveWorkflowInstanceId(
    input.caller.orgId,
    input.workflowKind,
    input.entityId,
  );
  const wfBinding = (
    input.env as unknown as { STOCKROOM_WORKFLOW?: WorkflowBindingLike }
  ).STOCKROOM_WORKFLOW;

  // Always update authoritative workflow table immediately inside Neon too.
  await withTenantDb(input.env, input.caller, async (tx) => {
    const res = await tx.query<{ workflow_id: string }>(
      `SELECT workflow_id
       FROM public.inventory_workflows
       WHERE org_id = $1 AND workflow_kind = $2 AND entity_id = $3
       LIMIT 1`,
      [input.caller.orgId, input.workflowKind, input.entityId],
    );
    const workflowId = res.rows[0]?.workflow_id;
    if (workflowId) {
      await tx.query(
        `UPDATE public.inventory_workflows
         SET last_signal_at = now(), updated_at = now()
         WHERE org_id = $1 AND workflow_id = $2`,
        [input.caller.orgId, workflowId],
      );
      await reconcileWorkflowAgainstDb(tx, {
        orgId: input.caller.orgId,
        workflowId,
        nowMs: input.nowMs,
      });
    }
  }).catch(() => undefined);

  if (!wfBinding) return;
  try {
    const instance = await wfBinding.get(cfInstanceId);
    await instance.sendEvent({
      type: input.eventType,
      payload: {
        ...input.eventPayload,
        userId: input.caller.userId,
        requestId: input.caller.requestId,
        orgId: input.caller.orgId,
        entityId: input.entityId,
      },
    });
  } catch (err) {
    logAsyncJobTelemetry({
      level: "warn",
      kind: "workflow",
      operation: `${input.workflowKind}.signal`,
      outcome: "retry",
      orgId: input.caller.orgId,
      jobId: cfInstanceId,
      requestId: input.caller.requestId,
      failureClass: diagnosticErrorType(err),
    });
  }
}

/**
 * Pure authoritative DB reconciliation for a tracked workflow row.
 * Prevents stale reminders after completion, catches events that fired before `waitForEvent`,
 * distinguishes missing vs partial vs disputed receipts, and computes exact working-day deadlines.
 */
export async function reconcileWorkflowAgainstDb(
  tx: PgClientLike,
  input: { orgId: string; workflowId: string; nowMs?: number },
): Promise<AuthoritativeReconcileResult> {
  const nowMs = input.nowMs ?? Date.now();
  const wfRes = await tx.query<{
    workflow_id: string;
    workflow_kind: string;
    entity_id: string;
    status: string;
    next_deadline_at: string | null;
    reminder_flagged_at: string | null;
    reminder_reason: string | null;
  }>(
    `SELECT workflow_id, workflow_kind, entity_id, status,
            next_deadline_at::text, reminder_flagged_at::text, reminder_reason
     FROM public.inventory_workflows
     WHERE org_id = $1 AND workflow_id = $2
     FOR UPDATE`,
    [input.orgId, input.workflowId],
  );
  const wf = wfRes.rows[0];
  if (!wf) {
    return {
      workflowId: input.workflowId,
      status: "refused",
      terminal: true,
      waitForEventType: null,
      deadlineMs: null,
      reminderReason: "Workflow tracking record not found.",
    };
  }

  const currentStatus = wf.status as StockroomWorkflowStatus;
  if (TERMINAL_STATUSES.has(currentStatus)) {
    return {
      workflowId: wf.workflow_id,
      status: currentStatus,
      terminal: true,
      waitForEventType: null,
      deadlineMs: wf.next_deadline_at ? Date.parse(wf.next_deadline_at) : null,
      reminderReason: wf.reminder_reason,
    };
  }

  const settings =
    (await getCompanySettingsFromDb(tx, input.orgId)) ?? {
      ...DEFAULT_COMPANY_INVENTORY_SETTINGS,
      orgId: input.orgId,
      updatedAt: null,
    };
  const kind = wf.workflow_kind as StockroomWorkflowKind;

  let nextStatus: StockroomWorkflowStatus = currentStatus;
  let terminal = false;
  let waitForEventType: StockroomWorkflowEventType | null = null;
  let deadlineMs: number | null = wf.next_deadline_at
    ? Date.parse(wf.next_deadline_at)
    : null;
  let reminderReason: string | null = wf.reminder_reason;
  let flagReminder = false;

  if (kind === "purchase_order_lifecycle") {
    const poRes = await tx.query<{
      status: string;
      due_date: string;
    }>(
      `SELECT status, due_date::text
       FROM public.purchase_orders
       WHERE org_id = $1 AND po_id = $2
       LIMIT 1`,
      [input.orgId, wf.entity_id],
    );
    const po = poRes.rows[0];
    if (!po) {
      nextStatus = "refused";
      terminal = true;
      reminderReason = "Referenced purchase order no longer exists.";
    } else {
      const poDeadlineIso = computePoDeadlineIso(po.due_date, settings.timezone);
      deadlineMs = Date.parse(poDeadlineIso);
      if (po.status === "rejected") {
        nextStatus = "rejected";
        terminal = true;
        reminderReason = null;
      } else if (po.status === "received") {
        nextStatus = "completed";
        terminal = true;
        reminderReason = null;
      } else if (po.status === "received_with_discrepancy") {
        nextStatus = "discrepancy";
        terminal = true;
        reminderReason = "PO closed with damaged or shortage receipt discrepancy.";
      } else if (po.status === "pending_approval") {
        if (nowMs >= deadlineMs) {
          nextStatus = "overdue";
          flagReminder = true;
          waitForEventType = "po_decision";
          reminderReason = "PO approval reminder overdue past agreed due date.";
        } else {
          nextStatus = "waiting_approval";
          waitForEventType = "po_decision";
        }
      } else if (
        po.status === "approved" ||
        po.status === "partially_received"
      ) {
        const overdue = isPurchaseOrderOverdue({
          status: po.status,
          dueDateStr: po.due_date,
          timezone: settings.timezone,
          nowMs,
        });
        if (overdue) {
          nextStatus = "overdue";
          flagReminder = true;
          waitForEventType = "po_receipt";
          reminderReason =
            po.status === "partially_received"
              ? "PO partially received; remaining supplier delivery is overdue past due date."
              : "Approved PO awaiting initial delivery past agreed due date.";
        } else {
          nextStatus = "waiting_delivery";
          waitForEventType = "po_receipt";
        }
      }
    }
  } else if (kind === "transfer_receipt_monitor") {
    const trRes = await tx.query<{
      status: string;
      expected_arrival_at: string;
    }>(
      `SELECT status, expected_arrival_at::text
       FROM public.transfers
       WHERE org_id = $1 AND transfer_id = $2
       LIMIT 1`,
      [input.orgId, wf.entity_id],
    );
    const tr = trRes.rows[0];
    if (!tr) {
      nextStatus = "refused";
      terminal = true;
      reminderReason = "Referenced transfer no longer exists.";
    } else {
      const expectedMs = Date.parse(tr.expected_arrival_at);
      deadlineMs = expectedMs;
      if (tr.status === "received") {
        nextStatus = "completed";
        terminal = true;
        reminderReason = null;
      } else if (tr.status === "received_with_discrepancy") {
        nextStatus = "discrepancy";
        terminal = true;
        reminderReason =
          "Disputed transfer receipt: damaged or shortage quantities logged for investigation.";
      } else {
        const overdue = isTransferOverdue({
          status: tr.status,
          expectedArrivalAtMs: expectedMs,
          nowMs,
        });
        if (overdue) {
          nextStatus = "overdue";
          flagReminder = true;
          waitForEventType = "transfer_receipt";
          reminderReason =
            tr.status === "partially_received"
              ? "Partial transfer receipt past working-day cutoff with remaining stock in transit."
              : "Missing transfer receipt past working-day 6 PM cutoff.";
        } else {
          nextStatus = "waiting_delivery";
          waitForEventType = "transfer_receipt";
        }
      }
    }
  } else if (kind === "correction_escalation") {
    const corrRes = await tx.query<{ status: string }>(
      `SELECT status
       FROM public.stock_correction_requests
       WHERE org_id = $1 AND correction_id = $2
       LIMIT 1`,
      [input.orgId, wf.entity_id],
    );
    const corr = corrRes.rows[0];
    if (!corr) {
      nextStatus = "refused";
      terminal = true;
      reminderReason = "Referenced stock correction request no longer exists.";
    } else if (corr.status === "approved") {
      nextStatus = "completed";
      terminal = true;
      reminderReason = null;
    } else if (corr.status === "rejected") {
      nextStatus = "rejected";
      terminal = true;
      reminderReason = null;
    } else if (deadlineMs !== null && nowMs >= deadlineMs) {
      nextStatus = "overdue";
      flagReminder = true;
      waitForEventType = "correction_decision";
      reminderReason = "Stock correction still awaiting approval.";
    } else {
      nextStatus = "waiting_approval";
      waitForEventType = "correction_decision";
    }
  }

  if (!terminal && !flagReminder) reminderReason = null;
  // Polling must not conceal an unconfirmed launch.
  if (currentStatus === "launch_failed" && !terminal) nextStatus = currentStatus;
  await tx.query(
    `UPDATE public.inventory_workflows
     SET status = $3,
         next_deadline_at = COALESCE($4::timestamptz, next_deadline_at),
         reminder_flagged_at = CASE
           WHEN $5 THEN COALESCE(reminder_flagged_at, now())
           WHEN $6 THEN NULL
           ELSE reminder_flagged_at
         END,
         reminder_reason = $7,
         completed_at = CASE WHEN $8 THEN COALESCE(completed_at, now()) ELSE NULL END,
         updated_at = now()
     WHERE org_id = $1 AND workflow_id = $2`,
    [
      input.orgId,
      wf.workflow_id,
      nextStatus,
      deadlineMs !== null && Number.isFinite(deadlineMs)
        ? new Date(deadlineMs).toISOString()
        : null,
      flagReminder,
      !flagReminder,
      reminderReason,
      terminal,
    ],
  );

  return {
    workflowId: wf.workflow_id,
    status: nextStatus,
    terminal,
    waitForEventType,
    deadlineMs,
    reminderReason,
  };
}

/**
 * Reads durable snapshots in authorized warehouses
 * and returns workflow/reminder state cleanly (never modifying stock).
 */
export async function listWorkflowsFromDb(
  tx: PgClientLike,
  input: {
    orgId: string;
    accessibleWarehouseIds: string[];
    entityNumberFilter?: string;
    workflowIdFilter?: string;
    nowMs?: number;
  },
): Promise<WorkflowRecordRow[]> {
  if (input.accessibleWarehouseIds.length === 0) {
    return [];
  }

  const rowsRes = await tx.query<{
    overdue_total:number;
    workflow_id: string;
    workflow_kind: string;
    entity_id: string;
    entity_number: string;
    warehouse_id: string;
    warehouse_code: string;
    cf_instance_id: string | null;
    status: string;
    next_deadline_at: string | null;
    reminder_flagged_at: string | null;
    reminder_reason: string | null;
    last_error: string | null;
    created_at: string;
    updated_at: string;
    completed_at: string | null;
  }>(
    `SELECT (count(*) FILTER(WHERE wf.reminder_flagged_at IS NOT NULL AND wf.completed_at IS NULL) OVER ())::int AS overdue_total,
            wf.workflow_id, wf.workflow_kind, wf.entity_id, wf.entity_number,
            wf.warehouse_id, w.code AS warehouse_code, wf.cf_instance_id,
            wf.status, wf.next_deadline_at::text, wf.reminder_flagged_at::text,
            wf.reminder_reason, wf.last_error, wf.created_at::text,
            wf.updated_at::text, wf.completed_at::text
     FROM public.inventory_workflows wf
     INNER JOIN public.warehouses w
       ON w.org_id = wf.org_id AND w.warehouse_id = wf.warehouse_id
     WHERE wf.org_id = $1
       AND wf.warehouse_id = ANY($2::text[])
       AND ($3::text IS NULL OR UPPER(wf.entity_number) = UPPER($3) OR wf.entity_id = $3)
       AND ($4::text IS NULL OR wf.workflow_id = $4)
     ORDER BY wf.updated_at DESC
     LIMIT 30`,
    [
      input.orgId,
      input.accessibleWarehouseIds,
      input.entityNumberFilter?.trim() || null,
      input.workflowIdFilter?.trim() || null,
    ],
  );

  return rowsRes.rows.map((r) => ({
    overdueTotal:r.overdue_total,
    workflowId: r.workflow_id,
    workflowKind: r.workflow_kind as StockroomWorkflowKind,
    entityId: r.entity_id,
    entityNumber: r.entity_number,
    warehouseId: r.warehouse_id,
    warehouseCode: r.warehouse_code,
    cfInstanceId: r.cf_instance_id,
    status: r.status as StockroomWorkflowStatus,
    nextDeadlineAt: r.next_deadline_at,
    reminderFlaggedAt: r.reminder_flagged_at,
    reminderReason: r.reminder_reason,
    lastError: r.last_error,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    completedAt: r.completed_at,
  }));
}

export async function validateWorkflowStarterForExecution(
  env: Env,
  params: StockroomWorkflowParams,
): Promise<{ routing: NonNullable<Awaited<ReturnType<typeof resolveTenantRoutingForOrg>>>; starter: TenantContext }> {
  const routing = await resolveTenantRoutingForOrg(
    env.AUTH_DB,
    params.orgId,
    params.requestId,
  );
  if (!routing) {
    throw new Error(`Company ${params.orgId} routing was not found.`);
  }
  const starterCheck = await verifyLiveCompanyMembership(env, {
    orgId: params.orgId,
    userId: params.starterUserId,
    requestId: params.requestId,
  });
  if (!starterCheck.ok) {
    throw new Error(starterCheck.reason);
  }
  return { routing, starter: starterCheck.tenant };
}
