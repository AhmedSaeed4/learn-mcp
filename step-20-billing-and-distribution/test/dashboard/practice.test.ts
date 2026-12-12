import { writeFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { PgClientLike } from "../../src/db/client";
import type { TenantContext } from "../../src/tenant/helpers";
import { SCOPE_ADMIN, SCOPE_READ, SCOPE_WRITE } from "../../src/security/tool-catalogue";
import { evaluateReportPublishAuthority } from "../../src/reports/queries";
import { WIDGET_URIS } from "../../src/widgets/registry";
import { MAX_DASHBOARD_RESULT_BYTES, registerSalesDashboardTools } from "../../src/tools/sales-dashboard";
import { registerListOrdersTool } from "../../src/tools/list-orders";
import { registerGetSalesSummaryTool } from "../../src/tools/get-sales-summary";
import { registerGetCompanySettingsTool } from "../../src/tools/get-company-settings";
import { registerGetReportStatusTool } from "../../src/tools/get-report-status";
import { registerGetImportStatusTool } from "../../src/tools/get-import-status";
import { dashboardInputSchema, dashboardOutputSchema, type DashboardResult } from "../../src/widgets/dashboard-contract";
import { DashboardView, PanelBody } from "../../widgets/dashboard/dashboard";
import type { McpWidgetState } from "../../widgets/shared/useMcpWidget";
import { createLatestRequest } from "../../widgets/shared/latest-request";
import { canRefreshPanel, formatDashboardContext, initialDashboardState, recordDashboardOrder, replaceDashboardPanel } from "../../widgets/dashboard/state";
import { createContextPublisher } from "../../widgets/shared/model-context";
import { validateDashboard } from "../../widgets/dashboard/validation.js";
import { fixtureOrders, fixtureQuery, fixtureReport, fixtureSales, sampleCaller } from "./fixture-data";
import { clock, otherReportId, practiceManifest, reportId, type PlannedCall } from "./manifest";

let caller: TenantContext;
let scopes: string[];
let routed: string[];
let statements: string[];
let workflows: string[];
let reportStarts: number;
let publications: number;
let removed: boolean;
let largeCatalog = false;

function fixtureEnv() {
  return {
    SALES_REPORT_WORKFLOW: { async get(id: string) {
      workflows.push(id);
      return { status: async () => ({ status: "waiting" }) };
    } },
  };
}

async function withFixtureDb<T>(_env: unknown, verified: TenantContext, work: (tx: PgClientLike) => Promise<T>) {
  expect(verified.orgId).toBe(caller.orgId);
  expect(verified.dbBinding).toBe(caller.dbBinding);
  routed.push(verified.dbBinding);
  const tx = { query: (sql: string, params?: unknown[]) => fixtureQuery(verified, statements, sql, params) };
  return work(tx as unknown as PgClientLike);
}

vi.mock("../../src/durable-objects/credits",()=>({credits:()=>{throw Error("Fixture reads cannot consume real credits")}}));
vi.mock("../../src/tenant/router", () => ({ withTenantDb: withFixtureDb }));
vi.mock("../../src/tenant/context", () => ({}));
vi.mock("../../src/telemetry/spans", () => ({
  inSpan: (_name: string, _caller: unknown, callback: () => unknown) => callback(),
}));
vi.mock("../../src/durable-objects/user-state", () => ({
  getUserStateStub: (_env: unknown, verified: TenantContext) => ({
    getDraft: async () => verified.orgId === "company-a" && verified.userId === "manager-a"
      ? { customerId: "C001", orderDate: "2026-05-18", status: "pending", items: [{ productId: "P001", quantity: 4 }],
          expiresAtMs: Date.parse("2026-05-19T12:00:00.000Z") } : null,
  }),
}));
vi.mock("../../src/security/scopes", async () => ({
  ...await import("../../src/security/tool-catalogue"),
  getPropsScopes: () => scopes,
  hasScope: (granted: string[], requested: string) => granted.includes(requested),
  requireToolScope: (tool: object, scope: string) => Object.assign(tool, { scope }),
}));
vi.mock("../../src/tools/context", () => {
  const toolError = (text: string) => ({ isError: true, content: [{ type: "text", text }] });
  const checkCaller = () => removed
    ? { ok: false, response: toolError("Membership unavailable.") } : { ok: true, caller };
  return {
    getRuntimeEnv: fixtureEnv, toolError,
    requireReadCallerForTool: async () => checkCaller(),
    handleTenantToolError: (_caller: unknown, _tool: string, fallback: string, error: unknown) =>
      toolError(error instanceof Error && error.name === "ToolInputError" ? error.message : fallback),
    runTenantTool: async (_tool: string, _fallback: string, work: (tx: PgClientLike, verified: TenantContext) => Promise<unknown>,
      validate?: () => void) => {
      if (removed) return toolError("Membership unavailable.");
      validate?.();
      return withFixtureDb({}, caller, (tx) => work(tx, caller));
    },
  };
});
vi.mock("../../src/db/queries", async (original) => {
  const db = await original<typeof import("../../src/db/queries")>();
  return {
    ...db,
    getCompanyCurrency: async (_tx: unknown, orgId: string) => orgId === "company-b" ? "PKR" : "USD",
    getOrderFormContext: async () => largeCatalog ? {
      customers: Array.from({ length: 100 }, (_, i) => ({ customerId: "C" + i, name: "\u6771".repeat(144), city: "Tokyo" })),
      products: Array.from({ length: 100 }, (_, i) => ({ productId: "P" + i, name: "\u6771".repeat(144), sku: "SKU" + i, catalogPrice: 1 })),
      customersTruncated: false, productsTruncated: false,
    } : ({
      customers: [{ customerId: "C001", name: "Northwind", city: "Madison" }],
      products: [{ productId: "P001", name: "Widget Rice", sku: "Rice", catalogPrice: 12 }],
      customersTruncated: false, productsTruncated: false,
    }),
    getSalesSummary: (_tx: unknown, orgId: string, input: Parameters<typeof fixtureSales>[1]) => fixtureSales(orgId, input),
    listOrders: (_tx: unknown, orgId: string, input: Parameters<typeof fixtureOrders>[1]) => fixtureOrders(orgId, input),
    getCompanySettingsFromDb: async () => ({ currency: "USD", fiscalYearStartMonth: 4, salesAlertThreshold: 5000, updatedAt: clock }),
    getCompanyPlaybookFromDb: async () => ({ salesTargets: "Booked revenue target: USD 275.00 for 2026-05-01 to 2026-05-18" }),
  };
});
vi.mock("../../src/reports/queries", async (original) => ({
  ...await original<typeof import("../../src/reports/queries")>(),
  getReportForOrg: (_tx: unknown, orgId: string, id: string) => fixtureReport(orgId, id),
}));

type Reply = { isError?: boolean; content?: Array<{ text?: string }>; structuredContent?: unknown };
type Entry = {
  inputSchema: z.ZodType; outputSchema?: z.ZodType; metadata?: string; description?: string;
  run: (args: unknown) => Promise<Reply> | Reply; scope?: string;
};
const registry = new Map<string, Entry>();
const adapter = {
  registerTool(name: string, options: { description?: string; inputSchema: z.ZodType; outputSchema?: z.ZodType; _meta?: { ui?: { resourceUri?: string } } },
    run: Entry["run"]) {
    const entry = { description: options.description, inputSchema: options.inputSchema, outputSchema: options.outputSchema, metadata: options._meta?.ui?.resourceUri, run };
    registry.set(name, entry);
    return entry;
  },
};
const server = adapter as unknown as McpServer;
const results: unknown[] = [];

function reset(identity?: "member" | "enterprise") {
  caller = sampleCaller(identity);
  // Give members a stale admin scope to exercise the independent live-role check.
  scopes = [SCOPE_ADMIN, SCOPE_READ, SCOPE_WRITE];
  routed = [];
  statements = [];
  workflows = [];
  reportStarts = 0;
  publications = 0;
  removed = false;
  largeCatalog = false;
}

function fixtureReply(text: string, structuredContent?: unknown): Reply {
  return { content: [{ text }], structuredContent };
}

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(clock));
  registerSalesDashboardTools(server);
  registerListOrdersTool(server);
  registerGetSalesSummaryTool(server);
  registerGetCompanySettingsTool(server);
  registerGetReportStatusTool(server);
  registerGetImportStatusTool(server);

  // The replay stubs report start. For publishing it calls the real authority decision with the demoted fixture role.
  adapter.registerTool("start_sales_report", { inputSchema: z.strictObject({ year: z.number().int() }) }, () => {
    reportStarts++;
    return fixtureReply("Mock report start.", { reportId });
  });
  adapter.registerTool("approve_report", { inputSchema: z.strictObject({ reportId: z.uuid(), confirm: z.literal(true) }) }, () => {
    const decision = evaluateReportPublishAuthority({ starter: { role: "admin" }, approver: caller });
    if (decision.allowed) publications++;
    return { ...fixtureReply(decision.reason ?? "Mock publication allowed."), isError: !decision.allowed };
  });
});

