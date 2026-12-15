import { verifyFixture } from "../verify-fixture";
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { symmetricDecrypt } from "better-auth/crypto";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth/better-auth";
import { worker } from "../../src/index";
import { withDirectPgClient } from "../../src/db/client";
import { resolveTenantContext } from "../../src/tenant/context";
import { withTenantDb } from "../../src/tenant/router";
import { assertTestBranchMarker } from "../neon-guard";

const BASE_URL = "https://example.com";
const MODERN_PROTOCOL_VERSION = "2026-07-28";

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: Record<string, unknown> };
}

interface ToolCallResult {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}

interface AuthSession {
  accessToken: string;
  clientId: string;
  redirectUri: string;
  userId: string;
  orgId: string;
  email: string;
  name: string;
  cookieHeader: string;
}

function getOwnerTestUrl(): string {
  const url = env.TEST_OWNER_DATABASE_URL?.trim();
  if (!url) {
    throw new Error("TEST_OWNER_DATABASE_URL test binding is missing.");
  }
  return url;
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
  const verifier = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return {
    verifier,
    challenge: toBase64Url(new Uint8Array(digest)),
  };
}

function extractCookies(response: Response): string {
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
    .map((c) => c.split(";")[0]?.trim())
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

async function registerDcrClient(redirectUri: string): Promise<string> {
  const response = await exports.default.fetch(
    `${BASE_URL}/api/auth/oauth2/register`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Tenancy Test Client",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    },
  );
  expect(response.status, await response.clone().text()).toBe(201);
  const data = (await response.json()) as { client_id: string };
  return data.client_id;
}

async function signUpAndIssueToken(options: {
  name: string;
  email: string;
  password?: string;
  companyName: string;
}): Promise<AuthSession> {
  const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
  const clientId = await registerDcrClient(redirectUri);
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

  const authStart = await exports.default.fetch(authorizeUrl.toString(), {
    redirect: "manual",
  });
  expect(authStart.status).toBe(302);
  const loginUrl = new URL(authStart.headers.get("location")!, BASE_URL);
  const oauthQuery = buildSignedOAuthQuery(loginUrl.search);

  const signUpRes = await exports.default.fetch(
    `${BASE_URL}/api/auth/sign-up/email`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: BASE_URL,
      },
      body: JSON.stringify({
        name: options.name,
        email: options.email,
        password: options.password ?? "StrongPass123!",
        companyName: options.companyName,
        oauth_query: oauthQuery,
      }),
    },
  );
  expect(signUpRes.status, await signUpRes.clone().text()).toBe(200);
  const cookieHeader = extractCookies(signUpRes);
  const signUpData = (await signUpRes.json()) as { url?: string };
  const consentUrl = new URL(signUpData.url!, BASE_URL);
  const consentQuery = buildSignedOAuthQuery(consentUrl.search);

  const consentRes = await exports.default.fetch(
    `${BASE_URL}/api/auth/oauth2/consent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: BASE_URL,
        Cookie: cookieHeader,
      },
      body: JSON.stringify({ accept: true, oauth_query: consentQuery }),
    },
  );
  expect(consentRes.status, await consentRes.clone().text()).toBe(200);
  const consentData = (await consentRes.json()) as { url: string };
  const code = new URL(consentData.url).searchParams.get("code")!;

  const tokenRes = await exports.default.fetch(
    `${BASE_URL}/api/auth/oauth2/token`,
    {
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
    },
  );
  expect(tokenRes.status, await tokenRes.clone().text()).toBe(200);
  const tokenData = (await tokenRes.json()) as { access_token: string };

  const userRow = await env.AUTH_DB.prepare(
    'SELECT u."id" AS userId, u."name" AS name, u."email" AS email, m."organizationId" AS orgId FROM "user" u INNER JOIN "member" m ON m."userId" = u."id" WHERE u."email" = ? LIMIT 1',
  )
    .bind(options.email.toLowerCase())
    .first<{ userId: string; name: string; email: string; orgId: string }>();
  expect(userRow).toBeTruthy();

  return {
    accessToken: tokenData.access_token,
    clientId,
    redirectUri,
    userId: userRow!.userId,
    orgId: userRow!.orgId,
    email: userRow!.email,
    name: userRow!.name,
    cookieHeader,
  };
}

async function connectExistingUserToOrg(options: {
  email: string;
  password: string;
  targetOrgId: string;
}): Promise<{ accessToken: string; cookieHeader: string }> {
  const redirectUri = "https://claude.ai/api/mcp/auth_callback";
  const clientId = await registerDcrClient(redirectUri);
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

  const authStart = await exports.default.fetch(authorizeUrl.toString(), {
    redirect: "manual",
  });
  const loginUrl = new URL(authStart.headers.get("location")!, BASE_URL);
  const oauthQuery = buildSignedOAuthQuery(loginUrl.search);

  const signInRes = await exports.default.fetch(
    `${BASE_URL}/api/auth/sign-in/email`,
    {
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
    },
  );
  expect(signInRes.status, await signInRes.clone().text()).toBe(200);
  const cookieHeader = extractCookies(signInRes);
  const signInData = (await signInRes.json()) as { url?: string };
  const consentUrl = new URL(signInData.url!, BASE_URL);
  const consentQuery = buildSignedOAuthQuery(consentUrl.search);

  const switchRes = await exports.default.fetch(
    `${BASE_URL}/api/auth/organization/set-active`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: BASE_URL,
        Cookie: cookieHeader,
      },
      body: JSON.stringify({ organizationId: options.targetOrgId }),
    },
  );
  expect(switchRes.status, await switchRes.clone().text()).toBe(200);

  const consentRes = await exports.default.fetch(
    `${BASE_URL}/api/auth/oauth2/consent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: BASE_URL,
        Cookie: cookieHeader,
      },
      body: JSON.stringify({ accept: true, oauth_query: consentQuery }),
    },
  );
  expect(consentRes.status, await consentRes.clone().text()).toBe(200);
  const consentData = (await consentRes.json()) as { url: string };
  const code = new URL(consentData.url).searchParams.get("code")!;

  const tokenRes = await exports.default.fetch(
    `${BASE_URL}/api/auth/oauth2/token`,
    {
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
    },
  );
  expect(tokenRes.status, await tokenRes.clone().text()).toBe(200);
  const tokenData = (await tokenRes.json()) as { access_token: string };
  return { accessToken: tokenData.access_token, cookieHeader };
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
  } else {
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
  }

  return `${headerB64}.${payloadB64}.${toBase64Url(new Uint8Array(signatureBytes))}`;
}

