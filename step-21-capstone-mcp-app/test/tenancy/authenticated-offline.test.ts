import { verifyFixture } from "../verify-fixture";
import { BASE_URL, fetchWorker } from "../security/helpers";
import { isAuthorityIdProperty } from "../../scripts/architecture-rules";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  authorizeManagerAction,
  resolveCompanyMemberByEmailFromD1,
  verifyLiveCompanyMembership,
} from "../../src/access/guard";
import { evaluateWarehouseAccess } from "../../src/access/rules";
import { getUserStateStub } from "../../src/durable-objects/user-state";
import { TOOL_SCOPES } from "../../src/security/tool-catalogue";
import { resolveTenantContext } from "../../src/tenant/context";
import {
  FULL_SCOPES,
  callToolRaw,
  resultTextOf,
  sendMcpRequest,
  signUpAndIssueToken,
  structuredContentOf,
} from "../security/helpers";

async function testIdentity(label: string, scopes = FULL_SCOPES) {
  return signUpAndIssueToken({
    name: label,
    email: crypto.randomUUID() + "@stockroom.test",
    scopes,
  });
}

function forbiddenProperties(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(forbiddenProperties);
  if (!value || typeof value !== "object") return [];
  const obj = value as Record<string, unknown>;
  const names =
    obj.properties && typeof obj.properties === "object"
      ? Object.keys(obj.properties)
      : [];
  return [
    ...names.filter(isAuthorityIdProperty),
    ...Object.values(obj).flatMap(forbiddenProperties),
  ];
}

