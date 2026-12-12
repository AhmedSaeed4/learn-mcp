import {reconcile} from "../../src/billing/recovery";
import {resolveTenantContext} from "../../src/tenant/context";
import {credits} from "../../src/durable-objects/credits";
import {freeGrant} from "../../src/billing/pricing";
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withDirectPgClient } from "../../src/db/client";
import { seedCompanySalesData } from "../../src/db/seed";
import { worker } from "../../src/index";
import {
  DLQ_FAILURE_REASON,
  IMPORT_BATCH_SIZE,
  type OrderImportMessage,
  getImportStatusForUser,
} from "../../src/queues/order-imports";
import { assertTestBranchMarker } from "../neon-guard";

const MAIN_ORDER_IMPORTS_QUEUE = "learn-mcp-step-20-test-order-imports";
const DLQ_ORDER_IMPORTS_QUEUE = "learn-mcp-step-20-test-order-imports-dlq";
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

const trackedSharedOrgIds = new Set<string>();
const trackedEnterpriseOrgIds = new Set<string>();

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

function createMockExecutionContext(): ExecutionContext {
  return {
    waitUntil() {},
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;
}

async function invokeWorker(
  request: Request,
  overrideEnv: Env = env,
): Promise<Response> {
  if (!worker.fetch) {
    throw new Error("Worker fetch handler is missing.");
  }
  return worker.fetch(
    request as Request<unknown, IncomingRequestCfProperties<unknown>>,
    overrideEnv,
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
        client_name: "Queue Test Client",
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
        password: "StrongPass123!",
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
    return JSON.parse(lastPayload) as {
      result?: ToolCallResult;
      error?: { message: string };
    };
  }
  return (await response.json()) as {
    result?: ToolCallResult;
    error?: { message: string };
  };
}

async function callMcpTool(
  token: string,
  name: string,
  args: Record<string, unknown>,
  overrideEnv: Env = env,
): Promise<ToolCallResult> {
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
            [CLIENT_INFO_META_KEY]: { name: "vitest-queue-client", version: "1.0.0" },
            [CLIENT_CAPABILITIES_META_KEY]: {},
          },
        },
      }),
    }),
    overrideEnv,
  );
  expect(response.status, await response.clone().text()).toBe(200);
  const payload = await parseMcpResponse(response);
  expect(payload.error).toBeUndefined();
  // Step 18: bulk_import_orders confirms before queueing — complete the
  // two-call flow transparently (the import itself is unchanged).
  const structured = payload.result?.structuredContent as
    | Record<string, unknown>
    | undefined;
  if (
    structured?.status === "confirmation_required" &&
    typeof structured.confirmationToken === "string" &&
    typeof structured.typedValue === "string" &&
    !("confirmationToken" in args)
  ) {
    return callMcpTool(
      token,
      name,
      {
        ...args,
        confirmationToken: structured.confirmationToken,
        confirmation: structured.typedValue,
      },
      overrideEnv,
    );
  }
  return payload.result!;
}

function createCapturingQueue() {
  const captured: OrderImportMessage[] = [];
  const queue = {
    async send(body: OrderImportMessage) {
      captured.push(body);
    },
    async sendBatch(batch: Iterable<{ body: OrderImportMessage }>) {
      for (const item of batch) {
        captured.push(item.body);
      }
    },
  } as unknown as Queue;
  return { captured, queue };
}

function makeFakeBatch(
  queueName: string,
  bodies: unknown[],
  attempts = 1,
): {
  batch: MessageBatch<unknown>;
  ackedIds: string[];
  retriedIds: string[];
  ackAllCalled: () => boolean;
} {
  const ackedIds: string[] = [];
  const retriedIds: string[] = [];
  let ackAll = false;

  const messages = bodies.map((body, idx) => {
    const id = `msg-${idx + 1}`;
    return {
      id,
      timestamp: new Date(),
      body,
      attempts,
      ack() {
        ackedIds.push(id);
      },
      retry() {
        retriedIds.push(id);
      },
    };
  });

  const batch = {
    queue: queueName,
    messages,
    ackAll() {
      ackAll = true;
    },
    retryAll() {},
  } as unknown as MessageBatch<unknown>;

  return {
    batch,
    ackedIds,
    retriedIds,
    ackAllCalled: () => ackAll,
  };
}

