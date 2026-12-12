import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  callToolRaw,
  decodeJwtPayload,
  mintForgedToken,
  resultTextOf,
  sendMcpRequest,
  signUpAndIssueToken,
  structuredContentOf,
  type McpHttpResult,
} from "./helpers";

/**
 * Step 18 token + scope proofs (R1/R10). Runs under BOTH Vitest configs:
 * every case here needs only D1 auth + Durable Objects (scope challenges fire
 * at the transport before any Neon query), so the tenancy-unit config proves
 * them offline and the full suite re-proves them against the test branch.
 * Neon-backed successes (events/poll, tasks/get happy paths) live in
 * `confirmations.test.ts`.
 */

function uniqueEmail(prefix: string): string {
  return `${prefix}.${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}@step16.test`;
}

const TASKS_CAPABILITY = {
  extensions: { "io.modelcontextprotocol/tasks": {} },
};

function jsonRpcErrorMessage(result: McpHttpResult): string {
  return result.payload.error?.message ?? JSON.stringify(result.payload.error ?? {});
}

describe("Step 18 token audience and per-tool scopes", () => {
  it("rejects a token minted for another audience (401), and expired/tampered tokens", async () => {
    const session = await signUpAndIssueToken({
      name: "Audience Admin",
      email: uniqueEmail("audadmin"),
    });
    const claims = decodeJwtPayload(session.accessToken);
    const nowSeconds = Math.floor(Date.now() / 1000);

    const wrongAudience = await mintForgedToken({
      ...claims,
      aud: "https://example.com/some-other-service",
      exp: nowSeconds + 3600,
    });
    const wrongAudienceRes = await callToolRaw(wrongAudience, "who_am_i", {}, 1);
    expect(wrongAudienceRes.status).toBe(401);

    const expired = await mintForgedToken({
      ...claims,
      exp: nowSeconds - 3600,
    });
    const expiredRes = await callToolRaw(expired, "who_am_i", {}, 2);
    expect(expiredRes.status).toBe(401);

    const tampered =
      session.accessToken.slice(0, -3) +
      (session.accessToken.endsWith("AAA") ? "BBB" : "AAA");
    const tamperedRes = await callToolRaw(tampered, "who_am_i", {}, 3);
    expect(tamperedRes.status).toBe(401);

    // The genuine token still works (the forgeries above are the only failures).
    const okRes = await callToolRaw(session.accessToken, "who_am_i", {}, 4);
    expect(okRes.status).toBe(200);
    expect(structuredContentOf(okRes).userId).toBe(session.userId);
  });

  it("read-only token: reads pass, writes get a 403 insufficient_scope challenge", async () => {
    const session = await signUpAndIssueToken({
      name: "Scope Reader",
      email: uniqueEmail("scopereader"),
      scopes: "openid profile email stockroom:read",
    });

    const readRes = await callToolRaw(session.accessToken, "who_am_i", {}, 10);
    expect(readRes.status).toBe(200);
    expect(structuredContentOf(readRes).organizationId).toBe(session.orgId);

    const writeRes = await callToolRaw(
      session.accessToken,
      "create_order",
      {
        customerId: "CUST-001",
        items: [{ productId: "PROD-RICE25", quantity: 1 }],
      },
      11,
    );
    expect(writeRes.status).toBe(403);
    const challenge = writeRes.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain("insufficient_scope");
    expect(challenge).toContain("stockroom:write");

    // Hiding is not protecting (book 20.5): the tool is still listed; the
    // challenge on call is the guard, not absence from tools/list.
    const listRes = await sendMcpRequest(
      "tools/list",
      {},
      12,
      { token: session.accessToken },
    );
    const tools = (listRes.payload.result?.tools ?? []) as Array<{
      name: string;
    }>;
    expect(tools.map((t) => t.name)).toContain("create_order");
  });

  it("write-only token cannot read (scopes are exact, not hierarchical)", async () => {
    const session = await signUpAndIssueToken({
      name: "Scope Writer",
      email: uniqueEmail("scopewriter"),
      scopes: "openid profile email stockroom:write",
    });
    const readRes = await callToolRaw(session.accessToken, "who_am_i", {}, 20);
    expect(readRes.status).toBe(403);
    expect(readRes.headers.get("www-authenticate") ?? "").toContain(
      "stockroom:read",
    );
  });

  it("admin scope without the admin role is refused by the role guard (second guard)", async () => {
    const session = await signUpAndIssueToken({
      name: "Demoted Admin",
      email: uniqueEmail("demoted"),
    });
    // Demote in D1: the live membership check sees the member role on the
    // very next call, while the token still carries every scope.
    await env.AUTH_DB.prepare(
      'UPDATE "member" SET role = ? WHERE "userId" = ? AND "organizationId" = ?',
    )
      .bind("member", session.userId, session.orgId)
      .run();

    const removeRes = await callToolRaw(
      session.accessToken,
      "remove_member",
      { email: "someone@step16.test" },
      30,
    );
    expect(removeRes.status).toBe(200);
    expect(resultTextOf(removeRes)).toContain("Only company admins");
    expect(resultTextOf(removeRes)).not.toContain("insufficient_scope");

    const membersRes = await callToolRaw(
      session.accessToken,
      "list_company_members",
      {},
      31,
    );
    expect(membersRes.status).toBe(200);
    expect(resultTextOf(membersRes)).toContain("Only company admins");
  });

  it("admin role without the admin scope is refused by the scope challenge (first guard)", async () => {
    const session = await signUpAndIssueToken({
      name: "Tiered Admin",
      email: uniqueEmail("tieredadmin"),
      scopes: "openid profile email stockroom:read stockroom:write",
    });
    // The signup creator is a company admin in D1 — role guard would pass.
    const removeRes = await callToolRaw(
      session.accessToken,
      "remove_member",
      { email: "someone@step16.test" },
      40,
    );
    expect(removeRes.status).toBe(403);
    expect(removeRes.headers.get("www-authenticate") ?? "").toContain(
      "stockroom:admin",
    );
  });

  it("extension methods enforce scopes manually (tasks/get, events/poll)", async () => {
    const noRead = await signUpAndIssueToken({
      name: "No Read Scopes",
      email: uniqueEmail("noread"),
      scopes: "openid profile email",
    });
    const full = await signUpAndIssueToken({
      name: "Full Scopes",
      email: uniqueEmail("fullscopes"),
    });

    const taskDenied = await sendMcpRequest(
      "tasks/get",
      { taskId: "tsk_missing_123" },
      50,
      { token: noRead.accessToken, modernCapabilities: TASKS_CAPABILITY },
    );
    expect(jsonRpcErrorMessage(taskDenied)).toContain("insufficient_scope");

    const taskAllowed = await sendMcpRequest(
      "tasks/get",
      { taskId: "tsk_missing_123" },
      51,
      { token: full.accessToken, modernCapabilities: TASKS_CAPABILITY },
    );
    // Guard passed: the answer is now task-not-found (Neon) or a storage
    // error (offline tenancy-unit) — either way, not a scope refusal.
    expect(jsonRpcErrorMessage(taskAllowed)).not.toContain("insufficient_scope");

    const pollDenied = await sendMcpRequest(
      "events/poll",
      { name: "order.created" },
      52,
      { token: noRead.accessToken, modernCapabilities: {} },
    );
    expect(jsonRpcErrorMessage(pollDenied)).toContain("insufficient_scope");

    // L4: events/list (static catalog) also requires the read scope.
    const listDenied = await sendMcpRequest(
      "events/list",
      {},
      53,
      { token: noRead.accessToken, modernCapabilities: {} },
    );
    expect(jsonRpcErrorMessage(listDenied)).toContain("insufficient_scope");
    const listAllowed = await sendMcpRequest(
      "events/list",
      {},
      54,
      { token: full.accessToken, modernCapabilities: {} },
    );
    expect(listAllowed.payload.error).toBeUndefined();
    expect(listAllowed.payload.result?.resultType).toBe("complete");
  });

  it("DPoP-scheme authorization cannot bypass scope checks (H1 regression)", async () => {
    const session = await signUpAndIssueToken({
      name: "DPoP Reader",
      email: uniqueEmail("dpopreader"),
      scopes: "openid profile email stockroom:read",
    });

    // Whatever the verifier decides about the DPoP scheme for a non-bound
    // token (accept + check scopes, or reject outright), the outcome must
    // be fail-closed: a write call must never execute scopeless. The old
    // fail-open bug dispatched it with no authInfo and no challenge.
    const writeRes = await callToolRaw(
      session.accessToken,
      "create_order",
      {
        customerId: "CUST-001",
        items: [{ productId: "PROD-RICE25", quantity: 1 }],
      },
      60,
      { authorizationScheme: "DPoP" },
    );
    expect([401, 403]).toContain(writeRes.status);
    if (writeRes.status === 403) {
      expect(writeRes.headers.get("www-authenticate") ?? "").toContain(
        "insufficient_scope",
      );
    }

    const readRes = await callToolRaw(
      session.accessToken,
      "who_am_i",
      {},
      61,
      { authorizationScheme: "DPoP" },
    );
    // If the verifier accepts the scheme, the read succeeds WITH scopes
    // enforced (proven above); if it rejects, 401 is also fail-closed.
    expect([200, 401]).toContain(readRes.status);
    if (readRes.status === 200) {
      expect(structuredContentOf(readRes).userId).toBe(session.userId);
    }
  });
});
