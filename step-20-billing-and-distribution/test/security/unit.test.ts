import type { ServerContext } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import {
  buildAuditLine,
  classifyAuditOutcome,
  parseMcpCallTarget,
  parseMcpCallTargets,
  sanitizeAuditTool,
} from "../../src/security/audit";
import {
  SCOPE_ADMIN,
  SCOPE_READ,
  SCOPE_WRITE,
  TOOL_SCOPES,
  buildSdkAuthContext,
  parseTokenScopes,
  requireExtensionScope,
  requireToolScope,
} from "../../src/security/scopes";

/**
 * Offline unit tests for the Step 18 security primitives (no database, no
 * Workers runtime): scope claim parsing and challenge behaviour, audit-
 * line shape, and the widget XSS regression scan. Codec/confirmation
 * proofs live in `codec-workers.test.ts` and `confirmations-offline.test.ts`,
 * `tokens-scopes.test.ts`, `confirmations.test.ts` and `injection.test.ts`.
 */

describe("token scopes", () => {
  it("parses space-joined, array and scp spellings; fails closed otherwise", () => {
    expect(parseTokenScopes({ scope: "openid  stockroom:read" })).toEqual([
      "openid",
      "stockroom:read",
    ]);
    expect(parseTokenScopes({ scope: ["stockroom:write"] })).toEqual([
      "stockroom:write",
    ]);
    expect(parseTokenScopes({ scp: "stockroom:admin" })).toEqual([
      "stockroom:admin",
    ]);
    expect(parseTokenScopes({})).toEqual([]);
    expect(parseTokenScopes({ scope: 42 })).toEqual([]);
  });

  it("builds the SDK auth context from Bearer token + azp/exp claims", () => {
    const built = buildSdkAuthContext(
      "Bearer abc.def.ghi",
      { azp: "client-9", exp: 1_900_000_000, scope: "stockroom:read" },
      "https://example.com/",
    );
    expect(built?.auth).toEqual({
      token: "abc.def.ghi",
      audience: "https://example.com/mcp",
      scope: ["stockroom:read"],
      clientId: "client-9",
      expiresAt: 1_900_000_000,
    });
    expect(built?.scopes).toEqual(["stockroom:read"]);
    expect(buildSdkAuthContext(null, {}, "https://example.com")).toBeNull();
    expect(buildSdkAuthContext("Basic abc", {}, "https://example.com")).toBeNull();
  });

  it("accepts DPoP-scheme authorization without dropping scopes (H1)", () => {
    const claims = {
      azp: "client-9",
      exp: 1_900_000_000,
      scope: "openid stockroom:write",
    };
    for (const header of [
      "DPoP abc.def.ghi",
      "dpop abc.def.ghi",
      "DPOP  abc.def.ghi",
      "bearer abc.def.ghi",
    ]) {
      const built = buildSdkAuthContext(header, claims, "https://example.com");
      expect(built?.auth.token, header).toBe("abc.def.ghi");
      expect(built?.auth.scope, header).toEqual([
        "openid",
        "stockroom:write",
      ]);
      expect(built?.auth.clientId, header).toBe("client-9");
    }
    // Unknown schemes and empty values still fail closed (null) — the index
    // dispatch refuses those requests outright instead of running scopeless.
    expect(buildSdkAuthContext("Token abc", claims, "https://example.com")).toBeNull();
    expect(buildSdkAuthContext("DPoP ", claims, "https://example.com")).toBeNull();
    expect(buildSdkAuthContext("DPoP", claims, "https://example.com")).toBeNull();
  });

  it("maps all 30 tools to a least-privilege scope tier", () => {
    expect(Object.keys(TOOL_SCOPES).sort()).toEqual(
      [
        "get_my_plan","manage_subscription",
        "add_policy_document",
        "add_to_draft",
        "approve_report",
        "bulk_import_orders",
        "clear_draft",
        "create_order",
        "find_products",
        "generate_sales_report",
        "get_company_settings",
        "get_import_status",
        "get_report_status",
        "get_sales_summary",
        "invite_member",
        "list_company_members",
        "list_my_companies",
        "list_my_imports",
        "list_orders",
        "list_recent_events",
        "open_order_form",
        "open_sales_dashboard",
        "remove_member",
        "search_sales_policy",
        "start_sales_report",
        "submit_draft",
        "update_company_playbook",
        "update_company_settings",
        "view_draft",
        "who_am_i",
      ].sort(),
    );
    expect(TOOL_SCOPES.who_am_i).toBe(SCOPE_READ);
    expect(TOOL_SCOPES.list_my_imports).toBe(SCOPE_READ);
    expect(TOOL_SCOPES.open_sales_dashboard).toBe(SCOPE_READ);
    expect(TOOL_SCOPES.create_order).toBe(SCOPE_WRITE);
    expect(TOOL_SCOPES.remove_member).toBe(SCOPE_ADMIN);
    expect(TOOL_SCOPES.approve_report).toBe(SCOPE_ADMIN);
  });

  it("requireToolScope challenges only authenticated requests missing the scope", () => {
    const registered = requireToolScope<{
      scopeChallenge?: import("@modelcontextprotocol/server").ScopeChallengeHandler;
    }>({}, SCOPE_READ);
    const handler = registered.scopeChallenge!;
    const request = {
      jsonrpc: "2.0" as const,
      id: 1,
      method: "tools/call",
      params: { name: "who_am_i" },
    };
    // NOTE (H1): the SDK handler itself passes requests with NO authInfo
    // through to the server's auth gate — that passthrough must never be
    // load-bearing. Our dispatch fails closed when authInfo cannot be built
    // (see src/index.ts) and extension guards fail closed below, so scope
    // enforcement never depends on this undefined case.
    expect(
      handler({ request, authInfo: { scopes: ["stockroom:read"] } as never }),
    ).toBeUndefined();
    expect(
      handler({ request, authInfo: { scopes: [] } as never }),
    ).toEqual({ scopes: [SCOPE_READ] });
  });

  it("requireExtensionScope fails closed without the scope", () => {
    const withScope = {
      http: { authInfo: { scopes: [SCOPE_WRITE] } },
    } as unknown as ServerContext;
    expect(() => requireExtensionScope(withScope, SCOPE_WRITE)).not.toThrow();
    expect(() => requireExtensionScope(withScope, SCOPE_ADMIN)).toThrow(
      /insufficient_scope/,
    );
    const noAuthInfo = { http: {} } as unknown as ServerContext;
    expect(() => requireExtensionScope(noAuthInfo, SCOPE_READ)).toThrow(
      /insufficient_scope/,
    );
  });
});

