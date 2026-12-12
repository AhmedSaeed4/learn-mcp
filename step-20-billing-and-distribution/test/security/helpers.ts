import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { symmetricDecrypt } from "better-auth/crypto";
import { env, exports } from "cloudflare:workers";
import { expect } from "vitest";
import { createAuth } from "../../src/auth/better-auth";
import { type PgClientLike, withDirectPgClient } from "../../src/db/client";
import { seedCompanySalesData } from "../../src/db/seed";
import { assertTestBranchMarker } from "../neon-guard";

/**
 * Shared OAuth/MCP test helpers for the Step 18 security suites.
 * Adapted from the proven flow in `test/index.test.ts` (DCR registration →
 * PKCE authorize → signup → consent → token exchange), parameterised by
 * granted scopes so scope-refusal tests can mint narrow tokens.
 * These helpers also work under `vitest.tenancy-unit.config.ts` (D1 + Durable
 * Objects only) for the cases that never touch Neon.
 */

export const BASE_URL = "https://example.com";
export const MODERN_PROTOCOL_VERSION = "2026-07-28";
export const FULL_SCOPES =
  "openid profile email offline_access stockroom:read stockroom:write stockroom:admin";

export interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

export interface McpHttpResult {
  status: number;
  payload: JsonRpcResponse;
  headers: Headers;
}

export interface SecurityAuthSession {
  accessToken: string;
  refreshToken: string;
  clientId: string;
  redirectUri: string;
  userId: string;
  orgId: string;
  email: string;
  name: string;
  cookieHeader: string;
}

export function fetchWorker(request: Request): Promise<Response> {
  return exports.default.fetch(request);
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function createPkcePair(): Promise<{ verifier: string; challenge: string }> {
  const verifier = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return { verifier, challenge: toBase64Url(new Uint8Array(digest)) };
}

function extractCookiesFromResponse(response: Response): string {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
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

async function registerDcrClient(options: {
  clientName: string;
  redirectUri: string;
}): Promise<{ clientId: string }> {
  const response = await fetchWorker(
    new Request(`${BASE_URL}/api/auth/oauth2/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: options.clientName,
        redirect_uris: [options.redirectUri],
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

/**
 * Signs a user up (creating their company as admin) and runs the full OAuth
 * consent flow, granting exactly `scopes` (default: the full Step 18 set).
 */
export async function signUpAndIssueToken(options: {
  name: string;
  email: string;
  password?: string;
  companyName?: string;
  scopes?: string;
  resource?: string;
}): Promise<SecurityAuthSession> {
  const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
  const resource = options.resource ?? `${BASE_URL}/mcp`;
  const scopes = options.scopes ?? FULL_SCOPES;
  const { clientId } = await registerDcrClient({
    clientName: "Step16 Security Client",
    redirectUri,
  });

  const { verifier, challenge } = await createPkcePair();
  const state = crypto.randomUUID();
  const authorizeUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", clientId);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("scope", scopes);
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("resource", resource);

  const authStart = await fetchWorker(
    new Request(authorizeUrl.toString(), { redirect: "manual" }),
  );
  expect(authStart.status).toBe(302);
  const loginUrl = new URL(authStart.headers.get("location")!, BASE_URL);
  expect(loginUrl.pathname).toBe("/login");
  const oauthQuery = buildSignedOAuthQuery(loginUrl.search);

  const signUpBody: Record<string, unknown> = {
    name: options.name,
    email: options.email,
    password: options.password ?? "StrongPass123!",
    oauth_query: oauthQuery,
  };
  if (options.companyName !== undefined) {
    signUpBody.companyName = options.companyName;
  }
  const signUpRes = await fetchWorker(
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
  const signUpData = (await signUpRes.json()) as { url?: string };
  expect(signUpData.url).toBeTruthy();
  const consentRedirectUrl = new URL(signUpData.url!, BASE_URL);
  const consentQuery = buildSignedOAuthQuery(consentRedirectUrl.search);

  const consentPostRes = await fetchWorker(
    new Request(`${BASE_URL}/api/auth/oauth2/consent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: BASE_URL,
        Cookie: cookieHeader,
      },
      body: JSON.stringify({ accept: true, oauth_query: consentQuery }),
    }),
  );
  expect(consentPostRes.status, await consentPostRes.clone().text()).toBe(200);
  const consentResult = (await consentPostRes.json()) as { url: string };
  const code = new URL(consentResult.url).searchParams.get("code");
  expect(code).toBeTruthy();

  const tokenRes = await fetchWorker(
    new Request(`${BASE_URL}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code!,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
        resource,
      }).toString(),
    }),
  );
  expect(tokenRes.status, await tokenRes.clone().text()).toBe(200);
  const tokenData = (await tokenRes.json()) as {
    access_token: string;
    refresh_token?: string;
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
  };
}

export function decodeJwtPayload(token: string): Record<string, unknown> {
  const payloadB64 = token.split(".")[1];
  if (!payloadB64) {
    throw new Error("Not a JWT");
  }
  const base64 = payloadB64.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  return JSON.parse(atob(padded)) as Record<string, unknown>;
}

/**
 * Signs an arbitrary payload with the test D1 JWKS private key. Used to
 * forge wrong-audience / expired tokens that are otherwise perfectly formed.
 */
export async function mintForgedToken(
  payloadOverrides: Record<string, unknown>,
): Promise<string> {
  const jwksRes = await fetchWorker(new Request(`${BASE_URL}/api/auth/jwks`));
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

export async function parseMcpResponse(
  response: Response,
): Promise<JsonRpcResponse> {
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

export interface SendOptions {
  fetchOverride?:(request:Request)=>Promise<Response>;
  token?: string;
  /** Authorization scheme to send the token under (default "Bearer"; "DPoP" exercises the H1 path). */
  authorizationScheme?: string;
  /** Modern 2026-07-28 envelope; omit for the legacy (ChatGPT-shaped) lane. */
  modernCapabilities?: Record<string, unknown>;
}

/** Sends one JSON-RPC request to `/mcp` in the chosen protocol era. */
export async function sendMcpRequest(
  method: string,
  params: Record<string, unknown> | undefined,
  id: number,
  options?: SendOptions,
): Promise<McpHttpResult> {
  const isModern = options?.modernCapabilities !== undefined;
  const requestParams = isModern
    ? {
        ...(params ?? {}),
        _meta: {
          [PROTOCOL_VERSION_META_KEY]: MODERN_PROTOCOL_VERSION,
          [CLIENT_INFO_META_KEY]: { name: "step16-security-tests", version: "1.0.0" },
          [CLIENT_CAPABILITIES_META_KEY]: options.modernCapabilities,
        },
      }
    : params;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (options?.token) {
    headers.Authorization = `${options.authorizationScheme ?? "Bearer"} ${options.token}`;
  }
  if (isModern) {
    headers["MCP-Protocol-Version"] = MODERN_PROTOCOL_VERSION;
    headers["Mcp-Method"] = method;
    if (typeof params?.name === "string") {
      headers["Mcp-Name"] = params.name;
    } else if (typeof params?.uri === "string") {
      headers["Mcp-Name"] = params.uri;
    } else if (typeof params?.taskId === "string") {
      // Modern lane requires Mcp-Name to echo the addressed task.
      headers["Mcp-Name"] = params.taskId;
    }
  }

  const response = await (options?.fetchOverride??fetchWorker)(
    new Request(`${BASE_URL}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        ...(requestParams !== undefined ? { params: requestParams } : {}),
      }),
    }),
  );
  const payload = await parseMcpResponse(response);
  return { status: response.status, payload, headers: response.headers };
}

