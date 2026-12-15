import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { logAsyncJobTelemetry } from "../telemetry/diagnostics";
import { diagnosticErrorType } from "../telemetry/trace-context";
import { resolveTenantRoutingForOrg } from "../tenant/context";
import type { TenantContext } from "../tenant/helpers";
import { withTenantDb } from "../tenant/router";
import {
  formatWaitTimeoutDuration,
  reconcileWorkflowAgainstDb,
  stockroomWorkflowParamsSchema,
  type StockroomWorkflowParams,
  type StockroomWorkflowStatus,
} from "./service";

const STEP_RETRY_CONFIG = {
  retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
  timeout: "2 minutes",
} as const;

// One check and one wait per round, with headroom under 1,024 Free steps.
const MAX_RECONCILE_ROUNDS = 450;

function isWorkflowTimeoutError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "WorkflowTimeoutError" || /timeout|timed out/i.test(error.message))
  );
}

export interface StockroomWorkflowOutcome {
  workflowId: string;
  finalStatus: StockroomWorkflowStatus;
  reminderReason: string | null;
}

/**
 * Durable multi-step lifecycle workflow for Purchase Orders, Transfer receipt reminders,
 * and escalated Stock Corrections. Never stores access tokens or confirmation tokens;
 * always reconciles against authoritative Neon tables and re-verifies tenant routing.
 */
export class StockroomLifecycleWorkflow extends WorkflowEntrypoint<
  Env,
  StockroomWorkflowParams
> {
  protected reconcile(ref: TenantContext, workflowId: string) {
    return withTenantDb(this.env, ref, (tx) =>
      reconcileWorkflowAgainstDb(tx, { orgId: ref.orgId, workflowId }),
    );
  }

  async run(
    event: WorkflowEvent<StockroomWorkflowParams>,
    step: WorkflowStep,
  ): Promise<StockroomWorkflowOutcome> {
    const started = performance.now();

    const validated = await step.do(
      "validate workflow params and tenant routing",
      STEP_RETRY_CONFIG,
      async () => {
        const parsed = stockroomWorkflowParamsSchema.safeParse(event.payload);
        if (!parsed.success) {
          throw new NonRetryableError(
            `Invalid workflow parameters: ${parsed.error.issues[0]?.message ?? "invalid"}`,
          );
        }
        const routing = await resolveTenantRoutingForOrg(
          this.env.AUTH_DB,
          parsed.data.orgId,
          parsed.data.requestId,
        );
        if (!routing) {
          throw new NonRetryableError(
            "Company for workflow run no longer has an active tenant routing record.",
          );
        }
        return {
          params: parsed.data,
          tenantRef: {
            orgId: routing.orgId,
            orgName: routing.orgName,
            tier: routing.tier,
            dbBinding: routing.dbBinding,
            userId: parsed.data.starterUserId,
            membershipId: parsed.data.starterMembershipId,
            name: "",
            email: "",
            emailVerified: true,
            role: "member",
            requestId: parsed.data.requestId,
          } satisfies TenantContext,
        };
      },
    );

    const { params, tenantRef } = validated;

    try {
      for (let round = 0; round < MAX_RECONCILE_ROUNDS; round++) {
        const reconciled = await step.do(
          `reconcile authoritative state round ${round + 1}`,
          STEP_RETRY_CONFIG,
          async () => {
            const routing = await resolveTenantRoutingForOrg(
              this.env.AUTH_DB,
              params.orgId,
              params.requestId,
            );
            if (!routing) {
              throw new NonRetryableError("Company tenant routing removed mid-workflow.");
            }
            const ref: TenantContext = {
              ...tenantRef,
              tier: routing.tier,
              dbBinding: routing.dbBinding,
            };
            return this.reconcile(ref, params.workflowId);
          },
        );

        const lastOutcome = {
          workflowId: reconciled.workflowId,
          finalStatus: reconciled.status,
          reminderReason: reconciled.reminderReason,
        };

        const overdue = reconciled.status === "overdue" || (reconciled.status==="launch_failed" && Boolean(reconciled.reminderReason));
        if (reconciled.terminal || overdue) {
          logAsyncJobTelemetry({
            level: overdue ? "warn" : "info",
            kind: "workflow",
            operation: params.workflowKind + (overdue ? ".overdue" : ".finished"),
            outcome: overdue ? "overdue" : reconciled.status === "refused" ? "refused" : "ok",
            orgId: params.orgId,
            jobId: params.workflowId,
            requestId: params.requestId,
            durationMs: performance.now() - started,
          });
          if (reconciled.terminal) return lastOutcome;
        }

        const deadlineMs =
          reconciled.deadlineMs ?? Date.parse(params.deadlineIso);
        if (!reconciled.waitForEventType || !Number.isFinite(deadlineMs)) {
          throw new NonRetryableError("Missing lifecycle wait target or deadline.");
        }
        // An overdue reminder is durable. Keep listening for the actual decision
        // or receipt, checking daily if a signal is lost. Never reuse an elapsed cutoff.
        const timeoutStr = overdue ? "86400 seconds" : formatWaitTimeoutDuration(deadlineMs);

        try {
          const signal = await step.waitForEvent<{orgId:string;entityId:string;userId:string;requestId:string}>(
            `wait for ${reconciled.waitForEventType} round ${round + 1}`,
            {
              type: reconciled.waitForEventType,
              timeout: timeoutStr as `${number} seconds`,
            },
          );
          if(signal.payload?.orgId!==params.orgId || signal.payload.entityId!==params.entityId ||
             !signal.payload.userId || !signal.payload.requestId) {
            throw new NonRetryableError("Workflow signal does not match tracking scope.");
          }
        } catch (waitErr) {
          if (!isWorkflowTimeoutError(waitErr)) {
            throw waitErr;
          }
          // Deadline reached: next loop iteration reconciles authoritative DB status
          // (flagging overdue if still pending/open, or finishing cleanly if already completed).
        }
      }

      throw new NonRetryableError("Lifecycle wait budget exhausted. Check get_workflow_status and reconcile the open record.");
    } catch (err) {
      logAsyncJobTelemetry({
        level: "error",
        kind: "workflow",
        operation: `${params.workflowKind}.error`,
        outcome: "error",
        orgId: params.orgId,
        jobId: params.workflowId,
        requestId: params.requestId,
        durationMs: performance.now() - started,
        failureClass: diagnosticErrorType(err),
      });
      throw err;
    }
  }
}