async function runQueueBatch(
  queueName: string,
  bodies: unknown[],
  options: { attempts?: number; overrideEnv?: Env } = {},
) {
  if (!worker.queue) {
    throw new Error("Worker queue handler is missing.");
  }
  const fake = makeFakeBatch(queueName, bodies, options.attempts ?? 1);
  await worker.queue(
    fake.batch,
    options.overrideEnv ?? env,
    createMockExecutionContext(),
  );
  return fake;
}

async function seedTestOrg(orgId: string, enterprise = false): Promise<void> {
  const ownerUrl = enterprise
    ? getEnterpriseOwnerTestUrl()
    : getSharedOwnerTestUrl();
  if (enterprise) {
    trackedEnterpriseOrgIds.add(orgId);
  } else {
    trackedSharedOrgIds.add(orgId);
  }
  await withDirectPgClient(ownerUrl, async (client) => {
    await assertTestBranchMarker(client);
    await seedCompanySalesData(client, orgId);
  });
}

async function clearTestState(): Promise<void> {
  const cleanDb = async (ownerUrl: string, orgIds: string[]) => {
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
          await client.query(
            "DELETE FROM public.customers WHERE org_id = $1",
            [orgId],
          );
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

  await cleanDb(getSharedOwnerTestUrl(), Array.from(trackedSharedOrgIds));
  await cleanDb(
    getEnterpriseOwnerTestUrl(),
    Array.from(trackedEnterpriseOrgIds),
  );
  trackedSharedOrgIds.clear();
  trackedEnterpriseOrgIds.clear();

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

async function countImportedOrders(
  orgId: string,
  importId: string,
  enterprise = false,
): Promise<number> {
  const ownerUrl = enterprise
    ? getEnterpriseOwnerTestUrl()
    : getSharedOwnerTestUrl();
  return withDirectPgClient(ownerUrl, async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        orgId,
      ]);
      const res = await client.query<{ cnt: number }>(
        `SELECT COUNT(*)::INTEGER AS cnt FROM public.orders WHERE org_id = $1 AND import_id = $2`,
        [orgId, importId],
      );
      await client.query("COMMIT");
      return res.rows[0]?.cnt ?? 0;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }
  });
}