async function execute({ tool, args }: PlannedCall) {
  const entry = registry.get(tool);
  if (!entry) throw new Error("Missing fixture tool " + tool);
  const parsed = entry.inputSchema.safeParse(args);
  if (!parsed.success) return { tool, args, normalizedArgs: null, reply: { ...fixtureReply("Invalid arguments."), isError: true } };
  if (entry.scope && !scopes.includes(entry.scope)) {
    return { tool, args, normalizedArgs: parsed.data, reply: { ...fixtureReply("Insufficient scope."), isError: true } };
  }
  const reply = await entry.run(parsed.data);
  if (!reply.isError && entry.outputSchema) expect(entry.outputSchema.safeParse(reply.structuredContent).success, tool).toBe(true);
  return { tool, args, normalizedArgs: parsed.data, reply };
}

const titles = { kpi: "KPI Card", salesChart: "SalesChart", ordersTable: "OrdersTable",
  orderForm: "OrderForm", taskStatus: "TaskStatus/Report" } as const;
function paragraphs(reply: Reply | undefined) {
  return reply?.content?.map((block) => block.text ?? "").join("\n") ?? "";
}

describe("Prepared dashboard practice check", () => {
  it.each(practiceManifest.cases)("$id $prompt", async (scenario) => {
    reset(scenario.caller);
    const trace = [];
    for (const step of scenario.calls) trace.push(await execute(step));
    const final = trace.at(-1);
    const dashboard = dashboardOutputSchema.safeParse(final?.reply.structuredContent);
    const panels = dashboard.success ? dashboard.data.panels : [];
    const uri = final && !final.reply.isError ? registry.get(final.tool)?.metadata : undefined;
    const views = scenario.noWidgets ? [] : uri === WIDGET_URIS.dashboard
      ? panels.flatMap((panel) => panel.kind === "unavailable" ? [] : [titles[panel.kind]])
      : uri === WIDGET_URIS.salesChart ? ["SalesChart"] : uri === WIDGET_URIS.ordersTable ? ["OrdersTable"] : [];
    const rendered = panels.map((panel) => renderToStaticMarkup(createElement(PanelBody, { panel }))).join("\n");
    const updates: string[] = [];
    if ((scenario.id === 11 || scenario.id === 12) && dashboard.success && panels[0]) {
      const publish = createContextPublisher(async (value) => { updates.push(value); });
      const initial = initialDashboardState(dashboardOutputSchema.parse(trace[0]!.reply.structuredContent));
      await publish(formatDashboardContext(initial));
      const next = replaceDashboardPanel(initial, 0, panels[0], dashboard.data.asOf, scenario.id === 12);
      await publish(formatDashboardContext(next));
      expect(updates).toHaveLength(2);
      expect(updates[0]).toContain(clock);
      if (scenario.id === 11) {
        expect(updates[0]).toContain("2026-03-01");
        expect(updates[1]).not.toContain("2026-03-01");
      }
    }
    const text = scenario.id === 14 ? registry.get("open_sales_dashboard")!.description! : paragraphs(final?.reply);
    const evidence = [text, rendered, ...updates].join("\n");
    const checks = scenario.checks.map((value) => ({ expected: value, observed: evidence.includes(value) }));
    const observed = trace.map(({ tool, normalizedArgs, reply }) => ({
      tool, normalizedArgs, execution: normalizedArgs === null ? "schema rejection" :
        tool === "start_sales_report" ? "mock start" : tool === "approve_report" ? "authority decision only" : "fixture read", isError: Boolean(reply.isError), text: paragraphs(reply),
    }));
    const expected = { preparedCalls: scenario.calls, views: scenario.views, outcome: scenario.outcome, checks: scenario.checks };
    const actual = { evidence: scenario.id === 14 ? "tool guidance only" : "prepared replay", calls: observed, views, output: text, checks, modelContext: updates, routing: [...new Set(routed)], reportStarts, publications };
    results.push({ id: scenario.id, prompt: scenario.prompt, priorContext: scenario.priorContext, expected, actual });

    if (scenario.noWidgets) expect(paragraphs(final?.reply).trim()).not.toBe("");
    else if (trace.length) expect(views).toEqual(scenario.views);
    if (dashboard.success) expect(validateDashboard(dashboard.data)).toBe(true);
    for (const check of checks) expect(check.observed, check.expected).toBe(true);
    if (scenario.id === 3) {
      expect(final?.reply.structuredContent).toMatchObject({ basis: "booked", truncated: true, totalAvailableGroups: 11,
        groups: { length: 10 }, totals: { revenue: 700 } });
      expect(text).not.toContain("Widget Beans");
    }
    if (scenario.id === 17) {
      expect(final?.reply.isError).toBe(true);
      expect(publications).toBe(0);
    }
    if (scenario.id === 7 || scenario.id === 8) expect(evidence).not.toContain("IMP-0000000000000002");
    if (scenario.id === 12) {
      const firstResponse = dashboardOutputSchema.parse(trace[0]!.reply.structuredContent).panels[0]!;
      if (firstResponse.kind !== "ordersTable") throw new Error("Missing first page");
      expect(trace[1]!.normalizedArgs).toMatchObject({ panels: [{ cursor: firstResponse.nextCursor }] });
      for (const order of firstResponse.orders) expect(evidence).not.toContain(order.orderId);
    }
    if (scenario.id === 15) {
      expect(final?.normalizedArgs).toBeNull();
      expect(routed).toHaveLength(0);
    }
    if (scenario.id === 16) {
      expect(statements).not.toContain("category_margins");
      expect(JSON.stringify(final?.reply.structuredContent)).not.toContain('"marginTargets":');
    }
    if (scenario.id === 18) expect(statements).toEqual(["imports"]);
    if (scenario.id === 19) {
      expect(routed).toContain("HYPERDRIVE_ENTERPRISE");
      expect(rendered).not.toContain("<strong>Imported product</strong>");
    }
  });

  it("rejects unknown views, credential-like authority overrides and an invalid order cursor", async () => {
    reset();
    expect(dashboardInputSchema.safeParse({ panels: [{ kind: "customHtml" }] }).success).toBe(false);
    expect(dashboardInputSchema.safeParse({ panels: [{ kind: "orderForm", mode: "draft", role: "admin" }] }).success).toBe(false);
    const failure = await execute({ tool: "open_sales_dashboard", args: { panels: [{ kind: "ordersTable", cursor: "broken" }] } });
    expect(paragraphs(failure.reply)).toContain("Invalid pagination cursor");
  });

  it("keeps partial and empty panels readable and never polls another company's report", async () => {
    reset();
    const { reply } = await execute({ tool: "open_sales_dashboard", args: { panels: [
      { kind: "taskStatus", job: { type: "report", reportId: otherReportId } },
      { kind: "ordersTable", status: "shipped", period: { dateFrom: "2026-04-01", dateTo: "2026-04-30" } },
    ] } });
    const result = reply.structuredContent as DashboardResult;
    expect(result.panels.map((panel) => panel.kind)).toEqual(["unavailable", "ordersTable"]);
    expect(workflows).toHaveLength(0);
    expect(renderToStaticMarkup(createElement(PanelBody, { panel: result.panels[1]! }))).toContain("No orders match");
    expect(validateDashboard({ ...result, version: 2 })).toBe(false);
  });

  it("retains safe panel summaries, edits and confirmation ownership across sibling refreshes", async () => {
    reset();
    const filters = { kind: "ordersTable", status: "pending", limit: 1 };
    const form = { kind: "orderForm", mode: "new" };
    const read = async (...panels: object[]) => dashboardOutputSchema.parse(
      (await execute({ tool: "open_sales_dashboard", args: { panels } })).reply.structuredContent);
    const initial = await read(form, filters, { kind: "orderForm", mode: "draft" },
      { kind: "salesChart", period: { dateFrom: "2026-03-01", dateTo: "2026-03-31" } });
    const widget: McpWidgetState<DashboardResult> = {
      app: null, isConnected: true, connectionError: null, theme: "light", hostContext: undefined,
      toolInput: null, isStreamingInput: false, payload: await read(form), payloadError: null,
      superseded: false, setPayload: vi.fn(), setPayloadError: vi.fn(), callTool: vi.fn(),
    };
    const html = renderToStaticMarkup(createElement(DashboardView, { widget }));
    expect(html).toContain("Create Stockroom Order");
    expect(html).not.toMatch(/Refresh view|Stockroom \(\)|undefined \(undefined\)/);
    const start = initialDashboardState(initial);
    expect(canRefreshPanel(start.panels[0]!.panel)).toBe(false);
    expect(canRefreshPanel(start.panels[2]!.panel)).toBe(true);
    const next = await read({ ...filters, status: "confirmed" });
    const changed = replaceDashboardPanel(start, 1, next.panels[0]!, "2026-05-18T12:01:00.000Z", false);
    const chart = await read({ kind: "salesChart", period: { dateFrom: "2026-04-01", dateTo: "2026-04-30" } });
    const refreshed = replaceDashboardPanel(changed, 3, chart.panels[0]!, "2026-05-18T12:02:00.000Z", false);
    // A sibling refresh retains the form slot and its original catalog.
    expect(refreshed.panels[0]).toBe(start.panels[0]);
    const submitted = recordDashboardOrder(refreshed, 0, "confirmed");
    const snapshots: string[] = [];
    const send = createContextPublisher(async text => { snapshots.push(text); });
    for (const state of [start, changed, refreshed, submitted, recordDashboardOrder(submitted, 0, "confirmed")]) {
      await send(formatDashboardContext(state));
    }
    expect(snapshots).toHaveLength(5);
    for (const snapshot of snapshots) {
      expect(snapshot.split("\n")).toHaveLength(5);
      expect(snapshot).toContain(clock);
      expect(snapshot).toContain("personal order draft");
      expect(snapshot).not.toMatch(/Northwind|Madison|Rice|ORD-|SAMPLE-|C001|P001|quantity|confirmation|requestState/);
    }
    expect(snapshots[0]).toContain("pending");
    expect(snapshots[1]).toContain("2026-03-01");
    for (const snapshot of snapshots.slice(2)) {
      expect(snapshot).toContain("12:01:00.000Z. Active orders table filter: confirmed");
      expect(snapshot).toContain("12:02:00.000Z. Active sales chart filter: 2026-04-01");
    }
    expect(snapshots[3]).toContain("Latest order status: confirmed");
    expect(snapshots[4]).toContain("Orders submitted: 2");
  });

  it("budgets UTF-8 bytes for the full reply and keeps a readable partial result", async () => {
    reset();
    largeCatalog = true;
    const form = { kind: "orderForm", mode: "new" };
    const { reply } = await execute({ tool: "open_sales_dashboard", args: { panels: [form, form] } });
    const { panels } = dashboardOutputSchema.parse(reply.structuredContent);
    expect(panels.map(panel => panel.kind)).toEqual(["orderForm", "unavailable"]);
    expect(paragraphs(reply)).toContain("exceeds the dashboard size limit");
    const uncapped = JSON.stringify([panels[0], panels[0]]);
    expect(uncapped.length).toBeLessThan(MAX_DASHBOARD_RESULT_BYTES);
    const bytes = new TextEncoder();
    expect(bytes.encode(uncapped).length).toBeGreaterThan(MAX_DASHBOARD_RESULT_BYTES);
    expect(bytes.encode(JSON.stringify(reply)).length).toBeLessThanOrEqual(MAX_DASHBOARD_RESULT_BYTES);
  });

  it("discards superseded responses, deduplicates updates and tolerates missing host support", async () => {
    const request = createLatestRequest();
    const old = request();
    const newer = request();
    const seen: string[] = [];
    const send = createContextPublisher(async (text) => { seen.push(text); throw new Error("Method unavailable"); });
    if (newer()) await send("April");
    if (old()) await send("March");
    await send("April");
    const queued = send("superseded");
    send.cancel();
    await queued;
    expect(seen).toEqual(["April"]);
  });

  it("denies removed users and admins whose OAuth grant lacks the admin scope", async () => {
    reset();
    removed = true;
    const args = { panels: [{ kind: "kpi", period: { dateFrom: "2026-05-01", dateTo: "2026-05-18" }, showMarginTargets: true }] };
    expect((await execute({ tool: "open_sales_dashboard", args })).reply.isError).toBe(true);
    expect(routed).toHaveLength(0);
    removed = false;
    scopes = [SCOPE_READ];
    const reply = (await execute({ tool: "open_sales_dashboard", args })).reply;
    expect(paragraphs(reply)).toContain("Category margin targets require");
    expect(statements).not.toContain("category_margins");
  });
});

afterAll(() => {
  vi.useRealTimers();
  if (process.env.STOCKROOM_WRITE_PRACTICE_RESULTS !== "1") return;
  writeFileSync("evals/dashboard-practice-results.json", JSON.stringify({
    version: practiceManifest.version, fixtureClock: clock,
    method: "Offline practice check based on prepared steps. Registered read handlers run over local fixture adapters. Report start and demotion are prepared fixtures. Independent tool and widget choice is measured in the later Claude and ChatGPT client pass.",
    cases: results,
  }, null, 2) + "\n", "utf8");
});
