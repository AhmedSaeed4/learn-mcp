import type { McpServer } from "@modelcontextprotocol/server";
import { requireToolScope, SCOPE_READ } from "../security/scopes";
import { z } from "zod";
import {
  getImportStatusForUser,
  getImportStatusOutputSchema,
  importIdSchema,
} from "../queues/order-imports";
import { withTenantDb } from "../tenant/router";
import {
  getRuntimeEnv,
  handleTenantToolError,
  requireReadCallerForTool,
  toolError,
} from "./context";

const getImportStatusInputSchema = z.strictObject({
  importId: z
    .string()
    .trim()
    .min(1, "importId cannot be empty.")
    .max(64, "importId must be 64 characters or fewer.")
    .describe("Import ID returned by bulk_import_orders (e.g. 'IMP-...')."),
});

/**
 * Registers read-only `get_import_status` returning rows done, summarized per-row failures,
 * and completion/refusal status strictly for the signed-in user's own imports in their active company.
 */
export function registerGetImportStatusTool(server: McpServer): void {
  requireToolScope(server.registerTool(
    "get_import_status",
    {
      title: "Get Import Status",
      description:
        "Check the progress of a bulk_import_orders job you started in your active company, returning rows done, rows failed, summarized failure reasons, and whether the import has finished.",
      inputSchema: getImportStatusInputSchema,
      outputSchema: getImportStatusOutputSchema,
      annotations: {
        title: "Get Import Status",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ importId }) => {
      const authResult = await requireReadCallerForTool();
      if (!authResult.ok) {
        return authResult.response;
      }
      const { caller } = authResult;
      const parsedId = importIdSchema.safeParse(importId);
      if (!parsedId.success) {
        return toolError(
          parsedId.error.issues[0]?.message ?? "Invalid importId format.",
        );
      }

      try {
        const result = await withTenantDb(getRuntimeEnv(), caller, (tx) =>
          getImportStatusForUser(tx, caller.orgId, caller.userId, parsedId.data),
        );
        if (!result) {
          return toolError(`Import "${parsedId.data}" was not found.`);
        }

        const lines = [result.summary];
        if (result.failureDetails.length > 0) {
          lines.push("Sample failed rows:");
          for (const item of result.failureDetails) {
            lines.push(`  - Row ${item.rowNumber} (${item.status}): ${item.reason}`);
          }
        }

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: { ...result },
        };
      } catch (error) {
        return handleTenantToolError(
          caller,
          "get_import_status",
          "Could not read import status from Neon Postgres right now.",
          error,
        );
      }
    },
  ), SCOPE_READ);
}
