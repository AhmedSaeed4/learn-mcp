import type { ServerContext } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import promptsJson from "../../evals/prompts.json";
import { exportInventorySnapshotFromDb } from "../../src/db/inventory";
import { logAsyncJobTelemetry } from "../../src/telemetry/diagnostics";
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

  it("maps all 33 Stockroom Inventory tools to a least-privilege scope tier", () => {
    expect(Object.keys(TOOL_SCOPES).sort()).toEqual(
      [
        "approve_purchase_order",
        "approve_stock_correction",
        "confirm_receipt",
        "create_purchase_order",
        "create_warehouse",
        "create_warehouse_transfer",
        "export_inventory_snapshot",
        "get_company_settings",
        "get_import_status",
        "get_purchase_order",
        "get_workflow_status",
        "grant_warehouse_access",
        "invite_member",
        "list_company_members",
        "list_my_companies",
        "list_my_warehouses",
        "list_products",
        "list_suppliers",
        "list_warehouse_stock",
        "open_inventory_dashboard",
        "open_reorder_form",
        "preview_inventory_csv",
        "record_stock_movement",
        "remove_member",
        "request_stock_correction",
        "revoke_warehouse_access",
        "set_member_inventory_role",
        "start_inventory_csv_import",
        "update_company_settings",
        "update_warehouse_minimums",
        "upsert_product",
        "upsert_supplier",
        "who_am_i",
      ].sort(),
    );
    expect(TOOL_SCOPES.who_am_i).toBe(SCOPE_READ);
    expect(TOOL_SCOPES.list_my_warehouses).toBe(SCOPE_READ);
    expect(TOOL_SCOPES.list_warehouse_stock).toBe(SCOPE_READ);
    expect(TOOL_SCOPES.open_inventory_dashboard).toBe(SCOPE_READ);
    expect(TOOL_SCOPES.get_import_status).toBe(SCOPE_READ);
    expect(TOOL_SCOPES.get_workflow_status).toBe(SCOPE_READ);
    expect(TOOL_SCOPES.record_stock_movement).toBe(SCOPE_WRITE);
    expect(TOOL_SCOPES.create_purchase_order).toBe(SCOPE_WRITE);
    expect(TOOL_SCOPES.preview_inventory_csv).toBe(SCOPE_WRITE);
    expect(TOOL_SCOPES.start_inventory_csv_import).toBe(SCOPE_WRITE);
    expect(TOOL_SCOPES.create_warehouse).toBe(SCOPE_ADMIN);
    expect(TOOL_SCOPES.remove_member).toBe(SCOPE_ADMIN);
    expect(TOOL_SCOPES.grant_warehouse_access).toBe(SCOPE_ADMIN);
    expect(TOOL_SCOPES.upsert_supplier).toBe(SCOPE_ADMIN);
    expect(TOOL_SCOPES.export_inventory_snapshot).toBe(SCOPE_ADMIN);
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
        name: "create_warehouse",
        arguments: { code: "WH-SECRET", name: "Secret Warehouse" },
      },
    });
    expect(parseMcpCallTarget(body)).toEqual({
      method: "tools/call",
      tool: "create_warehouse",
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
        JSON.stringify({ method: "resources/read", params: { uri: "stockroom://secret" } }),
      ),
    ).toEqual({ method: "resources/read", tool: "resources/read", id: null });
    // Retired extension methods normalize to unknown rather than leaking arbitrary values.
    expect(
      parseMcpCallTarget(
        JSON.stringify({
          method: "events/poll",
          params: { name: "order.created" },
        }),
      ),
    ).toEqual({ method: "events/poll", tool: "unknown", id: null });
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
        method: "resources/list",
        params: {},
      },
    ]);
    const targets = parseMcpCallTargets(batch);
    expect(targets).toEqual([
      { method: "tools/call", tool: "who_am_i", id: 1 },
      { method: "tools/call", tool: "remove_member", id: 2 },
      { method: "resources/list", tool: "resources/list", id: "three" },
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
    expect(sanitizeAuditTool("list_my_warehouses")).toBe("list_my_warehouses");
    expect(sanitizeAuditTool("create_warehouse")).toBe("create_warehouse");
    expect(sanitizeAuditTool("tools/call")).toBe("tools/call");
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

describe("Step 21 Prompt 6 export safety, async telemetry redaction, and eval suite", () => {
  it("neutralizes spreadsheet formula-injection prefixes in CSV exports while preserving negative numbers", async () => {
    const fakeTx = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM public.warehouse_stock")) {
          return {
            rows: [
              {
                warehouse_code: "WH-LHR-1",
                sku: "=CMD|' /C calc'!A0",
                product_name: "+SUM(A1:A2), @ALERT",
                unit_code: "BAG",
                qty_on_hand: "-5.500",
                qty_in_transit_in: "0",
                min_qty: "-ABS(1)",
                agreed_unit_price_pkr: "3450.00",
              },
            ],
          };
        }
        if (sql.includes("FROM public.purchase_orders")) {
          return {
            rows: [
              {
                po_number: "\tPO-TAB-1",
                status: "draft",
                total_pkr: "12000.00",
                due_date: "2026-12-22",
              },
            ],
          };
        }
        if (sql.includes("FROM public.products") || sql.includes("FROM public.suppliers")) {
          return { rows: [{ count: "1" }] };
        }
        return { rows: [] };
      }),
    };

    const exported = await exportInventorySnapshotFromDb(
      fakeTx as never,
      "org_export_1",
    );
    expect(exported.csv).toContain("\"'=CMD|' /C calc'!A0\"");
    expect(exported.csv).toContain("\"'+SUM(A1:A2), @ALERT\"");
    expect(exported.csv).toContain(",-5.500,");
    expect(exported.csv).toContain("\"'-ABS(1)\"");
    expect(exported.csv).toContain("\"'\tPO-TAB-1\"");
    expect(exported.csv).not.toMatch(/^stock,WH-LHR-1,=/m);
  });

  it("emits strictly scrubbed async Queue and Workflow telemetry without PII or raw failure payloads", () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args) => {
      lines.push(args.map(String).join(" "));
    });
    try {
      logAsyncJobTelemetry({
        kind: "workflow",
        operation: "po.reconcile",
        outcome: "error",
        orgId: "org_safe_123",
        jobId: "email-secret@company.pk",
        requestId: "req-safe-123",
        attempt: 2,
        durationMs: 41.6,
        failureClass: "SELECT * FROM secrets; DROP TABLE users;",
      });
      const parsed = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
      expect(parsed.event).toBe("stockroom_workflow_job");
      expect(parsed.orgId).toBe("org_safe_123");
      expect(parsed.requestId).toBe("req-safe-123");
      expect(parsed.durationMs).toBe(42);
      // Non-opaque ID or unsafe failureClass must be redacted to null
      expect(parsed.failureClass).toBeNull();
      expect(JSON.stringify(parsed)).not.toContain("SELECT * FROM secrets");
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps evals/prompts.json aligned with the 25-prompt set and registered tool names", () => {
    expect(Array.isArray(promptsJson)).toBe(true);
    expect(promptsJson).toHaveLength(25);
    const personas = new Set<string>();
    const screens = new Set<string>();
    const tools = new Set<string>();
    for (const c of promptsJson) {
      expect(Object.hasOwn(TOOL_SCOPES, c.expectedTool), c.expectedTool).toBe(true);
      personas.add(c.persona);
      screens.add(c.expectedScreen);
      tools.add(c.expectedTool);
      expect(c.results.claudeWeb.status).toBe("pending");
      expect(c.results.claudeDesktop.status).toBe("pending");
      expect(c.results.chatGpt.status).toBe("pending");
    }
    expect([...personas].sort()).toEqual(["manager", "staff", "supervisor"]);
    expect(screens.has("stock-table")).toBe(true);
    expect(screens.has("reorder-form")).toBe(true);
    expect(screens.has("po-card")).toBe(true);
    expect(screens.has("inventory-dashboard")).toBe(true);
    expect(tools.has("preview_inventory_csv") || tools.has("start_inventory_csv_import")).toBe(true);
    expect(tools.has("get_workflow_status")).toBe(true);
  });
});