describe("audit log shape (no secrets, no PII)", () => {
  it("emits exactly the agreed fields with opaque IDs only", () => {
    const line = buildAuditLine({
      timestamp: "2026-12-09T00:00:00.000Z",
      errorType: null,
      orgId: "org-123",
      userId: "user-456",
      tool: "who_am_i",
      outcome: "ok",
      httpStatus: 200,
      durationMs: 12.6,
      requestId: "req-789",
    });
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(
      [
        "durationMs",
        "event",
        "httpStatus",
        "orgId",
        "outcome",
        "requestId",
        "tool",
        "timestamp",
        "errorType",
        "userId",
      ].sort(),
    );
    expect(parsed.durationMs).toBe(13);
    expect(parsed.event).toBe("mcp_tool_call");
    expect(line).not.toContain("@");
    expect(line).not.toContain("Bearer");
  });

  it("nulls anything that is not a plain opaque ID", () => {
    const line = buildAuditLine({
      timestamp: "2026-12-09T00:00:00.000Z",
      errorType: null,
      orgId: "evil@example.com",
      userId: "Bearer abcdef",
      tool: "create_order",
      outcome: "refused",
      httpStatus: 403,
      durationMs: 3,
      requestId: "not safe!",
    });
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(parsed.orgId).toBeNull();
    expect(parsed.userId).toBeNull();
    expect(parsed.requestId).toBe("unknown");
    expect(line).not.toContain("example.com");
    expect(line).not.toContain("abcdef");
  });

  it("classifies outcomes from status + payload", () => {
    expect(classifyAuditOutcome(401, null)).toBe("refused");
    expect(classifyAuditOutcome(403, null)).toBe("refused");
    expect(classifyAuditOutcome(500, null)).toBe("error");
    expect(classifyAuditOutcome(200, { error: { code: -1 } })).toBe("error");
    expect(classifyAuditOutcome(200, { result: { isError: true } })).toBe(
      "tool_error",
    );
    expect(classifyAuditOutcome(200, { result: { content: [] } })).toBe("ok");
    expect(classifyAuditOutcome(200, null)).toBe("ok");
  });

  it("extracts only method + target name from a request body", () => {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "create_order",
        arguments: { customerId: "CUST-secret-arg" },
      },
    });
    expect(parseMcpCallTarget(body)).toEqual({
      method: "tools/call",
      tool: "create_order",
      id: 1,
    });
    expect(parseMcpCallTarget("not json")).toEqual({
      method: null,
      tool: "unknown",
      id: null,
    });
    expect(parseMcpCallTarget("x".repeat(1_000_001))).toEqual({
      method: null,
      tool: "unknown",
      id: null,
    });
    expect(
      parseMcpCallTarget(
        JSON.stringify({ method: "tasks/get", params: { taskId: "t1" } }),
      ),
    ).toEqual({ method: "tasks/get", tool: "tasks/get", id: null });
    // Extension methods reuse params.name for other values (events carry the
    // event type): those must audit as the method, not the event name.
    expect(
      parseMcpCallTarget(
        JSON.stringify({
          method: "events/poll",
          params: { name: "order.created" },
        }),
      ),
    ).toEqual({ method: "events/poll", tool: "events/poll", id: null });
    expect(
      parseMcpCallTarget(
        JSON.stringify({
          method: "events/subscribe",
          params: { name: "sales.threshold_reached" },
        }),
      ),
    ).toEqual({ method: "events/subscribe", tool: "events/subscribe", id: null });
    // No prompts are registered. An arbitrary name cannot become the audit target.
    expect(
      parseMcpCallTarget(
        JSON.stringify({
          method: "prompts/get",
          params: { name: "monthly_review" },
        }),
      ),
    ).toEqual({ method: "prompts/get", tool: "prompts/get", id: null });
  });
});

