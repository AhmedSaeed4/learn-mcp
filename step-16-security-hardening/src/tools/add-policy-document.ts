import type { McpServer } from "@modelcontextprotocol/server";
import {
  confirmationInputFields,
  confirmationRequiredOutputSchema,
  requireConfirmation,
} from "../security/confirmations";
import { requireToolScope, SCOPE_ADMIN } from "../security/scopes";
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
  enforceWriteRateLimit,
  getRuntimeEnv,
  handleTenantToolError,
  requireAdminCallerForTool,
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
  ...confirmationInputFields,
});

/**
 * Registers admin-only `add_policy_document` to split, embed via `env.AI`, and replace a policy
 * document in one transaction. Replacing is destructive (the previous passages are deleted),
 * so — like the other Tier-A tools — it asks the user to confirm the exact document first.
 */
export function registerAddPolicyDocumentTool(server: McpServer): void {
  requireToolScope(server.registerTool(
    "add_policy_document",
    {
      title: "Add Policy Document",
      description:
        "Add or replace a sales policy document for your signed-in company. Splits the document into one passage per rule line, embeds every passage with @cf/baai/bge-m3 via Workers AI, and replaces the previous version of that documentId in a single transaction (existing passages are deleted). Requires the 'admin' role—members receive a 403 Forbidden error. Asks the user to confirm the document ID before replacing anything.",
      inputSchema: addPolicyDocumentInputSchema,
      outputSchema: z.union([
        replacePolicyDocumentOutputSchema,
        confirmationRequiredOutputSchema,
      ]),
      annotations: {
        title: "Add Policy Document",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input, ctx) => {
      const adminCheck = requireAdminCallerForTool("add_policy_document");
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

        // Confirm BEFORE the expensive embedding pass and any write: the
        // bound hash pins the exact content being replaced in, and the typed
        // documentId makes the replacement target unmistakable to the user.
        const contentBytes = new TextEncoder().encode(input.content);
        const contentDigest = await crypto.subtle.digest("SHA-256", contentBytes);
        const contentSha256 = [...new Uint8Array(contentDigest)]
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("");
        const gate = await requireConfirmation({
          caller,
          ctx,
          tool: "add_policy_document",
          boundArgs: {
            documentId: input.documentId,
            title,
            contentSha256,
          },
          summary:
            `Replace policy document "${input.documentId}" (${title}) in "${caller.orgName}" ` +
            `with the supplied ${passages.length}-passage version? The existing passages for this ` +
            `document will be deleted and replaced.`,
          typedValue: input.documentId,
          typedNoun: "the document ID exactly as shown above",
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
  ), SCOPE_ADMIN);
}
