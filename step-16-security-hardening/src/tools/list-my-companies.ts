import type { McpServer } from "@modelcontextprotocol/server";
import { requireToolScope, SCOPE_READ } from "../security/scopes";
import { z } from "zod";
import { listUserCompaniesFromD1 } from "../auth/better-auth";
import { sanitizeDbError } from "../db/client";
import { TENANT_ROLES, TENANT_TIERS, tenantLogPrefix } from "../tenant/helpers";
import { getRuntimeEnv, requireReadCallerForTool, toolError } from "./context";

const listMyCompaniesInputSchema = z.strictObject({});

const companyEntrySchema = z.object({
  organizationId: z.string(),
  name: z.string(),
  slug: z.string(),
  role: z.enum(TENANT_ROLES),
  tier: z.enum(TENANT_TIERS),
  isActive: z.boolean(),
});

const listMyCompaniesOutputSchema = z.object({
  activeOrganizationId: z.string(),
  activeOrganizationName: z.string(),
  activeTier: z.enum(TENANT_TIERS),
  companies: z.array(companyEntrySchema),
  reconnectGuidance: z.string(),
  summary: z.string(),
});

const RECONNECT_GUIDANCE =
  "Each OAuth access token is permanently bound to the single company selected at connect time. To work in another company, disconnect and reconnect this MCP server in Claude or ChatGPT and choose that company on the consent screen.";

/** Registers `list_my_companies`, explaining that company switching requires reconnecting via OAuth. */
export function registerListMyCompaniesTool(server: McpServer): void {
  requireToolScope(server.registerTool(
    "list_my_companies",
    {
      title: "List My Companies",
      description:
        "List all Stockroom companies you belong to, showing your role, isolation tier ('shared' or 'enterprise'), and which company is bound to your current OAuth token. Available to all signed-in users. This tool never switches your active company—to work in another company, reconnect via OAuth.",
      inputSchema: listMyCompaniesInputSchema,
      outputSchema: listMyCompaniesOutputSchema,
      annotations: {
        title: "List My Companies",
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
      const db = getRuntimeEnv().AUTH_DB;
      if (!db) {
        return toolError(
          "Auth database binding AUTH_DB is not configured. Add AUTH_DB in wrangler.jsonc and retry.",
        );
      }

      try {
        const rows = await listUserCompaniesFromD1(db, caller.userId);
        const companies = rows.map((row) => ({
          organizationId: row.id,
          name: row.name,
          slug: row.slug,
          role: row.role,
          tier: row.tier,
          isActive: row.id === caller.orgId,
        }));

        const lines = companies.map(
          (c) =>
            `- ${c.name} (${c.organizationId}) | role: ${c.role} | tier: ${c.tier}${c.isActive ? " [ACTIVE]" : ""}`,
        );
        const summary = `You belong to ${companies.length} company(ies). Active company: "${caller.orgName}" (${caller.orgId}, role: ${caller.role}, tier: ${caller.tier}).`;

        return {
          content: [
            {
              type: "text",
              text: `${summary}\n${lines.join("\n")}\n\n${RECONNECT_GUIDANCE}`,
            },
          ],
          structuredContent: {
            activeOrganizationId: caller.orgId,
            activeOrganizationName: caller.orgName,
            activeTier: caller.tier,
            companies,
            reconnectGuidance: RECONNECT_GUIDANCE,
            summary,
          },
        };
      } catch (error) {
        console.error(
          `${tenantLogPrefix(caller)} [list_my_companies] D1 error: ${sanitizeDbError(error)}`,
        );
        return toolError(
          "Could not list your companies from D1 right now. Retry the call.",
        );
      }
    },
  ), SCOPE_READ);
}
