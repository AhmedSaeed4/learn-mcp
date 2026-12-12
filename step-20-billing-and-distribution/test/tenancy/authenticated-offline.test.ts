
import { isAuthorityIdProperty } from "../../scripts/architecture-rules";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getUserStateStub } from "../../src/durable-objects/user-state";
import { FULL_SCOPES, callToolRaw, resultTextOf, sendMcpRequest, signUpAndIssueToken } from "../security/helpers";
import { TOOL_SCOPES } from "../../src/security/tool-catalogue";

const TASKS = { extensions: { "io.modelcontextprotocol/tasks": {} } };

async function testIdentity(label: string, scopes = FULL_SCOPES) {
  return signUpAndIssueToken({ name: label, email: crypto.randomUUID() + "@stockroom.test", scopes });
}

function forbiddenProperties(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(forbiddenProperties);
  if (!value || typeof value !== "object") return [];
  const obj = value as Record<string, unknown>;
  const names = obj.properties && typeof obj.properties === "object" ? Object.keys(obj.properties) : [];
  return [...names.filter(isAuthorityIdProperty),
    ...Object.values(obj).flatMap(forbiddenProperties)];
}

describe("offline authenticated protocol and tenancy", () => {
  it("detects caller authority in nested schemas while allowing business identifiers", () => {
    expect(forbiddenProperties({ properties: {
      companyId: {}, orderId: {}, customerId: {}, reportId: {},
      nested: { items: { properties: { targetUserId: {}, orgIds: {}, ownerUserIDs: {}, source_org_id_history: {} } } },
    } })).toEqual(["companyId", "targetUserId", "orgIds", "ownerUserIDs", "source_org_id_history"]);
  });

  it("discovers all tools, zero prompts, and no tool inputs taking caller authority", async () => {
    const user = await testIdentity("Discovery Staff");
    const opts = { token: user.accessToken, modernCapabilities: {} };
    const discovery = await sendMcpRequest("server/discover", {}, 1, opts);
    expect(discovery.status).toBe(200);
    expect(discovery.payload.error).toBeUndefined();
    expect(discovery.payload.result?.capabilities).not.toHaveProperty("prompts");

    const listing = await sendMcpRequest("tools/list", {}, 2, opts);
    const tools = listing.payload.result?.tools as { name: string; description: string; inputSchema: unknown }[];
    expect(tools.map(({ name }) => name).sort()).toEqual(Object.keys(TOOL_SCOPES).sort());
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    expect(byName.get("list_orders")?.description).toContain("untrusted data");
    expect(byName.get("find_products")?.description).toContain("cite");
    for (const { name, inputSchema } of tools) {
      expect(inputSchema, name).toBeDefined();
      expect(forbiddenProperties(inputSchema), name).toEqual([]);
    }
    const prompts = await sendMcpRequest("prompts/list", {}, 3, opts);
    if (prompts.payload.error) expect(prompts.payload.error.code).toBe(-32601);
    else expect(prompts.payload.result?.prompts).toEqual([]);
    const guessedPrompt = await sendMcpRequest("prompts/get", { name: "monthly_sales_review" }, 4, opts);
    expect(guessedPrompt.payload.error?.code).toBe(-32601);
  });

  it("keeps authenticated profiles, draft state and skill lookups scoped to the caller", async () => {
    const first = await testIdentity("First Staff");
    const second = await testIdentity("Second Staff");
    expect(first.orgId).not.toBe(second.orgId);
    const ownDraft = getUserStateStub(env, first);
    await ownDraft.upsertDraft({ customerId: "CUST-PRIVATE-ONLY", items: [{ productId: "SKU-ONE", quantity: 1 }] });
    const firstDraft = await callToolRaw(first.accessToken, "view_draft", {}, 1);
    const secondDraft = await callToolRaw(second.accessToken, "view_draft", {}, 2);
    expect(resultTextOf(firstDraft)).toContain("CUST-PRIVATE-ONLY");
    expect(resultTextOf(secondDraft)).not.toContain("CUST-PRIVATE-ONLY");
    expect((await getUserStateStub(env, second).getDraft())).toBeNull();

    const dashboardArgs = { panels: [{ kind: "orderForm", mode: "draft" }] };
    const ownDashboard = await callToolRaw(first.accessToken, "open_sales_dashboard", dashboardArgs, 8);
    const otherDashboard = await callToolRaw(second.accessToken, "open_sales_dashboard", dashboardArgs, 9);
    expect(resultTextOf(ownDashboard)).toContain("CUST-PRIVATE-ONLY");
    expect(resultTextOf(otherDashboard)).toContain("No active personal order draft");
    expect(JSON.stringify(otherDashboard.payload)).not.toContain("CUST-PRIVATE-ONLY");
    const override = await callToolRaw(second.accessToken, "open_sales_dashboard", {
      panels: [{ ...dashboardArgs.panels[0], userId: first.userId }],
    }, 10);
    expect(override.payload.result?.isError ?? Boolean(override.payload.error)).toBe(true);
    expect(JSON.stringify(override.payload.result?.structuredContent ?? {})).not.toContain("CUST-PRIVATE-ONLY");

    const profile = { uri: "stockroom://company/profile" };
    const firstProfile = await sendMcpRequest("resources/read", profile, 3, { token: first.accessToken, modernCapabilities: {} });
    const secondOptions = { token: second.accessToken, modernCapabilities: {} };
    const secondProfile = await sendMcpRequest("resources/read", profile, 4, secondOptions);
    expect(JSON.stringify(firstProfile.payload.result)).toContain(first.orgId);
    expect(JSON.stringify(secondProfile.payload.result)).toContain(second.orgId);
    expect(JSON.stringify(secondProfile.payload.result)).not.toContain(first.orgId);

    const shared = await sendMcpRequest("skills/get", { uri: "skill://monthly-sales-review/SKILL.md" }, 5, secondOptions);
    expect(shared.payload.error).toBeUndefined();
    expect(shared.payload.result?.cacheScope).toBe("private");
    const guessed = await sendMcpRequest("skills/get", { uri: "skill://" + first.orgId + "/company-playbook/SKILL.md" }, 6, secondOptions);
    expect(guessed.payload.error).toBeDefined();

    const suppliedId = await callToolRaw(second.accessToken, "view_draft", { userId: first.userId }, 7);
    expect(suppliedId.payload.result?.isError ?? Boolean(suppliedId.payload.error)).toBe(true);
    expect(resultTextOf(suppliedId)).not.toContain("CUST-PRIVATE-ONLY");
  });

  it("enforces live read quotas across tools, resources, Tasks, and Events", async () => {
    const user = await testIdentity("Rate Limit Staff");
    const stub = getUserStateStub(env, user);
    for (let i = 0; i < 120; i++) await stub.checkAndConsumeReadRateLimit();
    const options = { token: user.accessToken, modernCapabilities: TASKS };
    const view = await callToolRaw(user.accessToken, "view_draft", {}, 1);
    expect(resultTextOf(view)).toMatch(/rate limit/i);
    const read = await sendMcpRequest("resources/read", { uri: "stockroom://orders/ORD-RATE" }, 2, options);
    expect(JSON.stringify(read.payload)).toMatch(/rate limit/i);
    const task = await sendMcpRequest("tasks/get", { taskId: crypto.randomUUID() }, 3, options);
    expect(task.payload.error?.message).toMatch(/rate limit/i);
    const poll = await sendMcpRequest("events/poll", { name: "order.created" }, 4, options);
    expect(poll.payload.error?.message).toMatch(/rate limit/i);
    expect((await stub.checkAndConsumeWriteRateLimit()).allowed).toBe(true);
  });

  it("requires task capability, then checks each extension operation's OAuth scope", async () => {
    const user = await testIdentity("Read-only Manager", "openid profile email stockroom:read");
    const taskId = crypto.randomUUID();
    const withoutTasks = { token: user.accessToken, modernCapabilities: {} };
    expect((await sendMcpRequest("tasks/get", { taskId }, 1, withoutTasks)).payload.error).toBeDefined();
    const options = { ...withoutTasks, modernCapabilities: TASKS };
    for (const method of ["tasks/update", "tasks/cancel"]) {
      const result = await sendMcpRequest(method, { taskId }, 2, options);
      expect(result.payload.error?.message).toContain("insufficient_scope");
    }
    const events = await sendMcpRequest("events/list", {}, 3, options);
    expect(events.payload.error).toBeUndefined();
    expect(JSON.stringify(events.payload.result)).toContain("order.created");
  });
});