describe("audit target parsing hardening (M3)", () => {
  it("parses JSON-RPC batches per entry (capped) with ids for matching", () => {
    const batch = JSON.stringify([
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "who_am_i", arguments: {} },
      },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "remove_member", arguments: { email: "x@y.test" } },
      },
      {
        jsonrpc: "2.0",
        id: "three",
        method: "events/poll",
        params: { name: "order.created" },
      },
    ]);
    const targets = parseMcpCallTargets(batch);
    expect(targets).toEqual([
      { method: "tools/call", tool: "who_am_i", id: 1 },
      { method: "tools/call", tool: "remove_member", id: 2 },
      { method: "events/poll", tool: "events/poll", id: "three" },
    ]);

    const oversized = JSON.stringify(
      Array.from({ length: 25 }, (_unused, i) => ({
        jsonrpc: "2.0",
        id: i,
        method: "ping",
      })),
    );
    expect(parseMcpCallTargets(oversized)).toHaveLength(10);
    expect(parseMcpCallTargets("[]")).toEqual([
      { method: null, tool: "unknown", id: null },
    ]);
  });

  it("never logs caller-chosen emails or secret-shaped tool names", () => {
    for (const hostile of [
      "victim@evil.test",
      "sk-live-1234567890abcdef",
      "Bearer abc.def.ghi",
      "a b c",
      "secret_looking_snake_case",
      "notifications/attacker_supplied",
      "x".repeat(200),
      "DROP TABLE users;--",
    ]) {
      expect(sanitizeAuditTool(hostile), hostile).toBe("unknown");
      const body = JSON.stringify({
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: hostile, arguments: {} },
      });
      expect(parseMcpCallTarget(body).tool, hostile).toBe("unknown");
    }
    // Legitimate values pass the allowlist untouched.
    expect(sanitizeAuditTool("list_orders")).toBe("list_orders");
    expect(sanitizeAuditTool("tools/call")).toBe("tools/call");
    expect(sanitizeAuditTool("events/poll")).toBe("events/poll");
    expect(sanitizeAuditTool("notifications/initialized")).toBe(
      "notifications/initialized",
    );
    expect(sanitizeAuditTool(null)).toBe("unknown");
    expect(sanitizeAuditTool(42)).toBe("unknown");

    const line = buildAuditLine({
      timestamp: "2026-12-09T00:00:00.000Z",
      errorType: null,
      orgId: "org-1",
      userId: "user-1",
      tool: "attacker@evil.test",
      outcome: "refused",
      httpStatus: 401,
      durationMs: 1,
      requestId: "req-1",
    });
    expect(JSON.parse(line).tool).toBe("unknown");
    expect(line).not.toContain("evil.test");
  });

  it("classifies extension scope refusals as refused, not error", () => {
    expect(
      classifyAuditOutcome(200, {
        error: {
          code: -32602,
          message:
            'insufficient_scope: this operation requires the "stockroom:read" OAuth scope.',
        },
      }),
    ).toBe("refused");
    expect(
      classifyAuditOutcome(200, {
        error: { code: -32001, message: "Forbidden" },
      }),
    ).toBe("refused");
    expect(
      classifyAuditOutcome(200, {
        error: { code: -32003, message: "Forbidden" },
      }),
    ).toBe("refused");
    expect(
      classifyAuditOutcome(200, {
        error: {
          code: -32602,
          message: "Invalid params",
          data: { reason: "insufficient_scope" },
        },
      }),
    ).toBe("refused");
    // Ordinary errors stay errors.
    expect(
      classifyAuditOutcome(200, {
        error: { code: -32602, message: "Invalid params: bad cursor" },
      }),
    ).toBe("error");
  });
});

describe("widget XSS regression (R12)", () => {
  // Same raw-glob pattern as test/widgets/widgets.test.ts: Vite resolves the
  // sources at transform time, so this runs identically in Node (test:unit)
  // and inside Miniflare/workerd (npm test) — unlike node:fs disk reads,
  // which fail under workerd ("File path must be a file: URL").
  const widgetSourceModules = (
    import.meta as unknown as {
      glob: (
        pattern: string,
        opts: { query: string; import: string; eager: boolean },
      ) => Record<string, string>;
    }
  ).glob("../../widgets/**/*.{ts,tsx}", {
    query: "?raw",
    import: "default",
    eager: true,
  });

  it("renders all data as React text (no raw HTML injection sinks)", () => {
    const entries = Object.entries(widgetSourceModules);
    expect(entries.length).toBeGreaterThan(0);
    for (const [file, text] of entries) {
      expect(text, file).not.toContain("dangerouslySetInnerHTML");
      expect(text, file).not.toContain(".innerHTML");
      expect(text, file).not.toContain("document.write");
    }
  });
});
