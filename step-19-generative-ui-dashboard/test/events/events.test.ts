import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withDirectPgClient } from "../../src/db/client";
import { worker } from "../../src/index";
import { createOrder } from "../../src/db/queries";
import { seedCompanySalesData } from "../../src/db/seed";
import { getCompanyEventsStub } from "../../src/durable-objects/company-events";
import { getUserStateStub } from "../../src/durable-objects/user-state";
import {
  pollEvents,
  subscribeToWebhook,
  unsubscribeFromWebhook,
} from "../../src/events/service";
import { validateWebhookSecret } from "../../src/events/webhook";
import {
  eventQueueMessageSchema,
  handleEventsQueueBatch,
  processEventMessage,
  publishNewEvents,
  sweepPendingEvents,
  type EventQueueMessage,
} from "../../src/queues/events";
import { resolveTenantContext } from "../../src/tenant/context";
import { type TenantContext } from "../../src/tenant/helpers";
import { withTenantDb } from "../../src/tenant/router";
import { assertTestBranchMarker } from "../neon-guard";

/**
 * Step 18 Events integration tests (Workers runtime + Neon test branch).
 * Webhook HTTP and DNS are injected fakes, so delivery assertions are
 * deterministic and offline; everything else (auth, D1, DOs, Neon RLS,
 * queues) is the real stack.
 */

const BASE_URL = "https://example.com";
const MODERN_PROTOCOL_VERSION = "2026-07-28";
const WEBHOOK_SECRET = `whsec_${btoa(String.fromCharCode(...new Uint8Array(32).fill(0x2a)))}`;
const PUBLIC_RESOLVER = async (): Promise<string[]> => ["93.184.216.34"];
const FIXED_NOW_MS = 1_800_000_000_000;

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
  userId: string;
  orgId: string;
  email: string;
}

const trackedSharedOrgIds = new Set<string>();

function getSharedOwnerTestUrl(): string {
  const url = env.TEST_OWNER_DATABASE_URL?.trim();
  if (!url) throw new Error("TEST_OWNER_DATABASE_URL test binding is missing.");
  return url;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function createPkcePair(): Promise<{ verifier: string; challenge: string }> {
  const verifier = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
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
  return setCookies.map((c) => c.split(";")[0]?.trim()).filter(Boolean).join("; ");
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
  const response = await exports.default.fetch(`${BASE_URL}/api/auth/oauth2/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Events Test Client",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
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
  authorizeUrl.searchParams.set("scope", "openid profile email offline_access stockroom:read stockroom:write stockroom:admin");
  authorizeUrl.searchParams.set("state", crypto.randomUUID());
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("resource", `${BASE_URL}/mcp`);
  const authStart = await exports.default.fetch(authorizeUrl.toString(), { redirect: "manual" });
  expect(authStart.status).toBe(302);
  const loginUrl = new URL(authStart.headers.get("location")!, BASE_URL);
  const oauthQuery = buildSignedOAuthQuery(loginUrl.search);

  const signUpRes = await exports.default.fetch(`${BASE_URL}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", Origin: BASE_URL },
    body: JSON.stringify({
      name: options.name,
      email: options.email,
      password: "StrongPass123!",
      companyName: options.companyName,
      oauth_query: oauthQuery,
    }),
  });
  expect(signUpRes.status, await signUpRes.clone().text()).toBe(200);
  const cookieHeader = extractCookies(signUpRes);
  const signUpData = (await signUpRes.json()) as { url?: string };
  const consentUrl = new URL(signUpData.url!, BASE_URL);
  const consentQuery = buildSignedOAuthQuery(consentUrl.search);
  const consentRes = await exports.default.fetch(`${BASE_URL}/api/auth/oauth2/consent`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Origin: BASE_URL,
      Cookie: cookieHeader,
    },
    body: JSON.stringify({ accept: true, oauth_query: consentQuery }),
  });
  expect(consentRes.status, await consentRes.clone().text()).toBe(200);
  const consentData = (await consentRes.json()) as { url: string };
  const code = new URL(consentData.url).searchParams.get("code")!;

  const tokenRes = await exports.default.fetch(`${BASE_URL}/api/auth/oauth2/token`, {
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
  });
  expect(tokenRes.status, await tokenRes.clone().text()).toBe(200);
  const tokenData = (await tokenRes.json()) as { access_token: string };
  const userRow = await env.AUTH_DB.prepare(
    'SELECT u."id" AS userId, u."email" AS email, m."organizationId" AS orgId FROM "user" u INNER JOIN "member" m ON m."userId" = u."id" WHERE u."email" = ? LIMIT 1',
  )
    .bind(options.email.toLowerCase())
    .first<{ userId: string; email: string; orgId: string }>();
  expect(userRow).toBeTruthy();
  return {
    accessToken: tokenData.access_token,
    userId: userRow!.userId,
    orgId: userRow!.orgId,
    email: userRow!.email,
  };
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
          [CLIENT_INFO_META_KEY]: { name: "events-vitest", version: "1.0.0" },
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
): Promise<ToolCallResult> {
  const res = await sendMcp("tools/call", { name, arguments: args }, id, token);
  expect(res.payload.error).toBeUndefined();
  // Step 18: Tier-A tools (create_order/submit_draft seed helpers here) ask
  // for confirmation first — complete the two-call flow transparently.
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
    expect(retry.payload.error).toBeUndefined();
    return retry.payload.result as unknown as ToolCallResult;
  }
  return res.payload.result as unknown as ToolCallResult;
}

