import { credits } from "../durable-objects/credits";
import { reconcile, jobStillAllowed } from "../billing/recovery";
import { logDiagnostic } from "../telemetry/diagnostics";
import { inSpan } from "../telemetry/spans";
import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  type WorkflowStepConfig,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { sanitizeDbError } from "../db/client";
import {
  APPROVAL_EVENT_TYPE,
  APPROVAL_TIMEOUT,
  APPROVAL_TIMEOUT_REASON,
  MAX_REPORT_LINES,
  MAX_REPORT_PAGES,
  REPORT_PAGE_SIZE,
  REPORT_SIZE_CONFIRM_TIMEOUT,
  REPORT_SIZE_EVENT_TYPE,
  REPORT_SIZE_TIMEOUT_REASON,
  approvalPayloadSchema,
  countOrdersForYear,
  emptyOrderCursor,
  evaluateReportPublishAuthority,
  isApproverRole,
  markReportAwaitingApproval,
  markReportExpired,
  markReportFailed,
  markReportPublished,
  markReportRefused,
  mergeReportPartials,
  readOrderPage,
  salesReportParamsSchema,
  setReportCurrentStep,
  setReportProgress,
  tenantTargetForRouting,
  type ApprovalPayload,
  type ReportPartial,
  type SalesReportParams,
  type TenantRoutingTarget,
} from "../reports/queries";
import {
  clearPendingConfirmation,
  storePendingConfirmation,
} from "../tasks/service";
import { markReportCancelled } from "../tasks/store";
import {
  type ReportSizeConfirmationPayload,
  reportSizeConfirmationPayloadSchema,
} from "../tasks/types";
import {
  resolveTenantContext,
  resolveTenantRoutingForOrg,
} from "../tenant/context";
import { withTenantDb } from "../tenant/router";

const READ_STEP_CONFIG = {
  retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
  timeout: "2 minutes",
} as const;

const WRITE_STEP_CONFIG = {
  retries: { limit: 5, delay: "5 seconds", backoff: "exponential" },
  timeout: "2 minutes",
} as const;

export type SalesReportOutcome = {
  published: boolean;
  reason: string | null;
};

/** A timeout is a normal "no approval" outcome; any other wait error is a real failure. */
function isWorkflowTimeoutError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "WorkflowTimeoutError" ||
      /timeout|timed out/i.test(error.message))
  );
}

/**
 * Durable year-end sales report.
 *
 * Every unit of work is a named step whose result is saved, so a crash or redeploy resumes
 * instead of restarting. Steps only return plain serializable state (compact cents-based
 * partials, never raw rows), and the run's top-level variables are always rebuilt from
 * those saved results on replay.
 */
export class SalesReportWorkflow extends WorkflowEntrypoint<
  Env,
  SalesReportParams
