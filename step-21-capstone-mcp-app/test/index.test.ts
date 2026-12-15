import { TOOL_SCOPES } from "../src/security/tool-catalogue";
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
  forTenant,
  normalizeDatabaseUrl,
  sanitizeDbError,
  withDirectPgClient,
  withHyperdriveClient,
} from "../src/db/client";
import { ToolInputError } from "../src/db/queries";
import { createWorkerHandler, worker } from "../src/index";
import { assertTestBranchMarker } from "./neon-guard";
import { expectedWorkerConfigs } from "./expected-worker-config";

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
  HYPERDRIVE?: Hyperdrive | undefined;
}): Env {
  return { ...env, ...overrides } as Env;
}

function getOwnerTestUrl(): string {
  const url = env.TEST_OWNER_DATABASE_URL?.trim();
  if (!url) {
    throw new Error("TEST_OWNER_DATABASE_URL test binding is missing.");
  }
  return url;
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
  authorizeUrl.searchParams.set("scope", "openid profile email offline_access stockroom:read stockroom:write stockroom:admin");
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("resource", `${BASE_URL}/mcp`);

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
  authorizeUrl.searchParams.set("scope", "openid profile email stockroom:read stockroom:write stockroom:admin");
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
  const first = await sendMcpRequest(
    "tools/call",
    { name, arguments: args },
    id,
    options,
  );
  // Step 18: Tier-A tools answer a first call with a confirmation request
  // (sealed token + typed value). Complete the two-call flow transparently
  // so pre-existing behavioural tests keep asserting the executed outcome;
  // dedicated refusal cases live in test/security/.
  const structured = first.payload.result?.structuredContent as
    | Record<string, unknown>
    | undefined;
  if (
    structured?.status === "confirmation_required" &&
    typeof structured.confirmationToken === "string" &&
    typeof structured.typedValue === "string" &&
    !("confirmationToken" in args)
  ) {
    return sendMcpRequest(
      "tools/call",
      {
        name,
        arguments: {
          ...args,
          confirmationToken: structured.confirmationToken,
          confirmation: structured.typedValue,
        },
      },
      id + 100_000,
      options,
    );
  }
  return first;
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
  if (!trimmed) {
    throw new Error(
      `Refusing to register empty orgId "${orgId}" for test cleanup.`,
    );
  }
  trackedTestNeonOrgIds.add(trimmed);
  return trimmed;
}

async function clearTestNeonTenants(): Promise<void> {
  const targetOrgIds = Array.from(trackedTestNeonOrgIds);
  if (targetOrgIds.length === 0) {
    return;
  }

  await withDirectPgClient(getOwnerTestUrl(), async (client) => {
    await assertTestBranchMarker(client);
    for (const orgId of targetOrgIds) {
      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [
          orgId,
        ]);
        await client.query(
          "DELETE FROM public.warehouse_access WHERE org_id = $1",
          [orgId],
        );
        await client.query(
          "DELETE FROM public.inventory_user_roles WHERE org_id = $1",
          [orgId],
        );
        await client.query(
          "DELETE FROM public.warehouses WHERE org_id = $1",
          [orgId],
        );
        await client.query(
          "DELETE FROM public.company_settings WHERE org_id = $1",
          [orgId],
        );
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      }
    }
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
    env.AUTH_DB.prepare('DELETE FROM "tenants"'),
    env.AUTH_DB.prepare('DELETE FROM "organization"'),
    env.AUTH_DB.prepare('DELETE FROM "session"'),
    env.AUTH_DB.prepare('DELETE FROM "account"'),
    env.AUTH_DB.prepare('DELETE FROM "verification"'),
    env.AUTH_DB.prepare('DELETE FROM "jwks"'),
    env.AUTH_DB.prepare('DELETE FROM "user"'),
  ]);
}

