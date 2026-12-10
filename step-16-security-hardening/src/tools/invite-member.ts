import type { McpServer } from "@modelcontextprotocol/server";
import { requireToolScope, SCOPE_ADMIN } from "../security/scopes";
import { z } from "zod";
import {
  InvitationError,
  createCompanyInvitation,
} from "../auth/better-auth";
import { sanitizeDbError } from "../db/client";
import { TENANT_ROLES, tenantLogPrefix } from "../tenant/helpers";
import {
  getRuntimeBaseUrl,
  getRuntimeEnv,
  requireAdminWriteCallerForTool,
  toolError,
} from "./context";

const inviteMemberInputSchema = z.strictObject({
  email: z
    .string()
    .trim()
    .email("Please provide a valid email address.")
    .max(254, "Email must be 254 characters or fewer.")
    .describe("Email address of the person to invite to your company."),
  role: z
    .enum(TENANT_ROLES)
    .default("member")
    .describe("Role to assign upon acceptance ('member' or 'admin', defaults to 'member')."),
});

const inviteMemberOutputSchema = z.object({
  invitationId: z.string(),
  organizationId: z.string(),
  organizationName: z.string(),
  email: z.string(),
  role: z.enum(TENANT_ROLES),
  status: z.string(),
  expiresAt: z.string(),
  acceptPath: z.string(),
  acceptUrl: z.string(),
  emailSent: z.boolean(),
  summary: z.string(),
});

/** Registers admin-only `invite_member` using Better Auth's organization adapter (sends no email). */
export function registerInviteMemberTool(server: McpServer): void {
  requireToolScope(server.registerTool(
    "invite_member",
    {
      title: "Invite Company Member",
      description:
        "Create a pending invitation for an email address to join your active company with role 'member' or 'admin'. Requires the 'admin' role—members receive a 403 Forbidden error. Sends no outbound email: share the returned acceptUrl so the invitee can accept while signed in with a verified matching email.",
      inputSchema: inviteMemberInputSchema,
      outputSchema: inviteMemberOutputSchema,
      annotations: {
        title: "Invite Company Member",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ email, role }) => {
      const adminCheck = await requireAdminWriteCallerForTool("invite_member");
      if (!adminCheck.ok) {
        return adminCheck.response;
      }

      const { caller } = adminCheck;
      const runtimeEnv = getRuntimeEnv();
      const baseURL = getRuntimeBaseUrl();

      try {
        const invitation = await createCompanyInvitation(
          runtimeEnv,
          baseURL,
          caller,
          { email, role },
        );
        const acceptPath = `/invitations?id=${encodeURIComponent(invitation.id)}`;
        const acceptUrl = `${baseURL.replace(/\/+$/, "")}${acceptPath}`;
        const summary = `Created pending ${invitation.role} invitation ${invitation.id} for ${invitation.email} in "${caller.orgName}" (expires ${invitation.expiresAt}). No email was sent; share ${acceptUrl} so the invitee can sign in with a verified account for ${invitation.email} and accept.`;

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: {
            invitationId: invitation.id,
            organizationId: invitation.organizationId,
            organizationName: invitation.organizationName,
            email: invitation.email,
            role: invitation.role,
            status: invitation.status,
            expiresAt: invitation.expiresAt,
            acceptPath,
            acceptUrl,
            emailSent: false,
            summary,
          },
        };
      } catch (error) {
        if (error instanceof InvitationError) {
          return toolError(error.message);
        }
        console.error(
          `${tenantLogPrefix(caller)} [invite_member] Failed: ${sanitizeDbError(error)}`,
        );
        return toolError(
          "Could not create company invitation right now. Retry the call.",
        );
      }
    },
  ), SCOPE_ADMIN);
}
