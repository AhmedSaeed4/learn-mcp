import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;

/** Builds a trimmed, single-line string schema with length bounds and no control characters. */
function singleLineString(fieldLabel: string, maxLength: number) {
  return z
    .string()
    .trim()
    .min(1, `${fieldLabel} must not be empty.`)
    .max(maxLength, `${fieldLabel} must be ${maxLength} characters or fewer.`)
    .refine(
      (value) => !CONTROL_CHAR_PATTERN.test(value),
      `${fieldLabel} must be a single line without control characters.`,
    );
}

const greetInputSchema = z.object({
  name: singleLineString("Name", 100).describe(
    "The name of the person to greet (1 to 100 characters).",
  ),
});

const greetOutputSchema = z.object({
  greeting: z.string(),
  name: z.string(),
});

const getTimeInputSchema = z.object({
  timezone: singleLineString("Timezone", 64)
    .optional()
    .describe(
      "Optional IANA timezone name (for example 'UTC', 'Asia/Karachi', or 'America/New_York'). Defaults to 'UTC'.",
    ),
});

const getTimeOutputSchema = z.object({
  timezone: z.string(),
  iso: z.string(),
  formatted: z.string(),
});

/** Registers the read-only `greet` tool on a per-request server instance. */
function registerGreetTool(server: McpServer): void {
  server.registerTool(
    "greet",
    {
      title: "Greet Person",
      description:
        "Return a friendly greeting for a person's name. Does not save user data or read accounts; use `get_time` when asked for the current date or time.",
      inputSchema: greetInputSchema,
      outputSchema: greetOutputSchema,
      annotations: {
        title: "Greet Person",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const output = {
        greeting: `Hello, ${name}! Welcome to Stockroom.`,
        name,
      };
      return {
        content: [{ type: "text", text: output.greeting }],
        structuredContent: output,
      };
    },
  );
}

/** Registers the read-only `get_time` tool on a per-request server instance. */
function registerGetTimeTool(server: McpServer): void {
  server.registerTool(
    "get_time",
    {
      title: "Get Current Time",
      description:
        "Return the current date and time for an optional IANA timezone (defaults to 'UTC'). Use standard zone names such as 'Asia/Karachi' or 'America/New_York'. Does not greet people; use `greet` for greetings.",
      inputSchema: getTimeInputSchema,
      outputSchema: getTimeOutputSchema,
      annotations: {
        title: "Get Current Time",
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const requestedTimezone = timezone ?? "UTC";

      let formatter: Intl.DateTimeFormat;
      try {
        formatter = new Intl.DateTimeFormat("en-US", {
          timeZone: requestedTimezone,
          dateStyle: "full",
          timeStyle: "long",
        });
      } catch {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Invalid IANA timezone "${requestedTimezone}". Provide a valid IANA timezone such as "UTC", "Asia/Karachi", or "America/New_York", or omit timezone to use "UTC".`,
            },
          ],
        };
      }

      const now = new Date();
      const canonicalTimezone = formatter.resolvedOptions().timeZone;
      const output = {
        timezone: canonicalTimezone,
        iso: now.toISOString(),
        formatted: formatter.format(now),
      };

      return {
        content: [
          {
            type: "text",
            text: `Current time in ${output.timezone}: ${output.formatted} (${output.iso})`,
          },
        ],
        structuredContent: output,
      };
    },
  );
}

/**
 * Builds a fresh stateless MCP server for one request.
 * Keeping server creation inside this factory ensures zero per-request state leaks across calls.
 */
function createServer(): McpServer {
  const server = new McpServer(
    {
      name: "learn-mcp-step-01",
      version: "0.1.0",
    },
    {
      instructions:
        "Stockroom Step 01 demo server exposing greeting (`greet`) and current-time (`get_time`) tools.",
    },
  );

  registerGreetTool(server);
  registerGetTimeTool(server);

  return server;
}

// Create the stateless handler once at module scope; it invokes `createServer` per request.
const mcpHandler = createMcpHandler(createServer);

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return Promise.resolve(
        Response.json({
          ok: true,
          service: "learn-mcp-step-01",
        }),
      );
    }

    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