describe("offline authenticated protocol, tenancy, and live D1 authority", () => {
  it("detects caller authority in nested schemas while allowing business identifiers", () => {
    expect(
      forbiddenProperties({
        properties: {
          companyId: {},
          warehouseCode: {},
          memberEmail: {},
          nested: {
            items: {
              properties: {
                targetUserId: {},
                orgIds: {},
                ownerUserIDs: {},
                source_org_id_history: {},
              },
            },
          },
        },
      }),
    ).toEqual([
      "companyId",
      "targetUserId",
      "orgIds",
      "ownerUserIDs",
      "source_org_id_history",
    ]);
  });

  it("discovers all 33 Stockroom Inventory tools, zero prompts, and no tool inputs accepting caller authority", async () => {
    const user = await testIdentity("Discovery Staff");
    const opts = { token: user.accessToken, modernCapabilities: {} };
    const discovery = await sendMcpRequest("server/discover", {}, 1, opts);
    expect(discovery.status).toBe(200);
    expect(discovery.payload.error).toBeUndefined();
    expect(discovery.payload.result?.capabilities).not.toHaveProperty("prompts");

    const listing = await sendMcpRequest("tools/list", {}, 2, opts);
    const tools = listing.payload.result?.tools as {
      name: string;
      description: string;
      inputSchema: unknown;
    }[];
    expect(tools.find(t=>t.name==="preview_inventory_csv")).toMatchObject({
      annotations:{readOnlyHint:false,idempotentHint:false}
    });
    expect(tools.map(({ name }) => name).sort()).toEqual(
      Object.keys(TOOL_SCOPES).sort(),
    );
    for (const { name, inputSchema } of tools) {
      expect(inputSchema, name).toBeDefined();
      expect(forbiddenProperties(inputSchema), name).toEqual([]);
    }

    const prompts = await sendMcpRequest("prompts/list", {}, 3, opts);
    if (prompts.payload.error) {
      expect(prompts.payload.error.code).toBe(-32601);
    } else {
      expect(prompts.payload.result?.prompts).toEqual([]);
    }
    const guessedPrompt = await sendMcpRequest(
      "prompts/get",
      { name: "monthly_sales_review" },
      4,
      opts,
    );
    expect(guessedPrompt.payload.error?.code).toBe(-32601);
  });

  it("isolates authenticated companies on who_am_i and list_my_companies, and ignores client-supplied IDs", async () => {
    const first = await testIdentity("First Manager");
    const second = await testIdentity("Second Manager");
    expect(first.orgId).not.toBe(second.orgId);

    const firstProfile = await callToolRaw(first.accessToken, "who_am_i", {}, 1);
    const secondProfile = await callToolRaw(second.accessToken, "who_am_i", {}, 2);
    expect(structuredContentOf(firstProfile).organizationId).toBe(first.orgId);
    expect(structuredContentOf(secondProfile).organizationId).toBe(second.orgId);
    expect(resultTextOf(secondProfile)).not.toContain(first.orgId);

    // Passing a caller/company ID in arguments is rejected by strict input schemas.
    const suppliedId = await callToolRaw(
      second.accessToken,
      "create_warehouse",
      { code: "WH-1", name: "Lahore", companyId: first.orgId },
      3,
    );
    expect(suppliedId.payload.result?.isError ?? Boolean(suppliedId.payload.error)).toBe(true);
  });

  it("blocks manager and membership guards immediately in D1 when a user is demoted or removed", async () => {
    const manager = await testIdentity("Live Check Manager");
    const initialTenant = await resolveTenantContext(
      env.AUTH_DB,
      manager.userId,
      manager.orgId,
      "req-live-1",
    );
    expect(initialTenant).not.toBeNull();
    expect((await authorizeManagerAction(env, initialTenant!)).ok).toBe(true);

    // Demote admin -> member in D1: live membership remains active, manager action is denied.
    await env.AUTH_DB.prepare(
      'UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind("member", manager.orgId, manager.userId)
      .run();
    const afterDemotion = await authorizeManagerAction(env, initialTenant!);
    expect(afterDemotion.ok).toBe(false);
    expect((await verifyLiveCompanyMembership(env, initialTenant!)).ok).toBe(true);

    // Remove membership completely from D1: live membership check fails closed.
    await env.AUTH_DB.prepare(
      'DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind(manager.orgId, manager.userId)
      .run();
    expect((await verifyLiveCompanyMembership(env, initialTenant!)).ok).toBe(false);
  });

  it("rotates D1 membershipId on removal + re-invite so old unexpired warehouse grants never revive and other companies stay intact", async () => {
    const companyA = await testIdentity("Lifecycle Manager A");
    const companyB = await testIdentity("Lifecycle Manager B");
    const targetEmail = `sana.${crypto.randomUUID().slice(0, 8)}@stockroom.test`;
    const userId = `u_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
    const now = new Date().toISOString();

    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare(
        'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?)',
      ).bind(userId, "Sana Staff", targetEmail, 1, now, now),
      env.AUTH_DB.prepare(
        'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
      ).bind("mem_a_first", companyA.orgId, userId, "member", now),
      env.AUTH_DB.prepare(
        'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
      ).bind("mem_b_stay", companyB.orgId, userId, "member", now),
    ]);

    const firstMember = await resolveCompanyMemberByEmailFromD1(
      env.AUTH_DB,
      companyA.orgId,
      targetEmail,
    );
    expect(firstMember?.membershipId).toBe("mem_a_first");

    const nowMs = Date.now();
    const oldGrant = {
      orgId: companyA.orgId,
      accessId: "wa_old_unexpired",
      membershipId: firstMember!.membershipId,
      userId,
      warehouseId: "wh_lhr_1",
      accessKind: "temporary" as const,
      canWrite: true,
      grantedBy: companyA.userId,
      createdAtMs: nowMs,
      expiresAtMs: nowMs + 24 * 3_600_000,
      revokedAtMs: null,
    };
    const companyBGrant = {
      ...oldGrant,
      orgId: companyB.orgId,
      accessId: "wa_b_keep",
      membershipId: "mem_b_stay",
      warehouseId: "wh_khi_1",
    };

    // Simulate remove_member deleting Company A membership row, then re-inviting with a new membership ID.
    await env.AUTH_DB.prepare(
      'DELETE FROM "member" WHERE "id" = ? AND "organizationId" = ?',
    )
      .bind("mem_a_first", companyA.orgId)
      .run();
    expect(
      await resolveTenantContext(env.AUTH_DB, userId, companyA.orgId, "req-removed"),
    ).toBeNull();

    // Rejoin Company A with a new D1 membership row ("mem_a_rejoined").
    await env.AUTH_DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
    )
      .bind("mem_a_rejoined", companyA.orgId, userId, "member", now)
      .run();

    const rejoinedTenant = await resolveTenantContext(
      env.AUTH_DB,
      userId,
      companyA.orgId,
      "req-rejoined",
    );
    expect(rejoinedTenant?.membershipId).toBe("mem_a_rejoined");

    // Old unexpired grant bound to mem_a_first does NOT revive even if reassigned as staff without a new grant.
    const warehouseA = {
      orgId: companyA.orgId,
      warehouseId: "wh_lhr_1",
      code: "WH-LHR-1",
      name: "Lahore Main",
      isPilot: true,
      active: true,
    };
    expect(
      evaluateWarehouseAccess({
        tenant: rejoinedTenant,
        storedInventoryRole: "staff",
        warehouse: warehouseA,
        grants: [oldGrant, companyBGrant],
        accessMode: "read",
        nowMs: nowMs + 1_000,
      }),
    ).toMatchObject({ allowed: false, code: "unassigned_warehouse" });

    // Company B membership and grant for the same userId remain completely intact.
    const companyBTenant = await resolveTenantContext(
      env.AUTH_DB,
      userId,
      companyB.orgId,
      "req-b-intact",
    );
    expect(companyBTenant?.membershipId).toBe("mem_b_stay");
    expect(
      evaluateWarehouseAccess({
        tenant: companyBTenant,
        storedInventoryRole: "supervisor",
        warehouse: {
          orgId: companyB.orgId,
          warehouseId: "wh_khi_1",
          code: "WH-KHI-1",
          name: "Karachi Main",
          isPilot: true,
          active: true,
        },
        grants: [oldGrant, companyBGrant],
        accessMode: "write",
        nowMs: nowMs + 1_000,
      }),
    ).toMatchObject({ allowed: true, effectiveRole: "supervisor", canWrite: true });
  });

  it("enforces live 120/min read rate limit independently of write budget", async () => {
    const user = await testIdentity("Rate Limit Staff");
    const stub = getUserStateStub(env, user);
    for (let i = 0; i < 120; i++) {
      await stub.checkAndConsumeReadRateLimit();
    }
    const overLimit = await callToolRaw(user.accessToken, "get_company_settings", {}, 1);
    expect(resultTextOf(overLimit)).toMatch(/rate limit/i);
    expect((await stub.checkAndConsumeWriteRateLimit()).allowed).toBe(true);
  });
});

it("hides invites until email verification and consumes a matching invitation once", async()=>{
  const owner=await testIdentity("Owner");
  const user=await testIdentity("Invited");
  const invite=async()=>String(structuredContentOf(await callToolRaw(owner.accessToken,"invite_member",{email:user.email,role:"member"},30)).invitationId);
  let id=await invite();
  expect(id).not.toBe("undefined");
  const request=(path:string,post=false,cookie=user.cookieHeader)=>fetchWorker(new Request(BASE_URL+path,{
    method:post?"POST":"GET",headers:{Cookie:cookie,Origin:BASE_URL,Accept:"application/json","Content-Type":"application/json"},
    body:post?JSON.stringify({invitationId:id,emailVerified:true}):undefined
  }));
  const accept="/invitations/accept";
  const page=await request("/invitations?id="+id);
  expect(page.status).toBe(403);
  expect(await page.text()).not.toContain(id);
  expect((await request(accept,true)).status).toBe(403);
  expect((await request("/api/auth/organization/list-user-invitations")).status).toBe(404);
  await verifyFixture(BASE_URL,owner.email,owner.cookieHeader);
  expect((await request(accept,true,owner.cookieHeader)).status).toBe(404);
  await verifyFixture(BASE_URL,user.email,user.cookieHeader);
  await env.AUTH_DB.prepare("UPDATE invitation SET expiresAt=? WHERE id=?").bind(new Date(0).toISOString(),id).run();
  expect((await request(accept,true)).status).toBe(410);
  await env.AUTH_DB.prepare("UPDATE invitation SET expiresAt=? WHERE id=?").bind(new Date(Date.now()+3600000).toISOString(),id).run();
  expect((await request(accept,true)).status).toBe(200);
  const member=()=>env.AUTH_DB.prepare("SELECT id FROM member WHERE organizationId=? AND userId=?").bind(owner.orgId,user.userId).first("id");
  const old=await member();
  expect(old).toBeTruthy();
  await env.AUTH_DB.prepare("DELETE FROM member WHERE id=?").bind(old).run();
  expect((await request(accept,true)).status).toBeGreaterThanOrEqual(400);
  expect(await member()).toBeNull();
  id=await invite();
  expect((await request(accept,true)).status).toBe(200);
  expect(await member()).not.toBe(old);
  expect((await request(accept,true)).status).toBeGreaterThanOrEqual(400);
  expect(await env.AUTH_DB.prepare("SELECT count(*) AS n FROM member WHERE organizationId=? AND userId=?").bind(owner.orgId,user.userId).first("n")).toBe(1);
});

it("charges one read per workflow or import lookup and one write per preview attempt",async()=>{
  const user=await testIdentity("Quota");
  const stub=getUserStateStub(env,user);
  await callToolRaw(user.accessToken,"get_workflow_status",{},10);
  await callToolRaw(user.accessToken,"get_import_status",{importId:"IMP-test0001"},11);
  await callToolRaw(user.accessToken,"preview_inventory_csv",{warehouseCode:"WH-A",csv:"sku,name\nA,Flour"},12);
  expect((await stub.checkAndConsumeReadRateLimit()).remaining).toBe(117);
  expect((await stub.checkAndConsumeWriteRateLimit()).remaining).toBe(18);
},20000);
