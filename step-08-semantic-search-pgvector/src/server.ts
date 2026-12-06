import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { registerCompanyResources } from "./resources/company-resources";
import { registerAddPolicyDocumentTool } from "./tools/add-policy-document";
import { registerCreateOrderTool } from "./tools/create-order";
import { registerFindProductsTool } from "./tools/find-products";
import { registerGetCompanySettingsTool } from "./tools/get-company-settings";
import { registerGetSalesSummaryTool } from "./tools/get-sales-summary";
import { registerInviteMemberTool } from "./tools/invite-member";
import { registerListCompanyMembersTool } from "./tools/list-company-members";
import { registerListMyCompaniesTool } from "./tools/list-my-companies";
import { registerListOrdersTool } from "./tools/list-orders";
import { registerRemoveMemberTool } from "./tools/remove-member";
import { registerSearchSalesPolicyTool } from "./tools/search-sales-policy";
import { registerUpdateCompanySettingsTool } from "./tools/update-company-settings";
import { registerWhoAmITool } from "./tools/who-am-i";

export const SERVICE_NAME = "learn-mcp-step-08";

/**
 * Builds a fresh stateless MCP server for one request.
 * Keeping server creation inside this factory ensures zero per-request state leaks across calls.
 */
export function createServer(): McpServer {
  const server = new McpServer(
    {
      name: SERVICE_NAME,
      version: "0.1.0",
    },
    {
      capabilities: {
        tools: { listChanged: false },
        resources: { subscribe: false, listChanged: false },
      },
      instructions:
        "Multi-tenant Stockroom sales server backed by Cloudflare Hyperdrive (shared Neon Postgres with forced RLS + dedicated enterprise database, plus pgvector semantic search), Workers AI (@cf/baai/bge-m3), Workers KV tenant-scoped settings cache, and Better Auth in D1. Identity & company tools: who_am_i, list_my_companies, get_company_settings, update_company_settings (admin), list_company_members (admin), invite_member (admin), remove_member (admin). Sales & search tools: list_orders, get_sales_summary, create_order, search_sales_policy (cite documentId and line, or say policies don't cover it when abstained), find_products, add_policy_document (admin). Tenant-scoped resources: stockroom://company/profile and stockroom://orders/{orderId}. Tokens speak for one company; reconnect via OAuth to switch companies, and never pass org_id or user_id.",
    },
  );

  registerWhoAmITool(server);
  registerListMyCompaniesTool(server);
  registerGetCompanySettingsTool(server);
  registerUpdateCompanySettingsTool(server);
  registerListCompanyMembersTool(server);
  registerInviteMemberTool(server);
  registerRemoveMemberTool(server);
  registerListOrdersTool(server);
  registerGetSalesSummaryTool(server);
  registerCreateOrderTool(server);
  registerSearchSalesPolicyTool(server);
  registerFindProductsTool(server);
  registerAddPolicyDocumentTool(server);
  registerCompanyResources(server);

  return server;
}

export const mcpHandler = createMcpHandler(() => createServer(), {
  allowedOriginHostnames: "*",
});
