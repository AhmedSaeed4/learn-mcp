import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { registerAnswerBusinessQuestionTool } from "./tools/answer-business-question";
import { registerCompareDesignsTool } from "./tools/compare-designs";
import { registerDescribeSchemaTool } from "./tools/describe-schema";
import { registerListCompanyMembersTool } from "./tools/list-company-members";
import { registerWhoAmITool } from "./tools/who-am-i";

export const SERVICE_NAME = "learn-mcp-step-05";

/**
 * Builds a fresh stateless MCP server for one request.
 * Keeping server creation inside this factory ensures zero per-request state leaks across calls.
 * All `listChanged` capabilities stay disabled until per-tenant state (Durable Objects in Step 11) is added
 * so an isolate-wide notification bus can never leak mutation timing signals across companies.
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
        "Authenticated Stockroom sales analytics server backed by Neon Postgres (with Better Auth identity in D1). Tools: use who_am_i to inspect your verified user identity, company, and live role; use list_company_members (admin role required) to list members of your company; use describe_schema to inspect the 3NF sales tables (categories, customers, products, orders, order_items) and staging.flat_sales; use answer_business_question with one of ten named sales questions scoped strictly to your signed-in company; and use compare_designs to compare staging.flat_sales against the 3NF tables and reveal spreadsheet anomalies. Never attempt to pass raw SQL or company IDs.",
    },
  );

  registerWhoAmITool(server);
  registerListCompanyMembersTool(server);
  registerDescribeSchemaTool(server);
  registerAnswerBusinessQuestionTool(server);
  registerCompareDesignsTool(server);

  return server;
}

// Create the stateless handler once at module scope; it invokes `createServer` per request.
// Origin validation runs upstream in `isAllowedMcpOrigin(request, baseURL)` (supporting pinned custom domains
// via BETTER_AUTH_URL and blocking untrusted Origins with 403 before Better Auth initialization).
export const mcpHandler = createMcpHandler(() => createServer(), {
  allowedOriginHostnames: "*",
});
