import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { sanitizeDbError } from "../db/client";
import { getUserStateStub } from "../durable-objects/user-state";
import {
  confirmationInputFields,
  confirmationRequiredOutputSchema,
  requireConfirmation,
} from "../security/confirmations";
import { requireToolScope, SCOPE_WRITE } from "../security/scopes";
import { tenantLogPrefix } from "../tenant/helpers";
import {
  enforceWriteRateLimit,
  getRuntimeEnv,
  requireCallerForTool,
  toolError,
} from "./context";

const clearDraftInputSchema = z.strictObject({
  ...confirmationInputFields,
});

const clearDraftOutputSchema = z.object({
  organizationId: z.string(),
  cleared: z.boolean(),
  summary: z.string(),
});

/** Registers `clear_draft`, discarding the caller's uncommitted draft order in `UserState`. */
export function registerClearDraftTool(server: McpServer): void {
  requireToolScope(
    server.registerTool(
      "clear_draft",
      {
        title: "Clear Draft Order",
        description:
          "Discard your current personal draft order from your UserState Durable Object and cancel its cleanup alarm. Does not affect orders already saved in Neon. When a draft exists, asks the user to confirm before discarding it.",
        inputSchema: clearDraftInputSchema,
        outputSchema: z.union([
          clearDraftOutputSchema,
          confirmationRequiredOutputSchema,
        ]),
        annotations: {
          title: "Clear Draft Order",
          readOnlyHint: false,
          destructiveHint: true,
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

        try {
          const stub = getUserStateStub(getRuntimeEnv(), caller);

          // Confirm only when there is actually a draft to destroy; an empty
          // clear is a no-op and keeps the old one-call behaviour.
          const snapshot = await stub.getDraft();
          if (snapshot) {
            const totalUnits = snapshot.items.reduce(
              (sum, item) => sum + item.quantity,
              0,
            );
            const gate = await requireConfirmation({
              caller,
              ctx,
              tool: "clear_draft",
              // Bind the full contents (not just the id): an edit during the
              // confirmation pause changes the hash and the gate refuses.
              boundArgs: {
                draftId: snapshot.draftId,
                customerId: snapshot.customerId,
                orderDate: snapshot.orderDate,
                status: snapshot.status,
                items: snapshot.items,
              },
              summary:
                `Discard your draft order (${snapshot.customerId ?? "no customer yet"}, ` +
                `${snapshot.items.length} line(s), ${totalUnits} unit(s))? The draft cannot be recovered.`,
              typedValue: "CLEAR",
              typedNoun: "the word CLEAR",
              confirmationToken: input.confirmationToken,
              confirmation: input.confirmation,
            });
            if (!gate.confirmed) {
              return gate.response;
            }
          }

          const rateLimit = await enforceWriteRateLimit(caller);
          if (!rateLimit.ok) {
            return rateLimit.response;
          }

          // L2: delete only the exact snapshot that was confirmed. If the
          // draft changed during the confirmation pause, the compare fails
          // and the (newer) draft survives.
          let cleared: boolean;
          if (snapshot) {
            cleared = await stub.clearDraftIfMatches(
              snapshot.draftId,
              snapshot.customerId,
              JSON.stringify(snapshot.items),
            );
            if (!cleared) {
              return toolError(
                "Your draft changed after you confirmed clearing it, so nothing was cleared. Call view_draft to review the current draft.",
              );
            }
          } else {
            cleared = await stub.clearDraft();
          }
          const summary = cleared
            ? `Cleared your draft order for company ${caller.orgId}.`
            : `No active draft order to clear for company ${caller.orgId}.`;

          return {
            content: [{ type: "text", text: summary }],
            structuredContent: {
              organizationId: caller.orgId,
              cleared,
              summary,
            },
          };
        } catch (error) {
          console.error(
            `${tenantLogPrefix(caller)} [clear_draft] Failed: ${sanitizeDbError(error)}`,
          );
          return toolError("Could not clear your draft order right now. Retry the call.");
        }
      },
    ),
    SCOPE_WRITE,
  );
}