async function clearTestState(): Promise<void> {
  const orgIds = Array.from(trackedSharedOrgIds);
  if (orgIds.length > 0) {
    await withDirectPgClient(getSharedOwnerTestUrl(), async (client) => {
      await assertTestBranchMarker(client);
      for (const orgId of orgIds) {
        await client.query("BEGIN");
        try {
          await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
          for (const table of [
            "event_deliveries",
            "sales_threshold_state",
            "event_outbox",
            "policy_passages",
            "policy_documents",
            "company_playbooks",
            "company_settings",
            "order_items",
            "orders",
            "import_rows",
            "imports",
            "products",
            "customers",
            "categories",
          ]) {
            await client.query(`DELETE FROM public.${table} WHERE org_id = $1`, [orgId]);
          }
          await client.query("COMMIT");
        } catch (err) {
          await client.query("ROLLBACK").catch(() => {});
          throw err;
        }
      }
    });
    trackedSharedOrgIds.clear();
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
  const kvList = await env.TENANT_KV.list();
  for (const key of kvList.keys) {
    await env.TENANT_KV.delete(key.name);
  }
}

interface SeededOrg {
  session: AuthSession;
  tenant: TenantContext;
}

/** Signs up a fresh company, seeds demo sales data, and sets its alert threshold. */
async function setupOrg(label: string, threshold: number): Promise<SeededOrg> {
  const session = await signUpAndIssueToken({
    name: `Events ${label}`,
    email: `events-${label}-${crypto.randomUUID()}@stockroom.test`,
    companyName: `Events ${label} Co`,
  });
  trackedSharedOrgIds.add(session.orgId);
  await withDirectPgClient(getSharedOwnerTestUrl(), async (client) => {
    await assertTestBranchMarker(client);
    await seedCompanySalesData(client, session.orgId);
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [session.orgId]);
      await client.query(
        "DELETE FROM public.company_settings WHERE org_id = $1",
        [session.orgId],
      );
      await client.query(
        `INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_alert_threshold)
         VALUES ($1, 'USD', 1, $2)`,
        [session.orgId, threshold],
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }
  });
  const tenant = await resolveTenantContext(
    env.AUTH_DB,
    session.userId,
    session.orgId,
    `req-${crypto.randomUUID()}`,
  );
  expect(tenant).toBeTruthy();
  return { session, tenant: tenant! };
}

async function createOrderViaTool(
  session: AuthSession,
  id: number,
  orderDate: string,
  quantity = 1,
): Promise<ToolCallResult> {
  const result = await callTool(
    "create_order",
    {
      customerId: "CUST-001",
      orderDate,
      status: "confirmed",
      items: [{ productId: "PROD-RICE25", quantity }],
    },
    id,
    session.accessToken,
  );
  expect(result.isError).toBeFalsy();
  return result;
}

async function outboxRows(tenant: TenantContext): Promise<
  Array<{ event_id: string; name: string; data: Record<string, unknown>; published_at: string | null }>
> {
  return withTenantDb(env, tenant, async (tx) => {
    const res = await tx.query<{
      event_id: string;
      name: string;
      data: Record<string, unknown>;
      published_at: string | null;
    }>(
      `SELECT event_id, name, data, published_at::TEXT AS published_at
       FROM public.event_outbox WHERE org_id = $1 ORDER BY seq ASC`,
      [tenant.orgId],
    );
    return res.rows;
  });
}

