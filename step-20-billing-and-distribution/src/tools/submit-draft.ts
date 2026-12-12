import { operation } from "../billing/operation";
import { recordOperation } from "../billing/operation";
import { logDiagnostic } from "../telemetry/diagnostics";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  type PendingOutboxEvent,
  ToolInputError,
  createOrder,
  getOrderById,
  orderSummaryOutputSchema,
} from "../db/queries";
import {
  type BeginSubmitResult,
  type DraftOrderSnapshot,
  getUserStateStub,
} from "../durable-objects/user-state";
import { publishNewEvents } from "../queues/events";
import {
  argsHashFor,
  confirmationInputFields,
  confirmationRequiredOutputSchema,
  requireConfirmation,
} from "../security/confirmations";
import { requireToolScope, SCOPE_WRITE } from "../security/scopes";
import { withTenantDb } from "../tenant/router";
import {
  enforceWriteRateLimit,
  getRuntimeEnv,
  handleTenantToolError,
  requireCallerForTool,
  toolError,
} from "./context";

const submitDraftInputSchema = z.strictObject({
  ...confirmationInputFields,
});

const submitDraftOutputSchema = z.object({
  organizationId: z.string(),
  order: orderSummaryOutputSchema,
  draftCleared: z.boolean(),
  alreadySubmitted: z.boolean(),
  summary: z.string(),
});

function buildSubmitResponse(
  organizationId: string,
  order: z.infer<typeof orderSummaryOutputSchema>,
  draftCleared: boolean,
  alreadySubmitted: boolean,
  summary: string,
) {
  const itemLines = order.items.map(
    (i) =>
      `  ${i.lineNo}. ${i.productName} (${i.productId}, ${i.sku}) x ${i.quantity} @ ${order.currency ?? ""} ${i.unitPrice.toFixed(2)} = ${order.currency ?? ""} ${i.lineTotal.toFixed(2)}`,
  );
  return {
    content: [
      { type: "text" as const, text: `${summary}\n${itemLines.join("\n")}` },
    ],
    structuredContent: {
      organizationId,
      order,
      draftCleared,
      alreadySubmitted,
      summary,
    },
  };
}

/**
 * Registers `submit_draft`, using `beginSubmit` / `finishSubmit` / `abortSubmit` in `UserState`
 * so concurrent edits are blocked during submission, Neon saves use a locked deterministic `orderId`,
 * and retries after a lost response remain idempotent via `last_submission`.
 */