export interface ConfirmationTokenInfo {
  token: string;
  typedValue: string;
  expiresAt: string;
  summary: string;
}

/** Reads a two-call confirmation arm (`status: "confirmation_required"`) off a result. */
export function confirmationFromPayload(
  payload: JsonRpcResponse,
): ConfirmationTokenInfo | null {
  const structured = payload.result?.structuredContent as
    | Record<string, unknown>
    | undefined;
  if (
    !structured ||
    structured.status !== "confirmation_required" ||
    typeof structured.confirmationToken !== "string"
  ) {
    return null;
  }
  return {
    token: structured.confirmationToken,
    typedValue:
      typeof structured.typedValue === "string" ? structured.typedValue : "",
    expiresAt: typeof structured.expiresAt === "string" ? structured.expiresAt : "",
    summary: typeof structured.summary === "string" ? structured.summary : "",
  };
}

/** One raw `tools/call` (no auto-confirmation). Ids are caller-managed. */
export async function callToolRaw(
  token: string,
  name: string,
  args: Record<string, unknown>,
  id: number,
  options?: SendOptions,
): Promise<McpHttpResult> {
  return sendMcpRequest(
    "tools/call",
    { name, arguments: args },
    id,
    { token, ...options },
  );
}

/**
 * `tools/call` that transparently completes the two-call confirmation flow
 * when the server asks (legacy/no-elicitation clients): first call returns
 * the sealed token, second call sends it back with the typed value. This
 * mirrors a cooperative user confirming in chat; the dedicated refusal
 * tests use `callToolRaw` to drive each failure mode explicitly.
 */
export async function callTool(
  token: string,
  name: string,
  args: Record<string, unknown>,
  id: number,
  options?: SendOptions & { autoConfirm?: boolean },
): Promise<McpHttpResult> {
  const first = await callToolRaw(token, name, args, id, options);
  if (options?.autoConfirm === false) {
    return first;
  }
  const confirmation = confirmationFromPayload(first.payload);
  if (!confirmation) {
    return first;
  }
  return callToolRaw(
    token,
    name,
    {
      ...args,
      confirmationToken: confirmation.token,
      confirmation: confirmation.typedValue,
    },
    id + 100_000,
    options,
  );
}

/**
 * Signs an existing user in and runs consent again, returning a token for
 * their *active* organisation (e.g. after accepting an invitation into
 * another company). The returned `orgId` is read from the token's `org_id`
 * claim, not guessed from membership rows.
 */
