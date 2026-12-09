import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { sanitizeDbError } from "../db/client";
import { getUserStateStub } from "../durable-objects/user-state";
import { tenantLogPrefix } from "../tenant/helpers";
import {
  getRuntimeEnv,
  requireWriteCallerForTool,
  toolError,
} from "./context";

const clearDraftInputSchema = z.strictObject({});

const clearDraftOutputSchema = z.object({
  organizationId: z.string(),
  cleared: z.boolean(),
  summary: z.string(),
});

/** Registers `clear_draft`, discarding the caller's uncommitted draft order in `UserState`. */
export function registerClearDraftTool(server: McpServer): void {
  server.registerTool(
    "clear_draft",
    {
      title: "Clear Draft Order",
      description:
        "Discard your current personal draft order from your UserState Durable Object and cancel its cleanup alarm. Does not affect orders already saved in Neon.",
      inputSchema: clearDraftInputSchema,
      outputSchema: clearDraftOutputSchema,
      annotations: {
        title: "Clear Draft Order",
        readOnlyHint: false,
        destructiveHint: true,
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

      try {
        const stub = getUserStateStub(getRuntimeEnv(), caller);
        const cleared = await stub.clearDraft();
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
  );
}