async function sendMcp(
  method: string,
  params: Record<string, unknown> | undefined,
  id: number,
  token: string,
): Promise<{ status: number; payload: JsonRpcResponse; headers: Headers }> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${token}`,
    "MCP-Protocol-Version": MODERN_PROTOCOL_VERSION,
    "Mcp-Method": method,
  };
  if (typeof params?.name === "string") {
    headers["Mcp-Name"] = params.name;
  } else if (typeof params?.uri === "string") {
    headers["Mcp-Name"] = params.uri;
  }

  const response = await exports.default.fetch(`${BASE_URL}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...(params ?? {}),
        _meta: {
          [PROTOCOL_VERSION_META_KEY]: MODERN_PROTOCOL_VERSION,
          [CLIENT_INFO_META_KEY]: { name: "tenancy-vitest", version: "1.0.0" },
          [CLIENT_CAPABILITIES_META_KEY]: {},
        },
      },
    }),
  });

  const contentType = response.headers.get("content-type") ?? "";
  let payload: JsonRpcResponse;
  if (contentType.includes("text/event-stream")) {
    const body = await response.text();
    const lines = body
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim())
      .filter((l) => l.length > 0 && l !== "[DONE]");
    payload = JSON.parse(lines.at(-1)!) as JsonRpcResponse;
  } else {
    payload = (await response.json()) as JsonRpcResponse;
  }

  return { status: response.status, payload, headers: response.headers };
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  id: number,
  token: string,
): Promise<{
  status: number;
  payload: JsonRpcResponse;
  headers: Headers;
  result?: ToolCallResult;
}> {
  const res = await sendMcp("tools/call", { name, arguments: args }, id, token);
  // Step 18: complete the two-call confirmation flow for Tier-A tools so
  // isolation assertions below keep exercising the executed action.
  const structured = res.payload.result?.structuredContent as
    | Record<string, unknown>
    | undefined;
  if (
    structured?.status === "confirmation_required" &&
    typeof structured.confirmationToken === "string" &&
    typeof structured.typedValue === "string" &&
    !("confirmationToken" in args)
  ) {
    const retry = await sendMcp(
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
      token,
    );
    return {
      ...retry,
      result: retry.payload.result as unknown as ToolCallResult | undefined,
    };
  }
  return {
    ...res,
    result: res.payload.result as unknown as ToolCallResult | undefined,
  };
}

