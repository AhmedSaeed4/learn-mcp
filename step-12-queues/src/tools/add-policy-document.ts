import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  MAX_POLICY_DOCUMENT_CHARS,
  extractPolicyTitle,
  policyDocumentIdSchema,
  policyTitleSchema,
  replacePolicyDocumentInDb,
  replacePolicyDocumentOutputSchema,
  splitPolicyIntoPassages,
} from "../db/policies";
import { embedBatch } from "../embeddings/embedder";
import type { RuntimeAuthEnv } from "../env";
import { withTenantDb } from "../tenant/router";
import {
  getRuntimeEnv,
  handleTenantToolError,
  requireAdminWriteCallerForTool,
} from "./context";

const addPolicyDocumentInputSchema = z.strictObject({
  documentId: policyDocumentIdSchema.describe(
    "Policy document identifier (e.g. 'discounts.md' or 'shipping-policy.md'). Replacing an existing documentId overwrites its prior passages atomically.",
  ),
  title: policyTitleSchema
    .optional()
    .describe(
      "Optional human-readable document title. Defaults to the document's first '# Heading' or documentId.",
    ),
  content: z
    .string()
    .trim()
    .min(1, "Policy document content cannot be empty.")
    .max(
      MAX_POLICY_DOCUMENT_CHARS,
      `Policy document is too large (maximum is ${MAX_POLICY_DOCUMENT_CHARS} characters).`,
    )
    .describe(
      "Markdown or plain-text policy document with one numbered or line-separated rule per line.",
    ),
});

/** Registers admin-only `add_policy_document` to split, embed via `env.AI`, and replace a policy document in one transaction. */
export function registerAddPolicyDocumentTool(server: McpServer): void {
  server.registerTool(
    "add_policy_document",
    {
      title: "Add Policy Document",
      description:
        "Add or replace a sales policy document for your signed-in company. Splits the document into one passage per rule line, embeds every passage with @cf/baai/bge-m3 via Workers AI, and replaces the previous version of that documentId in a single transaction. Requires the 'admin' role—members receive a 403 Forbidden error.",
      inputSchema: addPolicyDocumentInputSchema,
      outputSchema: replacePolicyDocumentOutputSchema,
      annotations: {
        title: "Add Policy Document",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      const adminCheck = await requireAdminWriteCallerForTool("add_policy_document");
      if (!adminCheck.ok) {
        return adminCheck.response;
      }

      const caller = adminCheck.caller;
      const runtimeEnv = getRuntimeEnv() as RuntimeAuthEnv;

      try {
        const passages = splitPolicyIntoPassages(input.content);
        const title =
          input.title?.trim() ||
          extractPolicyTitle(input.content, input.documentId);

        const vectors = await embedBatch(
          runtimeEnv,
          passages.map((p) => p.content),
        );

        const embeddedPassages = passages.map((p, idx) => ({
          ...p,
          embedding: vectors[idx]!,
        }));

        const result = await withTenantDb(runtimeEnv, caller, (tx) =>
          replacePolicyDocumentInDb(tx, caller.orgId, {
            documentId: input.documentId,
            title,
            passages: embeddedPassages,
          }),
        );

        return {
          content: [{ type: "text", text: result.summary }],
          structuredContent: { ...result },
        };
      } catch (error) {
        return handleTenantToolError(
          caller,
          "add_policy_document",
          "Could not save policy document right now.",
          error,
        );
      }
    },
  );
}
