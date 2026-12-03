import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  SUBSCRIPTION_ID_META_KEY,
} from "@modelcontextprotocol/server";
import { symmetricDecrypt } from "better-auth/crypto";
import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "../src/auth/better-auth";
import {
  DbConfigError,
  type PgClientLike,
  normalizeDatabaseUrl,
  sanitizeDbError,
  withPgClient,
} from "../src/db/client";
import {
  BUSINESS_QUESTIONS,
  COMPARE_FOCUSES,
  answerBusinessQuestion,
  compareDesignsForCompany,
} from "../src/db/queries";
import { DEMO_ORG_ID, seedCompanySalesData } from "../src/db/seed";
import { createWorkerHandler, worker } from "../src/index";
import { assertTestBranchMarker } from "./neon-guard";

const MODERN_PROTOCOL_VERSION = "2026-07-28";
const BASE_URL = "https://example.com";

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

interface ToolCallResult {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}

interface ListedTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

interface JsonRpcNotificationMessage {
  jsonrpc: string;
  method: string;
  params?: Record<string, unknown>;
}

interface AuthTokenSession {
  accessToken: string;
  refreshToken: string;
  clientId: string;
  redirectUri: string;
  userId: string;
  orgId: string;
  email: string;
  name: string;
  cookieHeader: string;
  consentHtml?: string;
}

function withTestEnvOverrides(overrides: {
  BETTER_AUTH_SECRET?: string;
  BETTER_AUTH_URL?: string;
  DATABASE_URL?: string;
}): Env {
  return { ...env, ...overrides } as Env;
}

function createMockExecutionContext(): ExecutionContext {
  return {
    waitUntil() {},
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;
}

async function invokeWorker(
  handler: ExportedHandler<Env>,
  request: Request,
  workerEnv: Env = env,
): Promise<Response> {
  if (!handler.fetch) {
    throw new Error("Worker handler does not define fetch");
  }
  return await handler.fetch(
    request as Request<unknown, IncomingRequestCfProperties<unknown>>,
    workerEnv,
    createMockExecutionContext(),
  );
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

async function createPkcePair(): Promise<{
  verifier: string;
  challenge: string;
}> {
  const randomBytes = crypto.getRandomValues(new Uint8Array(32));
  const verifier = toBase64Url(randomBytes);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return {
    verifier,
    challenge: toBase64Url(new Uint8Array(digest)),
  };
}

function extractCookiesFromResponse(response: Response): string {
  const headers = response.headers as Headers & {
    getSetCookie?: () => string[];
  };
  const setCookies =
    typeof headers.getSetCookie === "function"
      ? headers.getSetCookie()
      : (() => {
          const single = response.headers.get("set-cookie");
          return single ? [single] : [];
        })();

  return setCookies
    .map((cookie) => cookie.split(";")[0]?.trim())
    .filter((pair): pair is string => Boolean(pair))
    .join("; ");
}

function buildSignedOAuthQuery(search: string): string {
  const params = new URLSearchParams(search);
  const signedParamNames = new Set(params.getAll("ba_param"));
  const signed = new URLSearchParams();
  for (const [key, value] of params.entries()) {
    if (key === "sig" || key === "ba_param" || signedParamNames.has(key)) {
      signed.append(key, value);
    }
  }
  return signed.toString();
}

async function mintRealSignedJwtFromD1Jwks(
  payloadOverrides: Record<string, unknown>,
): Promise<string> {
  // Ensure Better Auth has initialized an active JWKS keypair in D1.
  const jwksRes = await exports.default.fetch(`${BASE_URL}/api/auth/jwks`);
  expect(jwksRes.status).toBe(200);

  const keyRow = await env.AUTH_DB.prepare(
    'SELECT "id", "privateKey", "alg" FROM "jwks" ORDER BY "createdAt" DESC LIMIT 1',
  ).first<{ id: string; privateKey: string; alg: string | null }>();
  expect(keyRow).toBeTruthy();

  const authCtx = await createAuth(env, BASE_URL).$context;
  const decryptedJwk = await symmetricDecrypt({
    key: authCtx.secretConfig,
    data: JSON.parse(keyRow!.privateKey),
  });
  const privateJwk = JSON.parse(decryptedJwk) as JsonWebKey;
  const alg = keyRow!.alg ?? "EdDSA";

  const headerB64 = toBase64Url(
    new TextEncoder().encode(
      JSON.stringify({ typ: "application/at+jwt", alg, kid: keyRow!.id }),
    ),
  );
  const payloadB64 = toBase64Url(
    new TextEncoder().encode(JSON.stringify(payloadOverrides)),
  );
  const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);

  let signatureBytes: ArrayBuffer;
  if (alg === "EdDSA") {
    const signingKey = await crypto.subtle.importKey(
      "jwk",
      privateJwk,
      { name: "Ed25519" },
      false,
      ["sign"],
    );
    signatureBytes = await crypto.subtle.sign("Ed25519", signingKey, signingInput);
  } else if (alg === "ES256") {
    const signingKey = await crypto.subtle.importKey(
      "jwk",
      privateJwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    );
    signatureBytes = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      signingKey,
      signingInput,
    );
  } else {
    throw new Error(`Unsupported test JWKS signing alg: ${alg}`);
  }

  return `${headerB64}.${payloadB64}.${toBase64Url(new Uint8Array(signatureBytes))}`;
}

async function registerDcrClient(
  fetchFn: (req: Request) => Promise<Response>,
  options: {
    clientName: string;
    redirectUri: string;
    clientUri?: string;
  },
): Promise<{ clientId: string }> {
  const response = await fetchFn(
    new Request(`${BASE_URL}/api/auth/oauth2/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: options.clientName,
        redirect_uris: [options.redirectUri],
        ...(options.clientUri ? { client_uri: options.clientUri } : {}),
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    }),
  );
  expect(response.status, await response.clone().text()).toBe(201);
  const data = (await response.json()) as { client_id: string };
  expect(data.client_id).toBeTruthy();
  return { clientId: data.client_id };
}

async function signUpAndIssueMcpToken(options: {
  name: string;
  email: string;
  password?: string;
  companyName?: string;
  clientId?: string;
  redirectUri?: string;
  fetchFn?: (req: Request) => Promise<Response>;
}): Promise<AuthTokenSession> {
  const fetchFn =
    options.fetchFn ?? ((req: Request) => exports.default.fetch(req));
  const redirectUri =
    options.redirectUri ?? "https://chatgpt.com/connector_platform_oauth_redirect";
  const clientId =
    options.clientId ??
    (
      await registerDcrClient(fetchFn, {
        clientName: "Vitest MCP Client",
        redirectUri,
      })
    ).clientId;

  const { verifier, challenge } = await createPkcePair();
  const state = crypto.randomUUID();
  const authorizeUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", clientId);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("scope", "openid profile email offline_access");
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("resource", `${BASE_URL}/mcp`);

  // Step 1: Start authorize flow -> redirects to /login?oauth_query...
  const authStart = await fetchFn(
    new Request(authorizeUrl.toString(), { redirect: "manual" }),
  );
  expect(authStart.status).toBe(302);
  const loginLocation = authStart.headers.get("location");
  expect(loginLocation).toBeTruthy();
  const loginUrl = new URL(loginLocation!, BASE_URL);
  expect(loginUrl.pathname).toBe("/login");
  const oauthQuery = buildSignedOAuthQuery(loginUrl.search);
  expect(oauthQuery).toContain("sig=");

  // Step 2: Sign up via /api/auth/sign-up/email (forwarding signed oauth_query + optional companyName)
  const signUpBody: Record<string, unknown> = {
    name: options.name,
    email: options.email,
    password: options.password ?? "StrongPass123!",
    oauth_query: oauthQuery,
  };
  if (options.companyName !== undefined) {
    signUpBody.companyName = options.companyName;
  }

  const signUpRes = await fetchFn(
    new Request(`${BASE_URL}/api/auth/sign-up/email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: BASE_URL,
      },
      body: JSON.stringify(signUpBody),
    }),
  );
  expect(signUpRes.status, await signUpRes.clone().text()).toBe(200);
  const cookieHeader = extractCookiesFromResponse(signUpRes);
  expect(cookieHeader).toBeTruthy();

  const signUpData = (await signUpRes.json()) as {
    redirect?: boolean;
    url?: string;
    user?: { id: string; email: string; name: string };
  };
  expect(signUpData.url).toBeTruthy();
  const consentRedirectUrl = new URL(signUpData.url!, BASE_URL);
  expect(consentRedirectUrl.pathname).toBe("/consent");

  // Step 3: Render GET /consent and submit Allow decision
  const consentPageRes = await fetchFn(
    new Request(consentRedirectUrl.toString(), {
      headers: { Cookie: cookieHeader },
    }),
  );
  expect(consentPageRes.status).toBe(200);
  const consentHtml = await consentPageRes.text();
  const consentQuery = buildSignedOAuthQuery(consentRedirectUrl.search);

  const consentPostRes = await fetchFn(
    new Request(`${BASE_URL}/api/auth/oauth2/consent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: BASE_URL,
        Cookie: cookieHeader,
      },
      body: JSON.stringify({
        accept: true,
        oauth_query: consentQuery,
      }),
    }),
  );
  expect(consentPostRes.status, await consentPostRes.clone().text()).toBe(200);
  const consentResult = (await consentPostRes.json()) as {
    redirect: boolean;
    url: string;
  };
  const callbackUrl = new URL(consentResult.url);
  expect(callbackUrl.origin + callbackUrl.pathname).toBe(redirectUri);
  expect(callbackUrl.searchParams.get("state")).toBe(state);
  expect(callbackUrl.searchParams.get("iss")).toBe(`${BASE_URL}/api/auth`);
  const code = callbackUrl.searchParams.get("code");
  expect(code).toBeTruthy();

  // Step 4: Exchange authorization code + PKCE verifier at /api/auth/oauth2/token
  const tokenBody = new URLSearchParams({
    grant_type: "authorization_code",
    code: code!,
    redirect_uri: redirectUri,
    client_id: clientId,
    code_verifier: verifier,
    resource: `${BASE_URL}/mcp`,
  });
  const tokenRes = await fetchFn(
    new Request(`${BASE_URL}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: tokenBody.toString(),
    }),
  );
  expect(tokenRes.status, await tokenRes.clone().text()).toBe(200);
  const tokenData = (await tokenRes.json()) as {
    access_token: string;
    refresh_token?: string;
    token_type: string;
  };
  expect(tokenData.access_token).toBeTruthy();

  const userRow = await env.AUTH_DB.prepare(
    'SELECT u."id" AS userId, u."name" AS name, u."email" AS email, m."organizationId" AS orgId FROM "user" u INNER JOIN "member" m ON m."userId" = u."id" WHERE u."email" = ? LIMIT 1',
  )
    .bind(options.email.toLowerCase())
    .first<{ userId: string; name: string; email: string; orgId: string }>();
  expect(userRow).toBeTruthy();

  return {
    accessToken: tokenData.access_token,
    refreshToken: tokenData.refresh_token ?? "",
    clientId,
    redirectUri,
    userId: userRow!.userId,
    orgId: userRow!.orgId,
    email: userRow!.email,
    name: userRow!.name,
    cookieHeader,
    consentHtml,
  };
}

