import { credits } from "../durable-objects/credits";
import { reconcile } from "../billing/recovery";
import { jobId } from "../billing/operation";
import { logDiagnostic } from "../telemetry/diagnostics";
import { captureTrace, inSpan } from "../telemetry/spans";
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import {
  REPORT_SIZE_EVENT_TYPE,
  REPORT_SIZE_INPUT_KEY,
  createQueuedReport,
  isTerminalReportStatus,
  markReportFailed,
  type ReportRecord,
} from "../reports/queries";
import {
  getRuntimeEnvFromMcpContext,
  resolveTenantContext,
} from "../tenant/context";
import { type TenantContext, createTenantEnvelope } from "../tenant/helpers";
import { withTenantDb } from "../tenant/router";
import {
  clearPendingInput,
  getTaskRecord,
  markReportCancelled,
  restorePendingInput,
  setPendingInput,
  takePendingInput,
} from "./store";
import { taskNotFoundError } from "./errors";
import {
  type CancelTaskResult,
  type CreateTaskResult,
  type GetTaskResult,
  type PendingInput,
  type UpdateTaskResult,
  confirmReportSizeContentSchema,
  elicitResultSchema,
} from "./types";
import {
  TASK_POLL_INTERVAL_MS,
  type WorkflowSnapshot,
  mapTaskState,
} from "./status";

function internalTaskError(
  message: string,
  error: unknown,
  requestId: string,
): ProtocolError {
  logDiagnostic("error", "workflow.task_failure", error, requestId);
  return new ProtocolError(ProtocolErrorCode.InternalError, message);
}

/** True only for the Workflow binding's "too late to terminate" answers, never for real faults. */
function isAlreadyTerminalWorkflowError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /cannot_terminate|not found|already (?:complete|terminated|errored)|instance\.not_found/i.test(
    message,
  );
}

async function readWorkflowSnapshot(
  env: Env,
  taskId: string,
  requestId: string,
): Promise<WorkflowSnapshot | null> {
  try {
    const details = await inSpan(
      "stockroom.workflow.status",
      { requestId },
      async () => {
        const instance = await env.SALES_REPORT_WORKFLOW.get(taskId);
        return instance.status();
      },
    );
    return { status: details.status, error: details.error };
  } catch {
    // Instance details expire after the Workflow retention window; the row is the durable record.
    return null;
  }
}

/**
 * Stops the run and records why.
 *
 * `strict` is used by `tasks/cancel`: a real Workflow or database failure must
 * surface instead of a false success. The automatic path (a removed starter)
 * logs and carries on so it never hides the task state it just observed.
 */
async function cancelTaskForReport(
  env: Env,
  caller: Pick<TenantContext, "orgId" | "tier" | "dbBinding" | "requestId">,
  report: ReportRecord,
  reason: string,
  options: { strict?: boolean } = {},
): Promise<void> {
  try {
    const instance = await env.SALES_REPORT_WORKFLOW.get(report.reportId);
    const details = await instance.status();
    if (
      details.status !== "complete" &&
      details.status !== "errored" &&
      details.status !== "terminated"
    ) {
      await inSpan("stockroom.workflow.cancel", caller, () =>
        instance.terminate(),
      );
    }
  } catch (error) {
    // Already complete, errored or terminated is fine; anything else is a real fault.
    if (!isAlreadyTerminalWorkflowError(error)) {
      if (options.strict) {
        throw internalTaskError(
          "Could not stop the running task. Retry tasks/cancel.",
          error,
          caller.requestId,
        );
      }
      logDiagnostic("error", "workflow.cancel_failed", error, caller.requestId);
    }
  }

  try {
    await markReportCancelled(env, caller, report.reportId, reason);
    await reconcile(env, caller, report.reportId);
  } catch (error) {
    if (options.strict) {
      throw internalTaskError(
        "The task was stopped but its record could not be updated. Retry tasks/cancel.",
        error,
        caller.requestId,
      );
    }
    logDiagnostic(
      "error",
      "workflow.cancel_update_failed",
      error,
      caller.requestId,
    );
  }
}

/**
 * The starter's membership is re-read from D1 before any consequential task
 * action. A removed user cancels the task instead of letting it continue.
 */
async function starterIsStillMember(
  env: Env,
  caller: TenantContext,
  report: ReportRecord,
): Promise<boolean> {
  try {
    const starter = await resolveTenantContext(
      env.AUTH_DB,
      report.startedByUserId,
      caller.orgId,
      caller.requestId,
    );
    return starter !== null;
  } catch (error) {
    throw internalTaskError(
      "Could not verify task authority right now. Retry the call.",
      error,
      caller.requestId,
    );
  }
}

