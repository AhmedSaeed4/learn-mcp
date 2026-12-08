import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { env, exports } from "cloudflare:workers";
import { introspectWorkflow } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withDirectPgClient } from "../../src/db/client";
import { seedCompanySalesData } from "../../src/db/seed";
import { assertTestBranchMarker } from "../neon-guard";

const BASE_URL = "https://example.com";
const MODERN_PROTOCOL_VERSION = "2026-07-28";

interface ToolCallResult {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}

interface AuthSession {
  accessToken: string;
  userId: string;
  orgId: string;
  email: string;
}

const trackedOrgIds = new Set<string>();

function getSharedOwnerTestUrl(): string {
  const url = env.TEST_OWNER_DATABASE_URL?.trim();
  if (!url) {
    throw new Error("TEST_OWNER_DATABASE_URL test binding is missing.");
  }
  return url;
}

function toolText(result: ToolCallResult): string {
  return result.content
    .map((item) => item.text ?? "")
    .join("\n")
    .trim();
}

async function invokeWorker(request: Request): Promise<Response> {
  return exports.default.fetch(request);
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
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
  return { verifier, challenge: toBase64Url(new Uint8Array(digest)) };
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

async function registerDcrClient(redirectUri: string): Promise<string> {
  const response = await invokeWorker(
    new Request(`${BASE_URL}/api/auth/oauth2/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Workflow Test Client",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    }),
  );
  expect(response.status, await response.clone().text()).toBe(201);
  const data = (await response.json()) as { client_id: string };
  return data.client_id;
}

async function signUpAndIssueToken(options: {
  name: string;
  email: string;
  companyName: string;
}): Promise<AuthSession> {
  const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
  const clientId = await registerDcrClient(redirectUri);
  const { verifier, challenge } = await createPkcePair();

  const authorizeUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", clientId);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("scope", "openid profile email offline_access");
  authorizeUrl.searchParams.set("state", crypto.randomUUID());
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("resource", `${BASE_URL}/mcp`);

  const authStart = await invokeWorker(
    new Request(authorizeUrl.toString(), { redirect: "manual" }),
  );
  expect(authStart.status).toBe(302);
  const loginUrl = new URL(authStart.headers.get("location")!, BASE_URL);
  const oauthQuery = buildSignedOAuthQuery(loginUrl.search);

  const signUpRes = await invokeWorker(
    new Request(`${BASE_URL}/api/auth/sign-up/email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: BASE_URL,
      },
      body: JSON.stringify({
        name: options.name,
        email: options.email,
        password: "StrongPass123!",
        companyName: options.companyName,
        oauth_query: oauthQuery,
      }),
    }),
  );
  expect(signUpRes.status, await signUpRes.clone().text()).toBe(200);
  const cookieHeader = extractCookies(signUpRes);
  const signUpData = (await signUpRes.json()) as { url?: string };
  const consentUrl = new URL(signUpData.url!, BASE_URL);
  const consentQuery = buildSignedOAuthQuery(consentUrl.search);

  const consentRes = await invokeWorker(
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

  const tokenRes = await invokeWorker(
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
  const tokenData = (await tokenRes.json()) as { access_token: string };

  const row = await env.AUTH_DB.prepare(
    'SELECT u."id" AS userId, u."email" AS email, m."organizationId" AS orgId FROM "user" u INNER JOIN "member" m ON m."userId" = u."id" WHERE u."email" = ? LIMIT 1',
  )
    .bind(options.email.toLowerCase())
    .first<{ userId: string; email: string; orgId: string }>();
  expect(row).toBeTruthy();

  return {
    accessToken: tokenData.access_token,
    userId: row!.userId,
    orgId: row!.orgId,
    email: row!.email,
  };
}

/** Signs an existing user in and issues a token for a company they already belong to. */
async function connectExistingUserToOrg(options: {
  email: string;
  password: string;
  targetOrgId: string;
}): Promise<{ accessToken: string }> {
  const redirectUri = "https://claude.ai/api/mcp/auth_callback";
  const clientId = await registerDcrClient(redirectUri);
  const { verifier, challenge } = await createPkcePair();

  const authorizeUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", clientId);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("scope", "openid profile email");
  authorizeUrl.searchParams.set("state", crypto.randomUUID());
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("resource", `${BASE_URL}/mcp`);

  const authStart = await invokeWorker(
    new Request(authorizeUrl.toString(), { redirect: "manual" }),
  );
  const loginUrl = new URL(authStart.headers.get("location")!, BASE_URL);
  const oauthQuery = buildSignedOAuthQuery(loginUrl.search);

  const signInRes = await invokeWorker(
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
  const cookieHeader = extractCookies(signInRes);
  const signInData = (await signInRes.json()) as { url?: string };
  const consentUrl = new URL(signInData.url!, BASE_URL);
  const consentQuery = buildSignedOAuthQuery(consentUrl.search);

  const switchRes = await invokeWorker(
    new Request(`${BASE_URL}/api/auth/organization/set-active`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: BASE_URL,
        Cookie: cookieHeader,
      },
      body: JSON.stringify({ organizationId: options.targetOrgId }),
    }),
  );
  expect(switchRes.status, await switchRes.clone().text()).toBe(200);

  const consentRes = await invokeWorker(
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

  const tokenRes = await invokeWorker(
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
  const tokenData = (await tokenRes.json()) as { access_token: string };
  return { accessToken: tokenData.access_token };
}

/**
 * Creates a second user, moves their membership into `companyOrgId` as an admin,
 * and issues them a token for that company.
 */
async function addAdminToCompany(options: {
  companyOrgId: string;
  name: string;
  email: string;
}): Promise<AuthSession> {
  const second = await signUpAndIssueToken({
    name: options.name,
    email: options.email,
    companyName: `${options.name} Holdings`,
  });
  await env.AUTH_DB.prepare(
    'UPDATE "member" SET "organizationId" = ?, "role" = ? WHERE "organizationId" = ? AND "userId" = ?',
  )
    .bind(options.companyOrgId, "admin", second.orgId, second.userId)
    .run();
  const connected = await connectExistingUserToOrg({
    email: options.email,
    password: "StrongPass123!",
    targetOrgId: options.companyOrgId,
  });
  return {
    ...second,
    orgId: options.companyOrgId,
    accessToken: connected.accessToken,
  };
}

async function parseMcpResponse(response: Response): Promise<{
  result?: ToolCallResult;
  error?: { message: string };
}> {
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
    return JSON.parse(lastPayload);
  }
  return response.json();
}

async function callMcpToolRaw(
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{
  result?: ToolCallResult;
  error?: { code?: number; message: string };
}> {
  const response = await invokeWorker(
    new Request(`${BASE_URL}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "MCP-Protocol-Version": MODERN_PROTOCOL_VERSION,
        "Mcp-Method": "tools/call",
        "Mcp-Name": name,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: Math.floor(Math.random() * 100_000),
        method: "tools/call",
        params: {
          name,
          arguments: args,
          _meta: {
            [PROTOCOL_VERSION_META_KEY]: MODERN_PROTOCOL_VERSION,
            [CLIENT_INFO_META_KEY]: {
              name: "vitest-workflow-client",
              version: "1.0.0",
            },
            [CLIENT_CAPABILITIES_META_KEY]: {},
          },
        },
      }),
    }),
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return parseMcpResponse(response);
}

async function callMcpTool(
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  const payload = await callMcpToolRaw(token, name, args);
  expect(payload.error).toBeUndefined();
  return payload.result!;
}

/** Validation failures may come back as a tool error or as a JSON-RPC error. */
function expectRecoverableError(
  payload: { result?: ToolCallResult; error?: { code?: number; message: string } },
  expectedText: string,
): void {
  if (payload.error) {
    expect(payload.error.message).toContain(expectedText);
    return;
  }
  expect(payload.result?.isError).toBe(true);
  expect(toolText(payload.result!)).toContain(expectedText);
}

async function seedTestOrg(orgId: string): Promise<void> {
  trackedOrgIds.add(orgId);
  await withDirectPgClient(getSharedOwnerTestUrl(), async (client) => {
    await assertTestBranchMarker(client);
    await seedCompanySalesData(client, orgId);
  });
}

async function getSeededYear(orgId: string): Promise<number> {
  return withDirectPgClient(getSharedOwnerTestUrl(), async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        orgId,
      ]);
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
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });
}

/** Adds extra order lines so a report spans more than the 200-line page size. */
async function seedExtraOrderLines(
  orgId: string,
  year: number,
  count: number,
): Promise<void> {
  await withDirectPgClient(getSharedOwnerTestUrl(), async (client) => {
    await assertTestBranchMarker(client);
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        orgId,
      ]);
      const customer = await client.query<{ customer_id: string }>(
        "SELECT customer_id FROM public.customers WHERE org_id = $1 ORDER BY customer_id LIMIT 1",
        [orgId],
      );
      const product = await client.query<{ product_id: string }>(
        "SELECT product_id FROM public.products WHERE org_id = $1 ORDER BY product_id LIMIT 1",
        [orgId],
      );
      const customerId = customer.rows[0]?.customer_id;
      const productId = product.rows[0]?.product_id;
      if (!customerId || !productId) {
        throw new Error("Seed data is missing a customer or product.");
      }
      await client.query(
        `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
         SELECT $1, 'EXTRA-' || g, $2, make_date($3, 1, 1) + (g % 300), 'delivered'
         FROM generate_series(1, $4) AS g
         ON CONFLICT (org_id, order_id) DO NOTHING`,
        [orgId, customerId, year, count],
      );
      await client.query(
        `INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
         SELECT $1, 'EXTRA-' || g, 1, $2, 1, 10
         FROM generate_series(1, $3) AS g
         ON CONFLICT (org_id, order_id, line_no) DO NOTHING`,
        [orgId, productId, count],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });
}

async function getReportRow(
  orgId: string,
  reportId: string,
): Promise<{
  status: string;
  published_at: string | null;
  refused_reason: string | null;
  summary: unknown;
}> {
  return withDirectPgClient(getSharedOwnerTestUrl(), async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        orgId,
      ]);
      const result = await client.query<{
        status: string;
        published_at: string | null;
        refused_reason: string | null;
        summary: unknown;
      }>(
        "SELECT status, published_at::text AS published_at, refused_reason, summary FROM public.reports WHERE org_id = $1 AND report_id = $2",
        [orgId, reportId],
      );
      await client.query("COMMIT");
      const row = result.rows[0];
      if (!row) {
        throw new Error(`Report ${reportId} not found for ${orgId}.`);
      }
      return row;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });
}

async function clearTestState(): Promise<void> {
  if (trackedOrgIds.size > 0) {
    await withDirectPgClient(getSharedOwnerTestUrl(), async (client) => {
      await assertTestBranchMarker(client);
      for (const orgId of trackedOrgIds) {
        await client.query("BEGIN");
        try {
          await client.query("SELECT set_config('app.tenant_id', $1, true)", [
            orgId,
          ]);
          await client.query("DELETE FROM public.reports WHERE org_id = $1", [
            orgId,
          ]);
          await client.query(
            "DELETE FROM public.import_rows WHERE org_id = $1",
            [orgId],
          );
          await client.query("DELETE FROM public.imports WHERE org_id = $1", [
            orgId,
          ]);
          await client.query(
            "DELETE FROM public.order_items WHERE org_id = $1",
            [orgId],
          );
          await client.query("DELETE FROM public.orders WHERE org_id = $1", [
            orgId,
          ]);
          await client.query(
            "DELETE FROM public.products WHERE org_id = $1",
            [orgId],
          );
          await client.query(
            "DELETE FROM public.customers WHERE org_id = $1",
            [orgId],
          );
          await client.query(
            "DELETE FROM public.categories WHERE org_id = $1",
            [orgId],
          );
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK").catch(() => {});
          throw error;
        }
      }
    });
    trackedOrgIds.clear();
  }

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

async function waitForReport(
  token: string,
  reportId: string,
  predicate: (structured: Record<string, unknown>) => boolean,
  label: string,
  timeoutMs = 90_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  let last: ToolCallResult | null = null;
  while (Date.now() < deadline) {
    last = await callMcpTool(token, "get_report_status", { reportId });
    if (!last.isError && last.structuredContent && predicate(last.structuredContent)) {
      return last.structuredContent;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(
    `Timed out waiting for ${label}. Last response: ${last ? toolText(last) : "none"}`,
  );
}

async function terminateRun(reportId: string): Promise<void> {
  try {
    const instance = await env.SALES_REPORT_WORKFLOW.get(reportId);
    await instance.terminate();
  } catch {
    // Already finished or expired: nothing to clean up.
  }
}

async function waitForIntrospectedInstance(
  introspector: Awaited<ReturnType<typeof introspectWorkflow>>,
): Promise<Awaited<ReturnType<typeof introspector.get>>[number]> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const instances = await introspector.get();
    if (instances.length > 0) {
      return instances[0]!;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Workflow instance was not created in time.");
}

describe("Step 13 durable sales report Workflow", () => {
  beforeEach(async () => {
    await clearTestState();
  });

  afterEach(async () => {
    await clearTestState();
  });

  it("starts a report, returns a run ID immediately, and publishes after an admin approves", async () => {
    const admin = await signUpAndIssueToken({
      name: "Report Admin",
      email: "report-admin@stockroom.test",
      companyName: "Report Alpha Co",
    });
    await seedTestOrg(admin.orgId);
    const year = await getSeededYear(admin.orgId);

    const start = await callMcpTool(admin.accessToken, "start_sales_report", {
      year,
    });
    expect(start.isError).not.toBe(true);
    const reportId = String(start.structuredContent?.reportId);
    expect(reportId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(start.structuredContent?.status).toBe("queued");

    const awaiting = await waitForReport(
      admin.accessToken,
      reportId,
      (s) => s.status === "awaiting_approval",
      "the report to await approval",
    );
    expect(awaiting.published).toBe(false);
    expect(awaiting.summary).toBeTruthy();

    const approve = await callMcpTool(admin.accessToken, "approve_report", {
      reportId,
    });
    expect(approve.isError).not.toBe(true);

    const published = await waitForReport(
      admin.accessToken,
      reportId,
      (s) => s.status === "published",
      "the report to be published",
    );
    expect(published.published).toBe(true);

    const row = await getReportRow(admin.orgId, reportId);
    expect(row.status).toBe("published");
    expect(row.published_at).toBeTruthy();
    expect(row.summary).toBeTruthy();
  }, 150_000);

  it("reads a year in multiple pages and still publishes the merged report", async () => {
    const admin = await signUpAndIssueToken({
      name: "Paging Admin",
      email: "paging-admin@stockroom.test",
      companyName: "Report Paging Co",
    });
    await seedTestOrg(admin.orgId);
    const year = await getSeededYear(admin.orgId);
    await seedExtraOrderLines(admin.orgId, year, 220);

    const introspector = await introspectWorkflow(env.SALES_REPORT_WORKFLOW);
    try {
      await introspector.modifyAll(async (modifier) => {
        await modifier.disableSleeps();
      });

      const start = await callMcpTool(admin.accessToken, "start_sales_report", {
        year,
      });
      const reportId = String(start.structuredContent?.reportId);

      const awaiting = await waitForReport(
        admin.accessToken,
        reportId,
        (s) => s.status === "awaiting_approval",
        "the paged report to await approval",
      );
      const summary = awaiting.summary as {
        totals: { lineCount: number };
        byMonth: unknown[];
      };
      expect(summary.totals.lineCount).toBeGreaterThan(200);
      expect(summary.byMonth.length).toBeGreaterThan(0);

      const approve = await callMcpTool(admin.accessToken, "approve_report", {
        reportId,
      });
      expect(approve.isError).not.toBe(true);

      const published = await waitForReport(
        admin.accessToken,
        reportId,
        (s) => s.status === "published",
        "the paged report to be published",
      );
      expect(published.published).toBe(true);
    } finally {
      await introspector.dispose();
    }
  }, 150_000);

  it("refuses to publish when the approver is demoted between approval and publish", async () => {
    const starter = await signUpAndIssueToken({
      name: "Starter Admin",
      email: "starter-admin@stockroom.test",
      companyName: "Report Authority Co",
    });
    await seedTestOrg(starter.orgId);
    const approver = await addAdminToCompany({
      companyOrgId: starter.orgId,
      name: "Approver Admin",
      email: "approver-admin@stockroom.test",
    });
    const year = await getSeededYear(starter.orgId);

    const introspector = await introspectWorkflow(env.SALES_REPORT_WORKFLOW);
    try {
      await introspector.modifyAll(async (modifier) => {
        await modifier.disableSleeps();
        // Fail the first publish attempt once, leaving the retry window in which the
        // approver is demoted: the retried step must see the new role.
        await modifier.mockStepError(
          { name: "publish or refuse report" },
          new Error("audit: transient publish failure"),
          1,
        );
      });

      const start = await callMcpTool(starter.accessToken, "start_sales_report", {
        year,
      });
      const reportId = String(start.structuredContent?.reportId);
      const instance = await waitForIntrospectedInstance(introspector);
      await waitForReport(
        starter.accessToken,
        reportId,
        (s) => s.status === "awaiting_approval",
        "the report to await approval",
      );

      // The approver is admin when they approve...
      const approve = await callMcpTool(approver.accessToken, "approve_report", {
        reportId,
      });
      expect(approve.isError).not.toBe(true);

      // ...but loses the role before the retried publish step re-checks it.
      await env.AUTH_DB.prepare(
        'UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?',
      )
        .bind("member", starter.orgId, approver.userId)
        .run();

      await waitForReport(
        starter.accessToken,
        reportId,
        (s) => s.status === "refused",
        "the report to be refused",
      );
      const output = await instance.getOutput();
      expect(output).toMatchObject({ published: false });

      const row = await getReportRow(starter.orgId, reportId);
      expect(row.status).toBe("refused");
      expect(row.published_at).toBeNull();
      expect(row.refused_reason ?? "").toContain("approving user");
      expect(row.summary).toBeTruthy();
    } finally {
      await introspector.dispose();
    }
  }, 150_000);

  it("refuses to publish when the starter is removed mid-run", async () => {
    const starter = await signUpAndIssueToken({
      name: "Removed Starter",
      email: "removed-starter@stockroom.test",
      companyName: "Report Removal Co",
    });
    await seedTestOrg(starter.orgId);
    const approver = await addAdminToCompany({
      companyOrgId: starter.orgId,
      name: "Removal Approver",
      email: "removal-approver@stockroom.test",
    });
    const year = await getSeededYear(starter.orgId);

    const start = await callMcpTool(starter.accessToken, "start_sales_report", {
      year,
    });
    const reportId = String(start.structuredContent?.reportId);
    await waitForReport(
      starter.accessToken,
      reportId,
      (s) => s.status === "awaiting_approval",
      "the report to await approval",
    );

    // The starter loses membership while the run waits; the approver is still admin.
    await env.AUTH_DB.prepare(
      'DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind(starter.orgId, starter.userId)
      .run();

    const approve = await callMcpTool(approver.accessToken, "approve_report", {
      reportId,
    });
    expect(approve.isError).not.toBe(true);

    await waitForReport(
      approver.accessToken,
      reportId,
      (s) => s.status === "refused",
      "the report to be refused",
    );
    const row = await getReportRow(starter.orgId, reportId);
    expect(row.status).toBe("refused");
    expect(row.published_at).toBeNull();
    expect(row.refused_reason ?? "").toContain(
      "started it is no longer a member",
    );
  }, 150_000);

  it("does not expose or approve another company's run", async () => {
    const companyA = await signUpAndIssueToken({
      name: "Company A Admin",
      email: "company-a@stockroom.test",
      companyName: "Report Tenant A",
    });
    const companyB = await signUpAndIssueToken({
      name: "Company B Admin",
      email: "company-b@stockroom.test",
      companyName: "Report Tenant B",
    });
    await seedTestOrg(companyA.orgId);
    const year = await getSeededYear(companyA.orgId);

    const start = await callMcpTool(companyA.accessToken, "start_sales_report", {
      year,
    });
    const reportId = String(start.structuredContent?.reportId);
    try {
      const status = await callMcpTool(
        companyB.accessToken,
        "get_report_status",
        { reportId },
      );
      expect(status.isError).toBe(true);
      expect(toolText(status)).toContain("not found");

      const approve = await callMcpTool(
        companyB.accessToken,
        "approve_report",
        { reportId },
      );
      expect(approve.isError).toBe(true);
      expect(toolText(approve)).toContain("not found");
    } finally {
      await terminateRun(reportId);
    }
  }, 150_000);

  it("rejects approval from a member who is no longer an admin", async () => {
    const admin = await signUpAndIssueToken({
      name: "Demoted Member",
      email: "demoted-member@stockroom.test",
      companyName: "Report Member Co",
    });
    await seedTestOrg(admin.orgId);
    const year = await getSeededYear(admin.orgId);

    const start = await callMcpTool(admin.accessToken, "start_sales_report", {
      year,
    });
    const reportId = String(start.structuredContent?.reportId);
    try {
      await waitForReport(
        admin.accessToken,
        reportId,
        (s) => s.status === "awaiting_approval",
        "the report to await approval",
      );
      await env.AUTH_DB.prepare(
        'UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?',
      )
        .bind("member", admin.orgId, admin.userId)
        .run();

      const approve = await callMcpTool(admin.accessToken, "approve_report", {
        reportId,
      });
      expect(approve.isError).toBe(true);
      expect(toolText(approve)).toContain("Only company admins");
    } finally {
      await terminateRun(reportId);
    }
  }, 150_000);

  it("marks the report expired when approval times out, and retries a failed read step", async () => {
    const admin = await signUpAndIssueToken({
      name: "Timeout Admin",
      email: "timeout-admin@stockroom.test",
      companyName: "Report Timeout Co",
    });
    await seedTestOrg(admin.orgId);
    const year = await getSeededYear(admin.orgId);

    const introspector = await introspectWorkflow(env.SALES_REPORT_WORKFLOW);
    try {
      await introspector.modifyAll(async (modifier) => {
        await modifier.disableSleeps();
        await modifier.disableRetryDelays();
        await modifier.mockStepError(
          { name: "count orders for year" },
          new Error("transient Neon timeout"),
          1,
        );
        await modifier.forceEventTimeout({ name: "wait for manager approval" });
      });

      const start = await callMcpTool(admin.accessToken, "start_sales_report", {
        year,
      });
      const reportId = String(start.structuredContent?.reportId);
      await waitForIntrospectedInstance(introspector);

      const deadline = Date.now() + 90_000;
      let row = await getReportRow(admin.orgId, reportId);
      while (row.status !== "expired" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        row = await getReportRow(admin.orgId, reportId);
      }
      expect(row.status).toBe("expired");
      expect(row.published_at).toBeNull();
      expect(row.summary).toBeTruthy();
    } finally {
      await introspector.dispose();
    }
  }, 150_000);

  it("retries a failed draft write and still publishes", async () => {
    const admin = await signUpAndIssueToken({
      name: "Retry Writer",
      email: "retry-writer@stockroom.test",
      companyName: "Report Retry Co",
    });
    await seedTestOrg(admin.orgId);
    const year = await getSeededYear(admin.orgId);

    const introspector = await introspectWorkflow(env.SALES_REPORT_WORKFLOW);
    try {
      await introspector.modifyAll(async (modifier) => {
        await modifier.disableSleeps();
        await modifier.disableRetryDelays();
        await modifier.mockStepError(
          { name: "save report draft" },
          new Error("audit: transient draft write failure"),
          1,
        );
      });

      const start = await callMcpTool(admin.accessToken, "start_sales_report", {
        year,
      });
      const reportId = String(start.structuredContent?.reportId);
      await waitForReport(
        admin.accessToken,
        reportId,
        (s) => s.status === "awaiting_approval",
        "the report to await approval after a retried write",
      );

      const approve = await callMcpTool(admin.accessToken, "approve_report", {
        reportId,
      });
      expect(approve.isError).not.toBe(true);

      const published = await waitForReport(
        admin.accessToken,
        reportId,
        (s) => s.status === "published",
        "the report to be published",
      );
      expect(published.published).toBe(true);
    } finally {
      await introspector.dispose();
    }
  }, 150_000);

  it("publishes once on a double approval and rejects a late one", async () => {
    const admin = await signUpAndIssueToken({
      name: "Double Approver",
      email: "double-approver@stockroom.test",
      companyName: "Report Double Co",
    });
    await seedTestOrg(admin.orgId);
    const year = await getSeededYear(admin.orgId);

    const start = await callMcpTool(admin.accessToken, "start_sales_report", {
      year,
    });
    const reportId = String(start.structuredContent?.reportId);
    await waitForReport(
      admin.accessToken,
      reportId,
      (s) => s.status === "awaiting_approval",
      "the report to await approval",
    );

    const first = await callMcpTool(admin.accessToken, "approve_report", {
      reportId,
    });
    expect(first.isError).not.toBe(true);
    // A second event while the run is still finishing is either buffered harmlessly or
    // rejected; either way it must not corrupt the report.
    await callMcpToolRaw(admin.accessToken, "approve_report", { reportId });

    const published = await waitForReport(
      admin.accessToken,
      reportId,
      (s) => s.status === "published",
      "the report to be published",
    );
    expect(published.published).toBe(true);

    const late = await callMcpTool(admin.accessToken, "approve_report", {
      reportId,
    });
    expect(late.isError).toBe(true);
    expect(toolText(late)).toContain("not awaiting approval");

    const row = await getReportRow(admin.orgId, reportId);
    expect(row.status).toBe("published");
    expect(row.published_at).toBeTruthy();
  }, 150_000);

  it("rejects an invalid year and a malformed report ID", async () => {
    const user = await signUpAndIssueToken({
      name: "Validation User",
      email: "validation-user@stockroom.test",
      companyName: "Report Validation Co",
    });

    const badYear = await callMcpToolRaw(user.accessToken, "start_sales_report", {
      year: 1999,
    });
    expectRecoverableError(badYear, "2000");

    const badId = await callMcpToolRaw(
      user.accessToken,
      "get_report_status",
      { reportId: "not-a-uuid" },
    );
    expectRecoverableError(badId, "UUID");
  }, 150_000);

  it("keeps reports isolated by company at the database level", async () => {
    const companyA = await signUpAndIssueToken({
      name: "RLS Company A",
      email: "rls-company-a@stockroom.test",
      companyName: "Report RLS A",
    });
    const companyB = await signUpAndIssueToken({
      name: "RLS Company B",
      email: "rls-company-b@stockroom.test",
      companyName: "Report RLS B",
    });
    trackedOrgIds.add(companyA.orgId);
    trackedOrgIds.add(companyB.orgId);

    const reportA = crypto.randomUUID();
    const reportB = crypto.randomUUID();
    // Talk to Postgres as the least-privilege connector role itself, not through
    // the local Hyperdrive proxy, so FORCE ROW LEVEL SECURITY really applies.
    const connectorUrl = env.TEST_CONNECTOR_DATABASE_URL;
    if (!connectorUrl) {
      throw new Error("TEST_CONNECTOR_DATABASE_URL test binding is missing.");
    }

    await withDirectPgClient(connectorUrl, async (client) => {
      const insertAs = async (orgId: string, reportId: string) => {
        await client.query("BEGIN");
        try {
          await client.query("SELECT set_config('app.tenant_id', $1, true)", [
            orgId,
          ]);
          await client.query(
            `INSERT INTO public.reports
               (org_id, report_id, started_by_user_id, report_year, status)
             VALUES ($1, $2, $3, 2026, 'queued')`,
            [orgId, reportId, `user-${orgId}`],
          );
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK").catch(() => {});
          throw error;
        }
      };
      await insertAs(companyA.orgId, reportA);
      await insertAs(companyB.orgId, reportB);

      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [
          companyA.orgId,
        ]);
        const visible = await client.query<{ report_id: string }>(
          "SELECT report_id FROM public.reports WHERE report_id = ANY($1::text[]) ORDER BY report_id",
          [[reportA, reportB]],
        );
        expect(visible.rows.map((row) => row.report_id)).toEqual([reportA]);

        const updated = await client.query(
          "UPDATE public.reports SET status = 'published', published_at = now() WHERE report_id = $1",
          [reportB],
        );
        expect(updated.rowCount).toBe(0);

        const deleted = await client.query(
          "DELETE FROM public.reports WHERE report_id = $1",
          [reportB],
        );
        expect(deleted.rowCount).toBe(0);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      }
    });
  }, 150_000);
});
