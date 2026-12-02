import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { TENANT_ROLES } from "../auth/better-auth";
import { requireCallerForTool } from "./context";

const whoAmIInputSchema = z.object({});

const whoAmIOutputSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  organizationId: z.string(),
  organizationName: z.string(),
  role: z.enum(TENANT_ROLES),
});

/** Registers `who_am_i` for inspecting the caller's verified identity, company, and live D1 role. */
export function registerWhoAmITool(server: McpServer): void {
  server.registerTool(
    "who_am_i",
    {
      title: "Identify Current Caller",
      description:
        "Return your verified Stockroom identity (userId, name, email), active company (organizationId, organizationName), and live company role ('admin' or 'member'). Available to all signed-in users. Does NOT list other company members—use list_company_members for that (admin only).",
      inputSchema: whoAmIInputSchema,
      outputSchema: whoAmIOutputSchema,
      annotations: {
        title: "Identify Current Caller",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const authResult = requireCallerForTool();
      if (!authResult.ok) {
        return authResult.response;
      }

      const { caller } = authResult;
      const profile = {
        userId: caller.userId,
        name: caller.name,
        email: caller.email,
        organizationId: caller.orgId,
        organizationName: caller.orgName,
        role: caller.role,
      };

      return {
        content: [
          {
            type: "text",
            text: `Signed in as ${caller.name} (${caller.email}, userId: ${caller.userId}) in company "${caller.orgName}" (${caller.orgId}) with role "${caller.role}".`,
          },
        ],
        structuredContent: profile,
      };
    },
  );
}
