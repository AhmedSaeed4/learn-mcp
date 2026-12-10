import type { McpServer } from "@modelcontextprotocol/server";
import { requireToolScope, SCOPE_READ } from "../security/scopes";
import { z } from "zod";
import { TENANT_ROLES, TENANT_TIERS } from "../tenant/helpers";
import { requireReadCallerForTool } from "./context";

const whoAmIInputSchema = z.strictObject({});

const whoAmIOutputSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  organizationId: z.string(),
  organizationName: z.string(),
  role: z.enum(TENANT_ROLES),
  tier: z.enum(TENANT_TIERS),
});

/** Registers `who_am_i` for inspecting the caller's verified identity, company, role, and isolation tier. */
export function registerWhoAmITool(server: McpServer): void {
  requireToolScope(server.registerTool(
    "who_am_i",
    {
      title: "Identify Current Caller",
      description:
        "Return your verified Stockroom identity (userId, name, email), active company (organizationId, organizationName), live company role ('admin' or 'member'), and isolation tier ('shared' or 'enterprise'). Available to all signed-in users. Does NOT list other companies (use list_my_companies) or company staff (use list_company_members).",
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
      const authResult = await requireReadCallerForTool();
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
        tier: caller.tier,
      };

      return {
        content: [
          {
            type: "text",
            text: `Signed in as ${caller.name} (${caller.email}, userId: ${caller.userId}) in company "${caller.orgName}" (${caller.orgId}) with role "${caller.role}" on "${caller.tier}" tier.`,
          },
        ],
        structuredContent: profile,
      };
    },
  ), SCOPE_READ);
}