interface RecordedCall {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/** Fake webhook endpoint: echoes verification challenges, then answers deliveries with `deliveryStatus`. */
function makeFakeWebhook(options?: {
  deliveryStatuses?: number[];
  echoChallenge?: boolean;
}): { calls: RecordedCall[]; fetchImpl: typeof fetch } {
  const calls: RecordedCall[] = [];
  let deliveryIndex = 0;
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = String(init?.body ?? "");
    calls.push({ url: String(input), headers, body });
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(body) as Record<string, unknown>;
    } catch {
      parsed = {};
    }
    if (parsed.type === "verification") {
      const challenge =
        options?.echoChallenge === false ? "wrong-challenge" : String(parsed.challenge);
      return new Response(JSON.stringify({ challenge }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    const statuses = options?.deliveryStatuses ?? [200];
    const status = statuses[Math.min(deliveryIndex, statuses.length - 1)]!;
    deliveryIndex += 1;
    return new Response("", { status });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

async function verifySignature(call: RecordedCall): Promise<boolean> {
  const secret = validateWebhookSecret(WEBHOOK_SECRET);
  if (!secret.ok) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    secret.bytes as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const content = `${call.headers["webhook-id"]}.${call.headers["webhook-timestamp"]}.${call.body}`;
  const raw = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(content));
  const expected = `v1,${btoa(String.fromCharCode(...new Uint8Array(raw)))}`;
  return expected === call.headers["webhook-signature"];
}

describe("Step 18 Events: atomic outbox, poll/fallback, webhook delivery, isolation", () => {
  beforeEach(async () => {
    await clearTestState();
  });

  afterEach(async () => {
    await clearTestState();
  });

  it("emits order.created in the create_order transaction and sales.threshold_reached exactly once per month", async () => {
    const { session, tenant } = await setupOrg("atomic", 1);

    const first = await createOrderViaTool(session, 11, "2099-01-15");
    const firstOrderId = (first.structuredContent?.order as { orderId: string }).orderId;
    let rows = await outboxRows(tenant);
    expect(rows.map((r) => r.name)).toEqual(["order.created", "sales.threshold_reached"]);
    expect(rows[0]!.data).toMatchObject({
      orderId: firstOrderId,
      customerId: "CUST-001",
      currency: "USD",
      status: "confirmed",
      orderDate: "2099-01-15",
      itemCount: 1,
    });
    expect(rows[0]!.data).not.toHaveProperty("phone");
    expect(rows[1]!.data).toMatchObject({
      month: "2099-01",
      threshold: 1,
      currency: "USD",
      orderId: firstOrderId,
    });
    expect(Number(rows[1]!.data.total)).toBeGreaterThanOrEqual(1);

    // A second order in the same month must not re-fire the threshold event.
    await createOrderViaTool(session, 12, "2099-01-20");
    rows = await outboxRows(tenant);
    expect(rows.filter((r) => r.name === "order.created")).toHaveLength(2);
    expect(rows.filter((r) => r.name === "sales.threshold_reached")).toHaveLength(1);

    const ledger = await withTenantDb(env, tenant, async (tx) => {
      const res = await tx.query<{ month: string; event_id: string }>(
        "SELECT month, event_id FROM public.sales_threshold_state WHERE org_id = $1",
        [tenant.orgId],
      );
      return res.rows;
    });
    expect(ledger).toHaveLength(1);
    expect(ledger[0]!.month).toBe("2099-01");
  }, 90_000);

  it("emits sales.threshold_reached at the default threshold when company_settings has no row", async () => {
    const { session, tenant } = await setupOrg("defaults", 1_000_000);
    // A brand-new company can reach create_order before any settings row
    // exists: the server must use DEFAULT_COMPANY_SETTINGS (threshold 1000,
    // USD), not silently skip the threshold event.
    await withDirectPgClient(getSharedOwnerTestUrl(), async (client) => {
      await assertTestBranchMarker(client);
      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [
          tenant.orgId,
        ]);
        await client.query(
          "DELETE FROM public.company_settings WHERE org_id = $1",
          [tenant.orgId],
        );
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      }
    });

    await createOrderViaTool(session, 51, "2099-11-15", 100);
    let rows = await outboxRows(tenant);
    const thresholdEvents = rows.filter(
      (r) => r.name === "sales.threshold_reached",
    );
    expect(thresholdEvents).toHaveLength(1);
    expect(thresholdEvents[0]!.data).toMatchObject({
      month: "2099-11",
      threshold: 1000,
      currency: "USD",
    });

    // Once per month: another crossing order must not re-fire it.
    await createOrderViaTool(session, 52, "2099-11-16", 1);
    rows = await outboxRows(tenant);
    expect(rows.filter((r) => r.name === "sales.threshold_reached")).toHaveLength(1);
  }, 90_000);

  it("never emits events for a rolled-back order transaction", async () => {
    const { tenant } = await setupOrg("rollback", 1);
    const before = await outboxRows(tenant);
    const pending: Array<{ eventId: string; name: "order.created" | "sales.threshold_reached" }> = [];

    await expect(
      withTenantDb(env, tenant, async (tx) => {
        await createOrder(
          tx,
          tenant.orgId,
          {
            customerId: "CUST-001",
            orderDate: "2099-04-15",
            status: "confirmed",
            items: [{ productId: "PROD-RICE25", quantity: 1 }],
          },
          { actorUserId: tenant.userId, requestId: tenant.requestId, pendingEvents: pending },
        );
        throw new Error("simulated post-insert failure");
      }),
    ).rejects.toThrow("simulated post-insert failure");

    // The collector saw the would-be events inside the tx, but the rollback
    // erased order + outbox rows together — nothing may be published.
    expect(pending.length).toBeGreaterThanOrEqual(1);
    expect(await outboxRows(tenant)).toEqual(before);
    const orders = await withTenantDb(env, tenant, async (tx) => {
      const res = await tx.query<{ count: string }>(
        "SELECT COUNT(*)::TEXT AS count FROM public.orders WHERE org_id = $1 AND order_date = '2099-04-15'::date",
        [tenant.orgId],
      );
      return res.rows[0]!.count;
    });
    expect(orders).toBe("0");
  }, 90_000);

  it("fires the monthly threshold once even when two crossing orders race", async () => {
    const { tenant } = await setupOrg("race", 1);
    const makeOrder = () =>
      withTenantDb(env, tenant, async (tx) =>
        createOrder(tx, tenant.orgId, {
          customerId: "CUST-001",
          orderDate: "2099-03-15",
          status: "confirmed",
          items: [{ productId: "PROD-RICE25", quantity: 1 }],
        }),
      );
    await Promise.all([makeOrder(), makeOrder()]);
    const rows = await outboxRows(tenant);
    expect(rows.filter((r) => r.name === "order.created")).toHaveLength(2);
    expect(rows.filter((r) => r.name === "sales.threshold_reached")).toHaveLength(1);
  }, 90_000);

  it("emits order.created once when a draft is submitted", async () => {
    const { session, tenant } = await setupOrg("draft", 1_000_000);
    const stub = getUserStateStub(env, {
      orgId: tenant.orgId,
      userId: tenant.userId,
    });
    const upsert = await stub.upsertDraft({
      customerId: "CUST-001",
      orderDate: "2099-02-01",
      status: "confirmed",
      items: [{ productId: "PROD-RICE25", quantity: 2 }],
    });
    expect(upsert.ok).toBe(true);

    const submitted = await callTool("submit_draft", {}, 21, session.accessToken);
    expect(submitted.isError).toBeFalsy();
    const orderId = (submitted.structuredContent?.order as { orderId: string }).orderId;
    const rows = await outboxRows(tenant);
    const created = rows.filter(
      (r) => r.name === "order.created" && r.data.orderId === orderId,
    );
    expect(created).toHaveLength(1);
    expect(created[0]!.data).toMatchObject({ orderDate: "2099-02-01", itemCount: 1 });
  }, 90_000);

  it("serves events/list, events/poll, list_recent_events, discovery, and unsupported push", async () => {
    const { session, tenant } = await setupOrg("poll", 1);
    const created = await createOrderViaTool(session, 31, "2099-05-15");
    const orderId = (created.structuredContent?.order as { orderId: string }).orderId;

    const list = await sendMcp("events/list", {}, 32, session.accessToken);
    expect(list.payload.error).toBeUndefined();
    const definitions = list.payload.result?.events as Array<{
      name: string;
      description?: string;
      delivery: string[];
    }>;
    expect(definitions.map((d) => d.name)).toEqual([
      "order.created",
      "sales.threshold_reached",
    ]);
    expect(definitions[0]!.delivery).toEqual(expect.arrayContaining(["poll", "webhook"]));
    expect(definitions[0]!.description).toBeTruthy();

    const discover = await sendMcp("server/discover", {}, 33, session.accessToken);
    const extensions = (
      discover.payload.result?.capabilities as {
        extensions?: Record<string, unknown>;
      }
    )?.extensions;
    expect(extensions?.["io.modelcontextprotocol/events"]).toBeDefined();

    const freshPoll = await sendMcp(
      "events/poll",
      { name: "order.created", arguments: {}, cursor: null },
      34,
      session.accessToken,
    );
    expect(freshPoll.payload.result?.events).toEqual([]);
    const freshCursor = String(freshPoll.payload.result?.cursor);
    expect(freshCursor).toMatch(/^\d+$/);

    const replay = await sendMcp(
      "events/poll",
      { name: "order.created", arguments: {}, cursor: "0" },
      35,
      session.accessToken,
    );
    const replayEvents = replay.payload.result?.events as Array<{ eventId: string; data: { orderId?: string } }>;
    expect(replayEvents).toHaveLength(1);
    expect(replayEvents[0]!.data.orderId).toBe(orderId);

    const unknown = await sendMcp(
      "events/poll",
      { name: "order.deleted", arguments: {}, cursor: null },
      36,
      session.accessToken,
    );
    expect(unknown.payload.error?.code).toBe(-32023);

    const badCursor = await sendMcp(
      "events/poll",
      { name: "order.created", arguments: {}, cursor: "abc" },
      37,
      session.accessToken,
    );
    expect(badCursor.payload.error?.code).toBe(-32602);

    const stream = await sendMcp(
      "events/stream",
      { name: "order.created", arguments: {}, cursor: null },
      38,
      session.accessToken,
    );
    expect(stream.payload.error?.code).toBe(-32026);

    const recent = await callTool("list_recent_events", { limit: 10 }, 39, session.accessToken);
    expect(recent.isError).toBeFalsy();
    const recentEvents = recent.structuredContent?.events as Array<{
      name: string;
      data: { orderId?: string };
    }>;
    expect(
      recentEvents.some((e) => e.name === "order.created" && e.data.orderId === orderId),
    ).toBe(true);
    expect(recent.content[0]?.text).toContain("generate_sales_report");

    // Service-level poll agrees with the protocol surface.
    const servicePoll = await pollEvents(env, tenant, {
      name: "order.created",
      arguments: {},
      cursor: "0",
    });
    expect(servicePoll.events.map((e) => e.data.orderId)).toEqual([orderId]);
  }, 90_000);

  it("verifies, subscribes (idempotently), delivers signed webhooks, and dedupes redelivery", async () => {
    const { tenant } = await setupOrg("webhook", 1_000_000);
    const webhook = makeFakeWebhook();
    const deps = {
      fetchImpl: webhook.fetchImpl,
      resolveDns: PUBLIC_RESOLVER,
      nowMs: () => FIXED_NOW_MS,
    };
    const params = {
      name: "order.created" as const,
      arguments: {},
      delivery: {
        mode: "webhook" as const,
        url: "https://hooks.example.com/events",
        secret: WEBHOOK_SECRET,
      },
      cursor: null,
    };

    const subscribed = await subscribeToWebhook(env, tenant, params, deps);
    expect(subscribed.id).toMatch(/^sub_[0-9a-f]{32}$/);
    expect(subscribed.refreshBefore).toBe(new Date(FIXED_NOW_MS + 3_600_000).toISOString());
    expect(webhook.calls).toHaveLength(1);
    expect(webhook.calls[0]!.body).toContain('"type":"verification"');
    expect(webhook.calls[0]!.headers["X-MCP-Subscription-Id"]).toBe(subscribed.id);

    // Refresh: same deterministic id, verification cached (no second handshake).
    const refreshed = await subscribeToWebhook(env, tenant, params, deps);
    expect(refreshed.id).toBe(subscribed.id);
    expect(webhook.calls).toHaveLength(1);

    // Create an order event directly in-tx, then deliver via the consumer.
    const pending: Array<{ eventId: string; name: "order.created" | "sales.threshold_reached" }> = [];
    await withTenantDb(env, tenant, async (tx) =>
      createOrder(
        tx,
        tenant.orgId,
        {
          customerId: "CUST-001",
          orderDate: "2099-06-15",
          status: "confirmed",
          items: [{ productId: "PROD-RICE25", quantity: 1 }],
        },
        { actorUserId: tenant.userId, requestId: tenant.requestId, pendingEvents: pending },
      ),
    );
    expect(pending).toHaveLength(1);
    const message: EventQueueMessage = {
      version: 1,
      envelope: {
        orgId: tenant.orgId,
        userId: tenant.userId,
        requestId: tenant.requestId,
      },
      eventId: pending[0]!.eventId,
      name: pending[0]!.name,
    };

    const outcome = await processEventMessage(env, message, deps);
    expect(outcome.delivered).toBe(1);
    const deliveryCalls = webhook.calls.filter((c) => !c.body.includes('"verification"'));
    expect(deliveryCalls).toHaveLength(1);
    const call = deliveryCalls[0]!;
    expect(call.headers["webhook-id"]).toBe(pending[0]!.eventId);
    expect(call.headers["X-MCP-Subscription-Id"]).toBe(subscribed.id);
    expect(await verifySignature(call)).toBe(true);
    const occurrence = JSON.parse(call.body) as {
      eventId: string;
      name: string;
      data: { orderId: string };
      cursor: string;
    };
    expect(occurrence.eventId).toBe(pending[0]!.eventId);
    expect(occurrence.name).toBe("order.created");

    // Redelivery of the same queue message is a no-op (ledger dedupe).
    const duplicate = await processEventMessage(env, message, deps);
    expect(duplicate.delivered).toBe(0);
    expect(duplicate.skippedDuplicates).toBe(1);
    expect(webhook.calls.filter((c) => !c.body.includes('"verification"'))).toHaveLength(1);

    // Unsubscribe removes it; a second unsubscribe is NotFound (-32023).
    const removed = await unsubscribeFromWebhook(env, tenant, {
      name: "order.created",
      arguments: {},
      delivery: { mode: "webhook", url: "https://hooks.example.com/events" },
    });
    expect(removed.resultType).toBe("complete");
    const stub = getCompanyEventsStub(env, tenant.orgId);
    expect(await stub.listSubscriptionsForEvent("order.created")).toEqual([]);
    await expect(
      unsubscribeFromWebhook(env, tenant, {
        name: "order.created",
        arguments: {},
        delivery: { mode: "webhook", url: "https://hooks.example.com/events" },
      }),
    ).rejects.toMatchObject({ code: -32023 });
  }, 90_000);

  it("rejects bad subscribe attempts without storing subscriptions or calling out", async () => {
    const { tenant } = await setupOrg("badsub", 1_000_000);
    const webhook = makeFakeWebhook({ echoChallenge: false });
    const deps = { fetchImpl: webhook.fetchImpl, resolveDns: PUBLIC_RESOLVER };

    // Wrong challenge echo -> CallbackEndpointError (-32015, OpenAI alignment).
    await expect(
      subscribeToWebhook(
        env,
        tenant,
        {
          name: "order.created",
          arguments: {},
          delivery: {
            mode: "webhook",
            url: "https://hooks.example.com/events",
            secret: WEBHOOK_SECRET,
          },
          cursor: null,
        },
        deps,
      ),
    ).rejects.toMatchObject({ code: -32015 });

    // Private IP literal -> InvalidParams before any fetch.
    const callsBefore = webhook.calls.length;
    await expect(
      subscribeToWebhook(
        env,
        tenant,
        {
          name: "order.created",
          arguments: {},
          delivery: {
            mode: "webhook",
            url: "https://127.0.0.1/hook",
            secret: WEBHOOK_SECRET,
          },
          cursor: null,
        },
        deps,
      ),
    ).rejects.toMatchObject({ code: -32602 });
    expect(webhook.calls).toHaveLength(callsBefore);

    // Short secret -> InvalidParams.
    await expect(
      subscribeToWebhook(
        env,
        tenant,
        {
          name: "order.created",
          arguments: {},
          delivery: {
            mode: "webhook",
            url: "https://hooks.example.com/events",
            secret: "whsec_c2hvcnQ=",
          },
          cursor: null,
        },
        deps,
      ),
    ).rejects.toMatchObject({ code: -32602 });

    const stub = getCompanyEventsStub(env, tenant.orgId);
    expect(await stub.listSubscriptionsForEvent("order.created")).toEqual([]);
  }, 90_000);

  it("publishes and sweeps outbox events as individual sendBatch messages the consumer accepts", async () => {
    const { tenant } = await setupOrg("relay", 1_000_000);
    const sentBodies: EventQueueMessage[] = [];
    const batchSizes: number[] = [];
    const capturingQueue = {
      async send() {
        throw new Error("events must be published with sendBatch, never send");
      },
      async sendBatch(batch: Iterable<{ body: EventQueueMessage }>) {
        let size = 0;
        for (const item of batch) {
          sentBodies.push(item.body);
          size += 1;
        }
        batchSizes.push(size);
      },
    } as unknown as Queue;
    const relayEnv = { ...env, EVENTS_QUEUE: capturingQueue } as Env;

    const pending: Array<{
      eventId: string;
      name: "order.created" | "sales.threshold_reached";
    }> = [];
    await withTenantDb(env, tenant, async (tx) =>
      createOrder(
        tx,
        tenant.orgId,
        {
          customerId: "CUST-001",
          orderDate: "2099-09-15",
          status: "confirmed",
          items: [{ productId: "PROD-RICE25", quantity: 1 }],
        },
        {
          actorUserId: tenant.userId,
          requestId: tenant.requestId,
          pendingEvents: pending,
        },
      ),
    );
    expect(pending).toHaveLength(1);

    // A second order leaves an unpublished row behind before the relay runs:
    // publishNewEvents must heal that backlog in the same call (M1), even
    // though no client is polling.
    await withTenantDb(env, tenant, async (tx) =>
      createOrder(tx, tenant.orgId, {
        customerId: "CUST-001",
        orderDate: "2099-09-16",
        status: "confirmed",
        items: [{ productId: "PROD-RICE25", quantity: 1 }],
      }),
    );
    expect(await publishNewEvents(relayEnv, tenant, pending)).toBe(2);

    // A third order is later relayed by a direct sweep.
    await withTenantDb(env, tenant, async (tx) =>
      createOrder(tx, tenant.orgId, {
        customerId: "CUST-001",
        orderDate: "2099-09-17",
        status: "confirmed",
        items: [{ productId: "PROD-RICE25", quantity: 1 }],
      }),
    );
    expect(await sweepPendingEvents(relayEnv, tenant, 10)).toBe(1);

    // One queue entry per event, in single-message batches, each a valid body.
    expect(batchSizes).toEqual([1, 1, 1]);
    expect(sentBodies).toHaveLength(3);
    for (const body of sentBodies) {
      expect(Array.isArray(body)).toBe(false);
      expect(eventQueueMessageSchema.safeParse(body).success).toBe(true);
    }

    // The real consumer accepts every relayed message without a schema drop.
    const warnings: string[] = [];
    const warn = vi
      .spyOn(console, "warn")
      .mockImplementation((...args: unknown[]) => {
        warnings.push(args.map(String).join(" "));
      });
    const acked: string[] = [];
    const retried: string[] = [];
    try {
      await handleEventsQueueBatch(
        {
          queue: "learn-mcp-step-19-test-events",
          messages: sentBodies.map((body, index) => ({
            id: `relay-${index}`,
            timestamp: new Date(),
            body,
            attempts: 1,
            ack: () => acked.push(`relay-${index}`),
            retry: () => retried.push(`relay-${index}`),
          })),
          ackAll() {},
          retryAll() {},
        } as unknown as MessageBatch<unknown>,
        env,
        {
          waitUntil() {},
          passThroughOnException() {},
        } as unknown as ExecutionContext,
      );
    } finally {
      warn.mockRestore();
    }
    expect(
      warnings.filter((w) => w.includes("Dropping malformed queue message")),
    ).toEqual([]);
    expect(retried).toEqual([]);
    expect(acked).toEqual(["relay-0", "relay-1", "relay-2"]);
  }, 90_000);

  it("retries transient webhook failures through the delivery ledger", async () => {
    const { tenant } = await setupOrg("retry", 1_000_000);
    const webhook = makeFakeWebhook({ deliveryStatuses: [503, 200] });
    const deps = { fetchImpl: webhook.fetchImpl, resolveDns: PUBLIC_RESOLVER };
    await subscribeToWebhook(
      env,
      tenant,
      {
        name: "order.created",
        arguments: {},
        delivery: {
          mode: "webhook",
          url: "https://hooks.example.com/events",
          secret: WEBHOOK_SECRET,
        },
        cursor: null,
      },
      deps,
    );

    const pending: Array<{ eventId: string; name: "order.created" | "sales.threshold_reached" }> = [];
    await withTenantDb(env, tenant, async (tx) =>
      createOrder(
        tx,
        tenant.orgId,
        {
          customerId: "CUST-001",
          orderDate: "2099-07-15",
          status: "confirmed",
          items: [{ productId: "PROD-RICE25", quantity: 1 }],
        },
        { pendingEvents: pending },
      ),
    );
    const message: EventQueueMessage = {
      version: 1,
      envelope: { orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId },
      eventId: pending[0]!.eventId,
      name: pending[0]!.name,
    };

    const first = await processEventMessage(env, message, deps);
    expect(first.failedTransient).toBe(1);
    expect(first.delivered).toBe(0);

    const second = await processEventMessage(env, message, deps);
    expect(second.delivered).toBe(1);

    const deliveries = await withTenantDb(env, tenant, async (tx) => {
      const res = await tx.query<{ attempts: number; delivered_at: string | null; last_error: string | null }>(
        `SELECT attempts, delivered_at::TEXT AS delivered_at, last_error
         FROM public.event_deliveries WHERE org_id = $1 AND event_id = $2`,
        [tenant.orgId, pending[0]!.eventId],
      );
      return res.rows;
    });
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.attempts).toBe(2);
    expect(deliveries[0]!.delivered_at).toBeTruthy();
    expect(deliveries[0]!.last_error).toBeNull();
  }, 90_000);

  it("records exhausted retries when a message reaches the events DLQ (via Worker queue dispatch)", async () => {
    const { tenant } = await setupOrg("dlq", 1_000_000);
    const failing = makeFakeWebhook({ deliveryStatuses: [503] });
    const deps = { fetchImpl: failing.fetchImpl, resolveDns: PUBLIC_RESOLVER };
    await subscribeToWebhook(
      env,
      tenant,
      {
        name: "order.created",
        arguments: {},
        delivery: {
          mode: "webhook",
          url: "https://hooks.example.com/events",
          secret: WEBHOOK_SECRET,
        },
        cursor: null,
      },
      deps,
    );

    const pending: Array<{ eventId: string; name: "order.created" | "sales.threshold_reached" }> = [];
    await withTenantDb(env, tenant, async (tx) =>
      createOrder(
        tx,
        tenant.orgId,
        {
          customerId: "CUST-001",
          orderDate: "2099-10-15",
          status: "confirmed",
          items: [{ productId: "PROD-RICE25", quantity: 1 }],
        },
        { pendingEvents: pending },
      ),
    );
    const message: EventQueueMessage = {
      version: 1,
      envelope: { orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId },
      eventId: pending[0]!.eventId,
      name: pending[0]!.name,
    };
    const failed = await processEventMessage(env, message, deps);
    expect(failed.failedTransient).toBe(1);

    // The platform would now route the exhausted message to the DLQ; invoke
    // the Worker's real queue() dispatch with a fabricated DLQ batch.
    let acked = false;
    const batch = {
      queue: "learn-mcp-step-19-test-events-dlq",
      messages: [
        {
          id: "dlq-msg-1",
          body: message,
          attempts: 11,
          ack() {
            acked = true;
          },
          retry() {
            throw new Error("DLQ handler must not retry");
          },
        },
      ],
      ackAll() {},
    };
    if (!worker.queue) throw new Error("Worker queue handler is missing.");
    await worker.queue(
      batch as unknown as MessageBatch<unknown>,
      env,
      {
        waitUntil() {},
        passThroughOnException() {},
        props: {},
      } as unknown as ExecutionContext,
    );
    expect(acked).toBe(true);

    const deliveries = await withTenantDb(env, tenant, async (tx) => {
      const res = await tx.query<{ last_error: string | null; delivered_at: string | null }>(
        `SELECT last_error, delivered_at::TEXT AS delivered_at
         FROM public.event_deliveries WHERE org_id = $1 AND event_id = $2`,
        [tenant.orgId, pending[0]!.eventId],
      );
      return res.rows;
    });
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.last_error).toBe("exhausted_retries");
    expect(deliveries[0]!.delivered_at).toBeNull();

    // Category-only: no raw response content anywhere in the ledger.
    expect(JSON.stringify(deliveries)).not.toContain("503");
  }, 90_000);