export async function getTask(
  caller: TenantContext,
  taskId: string,
): Promise<GetTaskResult> {
  const env = getRuntimeEnvFromMcpContext();
  let report: ReportRecord | null;
  try {
    report = await getTaskRecord(env, caller, taskId);
  } catch (error) {
    throw internalTaskError(
      "Could not read the task right now.",
      error,
      caller.requestId,
    );
  }
  if (!report) {
    throw taskNotFoundError("get");
  }

  if (
    !isTerminalReportStatus(report.status) &&
    !(await starterIsStillMember(env, caller, report))
  ) {
    const reason =
      "Cancelled: the user who started this task is no longer a member of this company.";
    await cancelTaskForReport(env, caller, report, reason);
    // If the refresh fails, still answer with the action just taken, never the stale working state.
    report = (await getTaskRecord(env, caller, taskId).catch(() => null)) ?? {
      ...report,
      status: "cancelled",
      refusedReason: reason,
      pendingInput: null,
    };
  }

  const workflow = await readWorkflowSnapshot(env, taskId, caller.requestId);
  const task = mapTaskState({ orgId: caller.orgId, report, workflow });
  return { resultType: "complete", ...task } as GetTaskResult;
}

export async function updateTask(
  caller: TenantContext,
  params: { taskId: string; inputResponses: Record<string, unknown> },
): Promise<UpdateTaskResult> {
  const env = getRuntimeEnvFromMcpContext();
  let report: ReportRecord | null;
  try {
    report = await getTaskRecord(env, caller, params.taskId);
  } catch (error) {
    throw internalTaskError(
      "Could not read the task right now.",
      error,
      caller.requestId,
    );
  }
  if (!report) {
    throw taskNotFoundError("update");
  }

  // The task belongs to the caller's company (RLS); answering is only for its starter.
  if (report.startedByUserId !== caller.userId) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "Only the user who started this task can answer its input request.",
    );
  }

  const pending = report.pendingInput;
  // Unknown or already satisfied keys are ignored, as the extension requires.
  if (!pending) {
    return { resultType: "complete" };
  }

  const rawResponse = params.inputResponses[pending.key];
  const parsedResponse = elicitResultSchema.safeParse(rawResponse);
  if (!parsedResponse.success) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Invalid input response for task ${params.taskId}.`,
    );
  }

  // Validate the answer itself before membership or pending-input state, so a
  // malformed accept never consumes the input and silently cancels the report.
  let approved = false;
  if (parsedResponse.data.action === "accept") {
    const confirmed = confirmReportSizeContentSchema.safeParse(
      parsedResponse.data.content,
    );
    if (!confirmed.success) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Invalid confirmation content for task ${params.taskId}: expected { confirm: boolean }.`,
      );
    }
    approved = confirmed.data.confirm;
  }

  if (!(await starterIsStillMember(env, caller, report))) {
    await cancelTaskForReport(
      env,
      caller,
      report,
      "Cancelled: the user who started this task is no longer a member of this company.",
    );
    return { resultType: "complete" };
  }

  let taken: PendingInput | null;
  try {
    taken = await takePendingInput(env, caller, report.reportId, pending.key);
  } catch (error) {
    throw internalTaskError(
      "Could not record your answer right now.",
      error,
      caller.requestId,
    );
  }
  // Another request answered it first: acknowledge without sending twice.
  if (!taken) {
    return { resultType: "complete" };
  }

  try {
    const instance = await env.SALES_REPORT_WORKFLOW.get(report.reportId);
    await inSpan("stockroom.workflow.confirmation", caller, () =>
      instance.sendEvent({
        type: REPORT_SIZE_EVENT_TYPE,
        payload: {
          requestId: caller.requestId,
          traceContext: captureTrace(),
          orgId: caller.orgId,
          approved,
          respondedByUserId: caller.userId,
          respondedAt: new Date().toISOString(),
        },
      }),
    );
  } catch (error) {
    await restorePendingInput(env, caller, report.reportId, taken).catch(
      (restoreError) => {
        logDiagnostic(
          "error",
          "workflow.restore_input_failed",
          restoreError,
          caller.requestId,
        );
      },
    );
    throw internalTaskError(
      "Could not deliver your answer to the running task. Retry tasks/update.",
      error,
      caller.requestId,
    );
  }

  return { resultType: "complete" };
}

export async function cancelTask(
  caller: TenantContext,
  taskId: string,
): Promise<CancelTaskResult> {
  const env = getRuntimeEnvFromMcpContext();
  let report: ReportRecord | null;
  try {
    report = await getTaskRecord(env, caller, taskId);
  } catch (error) {
    throw internalTaskError(
      "Could not read the task right now.",
      error,
      caller.requestId,
    );
  }
  if (!report) {
    throw taskNotFoundError("cancel");
  }

  // Cancellation is destructive, so it is limited to the starter or a company admin.
  if (report.startedByUserId !== caller.userId && caller.role !== "admin") {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "Only the user who started this task or a company admin can cancel it.",
    );
  }

  if (isTerminalReportStatus(report.status)) {
    return { resultType: "complete" };
  }

  await cancelTaskForReport(
    env,
    caller,
    report,
    `Cancelled by ${caller.name || "the user"}.`,
    { strict: true },
  );
  return { resultType: "complete" };
}

