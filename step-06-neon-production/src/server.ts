import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { registerCreateOrderTool } from "./tools/create-order";
import { registerGetSalesSummaryTool } from "./tools/get-sales-summary";
import { registerListCompanyMembersTool } from "./tools/list-company-members";
import { registerListOrdersTool } from "./tools/list-orders";
import { registerWhoAmITool } from "./tools/who-am-i";

export const SERVICE_NAME = "learn-mcp-step-06";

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
      },
      instructions:
        "Production-hardened Stockroom sales server backed by Cloudflare Hyperdrive, Neon Postgres with forced row-level security, and Better Auth in D1. Tools: use who_am_i to inspect your verified identity, company, and live role; use list_company_members (admin only) to list company staff; use list_orders with optional filters and cursor pagination to browse orders; use get_sales_summary to inspect totals by month, product, or customer; and use create_order to record a validated multi-line order in one transaction (unit prices are copied automatically from current catalog prices). Never attempt to pass raw SQL or company IDs.",
    },
  );

  registerWhoAmITool(server);
  registerListCompanyMembersTool(server);
  registerListOrdersTool(server);
  registerGetSalesSummaryTool(server);
  registerCreateOrderTool(server);

  return server;
}

export const mcpHandler = createMcpHandler(() => createServer(), {
  allowedOriginHostnames: "*",
});