export async function issueTokenForExistingUser(options: {
  email: string;
  password: string;
  scopes?: string;
}): Promise<SecurityAuthSession> {
  const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
  const { clientId } = await registerDcrClient({
    clientName: "Step16 Existing-User Client",
    redirectUri,
  });
  const { verifier, challenge } = await createPkcePair();
  const state = crypto.randomUUID();
  const authorizeUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", clientId);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set(
    "scope",
    options.scopes ?? FULL_SCOPES,
  );
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("resource", `${BASE_URL}/mcp`);

  const authStart = await fetchWorker(
    new Request(authorizeUrl.toString(), { redirect: "manual" }),
  );
  const loginUrl = new URL(authStart.headers.get("location")!, BASE_URL);
  const oauthQuery = buildSignedOAuthQuery(loginUrl.search);

  const signInRes = await fetchWorker(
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

  const consentRes = await fetchWorker(
    new Request(`${BASE_URL}/api/auth/oauth2/consent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: BASE_URL,
        Cookie: cookieHeader,
      },
      body: JSON.stringify({ accept: true, oauth_query: consentQuery }),
    }),
  );
  expect(consentRes.status, await consentRes.clone().text()).toBe(200);
  const consentData = (await consentRes.json()) as { url: string };
  const code = new URL(consentData.url).searchParams.get("code")!;

  const tokenRes = await fetchWorker(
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
  expect(tokenRes.status, await tokenRes.clone().text()).toBe(200);
  const tokenData = (await tokenRes.json()) as {
    access_token: string;
    refresh_token?: string;
  };

  const claims = decodeJwtPayload(tokenData.access_token);
  const orgId = claims.org_id;
  expect(typeof orgId).toBe("string");
  const userRow = await env.AUTH_DB.prepare(
    'SELECT u."id" AS userId, u."name" AS name, u."email" AS email FROM "user" u WHERE u."email" = ? LIMIT 1',
  )
    .bind(options.email.toLowerCase())
    .first<{ userId: string; name: string; email: string }>();
  expect(userRow).toBeTruthy();

  return {
    accessToken: tokenData.access_token,
    refreshToken: tokenData.refresh_token ?? "",
    clientId,
    redirectUri,
    userId: userRow!.userId,
    orgId: orgId as string,
    email: userRow!.email,
    name: userRow!.name,
    cookieHeader,
  };
}

function getOwnerTestUrl(): string {
  const url = env.TEST_OWNER_DATABASE_URL?.trim();
  if (!url) {
    throw new Error(
      "TEST_OWNER_DATABASE_URL test binding is missing (Neon-backed security tests only).",
    );
  }
  return url;
}

/** Copies the demo sales dataset into a freshly signed-up test organisation. */
export async function seedTestOrg(orgId: string): Promise<void> {
  await withDirectPgClient(getOwnerTestUrl(), async (client) => {
    await assertTestBranchMarker(client);
    await seedCompanySalesData(client, orgId);
  });
}

/** Latest seeded order year for an org (report tests). */
export async function getSeededYear(orgId: string): Promise<number> {
  return withDirectPgClient(getOwnerTestUrl(), async (client) => {
    await assertTestBranchMarker(client);
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const result = await client.query<{ year: number }>(
        "SELECT EXTRACT(YEAR FROM MAX(order_date))::INTEGER AS year FROM public.orders WHERE org_id = $1",
        [orgId],
      );
      await client.query("COMMIT");
      const year = result.rows[0]?.year;
      if (!year) {
        throw new Error(`No orders seeded for ${orgId}.`);
      }
      return year;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  });
}

/** Counts one org's orders through the owner connection (test-branch only). */
export async function countOrgOrders(orgId: string): Promise<number> {
  return withDirectPgClient(getOwnerTestUrl(), async (client) => {
    await assertTestBranchMarker(client);
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const result = await client.query<{ count: number }>(
        "SELECT COUNT(*)::INTEGER AS count FROM public.orders WHERE org_id = $1",
        [orgId],
      );
      await client.query("COMMIT");
      return result.rows[0]?.count ?? 0;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  });
}

/** Runs a callback with an owner Pg client after the test-branch guard passes. */
export async function withOwnerClient<T>(
  fn: (client: PgClientLike) => Promise<T>,
): Promise<T> {
  return withDirectPgClient(getOwnerTestUrl(), async (client) => {
    await assertTestBranchMarker(client);
    return fn(client);
  });
}

export function structuredContentOf(
  result: McpHttpResult,
): Record<string, unknown> {
  const structured = result.payload.result?.structuredContent;
  if (!structured || typeof structured !== "object") {
    throw new Error(
      `Expected structuredContent, got: ${JSON.stringify(result.payload)}`,
    );
  }
  return structured as Record<string, unknown>;
}

export function resultTextOf(result: McpHttpResult): string {
  const content = result.payload.result?.content as
    | Array<{ type?: string; text?: string }>
    | undefined;
  return (content ?? [])
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("\n");
}