export interface StartedReportTask {
  reportId: string;
  runId: string;
  year: number;
  endYear: number;
  createdAt: string;
  updatedAt: string;
}

/**
 * Creates the durable report row and the Workflow run behind a task, returning
 * the seed task. The row exists before the task handle is returned, so an
 * immediate tasks/get always resolves.
 */
export async function startReportTask(
  caller: TenantContext,
  input: { year: number; endYear: number; confirmLargeReport: boolean },
): Promise<StartedReportTask> {
  const env = getRuntimeEnvFromMcpContext();
  if (!env.SALES_REPORT_WORKFLOW) {
    throw new Error(
      "Sales report Workflow binding (SALES_REPORT_WORKFLOW) is not configured.",
    );
  }

  const reportId = jobId();
  const params = {
    ...createTenantEnvelope(caller),
    traceContext: captureTrace(),
    reportId,
    year: input.year,
    endYear: input.endYear,
    confirmLargeReport: input.confirmLargeReport,
  };
  await credits(env, caller.orgId).stage(
    reportId,
    caller.orgId,
    caller.dbBinding,
    JSON.stringify(params),
  );
  const timestamps = await withTenantDb(env, caller, (tx) =>
    createQueuedReport(tx, caller.orgId, {
      reportId,
      startedByUserId: caller.userId,
      year: input.year,
      endYear: input.endYear,
    }),
  );

  try {
    const instance = await inSpan("stockroom.workflow.start", caller, () =>
      env.SALES_REPORT_WORKFLOW.create({
        id: reportId,
        params,
      }),
    );
    return {
      reportId,
      runId: instance.id,
      year: input.year,
      endYear: input.endYear,
      createdAt: timestamps?.createdAt ?? new Date().toISOString(),
      updatedAt: timestamps?.updatedAt ?? new Date().toISOString(),
    };
  } catch (error) {
    logDiagnostic("error", "workflow.start_failed", error, caller.requestId);
    await withTenantDb(env, caller, (tx) =>
      markReportFailed(
        tx,
        caller.orgId,
        reportId,
        "The Workflow could not be started.",
      ),
    ).catch((cleanupError) => {
      logDiagnostic(
        "error",
        "workflow.persist_failure",
        cleanupError,
        caller.requestId,
      );
    });
    throw new Error(
      "Could not start the sales report Workflow right now. Retry generate_sales_report.",
    );
  }
}

export function buildCreateTaskResult(
  started: StartedReportTask,
): CreateTaskResult {
  return {
    resultType: "task",
    taskId: started.reportId,
    status: "working",
    statusMessage: `Sales report ${started.year}-${started.endYear} started. Poll tasks/get for progress.`,
    createdAt: started.createdAt,
    lastUpdatedAt: started.updatedAt,
    ttlMs: null,
    pollIntervalMs: TASK_POLL_INTERVAL_MS,
  };
}

/** Writes the pending confirmation for the Workflow (also used by its confirmation step). */
export async function storePendingConfirmation(
  env: Env,
  target: Pick<TenantContext, "orgId" | "tier" | "dbBinding" | "requestId">,
  reportId: string,
  input: {
    orderCount: number;
    year: number;
    endYear: number;
  },
): Promise<boolean> {
  const period =
    input.year === input.endYear
      ? String(input.year)
      : `${input.year}-${input.endYear}`;
  const pending: PendingInput = {
    key: REPORT_SIZE_INPUT_KEY,
    request: {
      method: "elicitation/create",
      params: {
        mode: "form",
        message: `This report covers ${period} (${input.orderCount} orders), more than one year. Generate it?`,
        requestedSchema: {
          type: "object",
          properties: {
            confirm: {
              type: "boolean",
              title: "Generate this report",
              description: `Read ${input.orderCount} orders across ${period}.`,
            },
          },
          required: ["confirm"],
        },
      },
    },
    createdAt: new Date().toISOString(),
    orderCount: input.orderCount,
    year: input.year,
    endYear: input.endYear,
  };
  return setPendingInput(env, target, reportId, pending);
}

/** Drops the pending confirmation after the Workflow resumes. */
export async function clearPendingConfirmation(
  env: Env,
  target: Pick<TenantContext, "orgId" | "tier" | "dbBinding" | "requestId">,
  reportId: string,
): Promise<void> {
  await clearPendingInput(env, target, reportId);
}