> {
  async run(
    event: WorkflowEvent<SalesReportParams>,
    step: WorkflowStep,
  ): Promise<SalesReportOutcome> {
    const runStep = <T extends Rpc.Serializable<T>>(
      name: string,
      config: WorkflowStepConfig,
      callback: () => Promise<T>,
    ): Promise<T> =>
      step.do(name, config, () =>
        inSpan(
          "stockroom.workflow.step",
          {
            requestId: event.payload?.requestId,
            traceContext: event.payload?.traceContext,
            phase: name.replace(/\d+/g, "#"),
          },
          async () => {
            if (
              params &&
              name !== "mark report failed" &&
              name !== "settle report credits" &&
              !(await credits(this.env, params.orgId).authorized(
                params.reportId,
              ))
            )
              throw new NonRetryableError(
                "Billing authorization ended. Report stopped.",
              );
            return callback();
          },
        ),
      );
    let params: SalesReportParams | null = null;
    let target: TenantRoutingTarget | null = null;

    try {
      // Routing and membership are resolved from D1, never trusted from the payload beyond the org ID.
      const routing = await runStep(
        "validate params and load routing",
        READ_STEP_CONFIG,
        async () => {
          const parsed = salesReportParamsSchema.safeParse(event.payload);
          if (!parsed.success) {
            throw new NonRetryableError(
              `Invalid sales report parameters: ${parsed.error.issues[0]?.message ?? "unknown error"}`,
            );
          }
          const resolved = await resolveTenantRoutingForOrg(
            this.env.AUTH_DB,
            parsed.data.orgId,
            parsed.data.requestId,
          );
          if (!resolved) {
            throw new NonRetryableError(
              "The company for this report no longer exists or has no database routing record.",
            );
          }
          const starter = await resolveTenantContext(
            this.env.AUTH_DB,
            parsed.data.userId,
            parsed.data.orgId,
            parsed.data.requestId,
          );
          if (!starter) {
            throw new NonRetryableError(
              "The user who started this report is no longer a member of this company.",
            );
          }
          return {
            params: parsed.data,
            tier: resolved.tier,
            dbBinding: resolved.dbBinding,
            orgName: resolved.orgName,
          };
        },
      );

      const runParams = routing.params;
      const runTarget = tenantTargetForRouting(runParams.orgId, {
        tier: routing.tier,
        dbBinding: routing.dbBinding,
        requestId: runParams.requestId,
      });
      params = runParams;
      target = runTarget;

      const orderCount = await runStep(
        "count orders for period",
        READ_STEP_CONFIG,
        () =>
          withTenantDb(this.env, runTarget, async (tx) => {
            const count = await countOrdersForYear(
              tx,
              runParams.orgId,
              runParams.year,
              runParams.endYear,
            );
            await setReportCurrentStep(
              tx,
              runParams.orgId,
              runParams.reportId,
              "counting orders",
            );
            return count;
          }),
      );

      if (orderCount > MAX_REPORT_PAGES * REPORT_PAGE_SIZE) {
        throw new NonRetryableError(
          `This period has ${orderCount} orders, more than the ${MAX_REPORT_PAGES * REPORT_PAGE_SIZE} one report can hold. Narrow the data before starting the report.`,
        );
      }

      // A span over one year is expensive, so the task asks the user first and waits.
      if (runParams.endYear > runParams.year && runParams.confirmLargeReport) {
        const stored = await runStep(
          "request confirmation for large report",
          WRITE_STEP_CONFIG,
          () =>
            storePendingConfirmation(this.env, runTarget, runParams.reportId, {
              orderCount,
              year: runParams.year,
              endYear: runParams.endYear,
            }),
        );
        if (!stored) {
          throw new NonRetryableError(
            "The report finished before the size confirmation could be requested.",
          );
        }

        const confirmation = await (async (): Promise<
          | { received: true; payload: unknown }
          | { received: false; error: unknown }
        > => {
          try {
            const event =
              await step.waitForEvent<ReportSizeConfirmationPayload>(
                "wait for report size confirmation",
                {
                  type: REPORT_SIZE_EVENT_TYPE,
                  timeout: REPORT_SIZE_CONFIRM_TIMEOUT,
                },
              );
            return inSpan(
              "stockroom.workflow.confirmation.received",
              event.payload,
              () => ({ received: true, payload: event.payload }),
            );
          } catch (error) {
            return { received: false, error };
          }
        })();

        // The pending input is spent either way, so clear it before deciding.
        await runStep("clear pending confirmation", WRITE_STEP_CONFIG, () =>
          clearPendingConfirmation(this.env, runTarget, runParams.reportId),
        );

        if (!confirmation.received) {
          const timedOut = isWorkflowTimeoutError(confirmation.error);
          const reason = timedOut
            ? REPORT_SIZE_TIMEOUT_REASON
            : `The confirmation wait failed: ${sanitizeDbError(confirmation.error)}`.slice(
                0,
                500,
              );
          await runStep(
            "mark report cancelled after confirmation wait",
            WRITE_STEP_CONFIG,
            () =>
              markReportCancelled(
                this.env,
                runTarget,
                runParams.reportId,
                reason,
              ),
          );
          return { published: false, reason };
        }

        const parsedConfirmation =
          reportSizeConfirmationPayloadSchema.safeParse(confirmation.payload);
        if (
          !parsedConfirmation.success ||
          parsedConfirmation.data.orgId !== runParams.orgId ||
          parsedConfirmation.data.respondedByUserId !== runParams.userId
        ) {
          const reason =
            "Cancelled: the size confirmation was malformed, so the report was not generated.";
          await runStep(
            "mark report cancelled after bad confirmation",
            WRITE_STEP_CONFIG,
            () =>
              markReportCancelled(
                this.env,
                runTarget,
                runParams.reportId,
                reason,
              ),
          );
          return { published: false, reason };
        }

        // Authority at run time: the starter may have been removed while we waited.
        const starterStillMember = await runStep(
          "re-check starter after confirmation",
          READ_STEP_CONFIG,
          async () =>
            (await resolveTenantContext(
              this.env.AUTH_DB,
              runParams.userId,
              runParams.orgId,
              runParams.requestId,
            )) !== null,
        );
        if (!starterStillMember) {
          const reason =
            "Cancelled: the user who started this report is no longer a member of this company.";
          await runStep(
            "mark report cancelled after starter removal",
            WRITE_STEP_CONFIG,
            () =>
              markReportCancelled(
                this.env,
                runTarget,
                runParams.reportId,
                reason,
              ),
          );
          return { published: false, reason };
        }

        if (!parsedConfirmation.data.approved) {
          const reason = "Cancelled: the user declined the large report.";
          await runStep(
            "mark report cancelled after decline",
            WRITE_STEP_CONFIG,
            () =>
              markReportCancelled(
                this.env,
                runTarget,
                runParams.reportId,
                reason,
              ),
          );
          return { published: false, reason };
        }
      }

      const pageCount = Math.ceil(orderCount / REPORT_PAGE_SIZE);
      const partials: ReportPartial[] = [];
      let cursor = emptyOrderCursor();
      let totalLines = 0;

      for (let page = 1; page <= pageCount; page += 1) {
        const pageResult = await runStep(
          `read orders page ${page}`,
          READ_STEP_CONFIG,
          () =>
            withTenantDb(this.env, runTarget, async (tx) => {
              const result = await readOrderPage(
                tx,
                runParams.orgId,
                runParams.year,
                runParams.endYear,
                cursor,
                REPORT_PAGE_SIZE,
              );
              await setReportCurrentStep(
                tx,
                runParams.orgId,
                runParams.reportId,
                `reading orders (page ${page} of ${pageCount})`,
              );
              return result;
            }),
        );

        partials.push(pageResult.partial);
        totalLines += pageResult.partial.lineCount;
        if (totalLines > MAX_REPORT_LINES) {
          throw new NonRetryableError(
            `This year has more than ${MAX_REPORT_LINES} order lines, more than one report can hold. Narrow the data before starting the report.`,
          );
        }
        if (pageResult.nextCursor) {
          cursor = pageResult.nextCursor;
        }

        // Throttle only when another page exists; skipped entirely in tests.
        if (page < pageCount) {
          await step.sleep(`throttle after page ${page}`, "1 second");
        }
      }

      const summary = await runStep(
        "compute report totals",
        READ_STEP_CONFIG,
        async () =>
          mergeReportPartials({
            year: runParams.year,
            endYear: runParams.endYear,
            generatedAt: new Date().toISOString(),
            partials,
          }),
      );

      await runStep("save report draft", WRITE_STEP_CONFIG, () =>
        withTenantDb(this.env, runTarget, async (tx) => {
          if (
            !(await jobStillAllowed(
              tx,
              this.env,
              runParams.orgId,
              runParams.reportId,
            ))
          )
            throw new NonRetryableError("Report authorization ended");
          const liveStarter = await resolveTenantContext(
            this.env.AUTH_DB,
            runParams.userId,
            runParams.orgId,
            runParams.requestId,
          );
          if (
            !liveStarter ||
            liveStarter.dbBinding !== runTarget.dbBinding ||
            liveStarter.tier !== runTarget.tier ||
            !["admin", "member"].includes(liveStarter.role)
          )
            throw new NonRetryableError(
              "Report starter membership or tenant route changed before draft persistence.",
            );
          const updated = await markReportAwaitingApproval(
            tx,
            runParams.orgId,
            runParams.reportId,
            summary,
          );
          if (!updated) {
            throw new NonRetryableError(
              "The report record disappeared or already finished before its draft could be saved.",
            );
          }
        }),
      );

      // Hibernates here (status "waiting") without using CPU until an admin approves.
      const approvalOutcome = await (async (): Promise<
        | { received: true; payload: unknown }
        | { received: false; error: unknown }
      > => {
        try {
          const approvalEvent = await step.waitForEvent<ApprovalPayload>(
            "wait for manager approval",
            { type: APPROVAL_EVENT_TYPE, timeout: APPROVAL_TIMEOUT },
          );
          return inSpan(
            "stockroom.workflow.approval.received",
            approvalEvent.payload,
            () => ({ received: true, payload: approvalEvent.payload }),
          );
        } catch (error) {
          return { received: false, error };
        }
      })();

      if (!approvalOutcome.received) {
        if (isWorkflowTimeoutError(approvalOutcome.error)) {
          await runStep("mark report expired", WRITE_STEP_CONFIG, () =>
            withTenantDb(this.env, runTarget, (tx) =>
              markReportExpired(
                tx,
                runParams.orgId,
                runParams.reportId,
                APPROVAL_TIMEOUT_REASON,
              ),
            ),
          );
          return { published: false, reason: "approval timed out" };
        }

        const waitReason = `The approval wait failed: ${sanitizeDbError(
          approvalOutcome.error,
        )}`.slice(0, 500);
        await runStep(
          "mark report failed after wait error",
          WRITE_STEP_CONFIG,
          () =>
            withTenantDb(this.env, runTarget, (tx) =>
              markReportFailed(
                tx,
                runParams.orgId,
                runParams.reportId,
                waitReason,
              ),
            ),
        );
        return { published: false, reason: waitReason };
      }

      const parsedApproval = approvalPayloadSchema.safeParse(
        approvalOutcome.payload,
      );
      if (!parsedApproval.success) {
        await runStep(
          "mark report refused for invalid approval",
          WRITE_STEP_CONFIG,
          () =>
            withTenantDb(this.env, runTarget, (tx) =>
              markReportRefused(
                tx,
                runParams.orgId,
                runParams.reportId,
                "The approval event was malformed, so nothing was published.",
              ),
            ),
        );
        return { published: false, reason: "invalid approval event" };
      }
      const approval = parsedApproval.data;

      // A claim of a non-admin role is refused without even touching the database.
      if (approval.approvedByRole && !isApproverRole(approval.approvedByRole)) {
        await runStep(
          "mark report refused for non-admin approval",
          WRITE_STEP_CONFIG,
          () =>
            withTenantDb(this.env, runTarget, (tx) =>
              markReportRefused(
                tx,
                runParams.orgId,
                runParams.reportId,
                "The approval came from a user who was not an admin, so nothing was published.",
              ),
            ),
        );
        return { published: false, reason: "non-admin approval" };
      }

      // The approval may be days old: re-check both people, then write once, idempotently.
      const outcome = await runStep(
        "publish or refuse report",
        WRITE_STEP_CONFIG,
        async () => {
          const freshRouting =
            (await resolveTenantRoutingForOrg(
              this.env.AUTH_DB,
              runParams.orgId,
              runParams.requestId,
            )) ?? null;
          const publishTarget = tenantTargetForRouting(runParams.orgId, {
            tier: freshRouting?.tier ?? routing.tier,
            dbBinding: freshRouting?.dbBinding ?? routing.dbBinding,
            requestId: runParams.requestId,
          });

          const [starter, approver] = await Promise.all([
            resolveTenantContext(
              this.env.AUTH_DB,
              runParams.userId,
              runParams.orgId,
              runParams.requestId,
            ),
            resolveTenantContext(
              this.env.AUTH_DB,
              approval.approvedByUserId,
              runParams.orgId,
              runParams.requestId,
            ),
          ]);
          const decision = evaluateReportPublishAuthority({
            starter,
            approver,
          });

          return withTenantDb(this.env, publishTarget, async (tx) => {
            await setReportProgress(
              tx,
              runParams.orgId,
              runParams.reportId,
              "publishing report",
            );
            if (!decision.allowed) {
              const updated = await markReportRefused(
                tx,
                runParams.orgId,
                runParams.reportId,
                decision.reason,
              );
              if (!updated) {
                throw new NonRetryableError(
                  "The report record already finished before it could be refused.",
                );
              }
              return { published: false, reason: decision.reason };
            }

            if (
              !(await jobStillAllowed(
                tx,
                this.env,
                runParams.orgId,
                runParams.reportId,
              ))
            )
              throw new NonRetryableError("Report authorization ended");
            const updated = await markReportPublished(
              tx,
              runParams.orgId,
              runParams.reportId,
              {
                approvedByUserId: approval.approvedByUserId,
                approvedAt: approval.approvedAt,
              },
            );
            if (!updated) {
              throw new NonRetryableError(
                "The report record already finished before it could be published.",
              );
            }
            return { published: true, reason: null };
          });
        },
      );

      return outcome;
    } catch (error) {
      const reason = sanitizeDbError(error).slice(0, 500);
      logDiagnostic("error", "workflow.run_failed", error, params?.requestId);

      // Step 1 can fail before params/target exist: recover what we can from the event,
      // so a permanent failure does not leave the row stuck in "queued".
      const fallbackParams =
        params ??
        (() => {
          const parsed = salesReportParamsSchema.safeParse(event.payload);
          return parsed.success ? parsed.data : null;
        })();

      if (fallbackParams) {
        try {
          await runStep("mark report failed", WRITE_STEP_CONFIG, async () => {
            const routing =
              target ??
              (await resolveTenantRoutingForOrg(
                this.env.AUTH_DB,
                fallbackParams.orgId,
                fallbackParams.requestId,
              ));
            if (!routing) {
              return; // No reachable tenant database to update.
            }
            const markTarget =
              target ?? tenantTargetForRouting(fallbackParams.orgId, routing);
            await withTenantDb(this.env, markTarget, (tx) =>
              markReportFailed(
                tx,
                fallbackParams.orgId,
                fallbackParams.reportId,
                reason,
              ),
            );
          });
        } catch (markError) {
          logDiagnostic(
            "error",
            "workflow.persist_failure",
            markError,
            params?.requestId,
          );
        }
      }
      throw error;
    } finally {
      if (params && target) {
        const route = target,
          job = params.reportId;
        await runStep("settle report credits", WRITE_STEP_CONFIG, async () => {
          await reconcile(this.env, route, job);
          return true;
        });
      }
    }
  }
}
