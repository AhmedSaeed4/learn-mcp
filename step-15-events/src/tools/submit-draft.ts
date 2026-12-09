import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { sanitizeDbError } from "../db/client";
import {
  type PendingOutboxEvent,
  ToolInputError,
  createOrder,
  getOrderById,
  orderSummaryOutputSchema,
} from "../db/queries";
import {
  type BeginSubmitResult,
  getUserStateStub,
} from "../durable-objects/user-state";
import { publishNewEvents } from "../queues/events";
import { tenantLogPrefix } from "../tenant/helpers";
import { withTenantDb } from "../tenant/router";
import {
  getRuntimeEnv,
  handleTenantToolError,
  requireWriteCallerForTool,
  toolError,
} from "./context";

const submitDraftInputSchema = z.strictObject({});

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
      `  ${i.lineNo}. ${i.productName} (${i.productId}, ${i.sku}) x ${i.quantity} @ $${i.unitPrice.toFixed(2)} = $${i.lineTotal.toFixed(2)}`,
  );
  return {
    content: [{ type: "text" as const, text: `${summary}\n${itemLines.join("\n")}` }],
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
  server.registerTool(
    "submit_draft",
    {
      title: "Submit Draft Order",
      description:
        "Validate your current personal draft order from UserState, create the order and order_items in Neon Postgres using the create_order logic, and clear the draft only after the database commit succeeds. Retrying after a post-commit or lost-response failure is idempotent and will not duplicate the order (or its order.created event, which is recorded in the same transaction and published after commit).",
      inputSchema: submitDraftInputSchema,
      outputSchema: submitDraftOutputSchema,
      annotations: {
        title: "Submit Draft Order",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const authResult = await requireWriteCallerForTool();
      if (!authResult.ok) {
        return authResult.response;
      }
      const { caller } = authResult;

      const runtimeEnv = getRuntimeEnv();
      const stub = getUserStateStub(runtimeEnv, caller);
      let beginResult: BeginSubmitResult;
      try {
        beginResult = await stub.beginSubmit(caller.orgId);
      } catch (error) {
        console.error(
          `${tenantLogPrefix(caller)} [submit_draft] beginSubmit failed: ${sanitizeDbError(error)}`,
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
        summary: `Draft was already submitted as order ${existing.orderId} (${existing.status}) for ${existing.customerName} (${existing.customerId}) on ${existing.orderDate}: ${existing.lineCount} line(s), ${existing.totalUnits} unit(s), total $${existing.orderTotal.toFixed(2)}.`,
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
          console.error(
            `${tenantLogPrefix(caller)} [submit_draft] abortSubmit failed: ${sanitizeDbError(abortErr)}`,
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
          console.error(
            `${tenantLogPrefix(caller)} [submit_draft] Event publish deferred to sweep: ${sanitizeDbError(error)}`,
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
        console.error(
          `${tenantLogPrefix(caller)} [submit_draft] Order saved (${savedOrder.orderId}) but finishSubmit failed: ${sanitizeDbError(error)}`,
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
  );
}