  it("drops subscriptions whose owner was removed and never delivers across companies", async () => {
    const a = await setupOrg("owner-a", 1_000_000);
    const b = await setupOrg("owner-b", 1_000_000);
    const webhookA = makeFakeWebhook();
    const webhookB = makeFakeWebhook();
    // One routing fake, not two separate fetch impls: if delivery ever used
    // company B's subscription for company A's event, it would actually reach
    // webhookB's recorder and fail the zero-call assertion below.
    const routingFetch = (async (input: unknown, init?: RequestInit) => {
      const host = new URL(String(input)).hostname;
      const target = host === "hooks-a.example.com" ? webhookA : webhookB;
      return target.fetchImpl(input as RequestInfo, init);
    }) as unknown as typeof fetch;
    const deps = { fetchImpl: routingFetch, resolveDns: PUBLIC_RESOLVER };
    const subscribeParamsFor = (url: string) => ({
      name: "order.created" as const,
      arguments: {},
      delivery: {
        mode: "webhook" as const,
        url,
        secret: WEBHOOK_SECRET,
      },
      cursor: null,
    });
    await subscribeToWebhook(
      env,
      a.tenant,
      subscribeParamsFor("https://hooks-a.example.com/events"),
      deps,
    );
    await subscribeToWebhook(
      env,
      b.tenant,
      subscribeParamsFor("https://hooks-b.example.com/events"),
      deps,
    );

    const pending: Array<{ eventId: string; name: "order.created" | "sales.threshold_reached" }> = [];
    await withTenantDb(env, a.tenant, async (tx) =>
      createOrder(
        tx,
        a.tenant.orgId,
        {
          customerId: "CUST-001",
          orderDate: "2099-08-15",
          status: "confirmed",
          items: [{ productId: "PROD-RICE25", quantity: 1 }],
        },
        { pendingEvents: pending },
      ),
    );
    const message: EventQueueMessage = {
      version: 1,
      envelope: { orgId: a.tenant.orgId, userId: a.tenant.userId, requestId: a.tenant.requestId },
      eventId: pending[0]!.eventId,
      name: pending[0]!.name,
    };

    // Company B's endpoint must never receive company A's event.
    const outcome = await processEventMessage(env, message, deps);
    expect(outcome.delivered).toBe(1);
    expect(webhookB.calls.filter((c) => !c.body.includes('"verification"'))).toHaveLength(0);

    // Remove A's subscriber from the company in D1: next delivery drops the sub.
    await env.AUTH_DB.prepare(
      'DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?',
    )
      .bind(a.tenant.userId, a.tenant.orgId)
      .run();

    const pending2: Array<{ eventId: string; name: "order.created" | "sales.threshold_reached" }> = [];
    const routingTenant: TenantContext = { ...a.tenant, requestId: `req-${crypto.randomUUID()}` };
    await withTenantDb(env, routingTenant, async (tx) =>
      createOrder(
        tx,
        a.tenant.orgId,
        {
          customerId: "CUST-001",
          orderDate: "2099-08-16",
          status: "confirmed",
          items: [{ productId: "PROD-RICE25", quantity: 1 }],
        },
        { pendingEvents: pending2 },
      ),
    );
    const outcome2 = await processEventMessage(
      env,
      { ...message, eventId: pending2[0]!.eventId },
      deps,
    );
    expect(outcome2.droppedSubscriptions).toBe(1);
    expect(outcome2.delivered).toBe(0);
    const stubA = getCompanyEventsStub(env, a.tenant.orgId);
    expect(await stubA.listSubscriptionsForEvent("order.created")).toEqual([]);

    // B's fallback view stays empty for A's orders.
    const recentB = await callTool(
      "list_recent_events",
      { limit: 10 },
      41,
      b.session.accessToken,
    );
    expect(recentB.structuredContent?.events).toEqual([]);
  }, 120_000);
});