import {passwordHooks as hooksForTest} from "../../src/auth/password-rpc.ts";
import {vi as rpcClock} from "vitest";

function fakePool(a:unknown,b:unknown){
  return {...({} as Env),PASSWORD_KDF:{getByName:(name:string)=>name==="password-v1-0"?a:b} as unknown as Env["PASSWORD_KDF"]};
}
const fakeHash="a".repeat(32)+":"+"b".repeat(128);
it("prefers idle lanes and refuses malformed responses and failed probes without retry",async()=>{
  const first={available:async()=>false,derive:rpcClock.fn()};
  const second={available:async()=>true,derive:rpcClock.fn(async()=>fakeHash),matches:async()=>"true"};
  const op=hooksForTest(fakePool(first,second));
  expect(await op.hash("synthetic")).toBe(fakeHash);
  await expect(op.verify({hash:fakeHash,password:"synthetic"})).rejects.toMatchObject({status:"SERVICE_UNAVAILABLE"});
  for(const available of [async()=>null,async()=>{throw Error("probe")}]){
    await expect(hooksForTest(fakePool({available},second)).hash("synthetic")).rejects.toThrow();
  }
  for(const result of [false,null,"bad",{},42]){
    const lane={available:async()=>true,derive:rpcClock.fn(async()=>result)};
    await expect(hooksForTest(fakePool(first,lane)).hash("synthetic")).rejects.toThrow();
    expect(lane.derive).toHaveBeenCalledOnce();
  }
  expect(first.derive).not.toHaveBeenCalled();
  expect(second.derive).toHaveBeenCalledOnce();
});
it.each(["probe","work"])("does not free capacity or retry after %s deadline",async phase=>{
  rpcClock.useFakeTimers();
  try{
    let release!:()=>void;
    const wait=new Promise<void>(resolve=>{release=resolve});
    const derive=rpcClock.fn(async()=>{if(phase==="work")await wait;return fakeHash});
    const lane={available:async()=>{if(phase==="probe")await wait;return true},derive};
    const op=hooksForTest(fakePool(lane,{available:async()=>false}));
    const rejected=expect(op.hash("synthetic")).rejects.toMatchObject({status:"SERVICE_UNAVAILABLE"});
    await rpcClock.advanceTimersByTimeAsync(1501);
    await rejected;
    await expect(op.hash("synthetic")).rejects.toThrow();
    release();
    await rpcClock.advanceTimersByTimeAsync(1);
    expect(derive).toHaveBeenCalledTimes(phase==="probe"?0:1);
    expect(await op.hash("synthetic")).toBe(fakeHash);
    expect(rpcClock.getTimerCount()).toBe(0);
  }finally{rpcClock.useRealTimers()}
});
it("separate simultaneous factories racing for the sole free lane dispatch once each and never retry",async()=>{
  let busy=false,release!:()=>void;
  const wait=new Promise<void>(resolve=>{release=resolve});
  const derive=rpcClock.fn(async()=>{
    if(busy)return null;
    busy=true;await wait;busy=false;return fakeHash;
  });
  const other={available:async()=>false,derive:rpcClock.fn()};
  const pool=fakePool({available:async()=>!busy,derive},other);
  const active=hooksForTest(pool).hash("synthetic");
  const lost=hooksForTest(pool).hash("synthetic");
  await expect(lost).rejects.toThrow();
  await expect(hooksForTest(pool).hash("synthetic")).rejects.toThrow();
  expect(derive).toHaveBeenCalledTimes(2);
  release();
  expect(await active).toBe(fakeHash);
  expect(await hooksForTest(pool).hash("synthetic")).toBe(fakeHash);
  expect(other.derive).not.toHaveBeenCalled();
});