describe("learn-mcp-step-21 Stockroom multi-tenant server", () => {
  beforeEach(async () => {
    await clearAuthDatabase();
  });

  it("responds to GET /health, fails closed when BETTER_AUTH_SECRET is missing or short, and returns 404 on unknown routes", async () => {
    const healthResponse = await exports.default.fetch(`${BASE_URL}/health`);
    expect(healthResponse.status).toBe(200);
    expect(await healthResponse.json()).toEqual({
      ok: true,
      service: "learn-mcp-step-21",
      worker: "learn-mcp-step-21-test",
    });

    const missingResponse = await exports.default.fetch(`${BASE_URL}/unknown`);
    expect(missingResponse.status).toBe(404);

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

    const oidcMeta = await exports.default.fetch(
      `${BASE_URL}/.well-known/openid-configuration`,
    );
    expect(oidcMeta.status).toBe(200);
  });

  it("rejects unauthenticated, invalid, and wrong-audience /mcp requests with 401 WWW-Authenticate discovery metadata", async () => {
    const unauthPost = await sendMcpRequest("tools/list", {}, 1);
    expect(unauthPost.status).toBe(401);
    const challenge = unauthPost.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain("Bearer");
    expect(challenge).toContain(
      `resource_metadata="${BASE_URL}/.well-known/oauth-protected-resource/mcp"`,
    );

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

    const sessionRowA = await env.AUTH_DB.prepare(
      'SELECT "id" FROM "session" WHERE "userId" = ? ORDER BY "createdAt" DESC LIMIT 1',
    )
      .bind(realUserA.userId)
      .first<{ id: string }>();
    expect(sessionRowA?.id).toBeTruthy();

    const missingSidToken = await mintRealSignedJwtFromD1Jwks({
      iss: `${BASE_URL}/api/auth`,
      sub: realUserA.userId,
      aud: `${BASE_URL}/mcp`,
      azp: realUserA.clientId,
      org_id: realUserA.orgId,
      iat: nowSec,
      exp: nowSec + 3600,
    });
    const missingSidRes = await sendMcpRequest("tools/list", {}, 4, {
      token: missingSidToken,
    });
    expect(missingSidRes.status).toBe(401);

    const missingOrgToken = await mintRealSignedJwtFromD1Jwks({
      iss: `${BASE_URL}/api/auth`,
      sub: realUserA.userId,
      sid: sessionRowA!.id,
      aud: `${BASE_URL}/mcp`,
      azp: realUserA.clientId,
      iat: nowSec,
      exp: nowSec + 3600,
    });
    const missingOrgRes = await sendMcpRequest("tools/list", {}, 5, {
      token: missingOrgToken,
    });
    expect(missingOrgRes.status).toBe(403);

    const foreignOrgToken = await mintRealSignedJwtFromD1Jwks({
      iss: `${BASE_URL}/api/auth`,
      sub: realUserA.userId,
      sid: sessionRowA!.id,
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
  });

  it("supports CIMD client_id metadata documents, HTML escaping, admin/member roles, and session revocation", async () => {
    const cimdClientId = "https://claude.ai/oauth/mcp-oauth-client-metadata";
    const cimdRedirectUri = "https://claude.ai/api/mcp/auth_callback";

    const cimdWorker = createWorkerHandler({
      fetchClientMetadataResource: async (input) => {
        const reqUrl =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (reqUrl !== cimdClientId) {
          return new Response("Not found", { status: 404 });
        }
        return Response.json({
          client_id: cimdClientId,
          client_name: "Claude <script>evil()</script>",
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

    expect(session.consentHtml).not.toContain("<script>evil()</script>");
    expect(session.consentHtml).toContain("&lt;script&gt;evil()&lt;/script&gt;");
    expect(session.consentHtml).toContain("Verified client domain: claude.ai");

    const whoRes = await callTool("who_am_i", {}, 20, {
      token: session.accessToken,
      fetchFn: fetchCimd,
    });
    expect(whoRes.status).toBe(200);
    expect(
      (whoRes.payload.result as unknown as ToolCallResult).structuredContent,
    ).toEqual({
      userId: session.userId,
      name: "Zoya Ahmed",
      email: "zoya@karachifoods.test",
      organizationId: session.orgId,
      organizationName: "Karachi Foods",
      role: "admin",
      tier: "shared",
    });

    // Mid-token demotion blocks list_company_members immediately.
    await env.AUTH_DB.prepare(
      'UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind("member", session.orgId, session.userId)
      .run();

    const deniedMembers = await callTool("list_company_members", {}, 21, {
      token: session.accessToken,
      fetchFn: fetchCimd,
    });
    expect(
      (deniedMembers.payload.result as unknown as ToolCallResult).isError,
    ).toBe(true);

    // Sign-out revokes active access token immediately.
    const signOutRes = await fetchCimd(
      new Request(`${BASE_URL}/api/auth/sign-out`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: BASE_URL,
          Cookie: session.cookieHeader,
        },
        body: "{}",
      }),
    );
    expect(signOutRes.status).toBe(200);

    const afterSignOut = await callTool("who_am_i", {}, 22, {
      token: session.accessToken,
      fetchFn: fetchCimd,
    });
    expect(afterSignOut.status).toBe(401);
  });


  it("exposes the complete Step 21 tool catalogue and zero prompts with proper annotations and stateless 2026-07-28 discovery", async () => {
    const user = await signUpAndIssueMcpToken({
      name: "Test Manager",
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

    const { status, payload } = await sendMcpRequest("tools/list", {}, 61, {
      token: user.accessToken,
    });
    expect(status).toBe(200);
    const tools = (payload.result?.tools ?? []) as ListedTool[];
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(TOOL_SCOPES).sort());

    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const tool of tools) {
      expect(tool.description?.trim().length).toBeGreaterThan(20);
      expect(tool.inputSchema).toBeDefined();
      expect(tool.outputSchema).toBeDefined();
      expect(tool.annotations?.title).toBeTruthy();
      expect(tool.annotations?.openWorldHint).toBe(false);
      expect(tool.annotations?.destructiveHint).toBe(
        tool.name === "remove_member" || tool.name === "revoke_warehouse_access",
      );

      const props = (
        tool.inputSchema as { properties?: Record<string, unknown> }
      )?.properties;
      expect(props?.orgId).toBeUndefined();
      expect(props?.org_id).toBeUndefined();
      expect(props?.organizationId).toBeUndefined();
      expect(props?.userId).toBeUndefined();
      expect(props?.user_id).toBeUndefined();
    }

    for (const readTool of [
      "who_am_i",
      "list_my_companies",
      "get_company_settings",
      "list_company_members",
      "list_my_warehouses",
    ]) {
      expect(byName.get(readTool)?.annotations?.readOnlyHint).toBe(true);
      expect(byName.get(readTool)?.annotations?.idempotentHint).toBe(true);
    }

    const declinedStream = await openAuthenticatedListenStream(
      user.accessToken,
      { toolsListChanged: true },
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
    } finally {
      await declinedStream.close();
    }
  });

  it("verifies URL normalization, error redaction (including PG DETAIL row snippets), and forTenant transaction lifecycle", async () => {
    expect(
      normalizeDatabaseUrl(
        "postgresql://u:p@ep-test.aws.neon.tech/neondb?sslmode=require&channel_binding=require",
        { forWorkersRuntime: true, requireDirectHost: true },
      ),
    ).toBe("postgresql://u:p@ep-test.aws.neon.tech/neondb?sslmode=verify-full");

    expect(() =>
      normalizeDatabaseUrl(
        "postgresql://u:p@ep-test-pooler.aws.neon.tech/neondb?sslmode=verify-full",
        { requireDirectHost: true },
      ),
    ).toThrow(/direct/i);

    expect(() =>
      normalizeDatabaseUrl(
        "postgresql://u:p@ep-test.aws.neon.tech/neondb?sslmode=disable",
      ),
    ).toThrow(DbConfigError);

    expect(new ToolInputError("invalid input").name).toBe("ToolInputError");

    const sanitized = sanitizeDbError(
      Object.assign(
        new Error(
          "duplicate key postgres://user:secret@host/neondb Key (org_id, code)=(org_123, WH-1) already exists DETAIL: Failing row contains (org_123, secret_name).",
        ),
        { code: "23505" },
      ),
    );
    expect(sanitized).toContain("[PG 23505]");
    expect(sanitized).toContain("postgresql://[REDACTED]");
    expect(sanitized).toContain("DETAIL: [REDACTED]");
    expect(sanitized).not.toContain("secret");
    expect(sanitized).not.toContain("org_123");

    expect(env).not.toHaveProperty("DATABASE_URL");
    expect(env).not.toHaveProperty("OWNER_DATABASE_URL");
    expect(JSON.parse(env.TEST_WORKER_CONFIG_JSON!)).toEqual(
      expectedWorkerConfigs.test,
    );

    const statements: string[] = [];
    let endCount = 0;
    const mockTxClient = (shouldThrowOnCallback: boolean): PgClientLike => ({
      on() {
        return this;
      },
      async connect() {},
      query: (async (sql: string, params?: unknown[]) => {
        statements.push(params ? `${sql} :: ${JSON.stringify(params)}` : sql);
        if (shouldThrowOnCallback && sql === "SELECT 1") {
          throw new Error("boom");
        }
        return { rows: [], rowCount: 0 };
      }) as unknown as PgClientLike["query"],
      async end() {
        endCount += 1;
      },
    });

    const fakeEnv = {
      ...env,
      HYPERDRIVE: {
        connectionString: "postgresql://stockroom_app:pw@127.0.0.1:5432/neondb",
      } as unknown as Hyperdrive,
    } as Env;

    await forTenant(
      { env: fakeEnv, orgId: "org_abc" },
      async (tx) => {
        await tx.query("SELECT 1");
      },
      { createClient: () => mockTxClient(false) },
    );
    expect(statements).toEqual([
      "BEGIN",
      'SELECT set_config(\'app.tenant_id\', $1, true) :: ["org_abc"]',
      "SELECT 1",
      "COMMIT",
    ]);
    expect(endCount).toBe(1);

    statements.length = 0;
    await expect(
      forTenant(
        { env: fakeEnv, orgId: "org_abc" },
        async (tx) => {
          await tx.query("SELECT 1");
        },
        { createClient: () => mockTxClient(true) },
      ),
    ).rejects.toThrow("boom");
    expect(statements).toEqual([
      "BEGIN",
      'SELECT set_config(\'app.tenant_id\', $1, true) :: ["org_abc"]',
      "SELECT 1",
      "ROLLBACK",
    ]);
    expect(endCount).toBe(2);

    await expect(
      forTenant({ env: fakeEnv, orgId: "   " }, async () => {}),
    ).rejects.toThrow(DbConfigError);
    await expect(
      withHyperdriveClient(
        withTestEnvOverrides({ HYPERDRIVE: undefined }),
        async () => {},
      ),
    ).rejects.toThrow(DbConfigError);
  });

  it("enforces Lesson 19.10 Postgres hardening on the shared Neon test database (neondb)", async () => {
    const tables = [
      "categories",
      "company_holidays",
      "company_settings",
      "inventory_csv_import_batches",
      "inventory_csv_import_failures",
      "inventory_csv_imports",
      "inventory_csv_previews",
      "inventory_receipt_lines",
      "inventory_receipts",
      "inventory_user_roles",
      "inventory_workflows",
      "movement_vouchers",
      "products",
      "purchase_order_lines",
      "purchase_orders",
      "stock_correction_requests",
      "stock_movements",
      "supplier_products",
      "suppliers",
      "transfer_lines",
      "transfers",
      "units",
      "warehouse_access",
      "warehouse_minimum_audit",
      "warehouse_stock",
      "warehouses",
    ];

    await withHyperdriveClient(
      env,
      async (client) => {
        await assertTestBranchMarker(client, "shared neondb");

        const roleRes = await client.query<{
          rolname: string;
          rolbypassrls: boolean;
          rolsuper: boolean;
          rolcreatedb: boolean;
          rolcreaterole: boolean;
          rolinherit: boolean;
        }>(
          `SELECT rolname, rolbypassrls, rolsuper, rolcreatedb, rolcreaterole, rolinherit
           FROM pg_roles
           WHERE rolname = current_user`,
        );
        expect(roleRes.rows).toEqual([
          {
            rolname: "stockroom_app",
            rolbypassrls: false,
            rolsuper: false,
            rolcreatedb: false,
            rolcreaterole: false,
            rolinherit: false,
          },
        ]);

        const neonSuperRes = await client.query<{ is_member: boolean }>(
          "SELECT pg_has_role(current_user, 'neon_superuser', 'MEMBER') AS is_member",
        );
        expect(neonSuperRes.rows[0]?.is_member).toBe(false);

        await expect(
          client.query("SELECT * FROM public.schema_migrations"),
        ).rejects.toMatchObject({ code: "42501" });
        await expect(
          client.query("CREATE TABLE public.rogue_table (id integer)"),
        ).rejects.toMatchObject({ code: "42501" });

        for (const table of tables) {
          const noTenant = await client.query(`SELECT * FROM public.${table}`);
          expect(noTenant.rows).toEqual([]);
          await expect(
            client.query(`TRUNCATE TABLE public.${table}`),
          ).rejects.toMatchObject({ code: "42501" });
        }
      },
      {},
      "HYPERDRIVE",
    );

    await withDirectPgClient(getOwnerTestUrl(), async (ownerClient) => {
      await assertTestBranchMarker(ownerClient, "shared neondb");

      const migRes = await ownerClient.query<{ filename: string }>(
        "SELECT filename FROM public.schema_migrations ORDER BY filename",
      );
      expect(migRes.rows.map((r) => r.filename)).toEqual([
        "0001_inventory_access_foundation.sql",
        "0002_connector_role_and_grants.sql",
        "0003_rls_and_hardening.sql",
        "0004_inventory_schema.sql",
        "0005_inventory_grants_and_rls.sql",
        "0006_inventory_async_schema.sql",
        "0007_inventory_async_grants_and_rls.sql",
        "0008_inventory_integrity.sql",
      ]);

      const rlsFlags = await ownerClient.query<{
        relname: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
      }>(
        `SELECT cls.relname, cls.relrowsecurity, cls.relforcerowsecurity
         FROM pg_class AS cls
         INNER JOIN pg_namespace AS ns ON ns.oid = cls.relnamespace
         WHERE ns.nspname = 'public'
           AND cls.relkind = 'r'
           AND cls.relname = ANY($1::text[])
         ORDER BY cls.relname`, [tables],
      );
      expect(rlsFlags.rows).toEqual(
        tables.map((relname) => ({
          relname,
          relrowsecurity: true,
          relforcerowsecurity: true,
        })),
      );

      const secDefRes = await ownerClient.query<{ proname: string }>(
        `SELECT p.proname
         FROM pg_proc AS p
         INNER JOIN pg_namespace AS n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.prosecdef = true`,
      );
      expect(secDefRes.rows).toEqual([]);

      const truncateGrants = await ownerClient.query<{
        grantee: string;
        table_name: string;
      }>(
        `SELECT grantee, table_name
         FROM information_schema.role_table_grants
         WHERE table_schema = 'public'
           AND table_name = ANY($1::text[])
           AND privilege_type = 'TRUNCATE'
           AND grantee IN ('PUBLIC', 'stockroom_app', current_user)`, [tables],
      );
      expect(truncateGrants.rows).toEqual([]);
    });
  }, 90_000);

  it("proves two-company RLS isolation across Step 21 foundation tables and 20/min UserState write rate limits", async () => {
    try {
      const companyA = await signUpAndIssueMcpToken({
        name: "Amina Manager",
        email: "amina@company-a.test",
        companyName: "Lahore Alpha Goods",
      });
      trackTestNeonOrgId(companyA.orgId);

      const companyB = await signUpAndIssueMcpToken({
        name: "Bilal Manager",
        email: "bilal@company-b.test",
        companyName: "Karachi Beta Goods",
      });
      trackTestNeonOrgId(companyB.orgId);

      const createA = await callTool(
        "create_warehouse",
        { code: "WH-LHR-1", name: "Lahore Pilot", isPilot: true },
        2001,
        { token: companyA.accessToken },
      );
      expect(
        (createA.payload.result as unknown as ToolCallResult).structuredContent?.code,
      ).toBe("WH-LHR-1");

      const createB = await callTool(
        "create_warehouse",
        { code: "WH-KHI-1", name: "Karachi Main", isPilot: true },
        2002,
        { token: companyB.accessToken },
      );
      expect(
        (createB.payload.result as unknown as ToolCallResult).structuredContent?.code,
      ).toBe("WH-KHI-1");

      const listA = await callTool("list_my_warehouses", {}, 2003, {
        token: companyA.accessToken,
      });
      const listB = await callTool("list_my_warehouses", {}, 2004, {
        token: companyB.accessToken,
      });
      expect(JSON.stringify(listA.payload)).toContain("WH-LHR-1");
      expect(JSON.stringify(listA.payload)).not.toContain("WH-KHI-1");
      expect(JSON.stringify(listB.payload)).toContain("WH-KHI-1");
      expect(JSON.stringify(listB.payload)).not.toContain("WH-LHR-1");

      const burstUser = await signUpAndIssueMcpToken({
        name: "Burst Manager",
        email: "burst@step21.test",
        companyName: "Burst Co",
      });
      trackTestNeonOrgId(burstUser.orgId);

      const burstResponses = await Promise.all(
        Array.from({ length: 22 }, (_, i) =>
          callTool(
            "create_warehouse",
            {
              code: `WH-B-${i + 1}`,
              name: `Burst Warehouse ${i + 1}`,
              isPilot: false,
            },
            3100 + i,
            { token: burstUser.accessToken },
          ),
        ),
      );
      const burstResults = burstResponses.map(
        (r) => r.payload.result as unknown as ToolCallResult,
      );
      expect(burstResults.filter((r) => !r.isError)).toHaveLength(20);
      expect(burstResults.filter((r) => r.isError === true)).toHaveLength(2);
    } finally {
      await clearTestNeonTenants();
    }
  }, 120_000);
});
