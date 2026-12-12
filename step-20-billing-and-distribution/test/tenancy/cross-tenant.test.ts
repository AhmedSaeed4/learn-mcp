import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { symmetricDecrypt } from "better-auth/crypto";
import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth/better-auth";
import { worker } from "../../src/index";
import { withDirectPgClient } from "../../src/db/client";
import { seedCompanySalesData } from "../../src/db/seed";
import { deterministicTestEmbed } from "../../src/embeddings/embedder";
import { resolveTenantContext } from "../../src/tenant/context";
import { tenantKey } from "../../src/tenant/helpers";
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

function getSharedOwnerTestUrl(): string {
  const url = env.TEST_OWNER_DATABASE_URL?.trim();
  if (!url) {
    throw new Error("TEST_OWNER_DATABASE_URL test binding is missing.");
  }
  return url;
}

function getEnterpriseOwnerTestUrl(): string {
  const url = env.TEST_ENTERPRISE_OWNER_DATABASE_URL?.trim();
  if (!url) {
    throw new Error("TEST_ENTERPRISE_OWNER_DATABASE_URL test binding is missing.");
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

const trackedSharedOrgIds = new Set<string>();
const trackedEnterpriseOrgIds = new Set<string>();

async function cleanupTestDatabases(): Promise<void> {
  const cleanupDb = async (ownerUrl: string, orgIds: string[]) => {
    if (orgIds.length === 0) return;
    await withDirectPgClient(ownerUrl, async (client) => {
      await assertTestBranchMarker(client);
      for (const orgId of orgIds) {
        await client.query("BEGIN");
        try {
          await client.query("SELECT set_config('app.tenant_id', $1, true)", [
            orgId,
          ]);
          await client.query(
            "DELETE FROM public.event_deliveries WHERE org_id = $1",
            [orgId],
          );
          await client.query(
            "DELETE FROM public.sales_threshold_state WHERE org_id = $1",
            [orgId],
          );
          await client.query(
            "DELETE FROM public.event_outbox WHERE org_id = $1",
            [orgId],
          );
          await client.query(
            "DELETE FROM public.policy_passages WHERE org_id = $1",
            [orgId],
          );
          await client.query(
            "DELETE FROM public.policy_documents WHERE org_id = $1",
            [orgId],
          );
          await client.query(
            "DELETE FROM public.company_playbooks WHERE org_id = $1",
            [orgId],
          );
          await client.query(
            "DELETE FROM public.company_settings WHERE org_id = $1",
            [orgId],
          );
          await client.query(
            "DELETE FROM public.order_items WHERE org_id = $1",
            [orgId],
          );
          await client.query("DELETE FROM public.orders WHERE org_id = $1", [
            orgId,
          ]);
          await client.query(
            "DELETE FROM public.import_rows WHERE org_id = $1",
            [orgId],
          );
          await client.query("DELETE FROM public.imports WHERE org_id = $1", [
            orgId,
          ]);
          await client.query("DELETE FROM public.products WHERE org_id = $1", [
            orgId,
          ]);
          await client.query("DELETE FROM public.customers WHERE org_id = $1", [
            orgId,
          ]);
          await client.query(
            "DELETE FROM public.categories WHERE org_id = $1",
            [orgId],
          );
          await client.query("COMMIT");
        } catch (err) {
          await client.query("ROLLBACK").catch(() => {});
          throw err;
        }
      }
    });
  };

  await cleanupDb(getSharedOwnerTestUrl(), Array.from(trackedSharedOrgIds));
  await cleanupDb(
    getEnterpriseOwnerTestUrl(),
    Array.from(trackedEnterpriseOrgIds),
  );
  trackedSharedOrgIds.clear();
  trackedEnterpriseOrgIds.clear();
}

async function clearD1AndKv(): Promise<void> {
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

  const kvList = await env.TENANT_KV.list();
  for (const key of kvList.keys) {
    await env.TENANT_KV.delete(key.name);
  }
}

describe("test/tenancy cross-tenant isolation across shared (neondb) and enterprise (stockroom_enterprise)", () => {
  beforeEach(async () => {
    await clearD1AndKv();
  });

  it("enforces strict isolation across shared and enterprise tiers, KV cache, resources, omitted WHERE clauses, company switching, demotion, invitations, and removal", async () => {
    try {
      // 1. Provision Company A (shared tier in neondb), Company C (shared peer in neondb), and Company B (enterprise tier in stockroom_enterprise).
      const companyA = await signUpAndIssueToken({
        name: "Amina Shared",
        email: "amina@shared-a.test",
        companyName: "Alpha Shared Distributors",
      });
      trackedSharedOrgIds.add(companyA.orgId);

      const companyC = await signUpAndIssueToken({
        name: "Chaudhry Shared",
        email: "chaudhry@shared-c.test",
        companyName: "Charlie Shared Traders",
      });
      trackedSharedOrgIds.add(companyC.orgId);

      const companyB = await signUpAndIssueToken({
        name: "Bilal Enterprise",
        email: "bilal@enterprise-b.test",
        companyName: "Beta Enterprise Retail",
      });
      trackedEnterpriseOrgIds.add(companyB.orgId);

      // Promote Company B to dedicated enterprise database (`HYPERDRIVE_ENTERPRISE` -> `stockroom_enterprise`).
      await env.AUTH_DB.prepare(
        'UPDATE "tenants" SET "tier" = ?, "db_binding" = ?, "updated_at" = ? WHERE "org_id" = ?',
      )
        .bind(
          "enterprise",
          "HYPERDRIVE_ENTERPRISE",
          new Date().toISOString(),
          companyB.orgId,
        )
        .run();

      // Confirm who_am_i reflects live tier routing cleanly and /mcp sets Cache-Control: no-store + Vary: Authorization.
      const [whoA, whoB] = await Promise.all([
        callTool("who_am_i", {}, 10, companyA.accessToken),
        callTool("who_am_i", {}, 11, companyB.accessToken),
      ]);
      expect(whoA.headers.get("cache-control")).toBe("no-store");
      expect(whoA.headers.get("vary")?.toLowerCase()).toContain("authorization");
      expect(whoA.result?.structuredContent).toMatchObject({
        organizationId: companyA.orgId,
        tier: "shared",
        role: "admin",
      });
      expect(whoA.result?.content[0]?.text).toContain('"shared" tier');
      expect(whoB.result?.structuredContent).toMatchObject({
        organizationId: companyB.orgId,
        tier: "enterprise",
        role: "admin",
      });
      expect(whoB.result?.content[0]?.text).toContain('"enterprise" tier');

      // 2. Seed Company A and Company C in `neondb`, and Company B exclusively in `stockroom_enterprise`.
      await withDirectPgClient(getSharedOwnerTestUrl(), async (sharedOwner) => {
        await assertTestBranchMarker(sharedOwner, "shared neondb");
        await seedCompanySalesData(sharedOwner, companyA.orgId);
        await seedCompanySalesData(sharedOwner, companyC.orgId);

        await sharedOwner.query("BEGIN");
        try {
          await sharedOwner.query(
            "SELECT set_config('app.tenant_id', $1, true)",
            [companyA.orgId],
          );
          await sharedOwner.query(
            "INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status) VALUES ($1, 'ORD-SHARED-A-ONLY', 'CUST-001', '2026-02-01', 'confirmed')",
            [companyA.orgId],
          );
          await sharedOwner.query(
            "INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, 'ORD-SHARED-A-ONLY', 1, 'PROD-RICE25', 4, 52.00)",
            [companyA.orgId],
          );
          const riceVecA = deterministicTestEmbed(
            "Aged long-grain white basmati rice packed in a heavy-duty 25 kg woven sack.",
          );
          await sharedOwner.query(
            "UPDATE public.products SET description_embedding = $1::vector(1024) WHERE org_id = $2 AND product_id = 'PROD-RICE25'",
            [`[${riceVecA.join(",")}]`, companyA.orgId],
          );

          await sharedOwner.query(
            "SELECT set_config('app.tenant_id', $1, true)",
            [companyC.orgId],
          );
          await sharedOwner.query(
            "INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status) VALUES ($1, 'ORD-SHARED-C-ONLY', 'CUST-001', '2026-02-02', 'confirmed')",
            [companyC.orgId],
          );
          await sharedOwner.query(
            "INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, 'ORD-SHARED-C-ONLY', 1, 'PROD-RICE25', 2, 52.00)",
            [companyC.orgId],
          );
          const riceVecC = deterministicTestEmbed(
            "Aged long-grain white basmati rice packed in a heavy-duty 25 kg woven sack.",
          );
          await sharedOwner.query(
            "UPDATE public.products SET description_embedding = $1::vector(1024) WHERE org_id = $2 AND product_id = 'PROD-RICE25'",
            [`[${riceVecC.join(",")}]`, companyC.orgId],
          );
          const sharedCDesc =
            "Premium Kashmiri saffron threads in a 1 kg velvet-lined tin exclusive to Charlie Traders.";
          const sharedCVec = deterministicTestEmbed(sharedCDesc);
          await sharedOwner.query(
            "INSERT INTO public.products (org_id, product_id, category_id, sku, name, description, description_embedding, catalog_price, active) VALUES ($1, 'PROD-SHARED-C-ONLY', 'CAT-GRAINS', 'SKU-SHARED-C-99', 'Charlie Saffron Reserve 1kg', $2, $3::vector(1024), 450.00, true)",
            [companyC.orgId, sharedCDesc, `[${sharedCVec.join(",")}]`],
          );
          await sharedOwner.query("COMMIT");
        } catch (err) {
          await sharedOwner.query("ROLLBACK").catch(() => {});
          throw err;
        }
      });

      await withDirectPgClient(
        getEnterpriseOwnerTestUrl(),
        async (entOwner) => {
          await assertTestBranchMarker(
            entOwner,
            "enterprise stockroom_enterprise",
          );
          await seedCompanySalesData(entOwner, companyB.orgId);

          await entOwner.query("BEGIN");
          try {
            await entOwner.query(
              "SELECT set_config('app.tenant_id', $1, true)",
              [companyB.orgId],
            );
            await entOwner.query(
              "INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, 'CUST-ENT-B-ONLY', 'Enterprise Exclusive Buyer', 'buyer@ent-b.example', 'Islamabad')",
              [companyB.orgId],
            );
            const entDesc =
              "Exclusive 50 kg Enterprise Gold Rice sack for platinum hospitality chains.";
            const entVec = deterministicTestEmbed(entDesc);
            await entOwner.query(
              "INSERT INTO public.products (org_id, product_id, category_id, sku, name, description, description_embedding, catalog_price, active) VALUES ($1, 'PROD-ENT-B-ONLY', 'CAT-GRAINS', 'SKU-ENT-B', 'Enterprise Gold Rice 50kg', $2, $3::vector(1024), 120.00, true)",
              [companyB.orgId, entDesc, `[${entVec.join(",")}]`],
            );
            await entOwner.query(
              "INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status) VALUES ($1, 'ORD-ENT-B-ONLY', 'CUST-ENT-B-ONLY', '2026-02-05', 'delivered')",
              [companyB.orgId],
            );
            await entOwner.query(
              "INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, 'ORD-ENT-B-ONLY', 1, 'PROD-ENT-B-ONLY', 10, 120.00)",
              [companyB.orgId],
            );
            await entOwner.query("COMMIT");
          } catch (err) {
            await entOwner.query("ROLLBACK").catch(() => {});
            throw err;
          }
        },
      );

      // Verify Company B has 0 rows in shared `neondb`, and Company A has 0 rows in `stockroom_enterprise`.
      await withDirectPgClient(getSharedOwnerTestUrl(), async (sharedOwner) => {
        const res = await sharedOwner.query<{ cnt: number }>(
          "SELECT COUNT(*)::int AS cnt FROM public.orders WHERE org_id = $1",
          [companyB.orgId],
        );
        expect(res.rows[0]?.cnt).toBe(0);
      });
      await withDirectPgClient(
        getEnterpriseOwnerTestUrl(),
        async (entOwner) => {
          const res = await entOwner.query<{ cnt: number }>(
            "SELECT COUNT(*)::int AS cnt FROM public.orders WHERE org_id = $1",
            [companyA.orgId],
          );
          expect(res.rows[0]?.cnt).toBe(0);
        },
      );

      // 3. Verify tools isolate orders & summaries across shared (A) and enterprise (B).
      const [ordersA, ordersB, summaryA, summaryB] = await Promise.all([
        callTool("list_orders", { limit: 50 }, 20, companyA.accessToken),
        callTool("list_orders", { limit: 50 }, 21, companyB.accessToken),
        callTool(
          "get_sales_summary",
          { groupBy: "month", limit: 24 },
          22,
          companyA.accessToken,
        ),
        callTool(
          "get_sales_summary",
          { groupBy: "month", limit: 24 },
          23,
          companyB.accessToken,
        ),
      ]);

      const orderIdsA = (
        ordersA.result?.structuredContent?.orders as Array<{ orderId: string }>
      ).map((o) => o.orderId);
      const orderIdsB = (
        ordersB.result?.structuredContent?.orders as Array<{ orderId: string }>
      ).map((o) => o.orderId);

      expect(orderIdsA).toContain("ORD-SHARED-A-ONLY");
      expect(orderIdsA).not.toContain("ORD-ENT-B-ONLY");
      expect(orderIdsA).not.toContain("ORD-SHARED-C-ONLY");

      expect(orderIdsB).toContain("ORD-ENT-B-ONLY");
      expect(orderIdsB).not.toContain("ORD-SHARED-A-ONLY");
      expect(orderIdsB).not.toContain("ORD-SHARED-C-ONLY");

      expect(summaryA.result?.structuredContent?.totals).toEqual({
        orderCount: 20,
        unitsSold: 418,
        revenue: 9003,
      });
      expect(summaryB.result?.structuredContent?.totals).toEqual({
        orderCount: 20,
        unitsSold: 424,
        revenue: 9995,
      });

      const dashboardPeriod = { dateFrom: "2026-02-01", dateTo: "2026-02-28" };
      const dashboardArgs = { panels: [
        { kind: "ordersTable", period: dashboardPeriod, limit: 20 },
        { kind: "kpi", period: dashboardPeriod, showMarginTargets: true },
      ] };
      const [dashboardA, dashboardB] = await Promise.all([
        callTool("open_sales_dashboard", dashboardArgs, 24, companyA.accessToken),
        callTool("open_sales_dashboard", dashboardArgs, 25, companyB.accessToken),
      ]);
      expect(dashboardA.headers.get("cache-control")).toBe("no-store");
      expect(dashboardA.result?.structuredContent?.panels).toMatchObject([
        { kind: "ordersTable", orders: expect.arrayContaining([expect.objectContaining({ orderId: "ORD-SHARED-A-ONLY" })]) },
        { kind: "kpi", marginTargets: expect.arrayContaining([expect.objectContaining({ percent: expect.any(Number) })]) },
      ]);
      expect(dashboardB.result?.structuredContent?.panels).toMatchObject([
        { kind: "ordersTable", orders: expect.arrayContaining([expect.objectContaining({ orderId: "ORD-ENT-B-ONLY" })]) },
        { kind: "kpi", marginTargets: expect.arrayContaining([expect.objectContaining({ percent: expect.any(Number) })]) },
      ]);
      expect(JSON.stringify(dashboardA.result)).not.toContain("ORD-ENT-B-ONLY");
      expect(JSON.stringify(dashboardB.result)).not.toContain("ORD-SHARED-A-ONLY");

      // 4. Guessed IDs & guessed resource URIs (stockroom://orders/{orderId}) must fail across tenants.
      const crossOrderA = await callTool(
        "create_order",
        {
          customerId: "CUST-ENT-B-ONLY",
          items: [{ productId: "PROD-RICE25", quantity: 1 }],
        },
        30,
        companyA.accessToken,
      );
      expect(crossOrderA.result?.isError).toBe(true);
      expect(crossOrderA.result?.content[0]?.text).toBe(
        'Customer "CUST-ENT-B-ONLY" was not found.',
      );

      const crossProductA = await callTool(
        "create_order",
        {
          customerId: "CUST-001",
          items: [{ productId: "PROD-ENT-B-ONLY", quantity: 1 }],
        },
        31,
        companyA.accessToken,
      );
      expect(crossProductA.result?.isError).toBe(true);
      expect(crossProductA.result?.content[0]?.text).toBe(
        'Product "PROD-ENT-B-ONLY" was not found.',
      );

      // Own resource URI succeeds; guessed other-tenant resource URI fails (-32002 ResourceNotFound).
      const ownOrderResource = await sendMcp(
        "resources/read",
        { uri: "stockroom://orders/ORD-SHARED-A-ONLY" },
        32,
        companyA.accessToken,
      );
      expect(ownOrderResource.status).toBe(200);
      expect(ownOrderResource.payload.error).toBeUndefined();
      const ownContents = ownOrderResource.payload.result?.contents as Array<{
        text: string;
      }>;
      expect(JSON.parse(ownContents[0]!.text)).toMatchObject({
        organizationId: companyA.orgId,
        order: { orderId: "ORD-SHARED-A-ONLY" },
      });

      const guessedBFromA = await sendMcp(
        "resources/read",
        { uri: "stockroom://orders/ORD-ENT-B-ONLY" },
        33,
        companyA.accessToken,
      );
      expect(guessedBFromA.payload.error).toMatchObject({
        code: -32602,
        data: { uri: "stockroom://orders/ORD-ENT-B-ONLY" },
      });

      const guessedAFromB = await sendMcp(
        "resources/read",
        { uri: "stockroom://orders/ORD-SHARED-A-ONLY" },
        34,
        companyB.accessToken,
      );
      expect(guessedAFromB.payload.error).toMatchObject({
        code: -32602,
        data: { uri: "stockroom://orders/ORD-SHARED-A-ONLY" },
      });

      const profileA = await sendMcp(
        "resources/read",
        { uri: "stockroom://company/profile" },
        35,
        companyA.accessToken,
      );
      const profileAContent = profileA.payload.result?.contents as Array<{
        text: string;
      }>;
      expect(JSON.parse(profileAContent[0]!.text)).toMatchObject({
        organizationId: companyA.orgId,
        tier: "shared",
      });

      // Verify resources/list and resources/templates/list expose tenant-scoped resources.
      const [resList, tmplList] = await Promise.all([
        sendMcp("resources/list", {}, 36, companyA.accessToken),
        sendMcp("resources/templates/list", {}, 37, companyA.accessToken),
      ]);
      expect(
        (resList.payload.result?.resources as Array<{ uri: string }>).map(
          (r) => r.uri,
        ),
      ).toContain("stockroom://company/profile");
      expect(
        (
          tmplList.payload.result?.resourceTemplates as Array<{
            uriTemplate: string;
          }>
        ).map((t) => t.uriTemplate),
      ).toContain("stockroom://orders/{orderId}");

      // 5. Passing extra orgId / org_id / userId / user_id arguments to tools is strictly rejected.
      const assertStrictRejection = (res: {
        payload: JsonRpcResponse;
        result?: ToolCallResult;
      }) => {
        if (res.payload.error) {
          expect(res.payload.error.code).toBe(-32602);
          return;
        }
        expect(res.result?.isError).toBe(true);
        expect(res.result?.content[0]?.text).toMatch(
          /unrecognized|invalid|additional/i,
        );
      };

      for (const toolArgs of [
        { orgId: companyB.orgId, limit: 50 },
        { org_id: companyB.orgId, limit: 50 },
        { userId: companyB.userId, limit: 50 },
        { user_id: companyB.userId, limit: 50 },
      ]) {
        const spoofedList = await callTool(
          "list_orders",
          toolArgs,
          40,
          companyA.accessToken,
        );
        assertStrictRejection(spoofedList);
      }
      const spoofedWho = await callTool(
        "who_am_i",
        { org_id: companyB.orgId },
        41,
        companyA.accessToken,
      );
      assertStrictRejection(spoofedWho);

      for (const [toolName, baseArgs] of [
        ["search_sales_policy", { question: "What is our discount rule?" }],
        ["find_products", { searchText: "basmati rice" }],
        [
          "add_policy_document",
          { documentId: "spoof.md", content: "1. Spoofed rule." },
        ],
      ] as const) {
        for (const extraKey of ["orgId", "org_id", "userId", "user_id"] as const) {
          const spoofed = await callTool(
            toolName,
            {
              ...baseArgs,
              [extraKey]: extraKey.startsWith("org")
                ? companyB.orgId
                : companyB.userId,
            },
            42,
            companyA.accessToken,
          );
          assertStrictRejection(spoofed);
        }
      }

      // 6. KV cache & company settings isolation (get_company_settings + update_company_settings).
      const updateA = await callTool(
        "update_company_settings",
        {
          currency: "pkr",
          fiscalYearStartMonth: 7,
          salesAlertThreshold: 5000,
        },
        50,
        companyA.accessToken,
      );
      expect(updateA.result?.isError).not.toBe(true);
      expect(updateA.result?.structuredContent).toMatchObject({
        organizationId: companyA.orgId,
        currency: "PKR",
        fiscalYearStartMonth: 7,
        salesAlertThreshold: 5000,
      });

      const updateB = await callTool(
        "update_company_settings",
        {
          currency: "eur",
          fiscalYearStartMonth: 4,
          salesAlertThreshold: 25000,
        },
        51,
        companyB.accessToken,
      );
      expect(updateB.result?.isError).not.toBe(true);

      // Warm caches independently.
      const readA1 = await callTool(
        "get_company_settings",
        {},
        52,
        companyA.accessToken,
      );
      const readB1 = await callTool(
        "get_company_settings",
        {},
        53,
        companyB.accessToken,
      );
      expect(readA1.result?.structuredContent).toMatchObject({
        organizationId: companyA.orgId,
        currency: "PKR",
        source: "database",
      });
      expect(readB1.result?.structuredContent).toMatchObject({
        organizationId: companyB.orgId,
        currency: "EUR",
        source: "database",
      });

      // Second read hits each company's own KV key (`org:<orgId>:settings`).
      const [readA2, readB2] = await Promise.all([
        callTool("get_company_settings", {}, 54, companyA.accessToken),
        callTool("get_company_settings", {}, 55, companyB.accessToken),
      ]);
      expect(readA2.result?.structuredContent).toMatchObject({
        organizationId: companyA.orgId,
        currency: "PKR",
        fiscalYearStartMonth: 7,
        source: "cache",
      });
      expect(readB2.result?.structuredContent).toMatchObject({
        organizationId: companyB.orgId,
        currency: "EUR",
        fiscalYearStartMonth: 4,
        source: "cache",
      });

      const rawKvA = await env.TENANT_KV.get(
        tenantKey({ orgId: companyA.orgId }, "settings"),
        "json",
      );
      const rawKvB = await env.TENANT_KV.get(
        tenantKey({ orgId: companyB.orgId }, "settings"),
        "json",
      );
      expect(rawKvA).toMatchObject({ currency: "PKR" });
      expect(rawKvB).toMatchObject({ currency: "EUR" });

      // Updating Company A invalidates only Company A's KV cache; Company B stays cached.
      await callTool(
        "update_company_settings",
        {
          currency: "USD",
          fiscalYearStartMonth: 1,
          salesAlertThreshold: 9000,
        },
        56,
        companyA.accessToken,
      );
      // Partial update: updating only `currency` preserves `fiscalYearStartMonth` and `salesAlertThreshold`.
      const partialA = await callTool(
        "update_company_settings",
        { currency: "jpy" },
        57,
        companyA.accessToken,
      );
      expect(partialA.result?.isError).not.toBe(true);
      expect(partialA.result?.structuredContent).toMatchObject({
        organizationId: companyA.orgId,
        currency: "JPY",
        fiscalYearStartMonth: 1,
        salesAlertThreshold: 9000,
      });
      const emptyUpdateA = await callTool(
        "update_company_settings",
        {},
        58,
        companyA.accessToken,
      );
      assertStrictRejection(emptyUpdateA);

      expect(
        await env.TENANT_KV.get(
          tenantKey({ orgId: companyA.orgId }, "settings"),
        ),
      ).toBeNull();
      expect(
        await env.TENANT_KV.get(
          tenantKey({ orgId: companyB.orgId }, "settings"),
          "json",
        ),
      ).toMatchObject({ currency: "EUR" });

      // 7. Query with its `WHERE org_id = ...` clause omitted inside withTenantDb:
      //    RLS blocks Company C in shared `neondb`, and enterprise routes to `stockroom_enterprise`.
      await withTenantDb(
        env,
        {
          orgId: companyA.orgId,
          tier: "shared",
          dbBinding: "HYPERDRIVE",
          requestId: "rls-shared-test",
        },
        async (tx) => {
          const noWhereRes = await tx.query<{
            org_id: string;
            order_id: string;
          }>("SELECT org_id, order_id FROM public.orders");
          expect(
            noWhereRes.rows.every((r) => r.org_id === companyA.orgId),
          ).toBe(true);
          expect(noWhereRes.rows.map((r) => r.order_id)).not.toContain(
            "ORD-SHARED-C-ONLY",
          );
          expect(noWhereRes.rows.map((r) => r.order_id)).not.toContain(
            "ORD-ENT-B-ONLY",
          );
        },
      );

      await withTenantDb(
        env,
        {
          orgId: companyB.orgId,
          tier: "enterprise",
          dbBinding: "HYPERDRIVE_ENTERPRISE",
          requestId: "rls-enterprise-test",
        },
        async (tx) => {
          const noWhereRes = await tx.query<{
            org_id: string;
            order_id: string;
          }>("SELECT org_id, order_id FROM public.orders");
          expect(
            noWhereRes.rows.every((r) => r.org_id === companyB.orgId),
          ).toBe(true);
          expect(noWhereRes.rows.map((r) => r.order_id)).toContain(
            "ORD-ENT-B-ONLY",
          );
          expect(noWhereRes.rows.map((r) => r.order_id)).not.toContain(
            "ORD-SHARED-A-ONLY",
          );
        },
      );

      // 8. Attempting to switch to a company the user does not belong to must fail.
      const illegalSwitch = await exports.default.fetch(
        `${BASE_URL}/api/auth/organization/set-active`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            Origin: BASE_URL,
            Cookie: companyA.cookieHeader,
          },
          body: JSON.stringify({ organizationId: companyB.orgId }),
        },
      );
      expect(illegalSwitch.ok).toBe(false);

      const sessionRowA = await env.AUTH_DB.prepare(
        'SELECT "id" FROM "session" WHERE "userId" = ? ORDER BY "createdAt" DESC LIMIT 1',
      )
        .bind(companyA.userId)
        .first<{ id: string }>();
      expect(sessionRowA?.id).toBeTruthy();

      const nowSec = Math.floor(Date.now() / 1000);
      const foreignToken = await mintRealSignedJwtFromD1Jwks({
        iss: `${BASE_URL}/api/auth`,
        sub: companyA.userId,
        sid: sessionRowA!.id,
        aud: `${BASE_URL}/mcp`,
        azp: companyA.clientId,
        org_id: companyB.orgId,
        iat: nowSec,
        exp: nowSec + 3600,
      });
      const foreignMcpCall = await sendMcp("tools/list", {}, 60, foreignToken);
      expect(foreignMcpCall.status).toBe(403);

      // 9. Invitations (verified-email rule), list_my_companies, member role enforcement, and immediate remove_member revocation.
      const inviteeEmail = "dana@invitee.test";
      const invitee = await signUpAndIssueToken({
        name: "Dana Invitee",
        email: inviteeEmail,
        companyName: "Dana Own Co",
      });
      trackedSharedOrgIds.add(invitee.orgId);

      // Invite Dana as 'member' into Company B (enterprise).
      const inviteRes = await callTool(
        "invite_member",
        { email: inviteeEmail, role: "member" },
        70,
        companyB.accessToken,
      );
      expect(inviteRes.result?.isError).not.toBe(true);
      const invitationId = String(
        inviteRes.result?.structuredContent?.invitationId ?? "",
      );
      expect(invitationId).toBeTruthy();
      expect(inviteRes.result?.structuredContent?.emailSent).toBe(false);
      expect(
        String(inviteRes.result?.structuredContent?.acceptUrl ?? ""),
      ).toContain(`${BASE_URL}/invitations?id=${encodeURIComponent(invitationId)}`);
      expect(inviteRes.result?.content[0]?.text).toContain(
        `${BASE_URL}/invitations?id=${encodeURIComponent(invitationId)}`,
      );
      expect(inviteRes.result?.content[0]?.text).toContain("expires");
      expect(inviteRes.result?.content[0]?.text).toContain(
        String(inviteRes.result?.structuredContent?.expiresAt ?? ""),
      );

      // GET /invitations unauthenticated redirects to /login with redirect preserved.
      const unauthInvPage = await exports.default.fetch(
        `${BASE_URL}/invitations?id=${encodeURIComponent(invitationId)}`,
        { redirect: "manual" },
      );
      expect(unauthInvPage.status).toBe(302);
      expect(unauthInvPage.headers.get("location")).toContain(
        "/login?redirect=%2Finvitations",
      );

      // GET /invitations authenticated as unverified Dana hides the Accept button.
      const unverifiedInvPage = await exports.default.fetch(
        `${BASE_URL}/invitations?id=${encodeURIComponent(invitationId)}`,
        { headers: { Cookie: invitee.cookieHeader } },
      );
      expect(unverifiedInvPage.status).toBe(200);
      expect(unverifiedInvPage.headers.get("referrer-policy")).toBe(
        "same-origin",
      );
      const unverifiedHtml = await unverifiedInvPage.text();
      expect(unverifiedHtml).toContain("not verified yet");
      expect(unverifiedHtml).not.toContain("Accept Invitation");

      // Unverified Dana (emailVerified = 0) cannot accept the invitation.
      const unverifiedAccept = await exports.default.fetch(
        `${BASE_URL}/invitations/accept`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            Origin: BASE_URL,
            Cookie: invitee.cookieHeader,
          },
          body: JSON.stringify({ invitationId }),
        },
      );
      expect(unverifiedAccept.status).toBe(403);

      // Verified Company A user visiting Company B's /invitations?id=... gets generic not-found (zero IDOR leak).
      await env.AUTH_DB.prepare(
        'UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?',
      )
        .bind(companyA.userId)
        .run();
      const idorInvPage = await exports.default.fetch(
        `${BASE_URL}/invitations?id=${encodeURIComponent(invitationId)}`,
        { headers: { Cookie: companyA.cookieHeader } },
      );
      expect(idorInvPage.status).toBe(200);
      const idorHtml = await idorInvPage.text();
      expect(idorHtml).toContain("was not found");
      expect(idorHtml).not.toContain("Beta Enterprise Retail");
      expect(idorHtml).not.toContain(inviteeEmail);
      expect(idorHtml).not.toContain("Accept Invitation");

      // Mismatched Origin header on /invitations/accept is rejected with 403 "Origin not allowed.".
      const mismatchedOriginAccept = await exports.default.fetch(
        `${BASE_URL}/invitations/accept`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Origin: "https://evil.example",
            Cookie: invitee.cookieHeader,
          },
          body: new URLSearchParams({ invitationId }).toString(),
        },
      );
      expect(mismatchedOriginAccept.status).toBe(403);
      expect(await mismatchedOriginAccept.json()).toEqual({
        error: "Origin not allowed.",
      });

      // Origin: null without sec-fetch-site: same-origin is rejected with 403.
      for (const secFetchSite of ["cross-site", null] as const) {
        const headers: Record<string, string> = {
          "Content-Type": "application/x-www-form-urlencoded",
          Origin: "null",
          Cookie: invitee.cookieHeader,
        };
        if (secFetchSite) {
          headers["Sec-Fetch-Site"] = secFetchSite;
        }
        const nullOriginRejected = await exports.default.fetch(
          `${BASE_URL}/invitations/accept`,
          {
            method: "POST",
            headers,
            body: new URLSearchParams({ invitationId }).toString(),
          },
        );
        expect(nullOriginRejected.status).toBe(403);
        expect(await nullOriginRejected.json()).toEqual({
          error: "Origin not allowed.",
        });
      }

      // Verified Company A user (wrong email) gets generic 404 on /invitations/accept (no existence/status leak).
      const wrongEmailAccept = await exports.default.fetch(
        `${BASE_URL}/invitations/accept`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            Origin: BASE_URL,
            Cookie: companyA.cookieHeader,
          },
          body: JSON.stringify({ invitationId }),
        },
      );
      expect(wrongEmailAccept.status).toBe(404);

      // Verified Dana accepts her own invitation via browser form POST with matching Origin
      // even when BETTER_AUTH_URL has trailing slash / whitespace.
      await env.AUTH_DB.prepare(
        'UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?',
      )
        .bind(invitee.userId)
        .run();
      const validAccept = await worker.fetch!(
        new Request(`${BASE_URL}/invitations/accept`, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Origin: BASE_URL,
            Cookie: invitee.cookieHeader,
          },
          body: new URLSearchParams({ invitationId }).toString(),
        }) as Request<unknown, IncomingRequestCfProperties<unknown>>,
        {
          ...env,
          BETTER_AUTH_URL: `  ${BASE_URL}/\n`,
        } as Env,
        {
          waitUntil() {},
          passThroughOnException() {},
          props: {},
        } as unknown as ExecutionContext,
      );
      expect(validAccept.status).toBe(200);
      const acceptedHtml = await validAccept.text();
      expect(acceptedHtml).toContain("Beta Enterprise Retail");
      expect(acceptedHtml).toContain("Joined");

      // Dana reconnects via OAuth selecting Company B.
      const danaInB = await connectExistingUserToOrg({
        email: inviteeEmail,
        password: "StrongPass123!",
        targetOrgId: companyB.orgId,
      });

      // list_my_companies shows both Dana's own company and Company B (active), without switching.
      const myCompanies = await callTool(
        "list_my_companies",
        {},
        71,
        danaInB.accessToken,
      );
      expect(myCompanies.result?.isError).not.toBe(true);
      expect(myCompanies.result?.structuredContent).toMatchObject({
        activeOrganizationId: companyB.orgId,
        activeTier: "enterprise",
      });
      expect(
        (myCompanies.result?.structuredContent?.companies as unknown[])?.length,
      ).toBe(2);
      expect(myCompanies.result?.content[0]?.text).toContain("reconnect");

      // As a 'member', Dana can read settings/orders in Company B, but receives 403 on all admin tools.
      const danaReadB = await callTool(
        "get_company_settings",
        {},
        72,
        danaInB.accessToken,
      );
      expect(danaReadB.result?.isError).not.toBe(true);
      expect(danaReadB.result?.structuredContent?.currency).toBe("EUR");

      for (const [toolName, args] of [
        [
          "update_company_settings",
          {
            currency: "USD",
            fiscalYearStartMonth: 1,
            salesAlertThreshold: 1,
          },
        ],
        [
          "update_company_playbook",
          {
            salesTargets: "Member cannot edit playbook",
          },
        ],
        ["invite_member", { email: "other@test.test", role: "member" }],
        ["remove_member", { email: companyB.email }],
        ["list_company_members", {}],
        [
          "add_policy_document",
          {
            documentId: "member-forbidden.md",
            content: "1. Members cannot upload policy documents.",
          },
        ],
      ] as const) {
        const denied = await callTool(
          toolName,
          args as Record<string, unknown>,
          73,
          danaInB.accessToken,
        );
        expect(denied.result?.isError).toBe(true);
        expect(denied.result?.content[0]?.text).toContain("403 Forbidden");
      }

      // Mid-token promotion & demotion: promote Dana to admin, confirm admin tool works,
      // then demote back to member and confirm the SAME token is refused on all admin tools.
      await env.AUTH_DB.prepare(
        'UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?',
      )
        .bind("admin", companyB.orgId, invitee.userId)
        .run();

      const promotedUpdate = await callTool(
        "update_company_settings",
        {
          currency: "GBP",
          fiscalYearStartMonth: 4,
          salesAlertThreshold: 30000,
        },
        730,
        danaInB.accessToken,
      );
      expect(promotedUpdate.result?.isError).not.toBe(true);

      await env.AUTH_DB.prepare(
        'UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?',
      )
        .bind("member", companyB.orgId, invitee.userId)
        .run();

      const demotedDashboard = await callTool("open_sales_dashboard", dashboardArgs, 731, danaInB.accessToken);
      expect(demotedDashboard.result?.structuredContent?.panels).toMatchObject([
        { kind: "ordersTable" },
        { kind: "kpi", marginNotice: expect.stringContaining("current company admin") },
      ]);
      expect(JSON.stringify(demotedDashboard.result)).not.toContain('"marginTargets":');

      for (const [toolName, args] of [
        [
          "update_company_settings",
          {
            currency: "EUR",
            fiscalYearStartMonth: 4,
            salesAlertThreshold: 25000,
          },
        ],
        [
          "update_company_playbook",
          {
            salesTargets: "Demoted member cannot edit playbook",
          },
        ],
        ["invite_member", { email: "demoted-check@test.test", role: "member" }],
        ["remove_member", { email: companyB.email }],
        [
          "add_policy_document",
          {
            documentId: "demoted-forbidden.md",
            content: "1. Demoted members cannot upload policy documents.",
          },
        ],
      ] as const) {
        const demotedDenied = await callTool(
          toolName,
          args as Record<string, unknown>,
          731,
          danaInB.accessToken,
        );
        expect(demotedDenied.result?.isError).toBe(true);
        expect(demotedDenied.result?.content[0]?.text).toContain("403 Forbidden");
      }

      // Admin Bilal removes Dana -> Dana's very next MCP call fails immediately with 403.
      const removeRes = await callTool(
        "remove_member",
        { email: inviteeEmail },
        74,
        companyB.accessToken,
      );
      expect(removeRes.result?.isError).not.toBe(true);
      expect(removeRes.result?.structuredContent).toMatchObject({
        organizationId: companyB.orgId,
        removedEmail: inviteeEmail,
      });

      const danaAfterRemoval = await callTool(
        "who_am_i",
        {},
        75,
        danaInB.accessToken,
      );
      expect(danaAfterRemoval.status).toBe(403);

      // Sole remaining admin cannot remove themselves.
      const selfRemoveSoleAdmin = await callTool(
        "remove_member",
        { email: companyB.email },
        76,
        companyB.accessToken,
      );
      expect(selfRemoveSoleAdmin.result?.isError).toBe(true);
      expect(selfRemoveSoleAdmin.result?.content[0]?.text).toContain(
        "only remaining admin",
      );

      // Origin: null + sec-fetch-site: same-origin (Chrome Referrer-Policy behavior) is allowed on /invitations/accept.
      const reinviteRes = await callTool(
        "invite_member",
        { email: inviteeEmail, role: "member" },
        77,
        companyB.accessToken,
      );
      expect(reinviteRes.result?.isError).not.toBe(true);
      const reinvitationId = String(
        reinviteRes.result?.structuredContent?.invitationId ?? "",
      );
      expect(reinvitationId).toBeTruthy();

      const nullOriginSameOriginAccept = await exports.default.fetch(
        `${BASE_URL}/invitations/accept`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Origin: "Null",
            "Sec-Fetch-Site": "same-origin",
            Cookie: invitee.cookieHeader,
          },
          body: new URLSearchParams({ invitationId: reinvitationId }).toString(),
        },
      );
      expect(nullOriginSameOriginAccept.status).toBe(200);
      const nullOriginAcceptedHtml = await nullOriginSameOriginAccept.text();
      expect(nullOriginAcceptedHtml).toContain("Beta Enterprise Retail");
      expect(nullOriginAcceptedHtml).toContain("Joined");

      // Creating an org through Better Auth organization API auto-provisions a `tenants` row.
      const createdOrgRes = await exports.default.fetch(
        `${BASE_URL}/api/auth/organization/create`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            Origin: BASE_URL,
            Cookie: companyA.cookieHeader,
          },
          body: JSON.stringify({
            name: "Alpha Second Branch",
            slug: `alpha-second-${crypto.randomUUID().slice(0, 8)}`,
          }),
        },
      );
      expect(createdOrgRes.status).toBe(200);
      const createdOrg = (await createdOrgRes.json()) as { id: string };
      const tenantRow = await env.AUTH_DB.prepare(
        'SELECT "tier", "db_binding" FROM "tenants" WHERE "org_id" = ?',
      )
        .bind(createdOrg.id)
        .first<{ tier: string; db_binding: string }>();
      expect(tenantRow).toEqual({ tier: "shared", db_binding: "HYPERDRIVE" });

      // 8. Cross-tenant pgvector isolation across shared peers (A & C in neondb) and enterprise (B in stockroom_enterprise).
      const addA = await callTool(
        "add_policy_document",
        {
          documentId: "discounts.md",
          content: [
            "# Alpha Discounts",
            "",
            "1. Alpha new customers receive up to a 20% introductory discount on their first wholesale order.",
            "2. Alpha VIP gold-tier freight rebates apply only to Alpha Shared Distributors.",
          ].join("\n"),
        },
        801,
        companyA.accessToken,
      );
      expect(addA.result?.isError).not.toBe(true);

      const addC = await callTool(
        "add_policy_document",
        {
          documentId: "discounts.md",
          content: [
            "# Charlie Discounts",
            "",
            "1. Charlie new customers receive at most a 4% introductory discount.",
            "2. Charlie emerald-vault-clearance rebate applies exclusively to Charlie Shared Traders.",
          ].join("\n"),
        },
        802,
        companyC.accessToken,
      );
      expect(addC.result?.isError).not.toBe(true);

      const addB = await callTool(
        "add_policy_document",
        {
          documentId: "discounts.md",
          content: [
            "# Beta Enterprise Discounts",
            "",
            "1. Beta Enterprise new customers are capped at a 5% introductory discount.",
            "2. Beta platinum-antarctic-coldchain terms apply solely to Beta Enterprise Retail.",
          ].join("\n"),
        },
        803,
        companyB.accessToken,
      );
      expect(addB.result?.isError).not.toBe(true);

      // Each company receives only its own discount limit and never sees another company's unique phrases.
      const [searchA, searchC, searchB] = await Promise.all([
        callTool(
          "search_sales_policy",
          { question: "What discount can a new customer get?" },
          804,
          companyA.accessToken,
        ),
        callTool(
          "search_sales_policy",
          { question: "What discount can a new customer get?" },
          805,
          companyC.accessToken,
        ),
        callTool(
          "search_sales_policy",
          { question: "What discount can a new customer get?" },
          806,
          companyB.accessToken,
        ),
      ]);

      const passagesA = searchA.result?.structuredContent?.passages as Array<{
        content: string;
      }>;
      const passagesC = searchC.result?.structuredContent?.passages as Array<{
        content: string;
      }>;
      const passagesB = searchB.result?.structuredContent?.passages as Array<{
        content: string;
      }>;

      expect(passagesA.some((p) => p.content.includes("20%"))).toBe(true);
      expect(passagesA.some((p) => p.content.includes("4%") || p.content.includes("5%"))).toBe(false);

      expect(passagesC.some((p) => p.content.includes("4%"))).toBe(true);
      expect(passagesC.some((p) => p.content.includes("20%") || p.content.includes("5%"))).toBe(false);

      expect(passagesB.some((p) => p.content.includes("5%"))).toBe(true);
      expect(passagesB.some((p) => p.content.includes("20%") || p.content.includes("4%"))).toBe(false);

      // Searching directly for Company C's and Company B's unique policy phrases from Company A must NEVER return them.
      const probeCFromA = await callTool(
        "search_sales_policy",
        { question: "emerald-vault-clearance rebate" },
        807,
        companyA.accessToken,
      );
      expect(probeCFromA.result?.structuredContent?.abstained).toBe(true);
      expect(probeCFromA.result?.structuredContent?.passages).toEqual([]);

      const probeBFromA = await callTool(
        "search_sales_policy",
        { question: "platinum-antarctic-coldchain terms" },
        808,
        companyA.accessToken,
      );
      expect(probeBFromA.result?.structuredContent?.abstained).toBe(true);
      expect(probeBFromA.result?.structuredContent?.passages).toEqual([]);

      // Even an omitted WHERE org_id query on policy_passages inside withTenantDb is isolated by forced RLS.
      const rlsPassagesForA = await withTenantDb(
        env,
        {
          orgId: companyA.orgId,
          tier: "shared",
          dbBinding: "HYPERDRIVE",
          requestId: "req-rls-policy-check",
        },
        async (tx) => {
          const res = await tx.query<{ org_id: string; content: string }>(
            "SELECT org_id, content FROM public.policy_passages",
          );
          return res.rows;
        },
      );
      expect(rlsPassagesForA.length).toBe(2);
      expect(rlsPassagesForA.every((r) => r.org_id === companyA.orgId)).toBe(true);

      // find_products isolates Company B's enterprise-only product from Company A.
      const [findProdA, findProdB] = await Promise.all([
        callTool(
          "find_products",
          { searchText: "Exclusive 50 kg Enterprise Gold Rice sack for platinum hospitality chains" },
          809,
          companyA.accessToken,
        ),
        callTool(
          "find_products",
          { searchText: "Exclusive 50 kg Enterprise Gold Rice sack for platinum hospitality chains" },
          810,
          companyB.accessToken,
        ),
      ]);
      const prodIdsA = (
        findProdA.result?.structuredContent?.products as Array<{ productId: string }>
      ).map((p) => p.productId);
      const prodIdsB = (
        findProdB.result?.structuredContent?.products as Array<{ productId: string }>
      ).map((p) => p.productId);
      expect(prodIdsA).not.toContain("PROD-ENT-B-ONLY");
      expect(prodIdsB).toContain("PROD-ENT-B-ONLY");

      // find_products isolates Company C's shared-tier product from Company A inside the SAME neondb table
      // across all three lookup paths: semantic vector, FTS word match, and exact product code.
      for (const [pathLabel, searchText, expectKeyword] of [
        [
          "vector",
          "Premium Kashmiri saffron threads in a velvet-lined tin",
          false,
        ],
        ["fts", "Kashmiri saffron velvet", true],
        ["exact-sku", "SKU-SHARED-C-99", true],
        ["exact-product-id", "PROD-SHARED-C-ONLY", true],
      ] as const) {
        const [resA, resC] = await Promise.all([
          callTool(
            "find_products",
            { searchText, limit: 5 },
            811,
            companyA.accessToken,
          ),
          callTool(
            "find_products",
            { searchText, limit: 5 },
            812,
            companyC.accessToken,
          ),
        ]);
        const listA = resA.result?.structuredContent?.products as Array<{
          productId: string;
        }>;
        const listC = resC.result?.structuredContent?.products as Array<{
          productId: string;
          keywordMatch: boolean;
        }>;
        expect(
          listA.map((p) => p.productId),
          `Shared neondb leak on ${pathLabel} path for "${searchText}"`,
        ).not.toContain("PROD-SHARED-C-ONLY");
        expect(listC[0]?.productId).toBe("PROD-SHARED-C-ONLY");
        if (expectKeyword) {
          expect(listC[0]?.keywordMatch).toBe(true);
        }
      }

      // open_order_form isolates Company B's enterprise products and Company C's shared products from Company A,
      // and tampering with create_order (simulating a widget callback) with another tenant's product fails closed.
      const [formA, formB, formC] = await Promise.all([
        callTool("open_order_form", {}, 813, companyA.accessToken),
        callTool("open_order_form", {}, 814, companyB.accessToken),
        callTool("open_order_form", {}, 815, companyC.accessToken),
      ]);
      const formAProducts = (
        formA.result?.structuredContent?.products as Array<{ productId: string }>
      ).map((p) => p.productId);
      const formBProducts = (
        formB.result?.structuredContent?.products as Array<{ productId: string }>
      ).map((p) => p.productId);
      const formCProducts = (
        formC.result?.structuredContent?.products as Array<{ productId: string }>
      ).map((p) => p.productId);

      expect(formAProducts).not.toContain("PROD-ENT-B-ONLY");
      expect(formAProducts).not.toContain("PROD-SHARED-C-ONLY");
      expect(formBProducts).toContain("PROD-ENT-B-ONLY");
      expect(formCProducts).toContain("PROD-SHARED-C-ONLY");

      const formACustomerId = (
        formA.result?.structuredContent?.customers as Array<{ customerId: string }>
      )[0]!.customerId;

      const crossTenantCreateB = await callTool(
        "create_order",
        {
          customerId: formACustomerId,
          status: "pending",
          items: [{ productId: "PROD-ENT-B-ONLY", quantity: 1 }],
        },
        816,
        companyA.accessToken,
      );
      expect(crossTenantCreateB.result?.isError).toBe(true);
      expect(crossTenantCreateB.result?.content[0]?.text).toContain("was not found");

      const crossTenantCreateC = await callTool(
        "create_order",
        {
          customerId: formACustomerId,
          status: "pending",
          items: [{ productId: "PROD-SHARED-C-ONLY", quantity: 1 }],
        },
        817,
        companyA.accessToken,
      );
      expect(crossTenantCreateC.result?.isError).toBe(true);
      expect(crossTenantCreateC.result?.content[0]?.text).toContain("was not found");

      // Cross-tenant Skills over MCP isolation across Company A (shared), Company B (enterprise), and Company C (shared).
      const [updPlaybookA, updPlaybookB, updPlaybookC] = await Promise.all([
        callTool(
          "update_company_playbook",
          { salesTargets: "Shared Alpha Playbook Only" },
          818,
          companyA.accessToken,
        ),
        callTool(
          "update_company_playbook",
          { salesTargets: "Enterprise Beta Playbook Only" },
          819,
          companyB.accessToken,
        ),
        callTool(
          "update_company_playbook",
          { salesTargets: "Shared Charlie Playbook Only" },
          820,
          companyC.accessToken,
        ),
      ]);
      expect(updPlaybookA.result?.isError).not.toBe(true);
      expect(updPlaybookB.result?.isError).not.toBe(true);
      expect(updPlaybookC.result?.isError).not.toBe(true);

      const [readSkillA, readSkillB, readSkillC] = await Promise.all([
        sendMcp(
          "resources/read",
          { uri: "skill://company-playbook/SKILL.md" },
          821,
          companyA.accessToken,
        ),
        sendMcp(
          "resources/read",
          { uri: "skill://company-playbook/SKILL.md" },
          822,
          companyB.accessToken,
        ),
        sendMcp(
          "resources/read",
          { uri: "skill://company-playbook/SKILL.md" },
          823,
          companyC.accessToken,
        ),
      ]);
      const skillTextA = (
        readSkillA.payload.result?.contents as Array<{ text?: string }>
      )[0]?.text;
      const skillTextB = (
        readSkillB.payload.result?.contents as Array<{ text?: string }>
      )[0]?.text;
      const skillTextC = (
        readSkillC.payload.result?.contents as Array<{ text?: string }>
      )[0]?.text;

      expect(skillTextA).toContain("Shared Alpha Playbook Only");
      expect(skillTextA).not.toContain("Enterprise Beta Playbook Only");
      expect(skillTextA).not.toContain("Shared Charlie Playbook Only");

      expect(skillTextB).toContain("Enterprise Beta Playbook Only");
      expect(skillTextB).not.toContain("Shared Alpha Playbook Only");
      expect(skillTextB).not.toContain("Shared Charlie Playbook Only");

      expect(skillTextC).toContain("Shared Charlie Playbook Only");
      expect(skillTextC).not.toContain("Shared Alpha Playbook Only");
      expect(skillTextC).not.toContain("Enterprise Beta Playbook Only");

      // Also verify skills/list and skills/get isolation & distinct digests across A, B, and C.
      const [listSkillA, listSkillB, listSkillC, getSkillB] = await Promise.all([
        sendMcp("skills/list", {}, 824, companyA.accessToken),
        sendMcp("skills/list", {}, 825, companyB.accessToken),
        sendMcp("skills/list", {}, 826, companyC.accessToken),
        sendMcp(
          "skills/get",
          { uri: "skill://company-playbook/SKILL.md" },
          827,
          companyB.accessToken,
        ),
      ]);
      const digestFromList = (res: { payload: JsonRpcResponse }) =>
        (
          (res.payload.result?.skills ?? []) as Array<{
            uri: string;
            resources: Array<{ digest: string }>;
          }>
        ).find((s) => s.uri === "skill://company-playbook/SKILL.md")
          ?.resources[0]?.digest;
      const digestA = digestFromList(listSkillA);
      const digestB = digestFromList(listSkillB);
      const digestC = digestFromList(listSkillC);
      expect(digestA).toBeTruthy();
      expect(digestB).toBeTruthy();
      expect(digestC).toBeTruthy();
      expect(new Set([digestA, digestB, digestC]).size).toBe(3);
      expect(
        (
          getSkillB.payload.result?.skill as {
            resources: Array<{ digest: string }>;
          }
        ).resources[0]?.digest,
      ).toBe(digestB);

      // Cross-tenant UserState Durable Object isolation: drafts & write rate limits never leak across A, B, and C.
      const draftA = await callTool(
        "add_to_draft",
        {
          customerId: formACustomerId,
          items: [{ productId: "PROD-RICE25", quantity: 2 }],
        },
        828,
        companyA.accessToken,
      );
      expect(draftA.result?.isError).not.toBe(true);

      const [viewDraftA, viewDraftB, viewDraftC] = await Promise.all([
        callTool("view_draft", {}, 829, companyA.accessToken),
        callTool("view_draft", {}, 830, companyB.accessToken),
        callTool("view_draft", {}, 831, companyC.accessToken),
      ]);
      expect(viewDraftA.result?.structuredContent?.hasDraft).toBe(true);
      expect(viewDraftB.result?.structuredContent?.hasDraft).toBe(false);
      expect(viewDraftC.result?.structuredContent?.hasDraft).toBe(false);

      // Exhaust Company A's remaining 20/min write rate limit and confirm B & C are completely unaffected.
      const exhaustA = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          callTool(
            "add_to_draft",
            { items: [{ productId: "PROD-RICE25", quantity: 1 }] },
            840 + i,
            companyA.accessToken,
          ),
        ),
      );
      expect(exhaustA.some((r) => r.result?.isError === true)).toBe(true);

      const draftB = await callTool(
        "add_to_draft",
        { items: [{ productId: "PROD-ENT-B-ONLY", quantity: 1 }] },
        870,
        companyB.accessToken,
      );
      const draftC = await callTool(
        "add_to_draft",
        { items: [{ productId: "PROD-SHARED-C-ONLY", quantity: 1 }] },
        871,
        companyC.accessToken,
      );
      expect(draftB.result?.isError).not.toBe(true);
      expect(draftC.result?.isError).not.toBe(true);
    } finally {
      await cleanupTestDatabases();
    }
  }, 240_000);

  it("isolates Step 18 event tables (event_outbox, sales_threshold_state, event_deliveries) and event reads across companies", async () => {
    const companyA = await signUpAndIssueToken({
      name: "Events Alpha",
      email: `events-alpha-${crypto.randomUUID()}@stockroom.test`,
      companyName: "Events Alpha Co",
    });
    const companyB = await signUpAndIssueToken({
      name: "Events Beta",
      email: `events-beta-${crypto.randomUUID()}@stockroom.test`,
      companyName: "Events Beta Co",
    });
    trackedSharedOrgIds.add(companyA.orgId);
    trackedSharedOrgIds.add(companyB.orgId);

    try {
      const sharedOwner = getSharedOwnerTestUrl();
      await withDirectPgClient(sharedOwner, async (client) => {
        await assertTestBranchMarker(client);
        await seedCompanySalesData(client, companyA.orgId);
        await seedCompanySalesData(client, companyB.orgId);
        for (const orgId of [companyA.orgId, companyB.orgId]) {
          await client.query("BEGIN");
          try {
            await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
            await client.query(
              "INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_alert_threshold) VALUES ($1, 'USD', 1, 1) ON CONFLICT (org_id) DO UPDATE SET sales_alert_threshold = 1",
              [orgId],
            );
            await client.query("COMMIT");
          } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            throw err;
          }
        }
      });

      const tenantB = await resolveTenantContext(
        env.AUTH_DB,
        companyB.userId,
        companyB.orgId,
        `req-${crypto.randomUUID()}`,
      );
      expect(tenantB).toBeTruthy();

      // Company A creates a real order: outbox + threshold rows land under A only.
      const created = await callTool(
        "create_order",
        {
          customerId: "CUST-001",
          orderDate: "2099-09-15",
          status: "confirmed",
          items: [{ productId: "PROD-RICE25", quantity: 1 }],
        },
        901,
        companyA.accessToken,
      );
      expect(created.result?.isError).not.toBe(true);
      const orderA = (
        created.result?.structuredContent?.order as { orderId: string }
      ).orderId;

      // Company B inserts its own (synthetic) rows into all three event tables.
      await withTenantDb(env, tenantB!, async (tx) => {
        await tx.query(
          `INSERT INTO public.event_outbox (org_id, event_id, name, data, actor_user_id, request_id)
           VALUES ($1, 'evt_cross_b', 'order.created', $2::jsonb, $3, 'req-cross-b')`,
          [
            companyB.orgId,
            JSON.stringify({
              orderId: "ORD-B-CROSS",
              customerId: "CUST-001",
              customerName: "BetaOnly",
              total: 9.99,
              currency: "USD",
              status: "pending",
              orderDate: "2099-09-16",
              itemCount: 1,
            }),
            companyB.userId,
          ],
        );
        await tx.query(
          `INSERT INTO public.sales_threshold_state (org_id, month, threshold, total, event_id)
           VALUES ($1, '2099-09', 1, 9.99, 'evt_cross_b')`,
          [companyB.orgId],
        );
        await tx.query(
          `INSERT INTO public.event_deliveries (org_id, subscription_id, event_id, attempts, delivered_at)
           VALUES ($1, 'sub_cross_b', 'evt_cross_b', 1, now())`,
          [companyB.orgId],
        );
      });

      // RLS matrix: each company sees exactly its own rows in all three tables.
      const countFor = async (orgId: string, userId: string, table: string) => {
        const tenant = await resolveTenantContext(
          env.AUTH_DB,
          userId,
          orgId,
          `req-${crypto.randomUUID()}`,
        );
        expect(tenant).toBeTruthy();
        return withTenantDb(env, tenant!, async (tx) => {
          // Deliberately no `WHERE org_id`: Postgres RLS alone must scope this.
          const res = await tx.query<{ count: string }>(
            `SELECT COUNT(*)::TEXT AS count FROM public.${table}`,
          );
          return Number(res.rows[0]!.count);
        });
      };
      expect(await countFor(companyA.orgId, companyA.userId, "event_outbox")).toBe(2);
      expect(await countFor(companyB.orgId, companyB.userId, "event_outbox")).toBe(1);
      expect(await countFor(companyA.orgId, companyA.userId, "sales_threshold_state")).toBe(1);
      expect(await countFor(companyB.orgId, companyB.userId, "sales_threshold_state")).toBe(1);
      expect(await countFor(companyA.orgId, companyA.userId, "event_deliveries")).toBe(0);
      expect(await countFor(companyB.orgId, companyB.userId, "event_deliveries")).toBe(1);

      // Tool surface: B's list_recent_events shows only B's synthetic event.
      const recentB = await callTool("list_recent_events", { limit: 10 }, 902, companyB.accessToken);
      const eventsB = recentB.result?.structuredContent?.events as Array<{
        eventId: string;
        data: { orderId?: string };
      }>;
      expect(eventsB.map((e) => e.eventId)).toEqual(["evt_cross_b"]);
      expect(eventsB[0]!.data.orderId).toBe("ORD-B-CROSS");

      // Poll surface: B replaying from 0 sees only its own occurrence.
      const pollB = await sendMcp(
        "events/poll",
        { name: "order.created", arguments: {}, cursor: "0" },
        903,
        companyB.accessToken,
      );
      const polledB = pollB.payload.result?.events as Array<{ eventId: string }>;
      expect(polledB.map((e) => e.eventId)).toEqual(["evt_cross_b"]);

      // And A's fallback view contains A's order but never B's synthetic event.
      const recentA = await callTool("list_recent_events", { limit: 10 }, 904, companyA.accessToken);
      const eventsA = recentA.result?.structuredContent?.events as Array<{
        eventId: string;
        data: { orderId?: string };
      }>;
      expect(eventsA.some((e) => e.data.orderId === orderA)).toBe(true);
      expect(eventsA.some((e) => e.eventId === "evt_cross_b")).toBe(false);
    } finally {
      await cleanupTestDatabases();
    }
  }, 240_000);
});
