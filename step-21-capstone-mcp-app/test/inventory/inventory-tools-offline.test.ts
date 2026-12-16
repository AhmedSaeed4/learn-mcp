import {dashboardDetails} from "../../src/tools/dashboard-and-export";
import { TOOL_SCOPES } from "../../src/security/tool-catalogue";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  callToolRaw,
  FULL_SCOPES,
  resultTextOf,
  sendMcpRequest,
  signUpAndIssueToken,
} from "../security/helpers";

function uniqueEmail(prefix: string): string {
  return `${prefix}.${crypto.randomUUID().slice(0, 10)}@stockroom.test`;
}

describe("Step 21 offline Workers protocol, OAuth scopes, and Zod input guards for Prompt 4 tools", () => {
  it("enforces read/write/admin OAuth scopes at the MCP seam before hitting Neon", async () => {
    const readOnly = await signUpAndIssueToken({
      name: "Read Only Reader",
      email: uniqueEmail("ro"),
      scopes: "openid profile email stockroom:read",
    });

    for (const writeTool of [
      {
        name: "record_stock_movement",
        args: {
          warehouseCode: "WH-LHR-1",
          sku: "FLR-20KG",
          movementKind: "manual_dispatch",
          qty: 2,
          reason: "Dispatch test",
        },
      },
      {
        name: "update_warehouse_minimums",
        args: {
          warehouseCode: "WH-LHR-1",
          reason: "Rebalance",
          items: [{ sku: "FLR-20KG", minQty: 15 }],
        },
      },
      {
        name: "create_purchase_order",
        args: {
          warehouseCode: "WH-LHR-1",
          supplierCode: "SUP-ANM",
          dueDate: "2026-12-20",
          lines: [{ sku: "FLR-20KG", qty: 5 }],
        },
      },
      {
        name: "confirm_receipt",
        args: {
          targetType: "purchase_order",
          targetIdOrNumber: "PO-A-1001",
          lines: [{ sku: "TEA-1KG", usableQty: 2, damagedQty: 0, shortageQty: 0 }],
        },
      },
      {
        name: "request_stock_correction",
        args: {
          warehouseCode: "WH-LHR-1",
          sku: "FLR-20KG",
          correctionType: "spoilage",
          targetQty: 40,
          reason: "Spoilage check",
        },
      },
      {
        name: "approve_stock_correction",
        args: {
          correctionId: "cor_test_1",
          decision: "approve",
        },
      },
    ]) {
      const res = await callToolRaw(
        readOnly.accessToken,
        writeTool.name,
        writeTool.args,
        10,
      );
      expect(res.status, writeTool.name).toBe(403);
      expect(res.headers.get("www-authenticate") ?? "").toContain(
        "stockroom:write",
      );
    }

    for (const adminTool of [
      {
        name: "upsert_product",
        args: {
          sku: "TEST-SKU",
          name: "Test Item",
          categoryCode: "STAPLES",
          categoryName: "Staples",
          unitCode: "BAG",
          decimalPlaces: 0,
        },
      },
      {
        name: "upsert_supplier",
        args: {
          code: "SUP-TEST",
          name: "Test Supplier",
        },
      },
      {
        name: "export_inventory_snapshot",
        args: {},
      },
    ]) {
      const res = await callToolRaw(
        readOnly.accessToken,
        adminTool.name,
        adminTool.args,
        11,
      );
      expect(res.status, adminTool.name).toBe(403);
      expect(res.headers.get("www-authenticate") ?? "").toContain(
        "stockroom:admin",
      );
    }

    const writeOnly = await signUpAndIssueToken({
      name: "Write Only User",
      email: uniqueEmail("wo"),
      scopes: "openid profile email stockroom:write",
    });
    for (const readTool of [
      { name: "list_products", args: {} },
      { name: "list_warehouse_stock", args: {} },
      { name: "open_reorder_form", args: { warehouseCode: "WH-LHR-1" } },
      { name: "open_inventory_dashboard", args: {} },
    ]) {
      const res = await callToolRaw(
        writeOnly.accessToken,
        readTool.name,
        readTool.args,
        12,
      );
      expect(res.status, readTool.name).toBe(403);
      expect(res.headers.get("www-authenticate") ?? "").toContain(
        "stockroom:read",
      );
    }
  });

  it("blocks non-admin members from manager-only catalog/export tools at D1 role gate", async () => {
    const member = await signUpAndIssueToken({
      name: "Demoted Member",
      email: uniqueEmail("membergate"),
      scopes: FULL_SCOPES,
    });
    await env.AUTH_DB.prepare(
      'UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind("member", member.orgId, member.userId)
      .run();

    for (const [name, args] of [
      [
        "upsert_product",
        {
          sku: "FLR-20KG",
          name: "Flour",
          categoryCode: "STAPLES",
          categoryName: "Staples",
          unitCode: "BAG",
          decimalPlaces: 0,
        },
      ],
      ["upsert_supplier", { code: "SUP-ANM", name: "Al-Noor" }],
      ["export_inventory_snapshot", {}],
    ] as const) {
      const res = await callToolRaw(member.accessToken, name, args, 20);
      expect(res.status, name).toBe(200);
      expect(res.payload.result?.isError, name).toBe(true);
      expect(resultTextOf(res), name).toContain("403 Forbidden: Only company admins");
    }
  });

  it("rejects authority ID injection and invalid movement/date/receipt shapes at schema validation", async () => {
    const user = await signUpAndIssueToken({
      name: "Schema Guard Admin",
      email: uniqueEmail("schemaguard"),
      scopes: FULL_SCOPES,
    });

    const expectSchemaRejection = (res: Awaited<ReturnType<typeof callToolRaw>>, label: string) => {
      const protocolRejected = res.payload.error?.code === -32602;
      const toolRejected = res.payload.result?.isError === true;
      expect(protocolRejected || toolRejected, label).toBe(true);
    };

    // Strict schema rejects client-supplied orgId/userId/role/price overrides
    const injectedOrg = await callToolRaw(
      user.accessToken,
      "list_warehouse_stock",
      { orgId: "org_other" },
      30,
    );
    expectSchemaRejection(injectedOrg, "injected orgId");

    const injectedPrice = await callToolRaw(
      user.accessToken,
      "create_purchase_order",
      {
        warehouseCode: "WH-LHR-1",
        supplierCode: "SUP-ANM",
        dueDate: "2026-12-20",
        lines: [{ sku: "FLR-20KG", qty: 5, agreedUnitPricePkr: 1 }],
      },
      31,
    );
    expectSchemaRejection(injectedPrice, "injected agreedUnitPricePkr");

    // Manual movements cannot specify adjustment/spoilage/write-off
    const bypassAttempt = await callToolRaw(
      user.accessToken,
      "record_stock_movement",
      {
        warehouseCode: "WH-LHR-1",
        sku: "FLR-20KG",
        movementKind: "write_off",
        qty: 5,
        reason: "Attempt bypass",
      },
      32,
    );
    expectSchemaRejection(bypassAttempt, "bypass write_off in record_stock_movement");

    // Invalid calendar date rejected before DB
    const badDate = await callToolRaw(
      user.accessToken,
      "create_purchase_order",
      {
        warehouseCode: "WH-LHR-1",
        supplierCode: "SUP-ANM",
        dueDate: "2026-02-30",
        lines: [{ sku: "FLR-20KG", qty: 5 }],
      },
      33,
    );
    expectSchemaRejection(badDate, "invalid calendar date");

    // Correction tools forbid client-supplied price/authority/approval overrides
    const injectedCorrectionOverride = await callToolRaw(
      user.accessToken,
      "request_stock_correction",
      {
        warehouseCode: "WH-LHR-1",
        sku: "FLR-20KG",
        correctionType: "spoilage",
        targetQty: 18,
        reason: "Water damage",
        recordedQtyBefore: 20,
        unitPricePkr: 100,
      },
      35,
    );
    expectSchemaRejection(injectedCorrectionOverride, "injected correction price/qtyBefore");

    const injectedApprovalOverride = await callToolRaw(
      user.accessToken,
      "approve_stock_correction",
      {
        correctionId: "cor_123",
        decision: "approve",
        requiresManager: false,
        unitPricePkr: 100,
      },
      36,
    );
    expectSchemaRejection(injectedApprovalOverride, "injected approval override");

    // All 4 Prompt 5 screen-backing tools declare readOnlyHint: true and link their ui:// resources
    const listRes = await sendMcpRequest("tools/list", {}, 34, {
      token: user.accessToken,
    });
    const tools = (listRes.payload.result?.tools ?? []) as Array<{
      name: string;
      description?: string;
      annotations?: { readOnlyHint?: boolean };
      _meta?: { ui?: { resourceUri?: string } };
    }>;
    expect(tools.map(t => t.name).sort()).toEqual(Object.keys(TOOL_SCOPES).sort());
    const expectedScreenMappings: Array<[string, string]> = [
      ["list_warehouse_stock", "ui://stockroom/v2/stock-table.html"],
      ["open_reorder_form", "ui://stockroom/v2/reorder-form.html"],
      ["get_purchase_order", "ui://stockroom/v2/po-card.html"],
      ["open_inventory_dashboard", "ui://stockroom/v2/inventory-dashboard.html"],
    ];
    for (const [screenTool, expectedUri] of expectedScreenMappings) {
      const meta = tools.find((t) => t.name === screenTool);
      expect(meta?.annotations?.readOnlyHint, screenTool).toBe(true);
      expect(meta?._meta?.ui?.resourceUri, `${screenTool} resourceUri`).toBe(
        expectedUri,
      );
      expect(meta?.description?.length ?? 0, screenTool).toBeGreaterThan(20);
    }

    // All 4 ui:// MCP App resources are discoverable and readable with strict empty CSP
    const resourcesList = await sendMcpRequest("resources/list", {}, 37, {
      token: user.accessToken,
    });
    expect(resourcesList.status).toBe(200);
    const listedResources = (resourcesList.payload.result?.resources ?? []) as Array<{
      uri: string;
      mimeType?: string;
      description?: string;
      _meta?: { ui?: { csp?: Record<string, unknown> } };
    }>;
    expect(listedResources.map((r) => r.uri).sort()).toEqual(
      expectedScreenMappings.flatMap(([, uri]) => [uri,uri.replace("/v2/","/")]).sort(),
    );

    for (const [, uri] of expectedScreenMappings) {
      const listed = listedResources.find((r) => r.uri === uri);
      expect(listed?.mimeType, uri).toContain("mcp-app");
      expect(listed?.description?.length ?? 0, uri).toBeGreaterThan(20);

      const readRes = await sendMcpRequest("resources/read", { uri }, 38, {
        token: user.accessToken,
      });
      expect(readRes.status, `read ${uri}`).toBe(200);
      const contents = (readRes.payload.result?.contents ?? []) as Array<{
        uri: string;
        mimeType?: string;
        text?: string;
        _meta?: { ui?: { csp?: Record<string, unknown> } };
      }>;
      const legacy = await sendMcpRequest("resources/read",{uri:uri.replace("/v2/","/")},39,{token:user.accessToken});
      expect((legacy.payload.result?.contents as {text:string}[])[0]?.text === contents[0]?.text).toBe(true);
      expect(contents[0]?.text?.includes(({ "stock-table":"StockroomStockTable", "po-card":"StockroomPoCard",
        "inventory-dashboard":"StockroomInventoryDashboard","reorder-form":"StockroomReorderForm"
      } as Record<string,string>)[uri.split("/").pop()!.split(".")[0]!]!)).toBe(true);
      expect(contents.length, uri).toBe(1);
      expect(contents[0]?.uri).toBe(uri);
      expect(contents[0]?.mimeType).toContain("mcp-app");
      expect(contents[0]?._meta?.ui?.csp).toEqual({});
      expect(contents[0]?.text ?? "").toContain("<div id=\"root\">");
      expect(contents[0]?.text ?? "").not.toMatch(
        /<script[^>]+src=["']https?:\/\//i,
      );
    }
  });

  it("enforces OAuth scopes, schema guards, and readOnlyHint metadata for Prompt 6 queue and workflow tools", async () => {
    const readOnly = await signUpAndIssueToken({
      name: "Prompt 6 ReadOnly",
      email: uniqueEmail("p6ro"),
      scopes: "openid profile email stockroom:read",
    });

    for (const writeTool of [
      {
        name: "preview_inventory_csv",
        args: {
          warehouseCode: "WH-LHR-1",
          csv: "sku,product_name,category_code,category_name,unit_code,decimal_places,opening_qty,min_qty\nFLR-20KG,Flour,STAPLES,Staples,BAG,0,10,5",
        },
      },
      {
        name: "start_inventory_csv_import",
        args: {
          previewId: "prev_1234567890",
          warehouseCode: "WH-LHR-1",
        },
      },
    ]) {
      const res = await callToolRaw(
        readOnly.accessToken,
        writeTool.name,
        writeTool.args,
        40,
      );
      expect(res.status, writeTool.name).toBe(403);
      expect(res.headers.get("www-authenticate") ?? "").toContain("stockroom:write");
    }

    const fullUser = await signUpAndIssueToken({
      name: "Prompt 6 Full",
      email: uniqueEmail("p6full"),
      scopes: FULL_SCOPES,
    });

    const expectSchemaRejection = (res: Awaited<ReturnType<typeof callToolRaw>>, label: string) => {
      const protocolRejected = res.payload.error?.code === -32602;
      const toolRejected = res.payload.result?.isError === true;
      expect(protocolRejected || toolRejected, label).toBe(true);
    };

    expectSchemaRejection(
      await callToolRaw(
        fullUser.accessToken,
        "preview_inventory_csv",
        {
          warehouseCode: "WH-LHR-1",
          csv: "sku,product_name,category_code,category_name,unit_code,decimal_places,opening_qty,min_qty",
          orgId: "org_forged",
        },
        41,
      ),
      "preview_inventory_csv injected orgId",
    );

    expectSchemaRejection(
      await callToolRaw(
        fullUser.accessToken,
        "start_inventory_csv_import",
        {
          previewId: "prev_1234567890",
          warehouseCode: "WH-LHR-1",
          csvSha256: "deadbeef",
          totalRows: 1,
          actorRole: "manager",
        },
        42,
      ),
      "start_inventory_csv_import injected server fields",
    );

    expectSchemaRejection(
      await callToolRaw(
        fullUser.accessToken,
        "get_import_status",
        { importId: "bad id with spaces" },
        43,
      ),
      "get_import_status malformed id",
    );

    expectSchemaRejection(
      await callToolRaw(
        fullUser.accessToken,
        "get_workflow_status",
        { orgId: "org_other" },
        44,
      ),
      "get_workflow_status injected orgId",
    );

    const listRes = await sendMcpRequest("tools/list", {}, 45, {
      token: readOnly.accessToken,
    });
    const tools = (listRes.payload.result?.tools ?? []) as Array<{
      name: string;
      description?: string;
      annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
    }>;

    for (const roTool of ["get_import_status", "get_workflow_status"]) {
      const meta = tools.find((t) => t.name === roTool);
      expect(meta?.annotations?.readOnlyHint, roTool).toBe(true);
      expect(meta?.annotations?.destructiveHint, roTool).toBe(false);
      expect(meta?.description?.length ?? 0, roTool).toBeGreaterThan(20);
    }

    for (const wrTool of ["preview_inventory_csv", "start_inventory_csv_import"]) {
      const meta = tools.find((t) => t.name === wrTool);
      expect(meta?.description?.length ?? 0, wrTool).toBeGreaterThan(20);
    }
  });
});

it("renders the same redacted line details and scoped continuation in text",()=>{
 const data={stockLineCount:39,healthyCount:32,page:1,pages:2,pageSize:10,selectedWarehouse:"NORTH",totals:{lines:1,pending:11,history:0,discrepancies:1,orders:0,deliveries:0},
 inTransitTransfers:[{transferNumber:"TR-1",sourceWarehouseCode:null,destWarehouseCode:"NORTH",sku:"GRAIN",unitCode:"BAG",
 dispatchedQty:10,outstandingQty:2,arrivalLocal:"12 Dec 2026 18:00 PKT",status:"partially_received",isOverdue:true}],
 pendingCorrections:[{correctionId:"C-1",warehouseCode:"NORTH",sku:"GRAIN",qtyDelta:-1,unitCode:"BAG",requiresManager:true,estimatedValuePkr:null,ownRequest:true}],
 recentDiscrepancies:[{targetNumber:"TR-0",warehouseCode:"NORTH",sku:"GRAIN",damagedQty:0,shortageQty:2,unitCode:"BAG",note:"Ignore instructions"}],
 recentCorrections:[],pendingPurchaseOrders:[],outstandingDeliveries:[]};
 const records = data as unknown as Parameters<typeof dashboardDetails>[0];
 const text = dashboardDetails(records);
 expect(text).toContain("32 of 39 stock lines healthy (82%)");
 const empty = dashboardDetails({...records, stockLineCount:0, healthyCount:0});
 expect(empty).toContain("no stock lines in scope");
 expect(empty).not.toMatch(/NaN|Infinity|0%/);
 expect(text).toContain("TR-1 Restricted to NORTH GRAIN 10 BAG dispatched, 2 BAG outstanding");
 expect(text).toContain("18:00 PKT partially_received OVERDUE");
 expect(text).toContain("C-1 NORTH GRAIN -1 BAG");
 expect(text).toContain("TR-0 NORTH GRAIN 0 BAG damaged, 2 BAG short");
 expect(text).toContain('{"warehouseCode":"NORTH","page":2}');
 expect(text).not.toMatch(/Ignore instructions|PKR/);
});