export function registerSubmitDraftTool(server: McpServer): void {
  requireToolScope(
    server.registerTool(
      "submit_draft",
      {
        title: "Submit Draft Order",
        description:
          "Save the current user's existing draft as an order after showing the draft and obtaining confirmation. Clears the draft only after the order is committed. Retries cannot duplicate the order. For a fully specified order without a draft, use create_order.",
        inputSchema: submitDraftInputSchema,
        outputSchema: z.union([
          submitDraftOutputSchema,
          confirmationRequiredOutputSchema,
        ]),
        annotations: {
          title: "Submit Draft Order",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (input, ctx) => {
        const authResult = requireCallerForTool();
        if (!authResult.ok) {
          return authResult.response;
        }
        const { caller } = authResult;

        const runtimeEnv = getRuntimeEnv();
        const stub = getUserStateStub(runtimeEnv, caller);

        // Peek (lock-free) so the confirmation binds to the draft's exact
        // contents before any lock is taken. Read-only classifications
        // (already submitted / in flight / empty) skip the gate and fall
        // through to the existing `beginSubmit` handling below — a lost-
        // response retry must still return the already-created order.
        let peek: Awaited<ReturnType<typeof stub.peekDraftForSubmit>>;
        try {
          peek = await stub.peekDraftForSubmit();
        } catch (error) {
          logDiagnostic("error", "draft.peek_failed", error, caller.requestId);
          return toolError(
            "Could not read your draft order right now. Call view_draft before retrying.",
          );
        }

        // The exact snapshot the user confirms; re-checked against the
        // locked draft after beginSubmit (L1) so an edit made while the
        // confirmation prompt was open cannot slip a different draft in.
        let confirmedDraft: DraftOrderSnapshot | null = null;
        if (
          operation.getStore()?.receiptOnly &&
          peek.status !== "already_submitted"
        )
          return toolError(
            "Your draft changed. Call view_draft before retrying.",
          );
        if (peek.status === "preview") {
          const snapshot = peek.draft;
          confirmedDraft = snapshot;
          const totalUnits = snapshot.items.reduce(
            (sum, item) => sum + item.quantity,
            0,
          );
          const gate = await requireConfirmation({
            caller,
            ctx,
            tool: "submit_draft",
            boundArgs: {
              draftId: snapshot.draftId,
              customerId: snapshot.customerId,
              orderDate: snapshot.orderDate,
              status: snapshot.status,
              items: snapshot.items,
            },
            summary:
              `Submit this draft as an order for customer ${snapshot.customerId} ` +
              `(${snapshot.items.length} line(s), ${totalUnits} unit(s), date ${snapshot.orderDate ?? "today"}, status ${snapshot.status})? ` +
              `This creates the order in Neon and clears your draft.`,
            typedValue: "SUBMIT",
            typedNoun: "the word SUBMIT",
            confirmationToken: input.confirmationToken,
            confirmation: input.confirmation,
          });
          if (!gate.confirmed) {
            return gate.response;
          }
          const rateLimit = await enforceWriteRateLimit(caller);
          if (!rateLimit.ok) {
            return rateLimit.response;
          }
        } else if (peek.status === "empty") {
          return toolError(
            "Your draft order is empty. Use add_to_draft to add at least one product before submitting.",
          );
        } else if (peek.status === "missing_customer") {
          return toolError(
            "Your draft order is missing a customerId. Call add_to_draft with customerId before submitting.",
          );
        }
        // A receipt lookup can never acquire a lock on a replacement draft.
        let beginResult: BeginSubmitResult;
        try {
          if (
            peek.status === "already_submitted" ||
            peek.status === "in_flight"
          )
            beginResult = peek;
          else {
            if (!confirmedDraft)
              return toolError("Review and confirm the current draft first.");
            beginResult = await stub.beginSubmit(caller.orgId);
          }
        } catch (error) {
          logDiagnostic(
            "error",
            "draft.begin_submit_failed",
            error,
            caller.requestId,
          );
          return toolError(
            "Could not start draft submission right now. Call view_draft before retrying.",
          );
        }

        if (beginResult.status === "empty") {
          return toolError(
            "Your draft order is empty. Use add_to_draft to add at least one product before submitting.",
          );
        }

        if (beginResult.status === "missing_customer") {
          return toolError(
            "Your draft order is missing a customerId. Call add_to_draft with customerId before submitting.",
          );
        }

        if (beginResult.status === "in_flight") {
          return toolError(
            "Your draft order is already being submitted. Wait a moment and call view_draft or retry submit_draft.",
          );
        }

        const formatExistingOutcome = (
          existing: z.infer<typeof orderSummaryOutputSchema>,
        ) => ({
          alreadySubmitted: true,
          order: existing,
          summary: `Draft was already submitted as order ${existing.orderId} (${existing.status}) for ${existing.customerName} (${existing.customerId}) on ${existing.orderDate}: ${existing.lineCount} line(s), ${existing.totalUnits} unit(s), total ${existing.currency ?? ""} ${existing.orderTotal.toFixed(2)}.`,
        });

        if (beginResult.status === "already_submitted") {
          try {
            const existing = await withTenantDb(runtimeEnv, caller, (tx) =>
              getOrderById(tx, caller.orgId, beginResult.orderId),
            );
            if (!existing) {
              return toolError(
                "Your draft order is empty and the previous submission could not be found in Neon. Use add_to_draft to start a new draft.",
              );
            }
            const outcome = formatExistingOutcome(existing);
            return buildSubmitResponse(
              caller.orgId,
              existing,
              true,
              true,
              outcome.summary,
            );
          } catch (error) {
            return handleTenantToolError(
              caller,
              "submit_draft",
              "Could not verify your previous draft submission in Neon right now. Retry the call.",
              error,
            );
          }
        }

        const { draft, submissionOrderId } = beginResult;

        // L1: the locked draft must still be the exact snapshot the user
        // confirmed at peek time. An edit during the confirmation pause
        // (peek takes no lock) changes the hash — release the lock and refuse
        // instead of submitting unconfirmed contents.
        if (confirmedDraft) {
          const boundOf = (d: DraftOrderSnapshot) => ({
            draftId: d.draftId,
            customerId: d.customerId,
            orderDate: d.orderDate,
            status: d.status,
            items: d.items,
          });
          const [confirmedHash, lockedHash] = await Promise.all([
            argsHashFor(boundOf(confirmedDraft)),
            argsHashFor(boundOf(draft)),
          ]);
          if (confirmedHash !== lockedHash) {
            await stub
              .abortSubmit(draft.draftId)
              .catch((abortError: unknown) => {
                logDiagnostic(
                  "error",
                  "draft.abort_after_change_failed",
                  abortError,
                  caller.requestId,
                );
              });
            return toolError(
              "Your draft changed after you confirmed it, so nothing was submitted. Call view_draft to review the current draft, then submit again.",
            );
          }
        }

        let savedOrder: z.infer<typeof orderSummaryOutputSchema>;
        let baseSummary: string;
        let alreadySubmitted = false;
        // Outbox events inserted by createOrder inside the commit transaction;
        // published below only after that transaction has committed.
        const pendingEvents: PendingOutboxEvent[] = [];

        try {
          let dbOutcome: {
            alreadySubmitted: boolean;
            order: z.infer<typeof orderSummaryOutputSchema>;
            summary: string;
          };

          try {
            dbOutcome = await withTenantDb(runtimeEnv, caller, async (tx) => {
              const existing = await getOrderById(
                tx,
                caller.orgId,
                submissionOrderId,
              );
              if (existing) {
                return formatExistingOutcome(existing);
              }

              const created = await createOrder(
                tx,
                caller.orgId,
                {
                  customerId: draft.customerId!,
                  ...(draft.orderDate ? { orderDate: draft.orderDate } : {}),
                  status: draft.status,
                  items: draft.items,
                },
                {
                  orderIdOverride: submissionOrderId,
                  actorUserId: caller.userId,
                  requestId: caller.requestId,
                  pendingEvents,
                },
              );
              await recordOperation(tx, caller.orgId);
              return {
                alreadySubmitted: false,
                order: created.order,
                summary: created.summary,
              };
            });
          } catch (err) {
            const pgCode = (err as { code?: unknown } | null)?.code;
            if (pgCode !== "23505") {
              throw err;
            }
            const existing = await withTenantDb(runtimeEnv, caller, (tx) =>
              getOrderById(tx, caller.orgId, submissionOrderId),
            );
            if (!existing) {
              throw err;
            }
            dbOutcome = formatExistingOutcome(existing);
          }

          savedOrder = dbOutcome.order;
          baseSummary = dbOutcome.summary;
          alreadySubmitted = dbOutcome.alreadySubmitted;
        } catch (error) {
          try {
            await stub.abortSubmit(draft.draftId);
          } catch (abortErr) {
            logDiagnostic(
              "error",
              "draft.abort_failed",
              abortErr,
              caller.requestId,
            );
          }
          if (error instanceof ToolInputError) {
            return toolError(
              `${error.message} Your draft was kept; fix it and resubmit.`,
            );
          }
          return handleTenantToolError(
            caller,
            "submit_draft",
            "Could not submit your draft order to Neon Postgres right now; your draft was kept; fix it and resubmit.",
            error,
          );
        }

        // The order transaction has committed: publish its events now. Failure
        // here must not fail the submission — rows stay unpublished for the sweep.
        // Idempotent resubmits collected nothing, so they publish nothing.
        if (!alreadySubmitted && pendingEvents.length > 0) {
          try {
            await publishNewEvents(runtimeEnv, caller, pendingEvents);
          } catch (error) {
            logDiagnostic(
              "error",
              "events.publish_deferred",
              error,
              caller.requestId,
            );
          }
        }

        let draftCleared = false;
        try {
          draftCleared = await stub.finishSubmit(
            draft.draftId,
            savedOrder.orderId,
          );
        } catch (error) {
          logDiagnostic(
            "error",
            "draft.finish_failed",
            error,
            caller.requestId,
          );
        }

        const finalSummary = draftCleared
          ? baseSummary
          : `${baseSummary} Note: clearing your draft state failed—call clear_draft before starting another order.`;

        return buildSubmitResponse(
          caller.orgId,
          savedOrder,
          draftCleared,
          alreadySubmitted,
          finalSummary,
        );
      },
    ),
    SCOPE_WRITE,
  );
}
