import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  InvitationError,
  removeCompanyMemberByEmail,
} from "../auth/better-auth";
import { sanitizeDbError } from "../db/client";
import {
  confirmationInputFields,
  confirmationRequiredOutputSchema,
  requireConfirmation,
} from "../security/confirmations";
import { requireToolScope, SCOPE_ADMIN } from "../security/scopes";
import { TENANT_ROLES, tenantLogPrefix } from "../tenant/helpers";
import {
  enforceWriteRateLimit,
  getRuntimeBaseUrl,
  getRuntimeEnv,
  requireAdminCallerForTool,
  toolError,
} from "./context";

const removeMemberInputSchema = z.strictObject({
  email: z
    .string()
    .trim()
    .email("Please provide a valid member email address.")
    .max(254, "Email must be 254 characters or fewer.")
    .describe(
      "Email address of the member to remove from your active company (use list_company_members to inspect member emails).",
    ),
  ...confirmationInputFields,
});

const removeMemberOutputSchema = z.object({
  organizationId: z.string(),
  organizationName: z.string(),
  removedEmail: z.string(),
  removedName: z.string(),
  removedRole: z.enum(TENANT_ROLES),
  summary: z.string(),
});

/** Registers admin-only `remove_member` (takes email, never userId/orgId) revoking company access immediately. */
export function registerRemoveMemberTool(server: McpServer): void {
  requireToolScope(
    server.registerTool(
      "remove_member",
      {
        title: "Remove Company Member",
        description:
          "Remove a member from your active company by email address, revoking their access on their very next MCP request. Requires the 'admin' role—members receive a 403 Forbidden error. Cannot remove the sole remaining admin. Asks the user to confirm (elicitation or confirmation token) before anyone is removed.",
        inputSchema: removeMemberInputSchema,
        outputSchema: z.union([
          removeMemberOutputSchema,
          confirmationRequiredOutputSchema,
        ]),
        annotations: {
          title: "Remove Company Member",
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async (input, ctx) => {
        const adminCheck = requireAdminCallerForTool("remove_member");
        if (!adminCheck.ok) {
          return adminCheck.response;
        }

        const { caller } = adminCheck;
        const normalizedEmail = input.email.trim().toLowerCase();
        const gate = await requireConfirmation({
          caller,
          ctx,
          tool: "remove_member",
          boundArgs: { email: normalizedEmail },
          summary: `Remove ${normalizedEmail} from "${caller.orgName}"? Their access to this company ends on their next call; restoring it needs a new invitation.`,
          typedValue: normalizedEmail,
          typedNoun: "the member email exactly as shown above",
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

        const runtimeEnv = getRuntimeEnv();
        const baseURL = getRuntimeBaseUrl();

        try {
          const removed = await removeCompanyMemberByEmail(
            runtimeEnv,
            baseURL,
            caller,
            normalizedEmail,
          );
        const summary = `Removed ${removed.removedName} (${removed.removedEmail}, role: ${removed.removedRole}) from "${caller.orgName}". Their access to this company is revoked immediately.`;

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: {
            organizationId: caller.orgId,
            organizationName: caller.orgName,
            removedEmail: removed.removedEmail,
            removedName: removed.removedName,
            removedRole: removed.removedRole,
            summary,
          },
        };
      } catch (error) {
        if (error instanceof InvitationError) {
          return toolError(error.message);
        }
        console.error(
          `${tenantLogPrefix(caller)} [remove_member] Failed: ${sanitizeDbError(error)}`,
        );
          return toolError(
            "Could not remove company member right now. Retry the call.",
          );
        }
      },
    ),
    SCOPE_ADMIN,
  );
}
