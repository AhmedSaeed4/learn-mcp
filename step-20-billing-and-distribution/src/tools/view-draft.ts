import { logDiagnostic } from "../telemetry/diagnostics";
import type { McpServer } from "@modelcontextprotocol/server";
import { requireToolScope, SCOPE_READ } from "../security/scopes";
import { z } from "zod";
import { getUserStateStub } from "../durable-objects/user-state";
import { getRuntimeEnv, requireReadCallerForTool, toolError } from "./context";
import { buildDraftStateOutput, draftStateOutputSchema } from "./draft-shared";

const viewDraftInputSchema = z.strictObject({});

/** Registers read-only `view_draft`, returning the caller's current `UserState` draft order. */
export function registerViewDraftTool(server: McpServer): void {
  requireToolScope(server.registerTool(
    "view_draft",
    {
      title: "View Draft Order",
      description:
        "View your current personal draft order stored in your UserState Durable Object (customerId, items, quantities, status, and expiration time). Does not consume the write rate limit.",
      inputSchema: viewDraftInputSchema,
      outputSchema: draftStateOutputSchema,
      annotations: {
        title: "View Draft Order",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const authResult = await requireReadCallerForTool();
      if (!authResult.ok) {
        return authResult.response;
      }
      const { caller } = authResult;

      try {
        const stub = getUserStateStub(getRuntimeEnv(), caller);
        const draft = await stub.getDraft();
        const payload = buildDraftStateOutput(caller.orgId, draft);
        return {
          content: [{ type: "text", text: payload.summary }],
          structuredContent: payload,
        };
      } catch (error) {
        logDiagnostic("error", "draft.view_failed", error, caller.requestId);
        return toolError("Could not read your draft order right now. Retry the call.");
      }
    },
  ), SCOPE_READ);
}