async function issueTokenForExistingUser(options: {
  email: string;
  password: string;
  clientId?: string;
  redirectUri?: string;
}): Promise<AuthTokenSession> {
  const fetchFn = (req: Request) => exports.default.fetch(req);
  const redirectUri =
    options.redirectUri ?? "https://chatgpt.com/connector_platform_oauth_redirect";
  const clientId =
    options.clientId ??
    (
      await registerDcrClient(fetchFn, {
        clientName: "Vitest Existing-User Client",
        redirectUri,
      })
    ).clientId;

  const { verifier, challenge } = await createPkcePair();
  const state = crypto.randomUUID();
  const authorizeUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", clientId);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("scope", "openid profile email");
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("resource", `${BASE_URL}/mcp`);

  const authStart = await fetchFn(
    new Request(authorizeUrl.toString(), { redirect: "manual" }),
  );
  const loginUrl = new URL(authStart.headers.get("location")!, BASE_URL);
  const oauthQuery = buildSignedOAuthQuery(loginUrl.search);

  const signInRes = await fetchFn(
    new Request(`${BASE_URL}/api/auth/sign-in/email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: BASE_URL,
      },
      body: JSON.stringify({
        email: options.email,
        password: options.password,
        oauth_query: oauthQuery,
      }),
    }),
  );
  expect(signInRes.status, await signInRes.clone().text()).toBe(200);
  const cookieHeader = extractCookiesFromResponse(signInRes);
  const signInData = (await signInRes.json()) as { url?: string };
  const consentUrl = new URL(signInData.url!, BASE_URL);
  const consentQuery = buildSignedOAuthQuery(consentUrl.search);

  const consentRes = await fetchFn(
    new Request(`${BASE_URL}/api/auth/oauth2/consent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: BASE_URL,
        Cookie: cookieHeader,
      },
      body: JSON.stringify({
        accept: true,
        oauth_query: consentQuery,
      }),
    }),
  );
  expect(consentRes.status, await consentRes.clone().text()).toBe(200);
  const consentData = (await consentRes.json()) as { url: string };
  const code = new URL(consentData.url).searchParams.get("code")!;

  const tokenRes = await fetchFn(
    new Request(`${BASE_URL}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
        resource: `${BASE_URL}/mcp`,
      }).toString(),
    }),
  );
  expect(tokenRes.status).toBe(200);
  const tokenData = (await tokenRes.json()) as {
    access_token: string;
    refresh_token?: string;
  };

  const row = await env.AUTH_DB.prepare(
    'SELECT u."id" AS userId, u."name" AS name, u."email" AS email, m."organizationId" AS orgId FROM "user" u INNER JOIN "member" m ON m."userId" = u."id" WHERE u."email" = ? LIMIT 1',
  )
    .bind(options.email.toLowerCase())
    .first<{ userId: string; name: string; email: string; orgId: string }>();

  return {
    accessToken: tokenData.access_token,
    refreshToken: tokenData.refresh_token ?? "",
    clientId,
    redirectUri,
    userId: row!.userId,
    orgId: row!.orgId,
    email: row!.email,
    name: row!.name,
    cookieHeader,
  };
}

async function parseMcpResponse(response: Response): Promise<JsonRpcResponse> {
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    const body = await response.text();
    const dataLines = body
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter((line) => line.length > 0 && line !== "[DONE]");
    const lastPayload = dataLines.at(-1);
    if (!lastPayload) {
      throw new Error(`Empty SSE stream from /mcp: ${body}`);
    }
    return JSON.parse(lastPayload) as JsonRpcResponse;
  }

  return (await response.json()) as JsonRpcResponse;
}

async function sendMcpRequest(
  method: string,
  params: Record<string, unknown> | undefined,
  id: number,
  options?: {
    token?: string;
    modernEnvelope?: boolean;
    fetchFn?: (req: Request) => Promise<Response>;
  },
): Promise<{ status: number; payload: JsonRpcResponse; headers: Headers }> {
  const isModern = options?.modernEnvelope === true;
  const requestParams = isModern
    ? {
        ...(params ?? {}),
        _meta: {
          [PROTOCOL_VERSION_META_KEY]: MODERN_PROTOCOL_VERSION,
          [CLIENT_INFO_META_KEY]: { name: "vitest-client", version: "1.0.0" },
          [CLIENT_CAPABILITIES_META_KEY]: {},
        },
      }
    : params;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (options?.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  if (isModern) {
    headers["MCP-Protocol-Version"] = MODERN_PROTOCOL_VERSION;
    headers["Mcp-Method"] = method;
    if (typeof params?.name === "string") {
      headers["Mcp-Name"] = params.name;
    } else if (typeof params?.uri === "string") {
      headers["Mcp-Name"] = params.uri;
    }
  }

  const request = new Request(`${BASE_URL}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(requestParams !== undefined ? { params: requestParams } : {}),
    }),
  });
  const response = options?.fetchFn
    ? await options.fetchFn(request)
    : await exports.default.fetch(request);

  const payload = await parseMcpResponse(response);
  return { status: response.status, payload, headers: response.headers };
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  id: number,
  options?: {
    token?: string;
    modernEnvelope?: boolean;
    fetchFn?: (req: Request) => Promise<Response>;
  },
): Promise<{ status: number; payload: JsonRpcResponse; headers: Headers }> {
  return sendMcpRequest("tools/call", { name, arguments: args }, id, options);
}

async function openAuthenticatedListenStream(
  token: string,
  notifications: Record<string, unknown>,
  id: number | string,
): Promise<{
  status: number;
  headers: Headers;
  readNextMessage: (timeoutMs?: number) => Promise<JsonRpcNotificationMessage | null>;
  close: () => Promise<void>;
}> {
  const abortController = new AbortController();
  const request = new Request(`${BASE_URL}/mcp`, {
    method: "POST",
    signal: abortController.signal,
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
      "MCP-Protocol-Version": MODERN_PROTOCOL_VERSION,
      "Mcp-Method": "subscriptions/listen",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "subscriptions/listen",
      params: {
        notifications,
        _meta: {
          [PROTOCOL_VERSION_META_KEY]: MODERN_PROTOCOL_VERSION,
          [CLIENT_INFO_META_KEY]: { name: "vitest-client", version: "1.0.0" },
          [CLIENT_CAPABILITIES_META_KEY]: {},
        },
      },
    }),
  });

  // Invoke worker.fetch in the test runner's request context so workerd does not block
  // cross-request writes into the SSE stream controller during MCP tool/notification flows.
  const response = await invokeWorker(worker, request, env);

  if (!response.body) {
    throw new Error("subscriptions/listen response had no body");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const pendingMessages: JsonRpcNotificationMessage[] = [];
  let pendingRead: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;
  let eof = false;

  const drainBuffer = () => {
    const events = buffer.split(/\r?\n\r?\n/);
    buffer = events.pop() ?? "";
    for (const rawEvent of events) {
      const dataLines = rawEvent
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .filter((line) => line.length > 0 && line !== "[DONE]");
      if (dataLines.length > 0) {
        pendingMessages.push(
          JSON.parse(dataLines.join("\n")) as JsonRpcNotificationMessage,
        );
      }
    }
  };

  const readNextMessage = async (
    timeoutMs = 1500,
  ): Promise<JsonRpcNotificationMessage | null> => {
    if (pendingMessages.length > 0) {
      return pendingMessages.shift() ?? null;
    }
    if (eof) {
      return null;
    }

    const deadline = Date.now() + timeoutMs;
    while (pendingMessages.length === 0 && !eof) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return null;
      }

      pendingRead ??= reader.read();
      let timedOut = false;
      const outcome = await Promise.race([
        pendingRead.then((chunk) => ({ timedOut: false as const, chunk })),
        new Promise<{ timedOut: true }>((resolve) =>
          setTimeout(() => {
            timedOut = true;
            resolve({ timedOut: true });
          }, remaining),
        ),
      ]);

      if (timedOut || outcome.timedOut) {
        return null;
      }

      pendingRead = null;
      if (outcome.chunk.done) {
        eof = true;
        break;
      }
      buffer += decoder.decode(outcome.chunk.value, { stream: true });
      drainBuffer();
    }

    return pendingMessages.shift() ?? null;
  };

  const close = async () => {
    try {
      await reader.cancel();
    } catch {
      // Ignore already-closed reader errors on teardown.
    }
    abortController.abort();
  };

  return {
    status: response.status,
    headers: response.headers,
    readNextMessage,
    close,
  };
}

function assertRecoverableValidationError(
  payload: JsonRpcResponse,
  expectedText: string,
): void {
  if (payload.error) {
    expect(payload.error.code).toBe(-32602);
    expect(payload.error.message).toContain(expectedText);
    return;
  }

  const result = payload.result as unknown as ToolCallResult;
  expect(result.isError).toBe(true);
  expect(result.content[0]?.text).toContain(expectedText);
}

const trackedTestNeonOrgIds = new Set<string>();

function trackTestNeonOrgId(orgId: string): string {
  const trimmed = orgId.trim();
  if (!trimmed || trimmed === DEMO_ORG_ID) {
    throw new Error(
      `Refusing to register reserved or empty orgId "${orgId}" for test cleanup.`,
    );
  }
  trackedTestNeonOrgIds.add(trimmed);
  return trimmed;
}

async function clearTestNeonTenants(): Promise<void> {
  const targetOrgIds = Array.from(trackedTestNeonOrgIds);
  await withPgClient(env, async (client) => {
    await assertTestBranchMarker(client);
    if (targetOrgIds.length === 0) {
      return;
    }
    await client.query(
      "DELETE FROM public.order_items WHERE org_id = ANY($1::text[])",
      [targetOrgIds],
    );
    await client.query(
      "DELETE FROM public.orders WHERE org_id = ANY($1::text[])",
      [targetOrgIds],
    );
    await client.query(
      "DELETE FROM public.products WHERE org_id = ANY($1::text[])",
      [targetOrgIds],
    );
    await client.query(
      "DELETE FROM public.customers WHERE org_id = ANY($1::text[])",
      [targetOrgIds],
    );
    await client.query(
      "DELETE FROM public.categories WHERE org_id = ANY($1::text[])",
      [targetOrgIds],
    );
    await client.query(
      "DELETE FROM staging.flat_sales WHERE org_id = ANY($1::text[])",
      [targetOrgIds],
    );
  });
  trackedTestNeonOrgIds.clear();
}

async function clearAuthDatabase(): Promise<void> {
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare('DELETE FROM "oauthConsent"'),
    env.AUTH_DB.prepare('DELETE FROM "oauthAccessToken"'),
    env.AUTH_DB.prepare('DELETE FROM "oauthRefreshToken"'),
    env.AUTH_DB.prepare('DELETE FROM "oauthClientResource"'),
    env.AUTH_DB.prepare('DELETE FROM "oauthClient"'),
    env.AUTH_DB.prepare('DELETE FROM "oauthResource"'),
    env.AUTH_DB.prepare('DELETE FROM "oauthClientAssertion"'),
    env.AUTH_DB.prepare('DELETE FROM "invitation"'),
    env.AUTH_DB.prepare('DELETE FROM "member"'),
    env.AUTH_DB.prepare('DELETE FROM "organization"'),
    env.AUTH_DB.prepare('DELETE FROM "session"'),
    env.AUTH_DB.prepare('DELETE FROM "account"'),
    env.AUTH_DB.prepare('DELETE FROM "verification"'),
    env.AUTH_DB.prepare('DELETE FROM "jwks"'),
    env.AUTH_DB.prepare('DELETE FROM "user"'),
  ]);
}

