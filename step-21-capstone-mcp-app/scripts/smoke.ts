import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { appendFile } from "node:fs/promises";
import { z } from "zod";
import { releaseOrigin, releaseWorkerNames } from "./deployment-target.ts";
import { readMcpResponse, readOnlyIdentity } from "./mcp-release-checks.ts";
import { mintReadOnlySmokeToken, SmokeAuthError } from "./smoke-auth.ts";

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

export function mcpRequest(
  mcpUrl: string,
  method: "tools/list" | "tools/call",
  params: Record<string, unknown>,
  token?: string,
  send = request,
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
  return send(mcpUrl, {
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

export async function runSmoke(
  args: string[],
  env: NodeJS.ProcessEnv,
  deps?: {
    mintToken?: typeof mintReadOnlySmokeToken;
  },
) {
  const [mode, option] = args;
  requireSmoke(
    args.length === 1 || (args.length === 2 && option === "--check-config"),
    "Invalid smoke options.",
  );
  requireSmoke(
    mode === "staging" || mode === "production",
    "Usage: npm run smoke -- staging|production",
  );
  let origin: string | undefined;
  try {
    origin = releaseOrigin(mode, env.STOCKROOM_WORKERS_DEV_SUBDOMAIN);
  } catch (error) {
    throw new SmokeError(
      error instanceof Error ? error.message : "Invalid workers.dev subdomain.",
    );
  }

  const mcpUrl = `${origin}/mcp`;
  const resourceMetadata = `${origin}/.well-known/oauth-protected-resource/mcp`;
  const issuer = `${origin}/api/auth`;

  const smokeEmail = env.STOCKROOM_SMOKE_EMAIL?.trim() ?? "";
  const smokePassword = env.STOCKROOM_SMOKE_PASSWORD ?? "";
  const hasDynamicCreds = Boolean(smokeEmail && smokePassword);
  const partialDynamicCreds =
    Boolean(smokeEmail || smokePassword) && !hasDynamicCreds;
  requireSmoke(
    !partialDynamicCreds,
    "Provide both STOCKROOM_SMOKE_EMAIL and STOCKROOM_SMOKE_PASSWORD together.",
  );

  const bootstrap = env.STOCKROOM_BOOTSTRAP_RELEASE === "true";
  requireSmoke(!env.STOCKROOM_SMOKE_TOKEN, "Static smoke tokens are prohibited.");
  requireSmoke(!bootstrap, "Bootstrap disabled.");
  requireSmoke(hasDynamicCreds, "Configure STOCKROOM_SMOKE_EMAIL and STOCKROOM_SMOKE_PASSWORD.");

  const org = env.STOCKROOM_SMOKE_ORG?.trim();
  const warehouse = env.STOCKROOM_SMOKE_WAREHOUSE?.trim();
  requireSmoke(org && warehouse, "Pin smoke company and warehouse.");
  if (option === "--check-config") {
    console.log(`${mode} smoke configuration passed.`);
    return;
  }

  const health = await json(await request(`${origin}/health`), "Health check");
  requireSmoke(
    z
      .object({
        ok: z.literal(true),
        service: z.literal(publicService),
        worker: z.literal(releaseWorkerNames[mode]),
      })
      .safeParse(health).success,
    "Health check returned an unexpected service or Worker.",
  );

  const login = await request(`${origin}/login`);
  requireSmoke(
    login.status === 200 &&
      login.headers.get("content-type")?.includes("text/html") &&
      (await login.text()).includes('id="login-form"'),
    "Sign-in page is unavailable.",
  );

  const resource = await json(
    await request(resourceMetadata),
    "OAuth protected resource discovery",
  );
  const metadata = z
    .object({ resource: z.literal(mcpUrl), authorization_servers: z.array(z.string()) })
    .safeParse(resource);
  requireSmoke(
    metadata.success && metadata.data.authorization_servers.includes(issuer),
    "Protected resource discovery returned an unexpected MCP audience or issuer.",
  );

  const authorization = await json(
    await request(`${origin}/.well-known/oauth-authorization-server`),
    "OAuth authorization server discovery",
  );
  requireSmoke(
    z
      .object({
        issuer: z.literal(issuer),
        authorization_endpoint: z.literal(`${issuer}/oauth2/authorize`),
        token_endpoint: z.literal(`${issuer}/oauth2/token`),
      })
      .safeParse(authorization).success,
    "Authorization server discovery returned unexpected endpoints.",
  );

  const challenge = await mcpRequest(mcpUrl, "tools/list", {});
  const authenticate = challenge.headers.get("www-authenticate") ?? "";
  requireSmoke(
    challenge.status === 401 &&
      /^Bearer\b/i.test(authenticate) &&
      authenticate.includes(`resource_metadata="${resourceMetadata}"`),
    "Unauthenticated /mcp did not return the expected OAuth challenge.",
  );
  await challenge.body?.cancel();

  // Mint fresh per-run read-only JWT right before calling authenticated MCP endpoints.
  let activeToken = "";
  let expected: ReturnType<typeof readOnlyIdentity> = null;
  if (hasDynamicCreds) {
    try {
      const minted = await (deps?.mintToken ?? mintReadOnlySmokeToken)({
        origin,
        email: smokeEmail,
        password: smokePassword,
        organizationId: mode === "staging" ? org : undefined,
      });
      activeToken = minted.accessToken;
      expected = readOnlyIdentity(activeToken, mcpUrl);
      requireSmoke(expected && expected.organizationId === org, "Invalid smoke identity.");
    } catch (error) {
      throw new SmokeError(
        error instanceof SmokeAuthError
          ? error.message
          : "Dynamic smoke login failed unexpectedly.",
      );
    }
  }

  if (activeToken && expected) {
    const list = await mcpResult(
      await mcpRequest(mcpUrl, "tools/list", {}, activeToken),
      "Authenticated tools/list",
    );
    const tools = z
      .object({
        result: z.object({
          tools: z.array(
            z.object({
              name: z.string(),
              annotations: z.object({ readOnlyHint: z.boolean().optional() }).optional(),
            }),
          ),
        }),
      })
      .safeParse(list);
    requireSmoke(
      tools.success &&
        tools.data.result.tools.some(
          ({ name, annotations }) => name === "who_am_i" && annotations?.readOnlyHint === true,
        ),
      "Authenticated tools/list did not expose the read-only who_am_i tool.",
    );

    requireSmoke(
      tools.data.result.tools.some(
        ({ name, annotations }) =>
          name === "list_my_warehouses" && annotations?.readOnlyHint === true,
      ),
      "The read-only list_my_warehouses tool is missing.",
    );

    const identity = await mcpResult(
      await mcpRequest(mcpUrl, "tools/call", { name: "who_am_i", arguments: {} }, activeToken),
      "Authenticated who_am_i",
    );
    requireSmoke(
      z
        .object({
          result: z.object({
            isError: z.literal(false).optional(),
            structuredContent: z.object({
              userId: z.literal(expected.userId), role: z.literal("member"),
              organizationId: z.literal(expected.organizationId),
            }),
          }),
        })
        .safeParse(identity).success,
      "Authenticated who_am_i did not match the expected user and company.",
    );

    const warehouses = await mcpResult(
      await mcpRequest(
        mcpUrl,
        "tools/call",
        { name: "list_my_warehouses", arguments: {} },
        activeToken,
      ),
      "Authenticated list_my_warehouses",
    );
    requireSmoke(
      z
        .object({
          result: z.object({
            isError: z.literal(false).optional(),
            structuredContent: z.object({
              organizationId: z.literal(expected.organizationId),
              effectiveRole: z.literal("staff"),
              warehouses: mode === "staging" ? z.array(z.object({
                code:z.literal(warehouse),active:z.literal(true),canWrite:z.literal(false),accessKind:z.literal("permanent"),
              })).length(1) : z.array(z.object({code:z.string(),active:z.literal(true)})).min(1).refine(rows=>rows.some(row=>row.code===warehouse)),
            }),
          }),
        })
        .safeParse(warehouses).success,
      "Authenticated list_my_warehouses did not return the expected company scope.",
    );
  }

  requireSmoke(activeToken && expected,"Authenticated smoke required.");
  const authResult = "Passed";
  console.log(
    `${mode} smoke passed: health, sign-in page, OAuth discovery, unauthenticated MCP challenge. Authenticated read: ${authResult}.`,
  );
  if (env.GITHUB_OUTPUT) {
    await appendFile(env.GITHUB_OUTPUT, "authenticated=" + Boolean(activeToken) + "\n");
    await appendFile(env.GITHUB_OUTPUT, `mcp_url=${mcpUrl}\n`);
  }
  if (env.GITHUB_STEP_SUMMARY) {
    await appendFile(
      env.GITHUB_STEP_SUMMARY,
      [
        `### ${mode} smoke checks`,
        "",
        `- Commit: ${env.GITHUB_SHA}`,
        `- Worker: ${releaseWorkerNames[mode]}`,
        `- MCP endpoint: ${mcpUrl}`,
        `- Token flow: Fresh OAuth 2.1 read-only login minted per job`,
        `- Checked at: ${new Date().toISOString()}`,
        "- Health, sign-in page, OAuth discovery and unauthenticated MCP challenge: Passed",
        `- Authenticated tools/list, who_am_i and list_my_warehouses: ${authResult}`,
        "",
      ].join("\n") + "\n",
    );
  }
}

if (import.meta.main) {
  runSmoke(process.argv.slice(2), process.env).catch((error: unknown) => {
    // Only emit messages created by this script. Never log response bodies, passwords, cookies, or tokens.
    console.error(error instanceof SmokeError ? error.message : "Smoke check failed unexpectedly.");
    process.exitCode = 1;
  });
}
