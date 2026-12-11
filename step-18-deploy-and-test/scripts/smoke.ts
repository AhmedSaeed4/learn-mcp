import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { appendFile } from "node:fs/promises";
import { z } from "zod";
import { releaseWorkerNames, workersDevOrigin } from "./deployment-target.ts";
import { isReadOnlyBearerToken, readMcpResponse } from "./mcp-release-checks.ts";

const protocolVersion = "2026-07-28";
const publicService = releaseWorkerNames.production;

class SmokeError extends Error {}

function requireSmoke(condition: unknown, message: string): asserts condition {
  if (!condition) throw new SmokeError(message);
}

async function request(url: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await fetch(url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new SmokeError("Smoke request failed or timed out.");
  }
}

async function json(response: Response, label: string): Promise<unknown> {
  requireSmoke(response.ok, `${label} returned HTTP ${response.status}.`);
  try {
    return await response.json();
  } catch {
    throw new SmokeError(`${label} returned invalid JSON.`);
  }
}

async function mcpResult(response: Response, label: string): Promise<unknown> {
  requireSmoke(response.ok, `${label} returned HTTP ${response.status}.`);
  try {
    return await readMcpResponse(response, 1);
  } catch {
    throw new SmokeError(`${label} returned an invalid MCP reply.`);
  }
}

function mcpRequest(
  mcpUrl: string,
  method: "tools/list" | "tools/call",
  params: Record<string, unknown>,
  token?: string,
): Promise<Response> {
  const headers = new Headers({
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "Mcp-Protocol-Version": protocolVersion,
    "Mcp-Method": method,
  });
  if (method === "tools/call" && typeof params.name === "string") {
    headers.set("Mcp-Name", params.name);
  }
  if (token) headers.set("Authorization", `Bearer ${token}`);
  return request(mcpUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          [PROTOCOL_VERSION_META_KEY]: protocolVersion,
          [CLIENT_INFO_META_KEY]: { name: "stockroom-smoke", version: "1.0.0" },
          [CLIENT_CAPABILITIES_META_KEY]: {},
        },
      },
    }),
  });
}

async function main() {
  const mode = process.argv[2];
  requireSmoke(mode === "staging" || mode === "production", "Usage: npm run smoke -- staging|production");
  let origin: string | undefined;
  try {
    origin = workersDevOrigin(releaseWorkerNames[mode]);
  } catch (error) {
    throw new SmokeError(error instanceof Error ? error.message : "Invalid workers.dev subdomain.");
  }
  requireSmoke(origin, "Set STOCKROOM_WORKERS_DEV_SUBDOMAIN for smoke checks.");
  const mcpUrl = `${origin}/mcp`;
  const resourceMetadata = `${origin}/.well-known/oauth-protected-resource/mcp`;
  const issuer = `${origin}/api/auth`;
  const token = process.env.STOCKROOM_SMOKE_TOKEN;
  const bootstrap = mode === "production" && process.env.STOCKROOM_BOOTSTRAP_RELEASE === "true";
  requireSmoke(mode !== "production" || token || bootstrap,
    "Set STOCKROOM_SMOKE_TOKEN in the production environment.");
  if (token) {
    requireSmoke(isReadOnlyBearerToken(token, mcpUrl),
      "Configure an unexpired read-only bearer JWT for this MCP URL without whitespace or a DPoP sender constraint.");
  }
  if (process.argv[3] === "--check-config") {
    console.log(`${mode} smoke configuration passed.`);
    return;
  }

  const health = await json(await request(`${origin}/health`), "Health check");
  requireSmoke(z.object({
    ok: z.literal(true), service: z.literal(publicService), worker: z.literal(releaseWorkerNames[mode]),
  }).safeParse(health).success, "Health check returned an unexpected service or Worker.");

  const resource = await json(await request(resourceMetadata), "OAuth protected resource discovery");
  const metadata = z.object({ resource: z.literal(mcpUrl), authorization_servers: z.array(z.string()) })
    .safeParse(resource);
  requireSmoke(metadata.success && metadata.data.authorization_servers.includes(issuer),
    "Protected resource discovery returned an unexpected MCP audience or issuer.");

  const authorization = await json(
    await request(`${origin}/.well-known/oauth-authorization-server`),
    "OAuth authorization server discovery",
  );
  requireSmoke(z.object({
    issuer: z.literal(issuer),
    authorization_endpoint: z.literal(`${issuer}/oauth2/authorize`),
    token_endpoint: z.literal(`${issuer}/oauth2/token`),
  }).safeParse(authorization).success, "Authorization server discovery returned unexpected endpoints.");

  const challenge = await mcpRequest(mcpUrl, "tools/list", {});
  const authenticate = challenge.headers.get("www-authenticate") ?? "";
  requireSmoke(challenge.status === 401 && /^Bearer\b/i.test(authenticate) &&
    authenticate.includes(`resource_metadata="${resourceMetadata}"`),
    "Unauthenticated /mcp did not return the expected OAuth challenge.");
  await challenge.body?.cancel();

  if (token) {
    const list = await mcpResult(await mcpRequest(mcpUrl, "tools/list", {}, token), "Authenticated tools/list");
    const tools = z.object({
      result: z.object({ tools: z.array(z.object({
        name: z.string(),
        annotations: z.object({ readOnlyHint: z.boolean().optional() }).optional(),
      })) }),
    }).safeParse(list);
    requireSmoke(tools.success && tools.data.result.tools.some(
      ({ name, annotations }) => name === "who_am_i" && annotations?.readOnlyHint === true,
    ), "Authenticated tools/list did not expose the read-only who_am_i tool.");

    const identity = await mcpResult(
      await mcpRequest(mcpUrl, "tools/call", { name: "who_am_i", arguments: {} }, token),
      "Authenticated who_am_i",
    );
    requireSmoke(z.object({
      result: z.object({
        isError: z.literal(false).optional(),
        structuredContent: z.object({ organizationId: z.string().min(1) }),
      }),
    }).safeParse(identity).success, "Authenticated who_am_i did not return a company identity.");
  }

  let authResult = "Skipped (staging smoke token unset)";
  if (token) authResult = "Passed";
  else if (bootstrap) authResult = "Pending (approved production bootstrap)";

  console.log(`${mode} smoke passed: health, OAuth discovery, unauthenticated MCP challenge. Authenticated read: ${authResult}.`);
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(process.env.GITHUB_OUTPUT, `mcp_url=${mcpUrl}\n`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, [
      `### ${mode} smoke checks`,
      "",
      `- Commit: ${process.env.GITHUB_SHA}`,
      `- Worker: ${releaseWorkerNames[mode]}`,
      `- MCP endpoint: ${mcpUrl}`,
      `- Checked at: ${new Date().toISOString()}`,
      "- Health, OAuth discovery and unauthenticated MCP challenge: Passed",
      `- Authenticated tools/list and who_am_i: ${authResult}`,
      "",
    ].join("\n") + "\n");
  }
}

main().catch((error: unknown) => {
  // Only emit messages created by this script. Never log response bodies or headers.
  console.error(error instanceof SmokeError ? error.message : "Smoke check failed unexpectedly.");
  process.exitCode = 1;
});