describe("Step 18 Cloudflare Queues bulk order imports", () => {
  beforeEach(async () => {
    await clearTestState();
  });

  afterEach(async () => {
    await clearTestState();
  });

  it("handles valid + bad CSV rows, splits into 50-row batches, and remains idempotent under duplicate delivery", async () => {
    const admin = await signUpAndIssueToken({
      name: "Admin A",
      email: "queue-admin-a@stockroom.test",
      companyName: "Queue Alpha Co",
    });
    await seedTestOrg(admin.orgId);

    // 55 rows: 53 valid rows (including identical duplicate CSV rows on rows 1 and 2) + 2 bad rows, spanning 2 batches (50 + 5).
    const lines = ["customer_id,order_date,status,product_id,quantity"];
    for (let i = 1; i <= 53; i++) {
      const qty = i <= 2 ? 4 : (i % 4) + 1;
      lines.push(`CUST-001,2026-03-10,confirmed,PROD-RICE25,${qty}`);
    }
    lines.push("CUST-001,2026-02-30,confirmed,PROD-RICE25,2"); // bad calendar date (row 54)
    lines.push("CUST-MISSING,2026-03-11,pending,PROD-RICE25,1"); // missing customer (row 55)

    const { captured, queue } = createCapturingQueue();
    const overrideEnv = { ...env, ORDER_IMPORTS_QUEUE: queue } as Env;

    const importRes = await callMcpTool(
      admin.accessToken,
      "bulk_import_orders",
      { csv: lines.join("\n") },
      overrideEnv,
    );
    expect(importRes.isError).not.toBe(true);
    const importId = String(importRes.structuredContent?.importId);
    expect(importId).toMatch(/^IMP-[0-9A-F]{16}$/);
    expect(importRes.structuredContent?.status).toBe("queued");
    expect(importRes.structuredContent?.totalRows).toBe(55);
    expect(await credits(env,admin.orgId).snapshot()).toMatchObject({reserved:5,used:0});
    expect(importRes.structuredContent?.batchesQueued).toBe(2);
    expect(importRes.structuredContent?.batchSize).toBe(IMPORT_BATCH_SIZE);

    expect(captured).toHaveLength(2);
    expect(captured[0]?.rows).toHaveLength(50);
    expect(captured[1]?.rows).toHaveLength(5);
    expect(captured[0]?.envelope.orgId).toBe(admin.orgId);
    expect(captured[0]?.envelope.userId).toBe(admin.userId);

    // Deliver batch 1 twice (duplicate at-least-once delivery) and batch 2 once.
    const delivery1 = await runQueueBatch(MAIN_ORDER_IMPORTS_QUEUE, [
      captured[0]!,
    ]);
    expect(delivery1.ackedIds).toEqual(["msg-1"]);
    expect(delivery1.retriedIds).toEqual([]);

    const duplicateDelivery1 = await runQueueBatch(MAIN_ORDER_IMPORTS_QUEUE, [
      captured[0]!,
    ]);
    expect(duplicateDelivery1.ackedIds).toEqual(["msg-1"]);

    const delivery2 = await runQueueBatch(MAIN_ORDER_IMPORTS_QUEUE, [
      captured[1]!,
    ]);
    expect(delivery2.ackedIds).toEqual(["msg-1"]);

    // Exact order count in Neon must be 53 (no duplicates from re-delivered batch 1).
    expect(await countImportedOrders(admin.orgId, importId)).toBe(53);
    expect(await credits(env,admin.orgId).snapshot()).toMatchObject({reserved:0,used:5});

    const statusRes = await callMcpTool(admin.accessToken, "get_import_status", {
      importId,
    });
    expect(statusRes.isError).not.toBe(true);
    expect(statusRes.structuredContent).toMatchObject({
      organizationId: admin.orgId,
      importId,
      status: "completed_with_errors",
      finished: true,
      totalRows: 55,
      rowsDone: 53,
      rowsFailed: 2,
      rowsPending: 0,
      failuresTruncated: false,
    });
    expect(statusRes.structuredContent?.failureDetails).toEqual([
      expect.objectContaining({
        rowNumber: 54,
        status: "failed",
        reason: expect.stringMatching(/valid calendar date/i),
      }),
      expect.objectContaining({
        rowNumber: 55,
        status: "failed",
        reason: 'Customer "CUST-MISSING" was not found.',
      }),
    ]);

    // Imported orders are visible via standard list_orders query.
    const listed = await callMcpTool(admin.accessToken, "list_orders", {
      limit: 5,
    });
    expect(listed.isError).not.toBe(true);
    const listedOrders = (listed.structuredContent?.orders ?? []) as Array<{
      orderId: string;
    }>;
    expect(listedOrders.some((o) => o.orderId.startsWith("ORD-IMP-"))).toBe(
      true,
    );
  }, 90_000);

  it.each([0,1])("recovers interrupted dispatch after %i batches under the same import",async committed=>{
    const admin=await signUpAndIssueToken({name:"Dispatch",email:crypto.randomUUID()+"@stockroom.test",companyName:"Interrupted import"});
    await seedTestOrg(admin.orgId);
    const caller=(await resolveTenantContext(env.AUTH_DB,admin.userId,admin.orgId,crypto.randomUUID()))!;
    const csv=["customer_id,order_date,product_id,quantity",...Array.from({length:101},()=>"CUST-001,2026-04-01,PROD-RICE25,2")].join("\n");
    const ledger=credits(env,admin.orgId);
    let id="";
    const broken={async sendBatch(batch:Array<{body:OrderImportMessage}>){
       id=batch[0]!.body.importId;
       if(committed)await runQueueBatch(MAIN_ORDER_IMPORTS_QUEUE,[batch[0]!.body]);
       throw Error("dispatch interrupted");
    }} as unknown as Queue;
    const result=await callMcpTool(admin.accessToken,"bulk_import_orders",{csv},{...env,ORDER_IMPORTS_QUEUE:broken} as Env);
    expect(result.isError).toBe(true);
    expect(id).toMatch(/^IMP-/);
    expect(JSON.stringify(result)).toContain(id);
    expect((await ledger.snapshot()).reserved).toBe(10);
    expect(await countImportedOrders(admin.orgId,id)).toBe(50*committed);
    const {queue,captured}=createCapturingQueue(),recoveryEnv={...env,ORDER_IMPORTS_QUEUE:queue} as Env;
    await reconcile(recoveryEnv,caller,id,undefined,true);
    expect(captured).toHaveLength(3);
    expect(captured.every(m=>m.importId===id)).toBe(true);
    await runQueueBatch(MAIN_ORDER_IMPORTS_QUEUE,captured);
    await reconcile(recoveryEnv,caller,id,undefined,true);
    expect(await countImportedOrders(admin.orgId,id)).toBe(101);
    expect(await ledger.snapshot()).toMatchObject({used:10,reserved:0});
    expect(await ledger.dispatchRecord(id)).toBeUndefined();
    const retry=await callMcpTool(admin.accessToken,"bulk_import_orders",{csv},recoveryEnv);
    expect(retry.isError).toBe(true);
    expect(JSON.stringify(retry)).toContain(id);
    expect(captured).toHaveLength(3);
    expect((await ledger.snapshot()).used).toBe(10);
  },150000);
  it("settles only committed rows when Stripe revokes the job between batches",async()=>{
    const admin=await signUpAndIssueToken({name:"Revoked",email:"revoke@stockroom.test",companyName:"Revocation test"});
    await seedTestOrg(admin.orgId);
    const csv=["customer_id,order_date,product_id,quantity",...Array.from({length:120},()=>"CUST-001,2026-04-01,PROD-RICE25,2")].join("\n");
    const {captured,queue}=createCapturingQueue();
    const ledger=credits(env,admin.orgId);
    await ledger.sync({...freeGrant(),revision:1,plan:"Pro",end:Date.now()+86400000});
    const res=await callMcpTool(admin.accessToken,"bulk_import_orders",{csv},{...env,ORDER_IMPORTS_QUEUE:queue} as Env);
    const id=String(res.structuredContent?.importId);
    expect((await ledger.snapshot()).reserved).toBe(10);
    await runQueueBatch(MAIN_ORDER_IMPORTS_QUEUE,[captured[0]!]);
    await ledger.sync({...freeGrant(),revision:2,generation:1});
    await runQueueBatch(MAIN_ORDER_IMPORTS_QUEUE,[captured[1]!,captured[2]!]);
    expect(await countImportedOrders(admin.orgId,id)).toBe(50);
    const stopped=await callMcpTool(admin.accessToken,"get_import_status",{importId:id});
    expect(stopped.structuredContent?.unsavedRows).toEqual(Array.from({length:70},(_,i)=>i+51));
    expect(await ledger.snapshot()).toMatchObject({reserved:0,used:5});
  },90000);

  it("refuses remaining batches when the initiating user is removed or demoted mid-import", async () => {
    const adminRemove = await signUpAndIssueToken({
      name: "Removed Admin",
      email: "remove-mid@stockroom.test",
      companyName: "Refuse Remove Co",
    });
    await seedTestOrg(adminRemove.orgId);

    // 120 rows -> 3 batches (50 + 50 + 20)
    const rowsCsv = [
      "customer_id,order_date,product_id,quantity",
      ...Array.from({ length: 120 }, () => "CUST-001,2026-04-01,PROD-RICE25,2"),
    ].join("\n");

    const { captured, queue } = createCapturingQueue();
    const res1 = await callMcpTool(
      adminRemove.accessToken,
      "bulk_import_orders",
      { csv: rowsCsv },
      { ...env, ORDER_IMPORTS_QUEUE: queue } as Env,
    );
    const importId1 = String(res1.structuredContent?.importId);
    expect(captured).toHaveLength(3);

    // Process batch 1 while user is still admin.
    await runQueueBatch(MAIN_ORDER_IMPORTS_QUEUE, [captured[0]!]);
    expect(await countImportedOrders(adminRemove.orgId, importId1)).toBe(50);

    // Remove the user from the company mid-import.
    await env.AUTH_DB.prepare(
      'DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind(adminRemove.orgId, adminRemove.userId)
      .run();

    // Batch 2 must refuse ALL remaining unrecorded rows (51..120) so pending === 0 immediately even before batch 3 arrives.
    const refusedBatch = await runQueueBatch(MAIN_ORDER_IMPORTS_QUEUE, [
      captured[1]!,
    ]);
    expect(refusedBatch.ackedIds).toEqual(["msg-1"]);
    expect(await countImportedOrders(adminRemove.orgId, importId1)).toBe(50);

    await withDirectPgClient(getSharedOwnerTestUrl(), async (client) => {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        adminRemove.orgId,
      ]);
      const impRow = await client.query<{
        status: string;
        rows_done: number;
        rows_failed: number;
        refused_reason: string;
      }>(
        `SELECT status, rows_done::int, rows_failed::int, refused_reason FROM public.imports WHERE org_id = $1 AND import_id = $2`,
        [adminRemove.orgId, importId1],
      );
      expect(impRow.rows[0]).toMatchObject({
        status: "refused",
        rows_done: 50,
        rows_failed: 70,
      });
      expect(impRow.rows[0]?.refused_reason).toMatch(/no longer a member/i);
      await client.query("COMMIT");
    });

    // Late batch 3 arrival also leaves counts untouched and writes 0 orders.
    const lateBatch3 = await runQueueBatch(MAIN_ORDER_IMPORTS_QUEUE, [
      captured[2]!,
    ]);
    expect(lateBatch3.ackedIds).toEqual(["msg-1"]);
    expect(await countImportedOrders(adminRemove.orgId, importId1)).toBe(50);

    // Also test demotion from admin -> member mid-import (demoted user can still call get_import_status to see refusal!).
    const adminDemote = await signUpAndIssueToken({
      name: "Demoted Admin",
      email: "demote-mid@stockroom.test",
      companyName: "Refuse Demote Co",
    });
    await seedTestOrg(adminDemote.orgId);

    const capture2 = createCapturingQueue();
    const res2 = await callMcpTool(
      adminDemote.accessToken,
      "bulk_import_orders",
      { csv: rowsCsv },
      { ...env, ORDER_IMPORTS_QUEUE: capture2.queue } as Env,
    );
    const importId2 = String(res2.structuredContent?.importId);

    await runQueueBatch(MAIN_ORDER_IMPORTS_QUEUE, [capture2.captured[0]!]);
    expect(await countImportedOrders(adminDemote.orgId, importId2)).toBe(50);

    await env.AUTH_DB.prepare(
      'UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind("member", adminDemote.orgId, adminDemote.userId)
      .run();

    await runQueueBatch(MAIN_ORDER_IMPORTS_QUEUE, [capture2.captured[1]!]);
    expect(await countImportedOrders(adminDemote.orgId, importId2)).toBe(50);

    const statusAfterDemote = await callMcpTool(
      adminDemote.accessToken,
      "get_import_status",
      { importId: importId2 },
    );
    expect(statusAfterDemote.structuredContent).toMatchObject({
      status: "refused",
      finished: true,
      rowsDone: 50,
      rowsFailed: 70,
      rowsPending: 0,
    });
    expect(String(statusAfterDemote.structuredContent?.refusedReason)).toMatch(
      /admin role required/i,
    );

    // Even if admin role is restored later, an already-refused import rejects late/re-delivered batches.
    await env.AUTH_DB.prepare(
      'UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind("admin", adminDemote.orgId, adminDemote.userId)
      .run();
    const lateAfterRestore = await runQueueBatch(MAIN_ORDER_IMPORTS_QUEUE, [
      capture2.captured[2]!,
    ]);
    expect(lateAfterRestore.ackedIds).toEqual(["msg-1"]);
    expect(await countImportedOrders(adminDemote.orgId, importId2)).toBe(50);

    // Late duplicate delivery of an already-completed import after demotion must NOT overwrite 'completed' to 'refused'.
    const completedCapture = createCapturingQueue();
    const completedCsv = [
      "customer_id,order_date,product_id,quantity",
      "CUST-001,2026-04-01,PROD-RICE25,1",
    ].join("\n");
    const completedRes = await callMcpTool(
      adminDemote.accessToken,
      "bulk_import_orders",
      { csv: completedCsv },
      { ...env, ORDER_IMPORTS_QUEUE: completedCapture.queue } as Env,
    );
    const completedImportId = String(completedRes.structuredContent?.importId);
    await runQueueBatch(MAIN_ORDER_IMPORTS_QUEUE, completedCapture.captured);

    await env.AUTH_DB.prepare(
      'UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind("member", adminDemote.orgId, adminDemote.userId)
      .run();

    await runQueueBatch(MAIN_ORDER_IMPORTS_QUEUE, completedCapture.captured);
    const completedStatusAfterLateDelivery = await callMcpTool(
      adminDemote.accessToken,
      "get_import_status",
      { importId: completedImportId },
    );
    expect(completedStatusAfterLateDelivery.structuredContent).toMatchObject({
      status: "completed",
      finished: true,
      rowsDone: 1,
      rowsFailed: 0,
      rowsPending: 0,
    });

    // Demoted member cannot start a new bulk import.
    const blockedRes = await callMcpTool(
      adminDemote.accessToken,
      "bulk_import_orders",
      { csv: "customer_id,order_date,product_id,quantity\nCUST-001,2026-04-01,PROD-RICE25,1" },
      { ...env, ORDER_IMPORTS_QUEUE: capture2.queue } as Env,
    );
    expect(blockedRes.isError).toBe(true);
    expect(blockedRes.content[0]?.text).toMatch(/403 Forbidden/i);
  }, 90_000);

  it("enforces cross-tenant isolation on import creation, status checks, and queue message envelopes", async () => {
    const companyA = await signUpAndIssueToken({
      name: "Owner A",
      email: "iso-a@stockroom.test",
      companyName: "Isolation Alpha",
    });
    const companyB = await signUpAndIssueToken({
      name: "Owner B",
      email: "iso-b@stockroom.test",
      companyName: "Isolation Beta",
    });
    await seedTestOrg(companyA.orgId);
    await seedTestOrg(companyB.orgId);

    // Insert a Company B-only customer and product.
    await withDirectPgClient(getSharedOwnerTestUrl(), async (client) => {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        companyB.orgId,
      ]);
      await client.query(
        `INSERT INTO public.customers (org_id, customer_id, name, email, city)
         VALUES ($1, 'CUST-BETA-ONLY', 'Beta Only Customer', 'beta-only@b.test', 'Karachi')`,
        [companyB.orgId],
      );
      await client.query("COMMIT");
    });

    const { captured, queue } = createCapturingQueue();
    const resA = await callMcpTool(
      companyA.accessToken,
      "bulk_import_orders",
      {
        csv: [
          "customer_id,order_date,product_id,quantity",
          "CUST-001,2026-04-02,PROD-RICE25,2",
          "CUST-BETA-ONLY,2026-04-02,PROD-RICE25,2",
        ].join("\n"),
      },
      { ...env, ORDER_IMPORTS_QUEUE: queue } as Env,
    );
    const importIdA = String(resA.structuredContent?.importId);

    await runQueueBatch(MAIN_ORDER_IMPORTS_QUEUE, captured);

    // Company A cannot reference Company B's customer (uniform "not found" failure).
    const statusA = await callMcpTool(companyA.accessToken, "get_import_status", {
      importId: importIdA,
    });
    expect(statusA.structuredContent).toMatchObject({
      status: "completed_with_errors",
      rowsDone: 1,
      rowsFailed: 1,
    });
    expect(statusA.structuredContent?.failureDetails).toEqual([
      expect.objectContaining({
        rowNumber: 2,
        reason: 'Customer "CUST-BETA-ONLY" was not found.',
      }),
    ]);

    // Company B cannot read Company A's importId.
    const statusBReadsA = await callMcpTool(
      companyB.accessToken,
      "get_import_status",
      { importId: importIdA },
    );
    expect(statusBReadsA.isError).toBe(true);
    expect(statusBReadsA.content[0]?.text).toBe(
      `Import "${importIdA}" was not found.`,
    );

    // Tampered queue message swapping envelope.orgId to Company B with Company A's importId
    // must NOT write to Company B or Company A.
    const tamperedMsg: OrderImportMessage = {
      ...captured[0]!,
      envelope: {
        orgId: companyB.orgId,
        userId: companyB.userId,
        requestId: "req-tampered",
      },
    };
    const tamperedDelivery = await runQueueBatch(MAIN_ORDER_IMPORTS_QUEUE, [
      tamperedMsg,
    ]);
    expect(tamperedDelivery.ackedIds).toEqual(["msg-1"]);
    expect(await countImportedOrders(companyB.orgId, importIdA)).toBe(0);
    expect(await countImportedOrders(companyA.orgId, importIdA)).toBe(1);

    // Crafted queue message with duplicate rowNumbers is dropped cleanly at schema validation.
    const dupRowMsg: OrderImportMessage = {
      ...captured[0]!,
      rows: [captured[0]!.rows[0]!, captured[0]!.rows[0]!],
    };
    const dupRowDelivery = await runQueueBatch(MAIN_ORDER_IMPORTS_QUEUE, [
      dupRowMsg,
    ]);
    expect(dupRowDelivery.ackedIds).toEqual(["msg-1"]);
    expect(await countImportedOrders(companyA.orgId, importIdA)).toBe(1);

    // Same-company user isolation: another user in Company A cannot read Company A's importId.
    await withDirectPgClient(getSharedOwnerTestUrl(), async (client) => {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        companyA.orgId,
      ]);
      const sameUserView = await getImportStatusForUser(
        client,
        companyA.orgId,
        companyA.userId,
        importIdA,
      );
      expect(sameUserView).not.toBeNull();
      const otherUserInSameOrg = await getImportStatusForUser(
        client,
        companyA.orgId,
        "other_user_in_same_company",
        importIdA,
      );
      expect(otherUserInSameOrg).toBeNull();
      await client.query("COMMIT");
    });
  }, 90_000);

  it("retries transient infrastructure failures and finalizes exhausted messages in the DLQ consumer", async () => {
    const admin = await signUpAndIssueToken({
      name: "DLQ Admin",
      email: "dlq-admin@stockroom.test",
      companyName: "DLQ Test Co",
    });
    await seedTestOrg(admin.orgId);

    const { captured, queue } = createCapturingQueue();
    const res = await callMcpTool(
      admin.accessToken,
      "bulk_import_orders",
      {
        csv: [
          "customer_id,order_date,product_id,quantity",
          "CUST-001,2026-04-05,PROD-RICE25,3",
          "CUST-001,2026-04-06,PROD-OIL05,4",
        ].join("\n"),
      },
      { ...env, ORDER_IMPORTS_QUEUE: queue } as Env,
    );
    const importId = String(res.structuredContent?.importId);
    expect(captured).toHaveLength(1);

    // 1. Transient Hyperdrive outage causes main queue consumer to call retry() instead of ack().
    const brokenEnv = {
      ...env,
      HYPERDRIVE: {
        connectionString: "postgresql://stockroom_app:pw@127.0.0.1:1/neondb",
      } as unknown as Hyperdrive,
    } as Env;
    const retryRun = await runQueueBatch(MAIN_ORDER_IMPORTS_QUEUE, captured, {
      attempts: 1,
      overrideEnv: brokenEnv,
    });
    expect(retryRun.retriedIds).toEqual(["msg-1"]);
    expect(retryRun.ackedIds).toEqual([]);

    // 2. After max_retries, Cloudflare routes the message to the DLQ consumer, which marks rows failed so the import finishes.
    const dlqRun = await runQueueBatch(DLQ_ORDER_IMPORTS_QUEUE, captured, {
      attempts: 4,
    });
    expect(dlqRun.ackedIds).toEqual(["msg-1"]);
    expect(dlqRun.retriedIds).toEqual([]);

    const statusAfterDlq = await callMcpTool(
      admin.accessToken,
      "get_import_status",
      { importId },
    );
    expect(statusAfterDlq.structuredContent).toMatchObject({
      organizationId: admin.orgId,
      importId,
      status: "completed_with_errors",
      finished: true,
      totalRows: 2,
      rowsDone: 0,
      rowsFailed: 2,
      rowsPending: 0,
    });
    expect(statusAfterDlq.structuredContent?.failureSummaryByReason).toEqual([
      {
        reason: DLQ_FAILURE_REASON,
        count: 2,
      },
    ]);
  }, 90_000);

  it("handles concurrent batch delivery without counter drift, records permanent batch errors cleanly, surfaces stall warnings, and rejects malformed importId cleanly", async () => {
    const admin = await signUpAndIssueToken({
      name: "Concurrent Admin",
      email: "concurrent-admin@stockroom.test",
      companyName: "Concurrent Test Co",
    });
    await seedTestOrg(admin.orgId);

    // 1. Invalid importId in get_import_status returns clean toolError without touching Neon.
    const invalidIdRes = await callMcpTool(
      admin.accessToken,
      "get_import_status",
      { importId: "not-a-valid-import-id" },
    );
    expect(invalidIdRes.isError).toBe(true);
    expect(invalidIdRes.content[0]?.text).toMatch(/Invalid importId format/i);

    // 2. Concurrent batch delivery across 2 batches (100 rows) keeps FOR UPDATE counts exact.
    const concurrentCsv = [
      "customer_id,order_date,product_id,quantity",
      ...Array.from(
        { length: 100 },
        () => "CUST-001,2026-04-10,PROD-RICE25,1",
      ),
    ].join("\n");
    const cap1 = createCapturingQueue();
    const res1 = await callMcpTool(
      admin.accessToken,
      "bulk_import_orders",
      { csv: concurrentCsv },
      { ...env, ORDER_IMPORTS_QUEUE: cap1.queue } as Env,
    );
    const importId1 = String(res1.structuredContent?.importId);
    expect(cap1.captured).toHaveLength(2);

    const [c1, c2] = await Promise.all([
      runQueueBatch(MAIN_ORDER_IMPORTS_QUEUE, [cap1.captured[0]!]),
      runQueueBatch(MAIN_ORDER_IMPORTS_QUEUE, [cap1.captured[1]!]),
    ]);
    expect(c1.ackedIds).toEqual(["msg-1"]);
    expect(c2.ackedIds).toEqual(["msg-1"]);
    expect(await countImportedOrders(admin.orgId, importId1)).toBe(100);

    const status1 = await callMcpTool(admin.accessToken, "get_import_status", {
      importId: importId1,
    });
    expect(status1.structuredContent).toMatchObject({
      status: "completed",
      finished: true,
      stalled: false,
      rowsDone: 100,
      rowsFailed: 0,
      rowsPending: 0,
    });

    // 3. Stale processing import (> 5 min old) surfaces stalled: true and a warning note.
    const cap2 = createCapturingQueue();
    const res2 = await callMcpTool(
      admin.accessToken,
      "bulk_import_orders",
      {
        csv: [
          "customer_id,order_date,product_id,quantity",
          ...Array.from(
            { length: 55 },
            () => "CUST-001,2026-04-11,PROD-RICE25,1",
          ),
        ].join("\n"),
      },
      { ...env, ORDER_IMPORTS_QUEUE: cap2.queue } as Env,
    );
    const importId2 = String(res2.structuredContent?.importId);
    await runQueueBatch(MAIN_ORDER_IMPORTS_QUEUE, [cap2.captured[0]!]);

    await withDirectPgClient(getSharedOwnerTestUrl(), async (client) => {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        admin.orgId,
      ]);
      await client.query(
        `UPDATE public.imports SET updated_at = now() - interval '6 minutes' WHERE org_id = $1 AND import_id = $2`,
        [admin.orgId, importId2],
      );
      await client.query("COMMIT");
    });

    const stalledStatus = await callMcpTool(
      admin.accessToken,
      "get_import_status",
      { importId: importId2 },
    );
    expect(stalledStatus.structuredContent).toMatchObject({
      status: "processing",
      finished: false,
      stalled: true,
      rowsDone: 50,
      rowsFailed: 0,
      rowsPending: 5,
    });
    expect(String(stalledStatus.structuredContent?.summary)).toMatch(
      /over 5 minutes/i,
    );

    // 4. Permanent batch error (e.g., SQLSTATE 22007) records remaining rows as failed instead of leaving them pending.
    let hyperdriveReads = 0;
    const realHyperdrive = env.HYPERDRIVE;
    const flakyPermanentEnv = new Proxy(env, {
      get(target, prop, receiver) {
        if (prop === "HYPERDRIVE") {
          hyperdriveReads += 1;
          if (hyperdriveReads === 1) {
            return {
              get connectionString() {
                throw Object.assign(new Error("invalid input syntax for type date"), {
                  code: "22007",
                });
              },
            } as unknown as Hyperdrive;
          }
          return realHyperdrive;
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as Env;

    const permRun = await runQueueBatch(
      MAIN_ORDER_IMPORTS_QUEUE,
      [cap2.captured[1]!],
      { overrideEnv: flakyPermanentEnv },
    );
    expect(permRun.ackedIds).toEqual(["msg-1"]);
    expect(permRun.retriedIds).toEqual([]);

    const afterPermStatus = await callMcpTool(
      admin.accessToken,
      "get_import_status",
      { importId: importId2 },
    );
    expect(afterPermStatus.structuredContent).toMatchObject({
      status: "completed_with_errors",
      finished: true,
      stalled: false,
      rowsDone: 50,
      rowsFailed: 5,
      rowsPending: 0,
    });
    expect(
      String(
        (
          afterPermStatus.structuredContent?.failureSummaryByReason as Array<{
            reason: string;
          }>
        )?.[0]?.reason ?? "",
      ),
    ).toMatch(/Permanent batch processing error/i);
  }, 120_000);
});