const trackedOrgIds = new Set<string>();

async function cleanupTestDatabases(): Promise<void> {
  const orgIds = Array.from(trackedOrgIds);
  if (orgIds.length === 0) return;
  await withDirectPgClient(getOwnerTestUrl(), async (client) => {
    await assertTestBranchMarker(client);
    for (const orgId of orgIds) {
      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
        await client.query("DELETE FROM public.warehouse_access WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.inventory_user_roles WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.warehouses WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.company_settings WHERE org_id = $1", [orgId]);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      }
    }
  });
  trackedOrgIds.clear();
}

describe("test/tenancy shared-company and warehouse isolation (Neon test branch)", () => {

  it("enforces strict shared-table RLS, omitted WHERE isolation, warehouse grants, demotion, and removal", async () => {
    try {
      const runId = crypto.randomUUID();
      const sanaEmail = "sana." + runId + "@shared-a.test";
      const sanaPassword = "Fixture9!" + crypto.randomUUID();
      const companyA = await signUpAndIssueToken({
        name: "Amina Manager",
        email: "amina." + runId + "@shared-a.test",
        companyName: "Lahore Alpha Wholesale",
      });
      trackedOrgIds.add(companyA.orgId);

      const companyB = await signUpAndIssueToken({
        name: "Bilal Manager",
        email: "bilal." + runId + "@shared-b.test",
        companyName: "Multan Beta Distributors",
      });
      trackedOrgIds.add(companyB.orgId);

      await callTool("create_warehouse", { code: "WH-LHR-1", name: "Lahore Pilot", isPilot: true }, 1, companyA.accessToken);
      await callTool("create_warehouse", { code: "WH-LHR-2", name: "Lahore South", isPilot: false }, 2, companyA.accessToken);
      await callTool("create_warehouse", { code: "WH-MUX-1", name: "Multan Hub", isPilot: true }, 3, companyB.accessToken);

      const ctxA = await resolveTenantContext(env.AUTH_DB, companyA.userId, companyA.orgId, "req-a");
      const ctxB = await resolveTenantContext(env.AUTH_DB, companyB.userId, companyB.orgId, "req-b");
      expect(ctxA?.tier).toBe("shared");
      expect(ctxB?.tier).toBe("shared");

      const codesA = await withTenantDb(env, ctxA!, async (tx) => {
        const res = await tx.query<{ code: string }>("SELECT code FROM public.warehouses ORDER BY code");
        return res.rows.map((r) => r.code);
      });
      const codesB = await withTenantDb(env, ctxB!, async (tx) => {
        const res = await tx.query<{ code: string }>("SELECT code FROM public.warehouses ORDER BY code");
        return res.rows.map((r) => r.code);
      });
      expect(codesA).toEqual(["WH-LHR-1", "WH-LHR-2"]);
      expect(codesB).toEqual(["WH-MUX-1"]);

      const invite = await callTool(
        "invite_member",
        { email: sanaEmail, role: "member" },
        4,
        companyA.accessToken,
      );
      const acceptPath = String(invite.result?.structuredContent?.acceptPath ?? "");
      expect(acceptPath).toContain("/invitations?id=");

      const sana = await signUpAndIssueToken({
        name: "Sana Staff",
        password: sanaPassword,
        email: sanaEmail,
        companyName: "Sana Personal",
      });
      trackedOrgIds.add(sana.orgId);

      const membership = () => env.AUTH_DB.prepare(
        'SELECT id, role FROM member WHERE organizationId = ? AND userId = ?',
      ).bind(companyA.orgId, sana.userId).first<{ id: string; role: string }>();
      expect(await membership()).toBeNull();
      await verifyFixture(BASE_URL,sanaEmail,sana.cookieHeader);
      const acceptRes = await exports.default.fetch(`${BASE_URL}/invitations/accept`, {
        body: JSON.stringify({ invitationId: invite.result?.structuredContent?.invitationId }),
        method: "POST",
        headers: {
          Cookie: sana.cookieHeader,
          "Content-Type":"application/json", Accept:"application/json",
          Origin: BASE_URL,
        },
      });
      expect(acceptRes.status).toBe(200);
      const original = await membership();
      expect(original).toMatchObject({ id: expect.any(String), role: "member" });

      const sanaInA = await connectExistingUserToOrg({
        email: sanaEmail,
        password: sanaPassword,
        targetOrgId: companyA.orgId,
      });

      await callTool(
        "set_member_inventory_role",
        { memberEmail: sanaEmail, role: "staff" },
        5,
        companyA.accessToken,
      );
      await callTool(
        "grant_warehouse_access",
        {
          memberEmail: sanaEmail,
          warehouseCode: "WH-LHR-1",
          accessKind: "permanent",
          canWrite: true,
        },
        6,
        companyA.accessToken,
      );

      const sanaWarehouses = await callTool("list_my_warehouses", {}, 7, sanaInA.accessToken);
      const codesForSana = ((sanaWarehouses.result?.structuredContent?.warehouses ?? []) as Array<{ code: string }>).map((w) => w.code);
      expect(codesForSana).toEqual(["WH-LHR-1"]);

      await callTool("remove_member", { email: sanaEmail }, 8, companyA.accessToken);
      expect(await membership()).toBeNull();
      const afterRemoval = await callTool("list_my_warehouses", {}, 9, sanaInA.accessToken);
      expect(afterRemoval.status).toBe(403);

      // Re-inviting Sana creates a fresh D1 membershipId; prior role and warehouse grants MUST NOT revive.
      const reinvite = await callTool(
        "invite_member",
        { email: sanaEmail, role: "member" },
        10,
        companyA.accessToken,
      );
      const reinviteId = String(reinvite.result?.structuredContent?.invitationId ?? "");
      const reacceptRes = await exports.default.fetch(`${BASE_URL}/invitations/accept`, {
        method: "POST",
        headers: {
          Cookie: sana.cookieHeader,
          Origin: BASE_URL,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ invitationId: reinviteId }),
      });
      expect(reacceptRes.status).toBe(200);

      const renewed = await membership();
      expect(renewed).toMatchObject({ id: expect.any(String), role: "member" });
      expect(renewed!.id).not.toBe(original!.id);
      const sanaRejoined = await connectExistingUserToOrg({
        email: sanaEmail,
        password: sanaPassword,
        targetOrgId: companyA.orgId,
      });
      const rejoinedWarehouses = await callTool("list_my_warehouses", {}, 11, sanaRejoined.accessToken);
      expect(rejoinedWarehouses.result?.structuredContent?.effectiveRole).toBeNull();
      expect(rejoinedWarehouses.result?.structuredContent?.warehouses).toEqual([]);
    } finally {
      await cleanupTestDatabases();
    }
  });
});