describe("learn-mcp-step-05 Stockroom OAuth + multi-tenant MCP server", () => {
  beforeEach(async () => {
    await clearAuthDatabase();
  });

  it("responds to GET /health, fails closed when BETTER_AUTH_SECRET is missing or short, and returns 404 on unknown routes", async () => {
    const healthResponse = await exports.default.fetch(`${BASE_URL}/health`);
    expect(healthResponse.status).toBe(200);
    expect(await healthResponse.json()).toEqual({
      ok: true,
      service: "learn-mcp-step-05",
    });

    const missingResponse = await exports.default.fetch(`${BASE_URL}/unknown`);
    expect(missingResponse.status).toBe(404);

    // Fail closed when BETTER_AUTH_SECRET is missing or < 32 characters (never fall back to a hardcoded secret).
    const noSecretResponse = await invokeWorker(
      worker,
      new Request(`${BASE_URL}/mcp`, { method: "POST" }),
      withTestEnvOverrides({ BETTER_AUTH_SECRET: "" }),
    );
    expect(noSecretResponse.status).toBe(500);

    const shortSecretResponse = await invokeWorker(
      worker,
      new Request(`${BASE_URL}/.well-known/oauth-authorization-server`),
      withTestEnvOverrides({ BETTER_AUTH_SECRET: "too-short-secret" }),
    );
    expect(shortSecretResponse.status).toBe(500);

    const placeholderSecretResponse = await invokeWorker(
      worker,
      new Request(`${BASE_URL}/.well-known/oauth-authorization-server`),
      withTestEnvOverrides({
        BETTER_AUTH_SECRET:
          "replace-with-a-random-32-plus-character-secret-value",
      }),
    );
    expect(placeholderSecretResponse.status).toBe(500);

    // Invalid BETTER_AUTH_URL (with path) fails closed with 500; valid pinned origin overrides request origin.
    const invalidUrlResponse = await invokeWorker(
      worker,
      new Request(`${BASE_URL}/.well-known/oauth-protected-resource`),
      withTestEnvOverrides({
        BETTER_AUTH_URL: "https://pinned.stockroom.example/badpath",
      }),
    );
    expect(invalidUrlResponse.status).toBe(500);

    const pinnedOriginAllowed = await invokeWorker(
      worker,
      new Request(`${BASE_URL}/mcp`, {
        method: "OPTIONS",
        headers: { Origin: "https://pinned.stockroom.example" },
      }),
      withTestEnvOverrides({
        BETTER_AUTH_URL: "https://pinned.stockroom.example",
      }),
    );
    expect(pinnedOriginAllowed.status).toBe(200);
    expect(pinnedOriginAllowed.headers.get("access-control-allow-origin")).toBe(
      "https://pinned.stockroom.example",
    );

    const unpinnedOriginRejected = await invokeWorker(
      worker,
      new Request(`${BASE_URL}/mcp`, {
        method: "OPTIONS",
        headers: { Origin: BASE_URL },
      }),
      withTestEnvOverrides({
        BETTER_AUTH_URL: "https://pinned.stockroom.example",
      }),
    );
    expect(unpinnedOriginRejected.status).toBe(403);
  });

  it("serves OAuth 2.1 protected-resource, authorization-server, OIDC, and JWKS metadata with CIMD + DCR support", async () => {
    const protectedRoot = await exports.default.fetch(
      `${BASE_URL}/.well-known/oauth-protected-resource`,
    );
    expect(protectedRoot.status).toBe(200);
    expect(protectedRoot.headers.get("access-control-allow-origin")).toBe("*");
    expect(await protectedRoot.json()).toMatchObject({
      resource: `${BASE_URL}/mcp`,
      authorization_servers: [`${BASE_URL}/api/auth`],
      bearer_methods_supported: ["header"],
    });

    const protectedMcp = await exports.default.fetch(
      `${BASE_URL}/.well-known/oauth-protected-resource/mcp`,
    );
    expect(protectedMcp.status).toBe(200);
    expect(await protectedMcp.json()).toMatchObject({
      resource: `${BASE_URL}/mcp`,
      authorization_servers: [`${BASE_URL}/api/auth`],
    });

    const asMeta = await exports.default.fetch(
      `${BASE_URL}/.well-known/oauth-authorization-server`,
    );
    expect(asMeta.status).toBe(200);
    expect(asMeta.headers.get("access-control-allow-origin")).toBe("*");
    const asJson = (await asMeta.json()) as Record<string, unknown>;
    expect(asJson).toMatchObject({
      issuer: `${BASE_URL}/api/auth`,
      authorization_endpoint: `${BASE_URL}/api/auth/oauth2/authorize`,
      token_endpoint: `${BASE_URL}/api/auth/oauth2/token`,
      registration_endpoint: `${BASE_URL}/api/auth/oauth2/register`,
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
      code_challenge_methods_supported: ["S256"],
    });

    const asPathMeta = await exports.default.fetch(
      `${BASE_URL}/.well-known/oauth-authorization-server/api/auth`,
    );
    expect(asPathMeta.status).toBe(200);

    const oidcMeta = await exports.default.fetch(
      `${BASE_URL}/.well-known/openid-configuration`,
    );
    expect(oidcMeta.status).toBe(200);

    const preflight = await exports.default.fetch(
      `${BASE_URL}/.well-known/oauth-protected-resource`,
      { method: "OPTIONS" },
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("rejects unauthenticated, invalid, and wrong-audience /mcp requests with 401 WWW-Authenticate discovery metadata", async () => {
    const unauthPost = await sendMcpRequest("tools/list", {}, 1);
    expect(unauthPost.status).toBe(401);
    const challenge = unauthPost.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain("Bearer");
    expect(challenge).toContain(
      `resource_metadata="${BASE_URL}/.well-known/oauth-protected-resource/mcp"`,
    );

    const unauthGet = await exports.default.fetch(`${BASE_URL}/mcp`, {
      method: "GET",
    });
    expect(unauthGet.status).toBe(401);
    expect(unauthGet.headers.get("www-authenticate")).toContain(
      "resource_metadata=",
    );

    const badToken = await sendMcpRequest("tools/list", {}, 2, {
      token: "not-a-valid-jwt",
    });
    expect(badToken.status).toBe(401);
    expect(badToken.headers.get("www-authenticate")).toContain("invalid_token");

    // Mint genuinely signed JWTs from D1's JWKS table to test real aud, exp, and missing-org_id validation.
    const nowSec = Math.floor(Date.now() / 1000);
    const wrongAudToken = await mintRealSignedJwtFromD1Jwks({
      iss: `${BASE_URL}/api/auth`,
      sub: "user_123",
      aud: "https://other-server.example/mcp",
      azp: "client_123",
      org_id: "org_123",
      iat: nowSec,
      exp: nowSec + 3600,
    });
    const wrongAud = await sendMcpRequest("tools/list", {}, 3, {
      token: wrongAudToken,
    });
    expect(wrongAud.status).toBe(401);
    expect(wrongAud.headers.get("www-authenticate")).toContain("invalid_token");

    const expiredToken = await mintRealSignedJwtFromD1Jwks({
      iss: `${BASE_URL}/api/auth`,
      sub: "user_123",
      aud: `${BASE_URL}/mcp`,
      azp: "client_123",
      org_id: "org_123",
      iat: nowSec - 600,
      exp: nowSec - 120,
    });
    const expiredRes = await sendMcpRequest("tools/list", {}, 4, {
      token: expiredToken,
    });
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.headers.get("www-authenticate")).toContain("invalid_token");

    const missingOrgToken = await mintRealSignedJwtFromD1Jwks({
      iss: `${BASE_URL}/api/auth`,
      sub: "user_123",
      aud: `${BASE_URL}/mcp`,
      azp: "client_123",
      iat: nowSec,
      exp: nowSec + 3600,
    });
    const missingOrgRes = await sendMcpRequest("tools/list", {}, 5, {
      token: missingOrgToken,
    });
    expect(missingOrgRes.status).toBe(403);
    expect(missingOrgRes.payload.error?.code).toBe(-32000);
    expect(missingOrgRes.payload.error?.message).toContain(
      "missing verified user or company claims",
    );

    const realUserA = await signUpAndIssueMcpToken({
      name: "JWT User A",
      email: "jwt-a@stockroom.test",
      companyName: "JWT Company A",
    });
    const realUserB = await signUpAndIssueMcpToken({
      name: "JWT User B",
      email: "jwt-b@stockroom.test",
      companyName: "JWT Company B",
    });
    const foreignOrgToken = await mintRealSignedJwtFromD1Jwks({
      iss: `${BASE_URL}/api/auth`,
      sub: realUserA.userId,
      aud: `${BASE_URL}/mcp`,
      azp: realUserA.clientId,
      org_id: realUserB.orgId,
      iat: nowSec,
      exp: nowSec + 3600,
    });
    const foreignOrgRes = await sendMcpRequest("tools/list", {}, 6, {
      token: foreignOrgToken,
    });
    expect(foreignOrgRes.status).toBe(403);
    expect(foreignOrgRes.payload.error?.code).toBe(-32000);
    expect(foreignOrgRes.payload.error?.message).toContain("no longer active");

    // Untrusted browser Origins (including arbitrary *.workers.dev) on /mcp must fail with 403 before token/auth checks.
    const untrustedOriginPost = await exports.default.fetch(`${BASE_URL}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://untrusted.example",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list" }),
    });
    expect(untrustedOriginPost.status).toBe(403);
    expect(await untrustedOriginPost.json()).toEqual({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Origin not allowed." },
      id: null,
    });

    const untrustedOriginOptions = await exports.default.fetch(
      `${BASE_URL}/mcp`,
      {
        method: "OPTIONS",
        headers: { Origin: "https://evil-attacker.workers.dev" },
      },
    );
    expect(untrustedOriginOptions.status).toBe(403);

    // Localhost browser origin (e.g., MCP Inspector) receives reflected Origin and exposed WWW-Authenticate on 401.
    const inspectorUnauth = await exports.default.fetch(`${BASE_URL}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost:6274",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 100, method: "tools/list" }),
    });
    expect(inspectorUnauth.status).toBe(401);
    expect(inspectorUnauth.headers.get("access-control-allow-origin")).toBe(
      "http://localhost:6274",
    );
    expect(inspectorUnauth.headers.get("vary")).toContain("Origin");
    expect(inspectorUnauth.headers.get("access-control-expose-headers")).toContain(
      "WWW-Authenticate",
    );
  });

  it("renders built-in Email+Password /login and /consent pages safely with HTML escaping and no social login buttons", async () => {
    const loginRes = await exports.default.fetch(
      `${BASE_URL}/login?error=%3Cscript%3Ealert(1)%3C%2Fscript%3E`,
    );
    expect(loginRes.status).toBe(200);
    expect(loginRes.headers.get("x-frame-options")).toBe("DENY");
    expect(loginRes.headers.get("cache-control")).toBe("no-store");
    expect(loginRes.headers.get("referrer-policy")).toBe("no-referrer");
    expect(loginRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(loginRes.headers.get("content-security-policy")).toContain(
      "frame-ancestors 'none'",
    );
    const loginHtml = await loginRes.text();
    expect(loginHtml).toContain("Sign In");
    expect(loginHtml).toContain("Create Account");
    expect(loginHtml).toContain("Company Name (optional)");
    expect(loginHtml).toContain('id="error-box"');
    expect(loginHtml).not.toContain("Google");
    expect(loginHtml).not.toContain("GitHub");
    expect(loginHtml).not.toContain("<script>alert(1)</script>");
    expect(loginHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");

    // Expired/invalid OAuth link shows reconnect guidance alongside id="error-box".
    const expiredSigRes = await exports.default.fetch(
      `${BASE_URL}/login?error=invalid_signature`,
    );
    expect(expiredSigRes.status).toBe(200);
    const expiredSigHtml = await expiredSigRes.text();
    expect(expiredSigHtml).toContain('id="error-box"');
    expect(expiredSigHtml).toContain('id="reconnect-hint"');

    // Unauthenticated /consent redirects to /login preserving query string.
    const unauthConsent = await exports.default.fetch(
      new Request(`${BASE_URL}/consent?client_id=test`, {
        redirect: "manual",
      }),
    );
    expect(unauthConsent.status).toBe(302);
    expect(unauthConsent.headers.get("location")).toBe("/login?client_id=test");
  });

  it("supports CIMD client_id metadata documents (MCP 2026-07-28) end-to-end with custom Company Name", async () => {
    const cimdClientId = "https://claude.ai/oauth/mcp-oauth-client-metadata";
    const cimdRedirectUri = "https://claude.ai/api/mcp/auth_callback";

    const cimdWorker = createWorkerHandler({
      fetchClientMetadataResource: async (input) => {
        const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (reqUrl !== cimdClientId) {
          return new Response("Not found", { status: 404 });
        }
        return Response.json({
          client_id: cimdClientId,
          client_name: 'Claude <script>evil()</script>',
          client_uri: "https://claude.ai/",
          redirect_uris: [cimdRedirectUri],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        });
      },
    });
    const fetchCimd = (req: Request) => invokeWorker(cimdWorker, req, env);

    const session = await signUpAndIssueMcpToken({
      name: "Zoya Ahmed",
      email: "zoya@karachifoods.test",
      companyName: "Karachi Foods",
      clientId: cimdClientId,
      redirectUri: cimdRedirectUri,
      fetchFn: fetchCimd,
    });

    // Verify XSS escaping, CIMD verified client domain vs unverified reported website URL on signed /consent HTML.
    const consentHtml = session.consentHtml ?? "";
    expect(consentHtml).not.toContain("<script>evil()</script>");
    expect(consentHtml).toContain("&lt;script&gt;evil()&lt;/script&gt;");
    expect(consentHtml).toContain("Karachi Foods");
    expect(consentHtml).toContain("Verified client domain: claude.ai");
    expect(consentHtml).toContain(
      "Reported app website (not verified): https://claude.ai/",
    );
    expect(consentHtml).not.toContain("Verified app URL:");

    // Verify DCR client displays unverified app URL warning, security headers, and Deny -> access_denied.
    const dcrRedirectUri =
      "https://chatgpt.com/connector_platform_oauth_redirect";
    const { clientId: dcrClientId } = await registerDcrClient(fetchCimd, {
      clientName: "Unverified DCR App",
      redirectUri: dcrRedirectUri,
      clientUri: "https://spoofed-brand.example/",
    });
    const { challenge: dcrChallenge } = await createPkcePair();
    const dcrAuthUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
    dcrAuthUrl.searchParams.set("response_type", "code");
    dcrAuthUrl.searchParams.set("client_id", dcrClientId);
    dcrAuthUrl.searchParams.set("redirect_uri", dcrRedirectUri);
    dcrAuthUrl.searchParams.set("scope", "openid profile email offline_access");
    dcrAuthUrl.searchParams.set("state", "deny-state-123");
    dcrAuthUrl.searchParams.set("code_challenge", dcrChallenge);
    dcrAuthUrl.searchParams.set("code_challenge_method", "S256");
    dcrAuthUrl.searchParams.set("resource", `${BASE_URL}/mcp`);

    const dcrStartRes = await fetchCimd(
      new Request(dcrAuthUrl.toString(), {
        headers: { Cookie: session.cookieHeader },
        redirect: "manual",
      }),
    );
    expect(dcrStartRes.status).toBe(302);
    const dcrConsentLocation = new URL(
      dcrStartRes.headers.get("location")!,
      BASE_URL,
    );
    expect(dcrConsentLocation.pathname).toBe("/consent");

    const dcrConsentPageRes = await fetchCimd(
      new Request(dcrConsentLocation.toString(), {
        headers: { Cookie: session.cookieHeader },
      }),
    );
    expect(dcrConsentPageRes.status).toBe(200);
    expect(dcrConsentPageRes.headers.get("x-frame-options")).toBe("DENY");
    expect(dcrConsentPageRes.headers.get("cache-control")).toBe("no-store");
    expect(dcrConsentPageRes.headers.get("referrer-policy")).toBe(
      "no-referrer",
    );
    expect(dcrConsentPageRes.headers.get("content-security-policy")).toContain(
      "frame-ancestors 'none'",
    );
    const dcrConsentHtml = await dcrConsentPageRes.text();
    expect(dcrConsentHtml).toContain('id="error-box"');
    expect(dcrConsentHtml).toContain(
      "Reported app website (not verified): https://spoofed-brand.example/",
    );
    expect(dcrConsentHtml).not.toContain("Verified client domain:");
    expect(dcrConsentHtml).not.toContain("Verified app URL:");

    const denyRes = await fetchCimd(
      new Request(`${BASE_URL}/api/auth/oauth2/consent`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Origin: BASE_URL,
          Cookie: session.cookieHeader,
        },
        body: JSON.stringify({
          accept: false,
          oauth_query: buildSignedOAuthQuery(dcrConsentLocation.search),
        }),
      }),
    );
    expect(denyRes.status).toBe(200);
    const denyBody = (await denyRes.json()) as { redirect: boolean; url: string };
    expect(denyBody.redirect).toBe(true);
    expect(new URL(denyBody.url).searchParams.get("error")).toBe(
      "access_denied",
    );

    // Unsigned or tampered /consent query parameters must fail closed with 400.
    const unsignedConsentRes = await fetchCimd(
      new Request(
        `${BASE_URL}/consent?client_id=${encodeURIComponent(cimdClientId)}&scope=openid`,
        { headers: { Cookie: session.cookieHeader } },
      ),
    );
    expect(unsignedConsentRes.status).toBe(400);
    const tamperedConsentRes = await fetchCimd(
      new Request(
        `${BASE_URL}/consent?client_id=${encodeURIComponent(cimdClientId)}&scope=openid&sig=tampered`,
        { headers: { Cookie: session.cookieHeader } },
      ),
    );
    expect(tamperedConsentRes.status).toBe(400);

    // Invalid companyName on sign-up fails fast with 400 INVALID_COMPANY_NAME.
    const invalidCompanyRes = await exports.default.fetch(
      `${BASE_URL}/api/auth/sign-up/email`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Origin: BASE_URL,
        },
        body: JSON.stringify({
          name: "Bad Co",
          email: "badco@stockroom.test",
          password: "StrongPass123!",
          companyName: "Bad\nCompany",
        }),
      },
    );
    expect(invalidCompanyRes.status).toBe(400);
    expect(await invalidCompanyRes.json()).toMatchObject({
      code: "INVALID_COMPANY_NAME",
    });

    // Verify exactly 1 company created with role === "admin" (never "owner").
    const memberships = await env.AUTH_DB.prepare(
      'SELECT o."name" AS orgName, o."slug" AS slug, m."role" AS role FROM "member" m INNER JOIN "organization" o ON o."id" = m."organizationId" WHERE m."userId" = ?',
    )
      .bind(session.userId)
      .all<{ orgName: string; slug: string; role: string }>();
    expect(memberships.results).toHaveLength(1);
    expect(memberships.results[0]).toMatchObject({
      orgName: "Karachi Foods",
      role: "admin",
    });
    expect(memberships.results[0]?.slug).toMatch(/^karachi-foods-[a-f0-9]{8}$/);

    // Verify who_am_i through the CIMD-issued token.
    const whoRes = await callTool("who_am_i", {}, 20, {
      token: session.accessToken,
      fetchFn: fetchCimd,
    });
    expect(whoRes.status).toBe(200);
    const whoResult = whoRes.payload.result as unknown as ToolCallResult;
    expect(whoResult.isError).not.toBe(true);
    expect(whoResult.structuredContent).toEqual({
      userId: session.userId,
      name: "Zoya Ahmed",
      email: "zoya@karachifoods.test",
      organizationId: session.orgId,
      organizationName: "Karachi Foods",
      role: "admin",
    });
  });

  it("handles two users with identical personal names and blank/identical company names with distinct isolated companies", async () => {
    const userOne = await signUpAndIssueMcpToken({
      name: "Ali Khan",
      email: "ali.one@alpha.test",
      companyName: "",
    });
    const userTwo = await signUpAndIssueMcpToken({
      name: "Ali Khan",
      email: "ali.two@beta.test",
      companyName: "   ",
    });
    const userThree = await signUpAndIssueMcpToken({
      name: "Sara Malik",
      email: "sara@gamma.test",
      companyName: "Same Co",
    });
    const userFour = await signUpAndIssueMcpToken({
      name: "Bilal Raza",
      email: "bilal@delta.test",
      companyName: "Same Co",
    });

    expect(userOne.orgId).not.toBe(userTwo.orgId);
    expect(userThree.orgId).not.toBe(userFour.orgId);

    const whoOne = (
      (await callTool("who_am_i", {}, 30, { token: userOne.accessToken })).payload
        .result as unknown as ToolCallResult
    ).structuredContent;
    const whoTwo = (
      (await callTool("who_am_i", {}, 31, { token: userTwo.accessToken })).payload
        .result as unknown as ToolCallResult
    ).structuredContent;

    expect(whoOne).toMatchObject({
      userId: userOne.userId,
      name: "Ali Khan",
      email: "ali.one@alpha.test",
      organizationId: userOne.orgId,
      organizationName: "Ali Khan's Company",
      role: "admin",
    });
    expect(whoTwo).toMatchObject({
      userId: userTwo.userId,
      name: "Ali Khan",
      email: "ali.two@beta.test",
      organizationId: userTwo.orgId,
      organizationName: "Ali Khan's Company",
      role: "admin",
    });
    expect(whoOne?.userId).not.toBe(whoTwo?.userId);

    // Signing in a second time must NOT create a duplicate company.
    await issueTokenForExistingUser({
      email: "ali.one@alpha.test",
      password: "StrongPass123!",
    });
    const countRow = await env.AUTH_DB.prepare(
      'SELECT COUNT(*) AS count FROM "member" WHERE "userId" = ?',
    )
      .bind(userOne.userId)
      .first<{ count: number }>();
    expect(Number(countRow?.count)).toBe(1);
  });

  it("enforces admin role on list_company_members and reflects mid-token demotion and removal from D1 immediately", async () => {
    const adminA = await signUpAndIssueMcpToken({
      name: "Admin A",
      email: "boss@acme.test",
      companyName: "Acme Distributors",
    });

    // Add a second user as "member" in Acme Distributors.
    await signUpAndIssueMcpToken({
      name: "Staff B",
      email: "staff@acme.test",
      password: "StrongPass123!",
      companyName: "Temp Org",
    });
    const staffRow = await env.AUTH_DB.prepare(
      'SELECT "id" FROM "user" WHERE "email" = ? LIMIT 1',
    )
      .bind("staff@acme.test")
      .first<{ id: string }>();
    const staffId = staffRow!.id;
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare('DELETE FROM "member" WHERE "userId" = ?').bind(
        staffId,
      ),
      env.AUTH_DB.prepare('DELETE FROM "oauthConsent" WHERE "userId" = ?').bind(
        staffId,
      ),
      env.AUTH_DB.prepare(
        'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
      ).bind(
        crypto.randomUUID(),
        adminA.orgId,
        staffId,
        "member",
        new Date().toISOString(),
      ),
      env.AUTH_DB.prepare(
        'UPDATE "session" SET "activeOrganizationId" = ? WHERE "userId" = ?',
      ).bind(adminA.orgId, staffId),
    ]);
    const memberB = await issueTokenForExistingUser({
      email: "staff@acme.test",
      password: "StrongPass123!",
    });

    // Add an unrelated third user in another company to prove list_company_members never leaks other tenants.
    await signUpAndIssueMcpToken({
      name: "Outsider",
      email: "outsider@rival.test",
      companyName: "Rival Corp",
    });

    // Admin A succeeds and sees only Acme Distributors' 2 members.
    const adminMembersCall = await callTool("list_company_members", {}, 50, {
      token: adminA.accessToken,
    });
    expect(adminMembersCall.status).toBe(200);
    const adminMembersResult = adminMembersCall.payload
      .result as unknown as ToolCallResult;
    expect(adminMembersResult.isError).not.toBe(true);
    expect(adminMembersResult.structuredContent).toMatchObject({
      organizationId: adminA.orgId,
      organizationName: "Acme Distributors",
      returned: 2,
      total: 2,
      truncated: false,
    });
    const memberEmails = (
      adminMembersResult.structuredContent?.members as Array<{ email: string }>
    ).map((m) => m.email);
    expect(memberEmails).toContain("boss@acme.test");
    expect(memberEmails).toContain("staff@acme.test");
    expect(memberEmails).not.toContain("outsider@rival.test");

    // Member B is blocked with a clear 403-style error, while who_am_i still works.
    const memberDenied = await callTool("list_company_members", {}, 51, {
      token: memberB.accessToken,
    });
    expect(memberDenied.status).toBe(200);
    const memberDeniedResult = memberDenied.payload
      .result as unknown as ToolCallResult;
    expect(memberDeniedResult.isError).toBe(true);
    expect(memberDeniedResult.content[0]?.text).toContain("403 Forbidden");
    expect(memberDeniedResult.content[0]?.text).toContain("member");

    const memberWho = await callTool("who_am_i", {}, 52, {
      token: memberB.accessToken,
    });
    expect(
      (memberWho.payload.result as unknown as ToolCallResult).structuredContent,
    ).toMatchObject({
      userId: memberB.userId,
      email: "staff@acme.test",
      organizationId: adminA.orgId,
      role: "member",
    });

    // Mid-token demotion: demote Admin A to "member" in D1 while reusing their SAME access token.
    await env.AUTH_DB.prepare(
      'UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind("member", adminA.orgId, adminA.userId)
      .run();

    const afterDemotion = await callTool("list_company_members", {}, 53, {
      token: adminA.accessToken,
    });
    const afterDemotionResult = afterDemotion.payload
      .result as unknown as ToolCallResult;
    expect(afterDemotionResult.isError).toBe(true);
    expect(afterDemotionResult.content[0]?.text).toContain("403 Forbidden");

    // Mid-token removal: delete Member B from D1 while reusing their SAME access token.
    await env.AUTH_DB.prepare(
      'DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind(adminA.orgId, memberB.userId)
      .run();

    const afterRemoval = await callTool("who_am_i", {}, 54, {
      token: memberB.accessToken,
    });
    expect(afterRemoval.status).toBe(403);
    expect(afterRemoval.payload.error?.message).toContain("no longer active");
  });

  it("enforces session revocation on sign-out, recovers stale activeOrganizationId before consent lookup, and preserves consented org on refresh", async () => {
    // Part A: Sign-out immediately revokes both active sid access tokens AND session-bound offline_access refresh tokens.
    const session = await signUpAndIssueMcpToken({
      name: "Revoke Tester",
      email: "revoke@stockroom.test",
      companyName: "Lahore Logistics",
    });

    const decodedPayload = JSON.parse(
      atob(
        session.accessToken
          .split(".")[1]!
          .replace(/-/g, "+")
          .replace(/_/g, "/"),
      ),
    ) as { sid?: string; org_id?: string };
    expect(decodedPayload.sid).toBeTruthy();
    expect(decodedPayload.org_id).toBe(session.orgId);

    const beforeSignOut = await callTool("who_am_i", {}, 601, {
      token: session.accessToken,
    });
    expect(beforeSignOut.status).toBe(200);

    const signOutRes = await exports.default.fetch(
      `${BASE_URL}/api/auth/sign-out`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: BASE_URL,
          Cookie: session.cookieHeader,
        },
        body: "{}",
      },
    );
    expect(signOutRes.status).toBe(200);

    const afterSignOut = await callTool("who_am_i", {}, 602, {
      token: session.accessToken,
    });
    expect(afterSignOut.status).toBe(401);
    expect(afterSignOut.headers.get("www-authenticate")).toContain(
      "invalid_token",
    );

    const refreshAfterSignOut = await exports.default.fetch(
      `${BASE_URL}/api/auth/oauth2/token`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: session.refreshToken,
          client_id: session.clientId,
          resource: `${BASE_URL}/mcp`,
        }).toString(),
      },
    );
    expect(refreshAfterSignOut.status).toBe(400);
    expect(await refreshAfterSignOut.json()).toMatchObject({
      error: "invalid_grant",
    });

    // Part B: Stale activeOrganizationId repairs in D1 before /oauth2/authorize consent lookup (even with 1 company).
    const signInAgain = await exports.default.fetch(
      `${BASE_URL}/api/auth/sign-in/email`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Origin: BASE_URL,
        },
        body: JSON.stringify({
          email: "revoke@stockroom.test",
          password: "StrongPass123!",
        }),
      },
    );
    expect(signInAgain.status).toBe(200);
    const freshCookie = extractCookiesFromResponse(signInAgain);

    const staleClient = await registerDcrClient(
      (req) => exports.default.fetch(req),
      {
        clientName: "Stale Session Recovery Client",
        redirectUri: session.redirectUri,
      },
    );
    await env.AUTH_DB.prepare(
      'UPDATE "session" SET "activeOrganizationId" = ? WHERE "userId" = ?',
    )
      .bind("org_stale_deleted", session.userId)
      .run();

    const { verifier: staleVerifier, challenge: staleChallenge } =
      await createPkcePair();
    const staleAuthUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
    staleAuthUrl.searchParams.set("response_type", "code");
    staleAuthUrl.searchParams.set("client_id", staleClient.clientId);
    staleAuthUrl.searchParams.set("redirect_uri", session.redirectUri);
    staleAuthUrl.searchParams.set(
      "scope",
      "openid profile email offline_access",
    );
    staleAuthUrl.searchParams.set("state", "stale-state");
    staleAuthUrl.searchParams.set("code_challenge", staleChallenge);
    staleAuthUrl.searchParams.set("code_challenge_method", "S256");
    staleAuthUrl.searchParams.set("resource", `${BASE_URL}/mcp`);

    const staleAuthRes = await exports.default.fetch(
      new Request(staleAuthUrl.toString(), {
        headers: { Cookie: freshCookie },
        redirect: "manual",
      }),
    );
    expect(staleAuthRes.status).toBe(302);
    const staleConsentUrl = new URL(
      staleAuthRes.headers.get("location")!,
      BASE_URL,
    );
    expect(staleConsentUrl.pathname).toBe("/consent");

    const staleConsentHtml = await (
      await exports.default.fetch(
        new Request(staleConsentUrl.toString(), {
          headers: { Cookie: freshCookie },
        }),
      )
    ).text();
    expect(staleConsentHtml).toContain(
      `var initialActiveOrg = "${session.orgId}"`,
    );
    expect(staleConsentHtml).toContain(
      `var defaultTargetOrg = "${session.orgId}"`,
    );

    const staleConsentAllow = await exports.default.fetch(
      `${BASE_URL}/api/auth/oauth2/consent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: BASE_URL,
          Cookie: freshCookie,
        },
        body: JSON.stringify({
          accept: true,
          oauth_query: buildSignedOAuthQuery(staleConsentUrl.search),
        }),
      },
    );
    expect(staleConsentAllow.status).toBe(200);
    const staleAllowData = (await staleConsentAllow.json()) as { url: string };
    const staleCode = new URL(staleAllowData.url).searchParams.get("code")!;
    const staleTokenRes = await exports.default.fetch(
      `${BASE_URL}/api/auth/oauth2/token`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: staleCode,
          redirect_uri: session.redirectUri,
          client_id: staleClient.clientId,
          code_verifier: staleVerifier,
          resource: `${BASE_URL}/mcp`,
        }).toString(),
      },
    );
    expect(staleTokenRes.status).toBe(200);
    const staleTokenData = (await staleTokenRes.json()) as {
      access_token: string;
    };
    const recoveredWho = await callTool("who_am_i", {}, 604, {
      token: staleTokenData.access_token,
    });
    expect(recoveredWho.status).toBe(200);
    expect(
      (recoveredWho.payload.result as unknown as ToolCallResult)
        .structuredContent,
    ).toMatchObject({
      organizationId: session.orgId,
      organizationName: "Lahore Logistics",
    });

    // Part B2 (M3): User with pre-existing consent for Company X removed from X while in Company Y
    // recovers onto Y before Better Auth skips /consent with stale X referenceId.
    const m3User = await signUpAndIssueMcpToken({
      name: "M3 Mover",
      email: "m3mover@stockroom.test",
      companyName: "Company X",
    });
    const companyYId = crypto.randomUUID();
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare(
        'INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)',
      ).bind(
        companyYId,
        "Company Y",
        `company-y-${companyYId.slice(0, 8)}`,
        new Date().toISOString(),
      ),
      env.AUTH_DB.prepare(
        'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
      ).bind(
        crypto.randomUUID(),
        companyYId,
        m3User.userId,
        "admin",
        new Date().toISOString(),
      ),
      env.AUTH_DB.prepare(
        'DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?',
      ).bind(m3User.orgId, m3User.userId),
    ]);

    const { verifier: m3Verifier, challenge: m3Challenge } =
      await createPkcePair();
    const m3AuthUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
    m3AuthUrl.searchParams.set("response_type", "code");
    m3AuthUrl.searchParams.set("client_id", m3User.clientId);
    m3AuthUrl.searchParams.set("redirect_uri", m3User.redirectUri);
    m3AuthUrl.searchParams.set(
      "scope",
      "openid profile email offline_access",
    );
    m3AuthUrl.searchParams.set("state", "m3-recover-y");
    m3AuthUrl.searchParams.set("code_challenge", m3Challenge);
    m3AuthUrl.searchParams.set("code_challenge_method", "S256");
    m3AuthUrl.searchParams.set("resource", `${BASE_URL}/mcp`);

    const m3AuthRes = await exports.default.fetch(
      new Request(m3AuthUrl.toString(), {
        headers: { Cookie: m3User.cookieHeader },
        redirect: "manual",
      }),
    );
    expect(m3AuthRes.status).toBe(302);
    const m3Location = new URL(m3AuthRes.headers.get("location")!, BASE_URL);
    expect(m3Location.pathname).toBe("/consent");

    const m3ConsentPageHtml = await (
      await exports.default.fetch(
        new Request(m3Location.toString(), {
          headers: { Cookie: m3User.cookieHeader },
        }),
      )
    ).text();
    expect(m3ConsentPageHtml).toContain("Company Y");
    expect(m3ConsentPageHtml).not.toContain("Company X");

    const m3AllowRes = await exports.default.fetch(
      `${BASE_URL}/api/auth/oauth2/consent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: BASE_URL,
          Cookie: m3User.cookieHeader,
        },
        body: JSON.stringify({
          accept: true,
          oauth_query: buildSignedOAuthQuery(m3Location.search),
        }),
      },
    );
    expect(m3AllowRes.status).toBe(200);
    const m3Code = new URL(
      ((await m3AllowRes.json()) as { url: string }).url,
    ).searchParams.get("code")!;
    const m3TokenRes = await exports.default.fetch(
      `${BASE_URL}/api/auth/oauth2/token`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: m3Code,
          redirect_uri: m3User.redirectUri,
          client_id: m3User.clientId,
          code_verifier: m3Verifier,
          resource: `${BASE_URL}/mcp`,
        }).toString(),
      },
    );
    expect(m3TokenRes.status).toBe(200);
    const m3Tokens = (await m3TokenRes.json()) as { access_token: string };
    const m3Who = await callTool("who_am_i", {}, 606, {
      token: m3Tokens.access_token,
    });
    expect(m3Who.status).toBe(200);
    expect(
      (m3Who.payload.result as unknown as ToolCallResult).structuredContent,
    ).toMatchObject({
      organizationId: companyYId,
      organizationName: "Company Y",
      role: "admin",
    });

    // Even when pre-existing consent exists for BOTH X and Y, stale session.activeOrganizationId = X
    // recovers to Y on reconnect and issues a working Y token instead of falling back to X.
    await env.AUTH_DB.prepare(
      'UPDATE "session" SET "activeOrganizationId" = ? WHERE "userId" = ?',
    )
      .bind(m3User.orgId, m3User.userId)
      .run();
    const { verifier: m3AgainVerifier, challenge: m3AgainChallenge } =
      await createPkcePair();
    const m3AgainUrl = new URL(m3AuthUrl.toString());
    m3AgainUrl.searchParams.set("state", "m3-recover-y-skip-consent");
    m3AgainUrl.searchParams.set("code_challenge", m3AgainChallenge);
    const m3AgainRes = await exports.default.fetch(
      new Request(m3AgainUrl.toString(), {
        headers: { Cookie: m3User.cookieHeader },
        redirect: "manual",
      }),
    );
    expect(m3AgainRes.status).toBe(302);
    const m3AgainLocation = new URL(
      m3AgainRes.headers.get("location")!,
      BASE_URL,
    );
    expect(m3AgainLocation.origin + m3AgainLocation.pathname).toBe(
      m3User.redirectUri,
    );
    const m3AgainCode = m3AgainLocation.searchParams.get("code")!;
    const m3AgainTokenRes = await exports.default.fetch(
      `${BASE_URL}/api/auth/oauth2/token`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: m3AgainCode,
          redirect_uri: m3User.redirectUri,
          client_id: m3User.clientId,
          code_verifier: m3AgainVerifier,
          resource: `${BASE_URL}/mcp`,
        }).toString(),
      },
    );
    expect(m3AgainTokenRes.status).toBe(200);
    const m3AgainTokens = (await m3AgainTokenRes.json()) as {
      access_token: string;
    };
    const m3AgainWho = await callTool("who_am_i", {}, 607, {
      token: m3AgainTokens.access_token,
    });
    expect(m3AgainWho.status).toBe(200);
    expect(
      (m3AgainWho.payload.result as unknown as ToolCallResult)
        .structuredContent,
    ).toMatchObject({
      organizationId: companyYId,
      organizationName: "Company Y",
      role: "admin",
    });

    // Part C: Multi-company consent switch persists chosen referenceId org across later refreshes.
    const secondOrgId = crypto.randomUUID();
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare(
        'INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)',
      ).bind(
        secondOrgId,
        "Karachi Branch",
        `karachi-branch-${secondOrgId.slice(0, 8)}`,
        new Date().toISOString(),
      ),
      env.AUTH_DB.prepare(
        'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
      ).bind(
        crypto.randomUUID(),
        secondOrgId,
        session.userId,
        "member",
        new Date().toISOString(),
      ),
    ]);

    const multiClient = await registerDcrClient(
      (req) => exports.default.fetch(req),
      {
        clientName: "Multi-Org Client",
        redirectUri: session.redirectUri,
      },
    );
    const { verifier: multiVerifier, challenge: multiChallenge } =
      await createPkcePair();
    const multiAuthUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
    multiAuthUrl.searchParams.set("response_type", "code");
    multiAuthUrl.searchParams.set("client_id", multiClient.clientId);
    multiAuthUrl.searchParams.set("redirect_uri", session.redirectUri);
    multiAuthUrl.searchParams.set(
      "scope",
      "openid profile email offline_access",
    );
    multiAuthUrl.searchParams.set("state", "multi-org-state");
    multiAuthUrl.searchParams.set("code_challenge", multiChallenge);
    multiAuthUrl.searchParams.set("code_challenge_method", "S256");
    multiAuthUrl.searchParams.set("resource", `${BASE_URL}/mcp`);

    const multiAuthStart = await exports.default.fetch(
      new Request(multiAuthUrl.toString(), {
        headers: { Cookie: freshCookie },
        redirect: "manual",
      }),
    );
    expect(multiAuthStart.status).toBe(302);
    const multiConsentUrl = new URL(
      multiAuthStart.headers.get("location")!,
      BASE_URL,
    );

    const multiConsentPage = await (
      await exports.default.fetch(
        new Request(multiConsentUrl.toString(), {
          headers: { Cookie: freshCookie },
        }),
      )
    ).text();
    expect(multiConsentPage).toContain('id="company-select"');
    expect(multiConsentPage).toContain("Lahore Logistics");
    expect(multiConsentPage).toContain("Karachi Branch");

    // Switch consent selection to Karachi Branch, allow consent, then switch web session back to Lahore Logistics.
    const switchToSecond = await exports.default.fetch(
      `${BASE_URL}/api/auth/organization/set-active`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: BASE_URL,
          Cookie: freshCookie,
        },
        body: JSON.stringify({ organizationId: secondOrgId }),
      },
    );
    expect(switchToSecond.status).toBe(200);

    const multiConsentRes = await exports.default.fetch(
      `${BASE_URL}/api/auth/oauth2/consent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: BASE_URL,
          Cookie: freshCookie,
        },
        body: JSON.stringify({
          accept: true,
          oauth_query: buildSignedOAuthQuery(multiConsentUrl.search),
        }),
      },
    );
    expect(multiConsentRes.status).toBe(200);
    const multiCode = new URL(
      ((await multiConsentRes.json()) as { url: string }).url,
    ).searchParams.get("code")!;
    const multiTokenRes = await exports.default.fetch(
      `${BASE_URL}/api/auth/oauth2/token`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: multiCode,
          redirect_uri: session.redirectUri,
          client_id: multiClient.clientId,
          code_verifier: multiVerifier,
          resource: `${BASE_URL}/mcp`,
        }).toString(),
      },
    );
    expect(multiTokenRes.status).toBe(200);
    const multiTokens = (await multiTokenRes.json()) as {
      access_token: string;
      refresh_token: string;
    };

    const switchBackToFirst = await exports.default.fetch(
      `${BASE_URL}/api/auth/organization/set-active`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: BASE_URL,
          Cookie: freshCookie,
        },
        body: JSON.stringify({ organizationId: session.orgId }),
      },
    );
    expect(switchBackToFirst.status).toBe(200);

    const multiRefreshRes = await exports.default.fetch(
      `${BASE_URL}/api/auth/oauth2/token`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: multiTokens.refresh_token,
          client_id: multiClient.clientId,
          resource: `${BASE_URL}/mcp`,
        }).toString(),
      },
    );
    expect(multiRefreshRes.status).toBe(200);
    const multiRefreshed = (await multiRefreshRes.json()) as {
      access_token: string;
    };
    const multiWhoAfterRefresh = await callTool("who_am_i", {}, 605, {
      token: multiRefreshed.access_token,
    });
    expect(multiWhoAfterRefresh.status).toBe(200);
    expect(
      (multiWhoAfterRefresh.payload.result as unknown as ToolCallResult)
        .structuredContent,
    ).toMatchObject({
      organizationId: secondOrgId,
      organizationName: "Karachi Branch",
      role: "member",
    });
  });

  it("exposes all 5 tools with descriptions, schemas, and read-only annotations, plus stateless 2026-07-28 discovery", async () => {
    const user = await signUpAndIssueMcpToken({
      name: "Test User",
      email: "tools@stockroom.test",
      companyName: "Tools Co",
    });

    const discover = await sendMcpRequest("server/discover", {}, 60, {
      token: user.accessToken,
      modernEnvelope: true,
    });
    expect(discover.status).toBe(200);
    expect(discover.payload.error).toBeUndefined();
    expect(discover.headers.get("mcp-session-id")).toBeNull();
    expect(discover.payload.result?.capabilities).toMatchObject({
      tools: { listChanged: false },
    });

    const { status, payload } = await sendMcpRequest("tools/list", {}, 61, {
      token: user.accessToken,
    });
    expect(status).toBe(200);
    const tools = (payload.result?.tools ?? []) as ListedTool[];
    expect(tools.map((t) => t.name)).toEqual([
      "who_am_i",
      "list_company_members",
      "describe_schema",
      "answer_business_question",
      "compare_designs",
    ]);

    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const tool of tools) {
      expect(tool.description?.trim().length).toBeGreaterThan(20);
      expect(tool.inputSchema).toBeDefined();
      expect(tool.outputSchema).toBeDefined();
      expect(tool.annotations?.title).toBeTruthy();
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.destructiveHint).toBe(false);
      expect(tool.annotations?.idempotentHint).toBe(true);
      expect(tool.annotations?.openWorldHint).toBe(false);
    }

    // Verify no tool ever accepts orgId, userId, or raw SQL as an input parameter.
    for (const tool of tools) {
      const props = (
        tool.inputSchema as { properties?: Record<string, unknown> }
      )?.properties;
      expect(props?.orgId).toBeUndefined();
      expect(props?.organizationId).toBeUndefined();
      expect(props?.userId).toBeUndefined();
      expect(props?.sql).toBeUndefined();
      expect(props?.query).toBeUndefined();
    }
    expect(byName.get("answer_business_question")?.inputSchema).toBeDefined();
  });

  it("preserves Origin/CORS/405, malformed JSON handling, and declined subscriptions/listen", async () => {
    const user = await signUpAndIssueMcpToken({
      name: "Protocol User",
      email: "protocol@stockroom.test",
      companyName: "Protocol Traders",
    });
    const token = user.accessToken;

    const badOriginResponse = await exports.default.fetch(`${BASE_URL}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        Origin: "https://untrusted.example",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(badOriginResponse.status).toBe(403);

    const optionsPreflight = await exports.default.fetch(`${BASE_URL}/mcp`, {
      method: "OPTIONS",
      headers: { Origin: "http://localhost:6274" },
    });
    expect(optionsPreflight.status).toBe(200);
    expect(optionsPreflight.headers.get("access-control-allow-origin")).toBe(
      "http://localhost:6274",
    );
    expect(
      optionsPreflight.headers.get("access-control-allow-headers"),
    ).toContain("Mcp-Method");
    expect(optionsPreflight.headers.get("vary")).toContain("Origin");

    const malformedJsonResponse = await exports.default.fetch(
      `${BASE_URL}/mcp`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${token}`,
        },
        body: "{not-valid-json",
      },
    );
    expect(malformedJsonResponse.status).toBe(400);

    const authedGetMcp = await exports.default.fetch(`${BASE_URL}/mcp`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(authedGetMcp.status).toBe(405);

    const declinedStream = await openAuthenticatedListenStream(
      token,
      { toolsListChanged: true, resourcesListChanged: true },
      "sub-declined",
    );
    try {
      const ack = await declinedStream.readNextMessage();
      expect(ack).toMatchObject({
        method: "notifications/subscriptions/acknowledged",
        params: {
          notifications: {},
          _meta: { [SUBSCRIPTION_ID_META_KEY]: "sub-declined" },
        },
      });
      const completeMsg = await declinedStream.readNextMessage();
      expect(completeMsg).toMatchObject({
        id: "sub-declined",
        result: { resultType: "complete" },
      });
    } finally {
      await declinedStream.close();
    }
  });

  it("verifies Neon migrations, CHECK/UNIQUE/cross-tenant FK constraints, and pg.Client error/teardown handling", async () => {
    expect(
      normalizeDatabaseUrl("postgresql://u:p@ep-test.aws.neon.tech/neondb?sslmode=require&channel_binding=require", {
        forWorkersRuntime: true,
      }),
    ).toBe("postgresql://u:p@ep-test.aws.neon.tech/neondb?sslmode=verify-full");
    expect(
      normalizeDatabaseUrl(
        "postgresql://u:p@ep-test.aws.neon.tech/neondb?sslmode=require&channel_binding=require",
        { forWorkersRuntime: false },
      ),
    ).toBe(
      "postgresql://u:p@ep-test.aws.neon.tech/neondb?sslmode=verify-full&channel_binding=require",
    );
    expect(() =>
      normalizeDatabaseUrl("http://u:p@ep-test.aws.neon.tech/neondb"),
    ).toThrow(DbConfigError);
    for (const badMode of [
      "disable",
      "allow",
      "prefer",
      "no-verify",
      "verify-ca",
      "",
    ]) {
      expect(() =>
        normalizeDatabaseUrl(
          `postgresql://u:p@ep-test.aws.neon.tech/neondb?sslmode=${badMode}`,
        ),
      ).toThrow(DbConfigError);
    }

    const unmarkedDbClient: PgClientLike = {
      on() {
        return this;
      },
      async connect() {},
      query: (async () => ({
        rows: [{ exists: false }],
        rowCount: 1,
      })) as unknown as PgClientLike["query"],
      async end() {},
    };
    await expect(assertTestBranchMarker(unmarkedDbClient)).rejects.toThrow(
      /Safety abort:.*test_guard\.branch_marker/,
    );

    const sanitized = sanitizeDbError(
      new Error(
        "dial failed postgres://user:topsecret@db.example/app?sslmode=require password=pw_inline PGPASSWORD=pw_env npg_secretToken_123",
      ),
    );
    expect(sanitized).toContain("postgresql://[REDACTED]");
    expect(sanitized).toContain("password=[REDACTED]");
    expect(sanitized).toContain("PGPASSWORD=[REDACTED]");
    expect(sanitized).toContain("[REDACTED_TOKEN]");
    expect(sanitized).not.toContain("topsecret");
    expect(sanitized).not.toContain("pw_inline");
    expect(sanitized).not.toContain("pw_env");
    expect(sanitized).not.toContain("npg_secretToken_123");

    // Verify client.on("error", ...) logs safely and client.end() still runs in finally even on errors.
    const loggedErrors: string[] = [];
    let endCalled = 0;
    let errorListenerAttachedBeforeConnect = false;
    let errorHandler: ((err: Error) => void) | undefined;
    const mockSocketClient: PgClientLike = {
      on(_event, listener) {
        errorHandler = listener;
        return this;
      },
      async connect() {
        errorListenerAttachedBeforeConnect = typeof errorHandler === "function";
      },
      query: (async () => ({ rows: [], rowCount: 0 })) as unknown as PgClientLike["query"],
      async end() {
        endCalled += 1;
      },
    };

    await expect(
      withPgClient(
        {
          connectionString: "postgresql://u:supersecret@ep-test.aws.neon.tech/neondb?sslmode=verify-full",
          createClient: () => mockSocketClient,
          onSocketError: (msg) => loggedErrors.push(msg),
        },
        async () => {
          errorHandler?.(
            new Error("dropped postgresql://u:supersecret@ep-test.aws.neon.tech/neondb"),
          );
          throw new Error("query failed after drop");
        },
      ),
    ).rejects.toThrow("query failed after drop");

    expect(errorListenerAttachedBeforeConnect).toBe(true);
    expect(endCalled).toBe(1);
    expect(loggedErrors).toHaveLength(1);
    expect(loggedErrors[0]).not.toContain("supersecret");
    expect(loggedErrors[0]).toContain("[REDACTED]");

    // Verify real Neon test branch migrations, DATE parsing, and constraints.
    const orgA = trackTestNeonOrgId(
      `org_test_constraints_a_${crypto.randomUUID().slice(0, 8)}`,
    );
    const orgB = trackTestNeonOrgId(
      `org_test_constraints_b_${crypto.randomUUID().slice(0, 8)}`,
    );

    try {
      await withPgClient(env, async (client) => {
        await assertTestBranchMarker(client);

        const dateRes = await client.query<{ d: unknown }>(
          "SELECT '2025-12-01'::date AS d",
        );
        expect(dateRes.rows[0]?.d).toBe("2025-12-01");

        const migRes = await client.query<{ filename: string }>(
          "SELECT filename FROM public.schema_migrations ORDER BY filename",
        );
        expect(migRes.rows.map((r) => r.filename)).toEqual([
          "0001_staging_flat_sales.sql",
          "0002_1nf_atomic_sales_lines.sql",
          "0003_2nf_orders_and_items.sql",
          "0004_3nf_normalized_schema.sql",
        ]);

        await expect(seedCompanySalesData(client, "   ")).rejects.toThrow(
          /whitespace/i,
        );
        const firstSeedA = await seedCompanySalesData(client, orgA);
        expect(firstSeedA.alreadySeeded).toBe(false);
        expect(firstSeedA.rowsCopied.orders).toBeGreaterThan(0);

        const secondSeedA = await seedCompanySalesData(client, orgA);
        expect(secondSeedA).toEqual({
          orgId: orgA,
          alreadySeeded: true,
          rowsCopied: {
            stagingFlatSales: 0,
            categories: 0,
            customers: 0,
            products: 0,
            orders: 0,
            orderItems: 0,
          },
        });

        await seedCompanySalesData(client, orgB);

        // CHECK constraint (23514): invalid order status
        await expect(
          client.query(
            "INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status) VALUES ($1, $2, $3, $4, $5)",
            [orgA, "ORD-BAD-1", "CUST-001", "2025-12-01", "invalid_status"],
          ),
        ).rejects.toMatchObject({ code: "23514" });

        // CHECK constraint (23514): quantity <= 0
        await expect(
          client.query(
            "INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, $3, $4, $5, $6)",
            [orgA, "ORD-2025-001", 99, "PROD-RICE25", 0, 48.0],
          ),
        ).rejects.toMatchObject({ code: "23514" });

        // UNIQUE constraint (23505): duplicate (org_id, sku)
        await expect(
          client.query(
            "INSERT INTO public.products (org_id, product_id, category_id, sku, name, catalog_price) VALUES ($1, $2, $3, $4, $5, $6)",
            [orgA, "PROD-DUP", "CAT-GRAINS", "SKU-RICE-25", "Duplicate Rice", 50.0],
          ),
        ).rejects.toMatchObject({ code: "23505" });

        // Composite FOREIGN KEY constraint (23503): orgA order CANNOT reference customer belonging only to orgB
        await client.query(
          "INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, $2, $3, $4, $5)",
          [orgB, "CUST-ONLY-B", "Org B Only Mart", "onlyb@orgb.example", "Karachi"],
        );
        await expect(
          client.query(
            "INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status) VALUES ($1, $2, $3, $4, $5)",
            [orgA, "ORD-CROSS-TENANT", "CUST-ONLY-B", "2025-12-01", "pending"],
          ),
        ).rejects.toMatchObject({ code: "23503" });

        // Cancelled-only org reports hasCompanyData: true and 0 totals (never NULL or NaN).
        const orgCancelled = trackTestNeonOrgId(
          `org_test_cancelled_${crypto.randomUUID().slice(0, 8)}`,
        );
        await client.query(
          "INSERT INTO public.categories (org_id, category_id, name, target_margin_pct) VALUES ($1, $2, $3, $4)",
          [orgCancelled, "CAT-CAN", "Cancelled Test Cat", 20.0],
        );
        await client.query(
          "INSERT INTO public.products (org_id, product_id, category_id, sku, name, catalog_price) VALUES ($1, $2, $3, $4, $5, $6)",
          [orgCancelled, "PROD-CAN", "CAT-CAN", "SKU-CAN-1", "Cancelled Item", 50.0],
        );
        await client.query(
          "INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, $2, $3, $4, $5)",
          [orgCancelled, "CUST-CAN", "Cancelled Buyer", "can@example.test", "Karachi"],
        );
        await client.query(
          "INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status) VALUES ($1, $2, $3, $4, $5)",
          [orgCancelled, "ORD-CAN-1", "CUST-CAN", "2025-12-01", "cancelled"],
        );
        await client.query(
          "INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, $3, $4, $5, $6)",
          [orgCancelled, "ORD-CAN-1", 1, "PROD-CAN", 3, 50.0],
        );

        const cancelledRepeat = await answerBusinessQuestion(
          client,
          orgCancelled,
          "repeat_customer_rate",
          10,
        );
        expect(cancelledRepeat.hasCompanyData).toBe(true);
        expect(cancelledRepeat.rows[0]).toEqual({
          total_customers: 1,
          active_ordering_customers: 0,
          repeat_customers: 0,
          single_order_customers: 0,
          zero_order_customers: 1,
          repeat_rate_pct: 0,
          repeat_revenue_share_pct: 0,
        });

        const cancelledCompare = await compareDesignsForCompany(
          client,
          orgCancelled,
          "all",
        );
        expect(cancelledCompare.hasCompanyData).toBe(true);
        expect(cancelledCompare.parityCheck).toEqual({
          flatRowCount: 0,
          flatNonCancelledOrderCount: 0,
          flatNonCancelledRevenue: 0,
          normalizedOrderCount: 0,
          normalizedLineCount: 0,
          normalizedNonCancelledRevenue: 0,
        });

        // Verify repeat_rate_pct denominator excludes zero/cancelled-only customers (1 repeat / 2 active = 50%).
        await client.query(
          "INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, $2, $3, $4, $5), ($1, $6, $7, $8, $9)",
          [
            orgCancelled,
            "CUST-ONE",
            "One Order Buyer",
            "one@example.test",
            "Lahore",
            "CUST-REP",
            "Repeat Buyer",
            "rep@example.test",
            "Islamabad",
          ],
        );
        await client.query(
          "INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status) VALUES ($1, 'ORD-ONE-1', 'CUST-ONE', '2025-12-02', 'delivered'), ($1, 'ORD-REP-1', 'CUST-REP', '2025-12-03', 'delivered'), ($1, 'ORD-REP-2', 'CUST-REP', '2025-12-04', 'delivered')",
          [orgCancelled],
        );
        await client.query(
          "INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, 'ORD-ONE-1', 1, 'PROD-CAN', 1, 50.0), ($1, 'ORD-REP-1', 1, 'PROD-CAN', 2, 50.0), ($1, 'ORD-REP-2', 1, 'PROD-CAN', 1, 50.0)",
          [orgCancelled],
        );
        const mixedRepeat = await answerBusinessQuestion(
          client,
          orgCancelled,
          "repeat_customer_rate",
          10,
        );
        expect(mixedRepeat.rows[0]).toEqual({
          total_customers: 3,
          active_ordering_customers: 2,
          repeat_customers: 1,
          single_order_customers: 1,
          zero_order_customers: 1,
          repeat_rate_pct: 50,
          repeat_revenue_share_pct: 75,
        });
      });
    } finally {
      await clearTestNeonTenants();
    }
  });

  it("serves describe_schema, all 10 answer_business_question queries, and compare_designs via Neon with strict org_id isolation and no demo fallback", async () => {
    try {
      const companyA = await signUpAndIssueMcpToken({
        name: "Amina Sales",
        email: "amina@company-a.test",
        companyName: "Alpha Wholesale",
      });
      trackTestNeonOrgId(companyA.orgId);
      const companyB = await signUpAndIssueMcpToken({
        name: "Bilal Buyer",
        email: "bilal@company-b.test",
        companyName: "Beta Wholesale",
      });
      trackTestNeonOrgId(companyB.orgId);

      // 1. Unseeded Company A can inspect schema and must NOT fall back to org_stockroom_demo on any of the 10 questions or compare_designs.
      const unseededSchemaRes = await callTool("describe_schema", {}, 699, {
        token: companyA.accessToken,
      });
      expect(unseededSchemaRes.status).toBe(200);
      const unseededSchemaTool = unseededSchemaRes.payload
        .result as unknown as ToolCallResult;
      expect(unseededSchemaTool.isError).not.toBe(true);
      expect(
        (
          unseededSchemaTool.structuredContent as {
            tables: Array<{ tableName: string }>;
          }
        ).tables,
      ).toHaveLength(6);

      for (const batch of [
        BUSINESS_QUESTIONS.slice(0, 5),
        BUSINESS_QUESTIONS.slice(5, 10),
      ]) {
        const unseededBatch = await Promise.all(
          batch.map((question, idx) =>
            callTool(
              "answer_business_question",
              { question },
              700 + idx,
              { token: companyA.accessToken },
            ).then((res) => ({ question, res })),
          ),
        );
        for (const { question, res } of unseededBatch) {
          expect(res.status).toBe(200);
          const unseededTool = res.payload.result as unknown as ToolCallResult;
          expect(unseededTool.isError).not.toBe(true);
          expect(unseededTool.structuredContent).toMatchObject({
            question,
            organizationId: companyA.orgId,
            hasCompanyData: false,
            rows: [],
          });
          expect(
            String(unseededTool.structuredContent?.summary ?? ""),
          ).toContain("No sales data is seeded yet");
          expect(
            String(unseededTool.structuredContent?.summary ?? ""),
          ).toContain(companyA.orgId);
        }
      }

      const unseededCompare = await callTool(
        "compare_designs",
        { focus: "all" },
        709,
        { token: companyA.accessToken },
      );
      expect(
        (unseededCompare.payload.result as unknown as ToolCallResult)
          .structuredContent,
      ).toEqual({
        organizationId: companyA.orgId,
        hasCompanyData: false,
        focus: "all",
        parityCheck: {
          flatRowCount: 0,
          flatNonCancelledOrderCount: 0,
          flatNonCancelledRevenue: 0,
          normalizedOrderCount: 0,
          normalizedLineCount: 0,
          normalizedNonCancelledRevenue: 0,
        },
        anomalies: {},
        summary: expect.stringContaining(companyA.orgId),
      });

      // 2. Seed Company A only, then test describe_schema + all 10 business questions + compare_designs.
      await withPgClient(env, (client) =>
        seedCompanySalesData(client, companyA.orgId),
      );

      const schemaRes = await callTool("describe_schema", {}, 702, {
        token: companyA.accessToken,
      });
      const schemaContent = (
        schemaRes.payload.result as unknown as ToolCallResult
      ).structuredContent as {
        tables: Array<{
          schema: string;
          tableName: string;
          primaryKey: string[];
          foreignKeys: Array<{ columns: string[] }>;
        }>;
      };
      expect(schemaContent.tables.map((t) => `${t.schema}.${t.tableName}`)).toEqual([
        "public.categories",
        "public.customers",
        "public.products",
        "public.orders",
        "public.order_items",
        "staging.flat_sales",
      ]);
      for (const table of schemaContent.tables) {
        expect(table.primaryKey[0]).toBe("org_id");
      }

      // Exercise all 10 named business questions for Company A (in concurrent batches to verify per-request Client isolation).
      const questionPayloads = new Map<string, Record<string, unknown>>();
      for (const batch of [
        BUSINESS_QUESTIONS.slice(0, 5),
        BUSINESS_QUESTIONS.slice(5, 10),
      ]) {
        const batchResults = await Promise.all(
          batch.map((question, idx) =>
            callTool(
              "answer_business_question",
              { question, limit: 20 },
              710 + idx,
              { token: companyA.accessToken },
            ).then((qRes) => ({ question, qRes })),
          ),
        );
        for (const { question, qRes } of batchResults) {
          expect(qRes.status).toBe(200);
          const toolRes = qRes.payload.result as unknown as ToolCallResult;
          expect(toolRes.isError).not.toBe(true);
          expect(toolRes.structuredContent).toMatchObject({
            question,
            organizationId: companyA.orgId,
            hasCompanyData: true,
          });
          questionPayloads.set(question, toolRes.structuredContent!);
        }
      }

      const fullMonthlyPayload = questionPayloads.get("monthly_revenue");
      expect(fullMonthlyPayload).toMatchObject({
        truncated: false,
        totalAvailableRows: 12,
      });
      const monthlyRows = fullMonthlyPayload?.rows as Array<{
        month: string;
        revenue: number;
      }>;
      expect(monthlyRows).toHaveLength(12);

      const [defaultMonthlyRes, twelveMonthRes] = await Promise.all([
        callTool(
          "answer_business_question",
          { question: "monthly_revenue" },
          728,
          { token: companyA.accessToken },
        ),
        callTool(
          "answer_business_question",
          { question: "monthly_revenue", limit: 12 },
          729,
          { token: companyA.accessToken },
        ),
      ]);
      const defaultMonthlyContent = (
        defaultMonthlyRes.payload.result as unknown as ToolCallResult
      ).structuredContent as {
        truncated: boolean;
        totalAvailableRows: number;
        summary: string;
        rows: Array<{ month: string; revenue: number }>;
      };
      expect(defaultMonthlyContent.truncated).toBe(true);
      expect(defaultMonthlyContent.totalAvailableRows).toBe(12);
      expect(defaultMonthlyContent.summary).toContain("showing 10 of 12");
      expect(defaultMonthlyContent.rows.map((r) => r.month)).toEqual([
        "2025-03",
        "2025-04",
        "2025-05",
        "2025-06",
        "2025-07",
        "2025-08",
        "2025-09",
        "2025-10",
        "2025-11",
        "2025-12",
      ]);

      const twelveMonthContent = (
        twelveMonthRes.payload.result as unknown as ToolCallResult
      ).structuredContent as {
        truncated: boolean;
        totalAvailableRows: number;
        rows: Array<{ month: string; revenue: number }>;
      };
      expect(twelveMonthContent.truncated).toBe(false);
      expect(twelveMonthContent.totalAvailableRows).toBe(12);
      expect(twelveMonthContent.rows).toHaveLength(12);
      expect(
        twelveMonthContent.rows.reduce((sum, r) => sum + r.revenue, 0),
      ).toBe(8795);

      const bestCustomers = questionPayloads.get("best_customers")
        ?.rows as Array<{ customer_id: string; canonical_city: string; total_spend: number }>;
      expect(bestCustomers[0]).toMatchObject({
        customer_id: "CUST-001",
        canonical_city: "Islamabad",
        total_spend: 3011,
      });

      const unorderedRows = questionPayloads.get("unordered_catalog_products")
        ?.rows as Array<{ sku: string }>;
      expect(unorderedRows.map((r) => r.sku)).toEqual([
        "SKU-SAN-05",
        "SKU-SPICE-05",
      ]);

      const driftRows = questionPayloads.get("price_drift_check")
        ?.rows as Array<{ sku: string }>;
      expect(driftRows.length).toBeGreaterThan(0);

      // compare_designs proves all anomalies & exact parity numbers.
      const compareRes = await callTool(
        "compare_designs",
        { focus: "all" },
        730,
        { token: companyA.accessToken },
      );
      const compareData = (
        compareRes.payload.result as unknown as ToolCallResult
      ).structuredContent as {
        parityCheck: {
          flatRowCount: number;
          flatNonCancelledRevenue: number;
          normalizedNonCancelledRevenue: number;
          normalizedOrderCount: number;
          normalizedLineCount: number;
        };
        anomalies: {
          updateAnomalyCustomerCities?: Array<{
            customerId: string;
            flatCities: string[];
            normalizedCanonicalCity: string;
          }>;
          firstNormalFormRepeatingGroups?: {
            multiProductFlatRows: number;
            revenueOmittedByNaiveFlatQuery: number;
            unitsOmittedByNaiveFlatQuery: number;
            miscategorizedFlatRows: number;
          };
          insertAnomalyCatalog?: {
            distinctSingleSkusInFlatOrders: number;
            totalProductsInNormalizedCatalog: number;
          };
          priceDriftIntentionalCopy?: {
            historicalOrderRevenue: number;
            repricedAtCurrentCatalog: number;
            totalRevenueDriftIfOverwritten: number;
          };
        };
      };
      expect(compareData.parityCheck).toEqual({
        flatRowCount: 24,
        flatNonCancelledOrderCount: 19,
        flatNonCancelledRevenue: 8795,
        normalizedOrderCount: 19,
        normalizedLineCount: 26,
        normalizedNonCancelledRevenue: 8795,
      });
      expect(compareData.anomalies.updateAnomalyCustomerCities?.[0]).toMatchObject({
        customerId: "CUST-001",
        flatCities: ["Islamabad", "Lahore"],
        normalizedCanonicalCity: "Islamabad",
      });
      expect(compareData.anomalies.firstNormalFormRepeatingGroups).toMatchObject({
        multiProductFlatRows: 3,
        revenueOmittedByNaiveFlatQuery: 1311,
        unitsOmittedByNaiveFlatQuery: 53,
        miscategorizedFlatRows: 1,
      });
      expect(compareData.anomalies.insertAnomalyCatalog).toMatchObject({
        distinctSingleSkusInFlatOrders: 6,
        totalProductsInNormalizedCatalog: 8,
      });
      expect(compareData.anomalies.priceDriftIntentionalCopy).toMatchObject({
        historicalOrderRevenue: 8795,
        repricedAtCurrentCatalog: 9088,
        totalRevenueDriftIfOverwritten: 293,
      });

      const focusKeyByOption = {
        update_anomaly_cities: "updateAnomalyCustomerCities",
        "1nf_repeating_groups": "firstNormalFormRepeatingGroups",
        insert_anomaly_catalog: "insertAnomalyCatalog",
        price_drift_3nf: "priceDriftIntentionalCopy",
      } as const;
      const singleFocuses = COMPARE_FOCUSES.filter(
        (focus): focus is Exclude<(typeof COMPARE_FOCUSES)[number], "all"> =>
          focus !== "all",
      );
      const focusResponses = await Promise.all(
        singleFocuses.map((focus, idx) =>
          callTool(
            "compare_designs",
            { focus },
            731 + idx,
            { token: companyA.accessToken },
          ).then((res) => ({ focus, res })),
        ),
      );
      for (const { focus, res } of focusResponses) {
        expect(res.status).toBe(200);
        const toolRes = res.payload.result as unknown as ToolCallResult;
        expect(toolRes.isError).not.toBe(true);
        const sc = toolRes.structuredContent as {
          focus: string;
          anomalies: Record<string, unknown>;
        };
        expect(sc.focus).toBe(focus);
        const expectedKey = focusKeyByOption[focus];
        expect(Object.keys(sc.anomalies)).toEqual([expectedKey]);
      }

      // 3. Company B (unseeded) sees ZERO leakage from Company A or org_stockroom_demo.
      const companyBQuestion = await callTool(
        "answer_business_question",
        { question: "best_customers" },
        740,
        { token: companyB.accessToken },
      );
      expect(
        (companyBQuestion.payload.result as unknown as ToolCallResult)
          .structuredContent,
      ).toMatchObject({
        organizationId: companyB.orgId,
        hasCompanyData: false,
        rows: [],
      });

      // 4. Seed Company B with an extra Company-B-only order and verify totals remain completely isolated.
      await withPgClient(env, async (client) => {
        await seedCompanySalesData(client, companyB.orgId);
        await client.query(
          "INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status) VALUES ($1, $2, $3, $4, $5)",
          [companyB.orgId, "ORD-B-EXTRA", "CUST-002", "2025-12-20", "delivered"],
        );
        await client.query(
          "INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, $3, $4, $5, $6)",
          [companyB.orgId, "ORD-B-EXTRA", 1, "PROD-RICE25", 10, 52.0],
        );
      });

      const aovA = await callTool(
        "answer_business_question",
        { question: "average_order_value" },
        741,
        { token: companyA.accessToken },
      );
      const aovB = await callTool(
        "answer_business_question",
        { question: "average_order_value" },
        742,
        { token: companyB.accessToken },
      );
      expect(
        (
          (aovA.payload.result as unknown as ToolCallResult)
            .structuredContent?.rows as Array<{ order_count: number; total_revenue: number }>
        )[0],
      ).toMatchObject({ order_count: 19, total_revenue: 8795 });
      expect(
        (
          (aovB.payload.result as unknown as ToolCallResult)
            .structuredContent?.rows as Array<{ order_count: number; total_revenue: number }>
        )[0],
      ).toMatchObject({ order_count: 20, total_revenue: 9315 });

      // 5. Cancelled-only Company C via /mcp handles zero non-cancelled orders cleanly (no NULL/NaN).
      const companyC = await signUpAndIssueMcpToken({
        name: "Chanda Cancelled",
        email: "chanda@company-c.test",
        companyName: "Cancelled Orders Corp",
      });
      trackTestNeonOrgId(companyC.orgId);
      await withPgClient(env, async (client) => {
        await client.query(
          "INSERT INTO public.categories (org_id, category_id, name, target_margin_pct) VALUES ($1, $2, $3, $4)",
          [companyC.orgId, "CAT-C", "Beverages", 25.0],
        );
        await client.query(
          "INSERT INTO public.products (org_id, product_id, category_id, sku, name, catalog_price) VALUES ($1, $2, $3, $4, $5, $6)",
          [companyC.orgId, "PROD-C", "CAT-C", "SKU-C-1", "Test Drink", 50.0],
        );
        await client.query(
          "INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, $2, $3, $4, $5)",
          [companyC.orgId, "CUST-C", "Cancel Corp", "buyer@cancel.test", "Multan"],
        );
        await client.query(
          "INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status) VALUES ($1, $2, $3, $4, $5)",
          [companyC.orgId, "ORD-C-1", "CUST-C", "2025-12-05", "cancelled"],
        );
        await client.query(
          "INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, $3, $4, $5, $6)",
          [companyC.orgId, "ORD-C-1", 1, "PROD-C", 3, 50.0],
        );
      });

      const [canStatusRes, canAovRes, canRepeatRes, canMonthlyRes, canCompareRes] =
        await Promise.all([
          callTool(
            "answer_business_question",
            { question: "order_status_breakdown" },
            751,
            { token: companyC.accessToken },
          ),
          callTool(
            "answer_business_question",
            { question: "average_order_value" },
            752,
            { token: companyC.accessToken },
          ),
          callTool(
            "answer_business_question",
            { question: "repeat_customer_rate" },
            753,
            { token: companyC.accessToken },
          ),
          callTool(
            "answer_business_question",
            { question: "monthly_revenue" },
            754,
            { token: companyC.accessToken },
          ),
          callTool(
            "compare_designs",
            { focus: "all" },
            755,
            { token: companyC.accessToken },
          ),
        ]);

      expect(
        (canStatusRes.payload.result as unknown as ToolCallResult)
          .structuredContent,
      ).toMatchObject({
        organizationId: companyC.orgId,
        hasCompanyData: true,
        rows: [
          {
            status: "cancelled",
            order_count: 1,
            total_units: 3,
            total_amount: 150,
          },
        ],
      });
      expect(
        (canAovRes.payload.result as unknown as ToolCallResult).structuredContent,
      ).toMatchObject({
        organizationId: companyC.orgId,
        hasCompanyData: true,
        rows: [
          {
            order_count: 0,
            total_revenue: 0,
            avg_order_value: 0,
            min_order_value: 0,
            max_order_value: 0,
            avg_lines_per_order: 0,
          },
        ],
      });
      expect(
        (canRepeatRes.payload.result as unknown as ToolCallResult)
          .structuredContent,
      ).toMatchObject({
        organizationId: companyC.orgId,
        hasCompanyData: true,
        rows: [
          {
            total_customers: 1,
            active_ordering_customers: 0,
            repeat_customers: 0,
            single_order_customers: 0,
            zero_order_customers: 1,
            repeat_rate_pct: 0,
            repeat_revenue_share_pct: 0,
          },
        ],
      });
      expect(
        (canMonthlyRes.payload.result as unknown as ToolCallResult)
          .structuredContent,
      ).toMatchObject({
        organizationId: companyC.orgId,
        hasCompanyData: true,
        rows: [],
      });
      expect(
        (canCompareRes.payload.result as unknown as ToolCallResult)
          .structuredContent,
      ).toMatchObject({
        organizationId: companyC.orgId,
        hasCompanyData: true,
        parityCheck: {
          flatRowCount: 0,
          flatNonCancelledOrderCount: 0,
          flatNonCancelledRevenue: 0,
          normalizedOrderCount: 0,
          normalizedLineCount: 0,
          normalizedNonCancelledRevenue: 0,
        },
      });

      // Zod 4 validation rejects invalid enum values and out-of-range limits cleanly.
      const invalidQuestionRes = await callTool(
        "answer_business_question",
        { question: "drop_table_users" },
        7421,
        { token: companyA.accessToken },
      );
      assertRecoverableValidationError(invalidQuestionRes.payload, "Invalid");

      const invalidLimitRes = await callTool(
        "answer_business_question",
        { question: "monthly_revenue", limit: 0 },
        7422,
        { token: companyA.accessToken },
      );
      assertRecoverableValidationError(
        invalidLimitRes.payload,
        "Limit must be at least 1.",
      );

      const invalidFocusRes = await callTool(
        "compare_designs",
        { focus: "not_a_focus" },
        7423,
        { token: companyA.accessToken },
      );
      assertRecoverableValidationError(invalidFocusRes.payload, "Invalid");

      // Missing DATABASE_URL fails closed with a clean recoverable toolError.
      const missingDbRes = await invokeWorker(
        worker,
        new Request(`${BASE_URL}/mcp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: `Bearer ${companyA.accessToken}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 743,
            method: "tools/call",
            params: { name: "describe_schema", arguments: {} },
          }),
        }),
        withTestEnvOverrides({ DATABASE_URL: "" }),
      );
      expect(missingDbRes.status).toBe(200);
      const missingDbPayload = await parseMcpResponse(missingDbRes);
      const missingDbResult = missingDbPayload.result as unknown as ToolCallResult;
      expect(missingDbResult.isError).toBe(true);
      expect(missingDbResult.content[0]?.text).toContain("DATABASE_URL");

      // Unexpected runtime DB errors return ONLY the generic safe message to MCP callers (server logs sanitized details).
      const runtimeFailRes = await invokeWorker(
        worker,
        new Request(`${BASE_URL}/mcp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: `Bearer ${companyA.accessToken}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 744,
            method: "tools/call",
            params: { name: "describe_schema", arguments: {} },
          }),
        }),
        withTestEnvOverrides({
          DATABASE_URL:
            "postgresql://u:supersecret@127.0.0.1:1/bad?sslmode=verify-full",
        }),
      );
      expect(runtimeFailRes.status).toBe(200);
      const runtimeFailPayload = await parseMcpResponse(runtimeFailRes);
      const runtimeFailResult = runtimeFailPayload.result as unknown as ToolCallResult;
      expect(runtimeFailResult.isError).toBe(true);
      expect(runtimeFailResult.content[0]?.text).toBe(
        "Could not inspect the Neon Postgres schema right now.",
      );
    } finally {
      await clearTestNeonTenants();
    }
  }, 75_000);
});
