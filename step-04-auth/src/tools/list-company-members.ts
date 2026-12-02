import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { TENANT_ROLES, listCompanyMembersFromD1 } from "../auth/better-auth";
import { requireCallerForTool, toolError } from "./context";

const companyMemberSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.enum(TENANT_ROLES),
  joinedAt: z.string(),
});

const listCompanyMembersInputSchema = z.object({
  limit: z
    .number()
    .int("Limit must be a whole number.")
    .min(1, "Limit must be at least 1.")
    .max(50, "Limit must be 50 or fewer.")
    .default(20)
    .describe(
      "Maximum number of company members to return (1 to 50, defaults to 20).",
    ),
});

const listCompanyMembersOutputSchema = z.object({
  organizationId: z.string(),
  organizationName: z.string(),
  members: z.array(companyMemberSchema),
  returned: z.number().int().min(0),
  total: z.number().int().min(0),
  truncated: z.boolean(),
});

/** Registers admin-only `list_company_members` returning 403-style error for `member` callers. */
export function registerListCompanyMembersTool(server: McpServer): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List Company Members",
      description:
        "List members of your active company (userId, name, email, role, joinedAt). Requires the 'admin' role—members receive a 403 Forbidden error. Does NOT return account notes or switch companies; use who_am_i for your own identity.",
      inputSchema: listCompanyMembersInputSchema,
      outputSchema: listCompanyMembersOutputSchema,
      annotations: {
        title: "List Company Members",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit }) => {
      const authResult = requireCallerForTool();
      if (!authResult.ok) {
        return authResult.response;
      }

      const { caller } = authResult;
      if (caller.role !== "admin") {
        return toolError(
          `403 Forbidden: Only company admins can call list_company_members. Your current role in "${caller.orgName}" is "${caller.role}". Use who_am_i to inspect your own identity and role.`,
        );
      }

      const db = env.AUTH_DB;
      if (!db) {
        return toolError(
          "Auth database binding AUTH_DB is not configured. Add AUTH_DB in wrangler.jsonc and retry.",
        );
      }

      try {
        const result = await listCompanyMembersFromD1(db, caller.orgId, limit);
        const payload = {
          organizationId: caller.orgId,
          organizationName: caller.orgName,
          members: result.members,
          returned: result.members.length,
          total: result.total,
          truncated: result.total > result.members.length,
        };

        const lines = result.members.map(
          (member) =>
            `- ${member.name} (${member.email}) | role: ${member.role} | userId: ${member.userId}`,
        );
        const footer = payload.truncated
          ? limit >= 50
            ? `\nShowing ${payload.returned} of ${payload.total} members (maximum 50 per call).`
            : `\nShowing ${payload.returned} of ${payload.total} members. Raise limit (max 50) to see more.`
          : "";

        return {
          content: [
            {
              type: "text",
              text: `Company "${caller.orgName}" (${caller.orgId}) has ${payload.total} member(s) (showing ${payload.returned}):\n${lines.join("\n")}${footer}`,
            },
          ],
          structuredContent: payload,
        };
      } catch {
        return toolError(
          "Could not read company members from D1 right now. Retry the call.",
        );
      }
    },
  );
}
