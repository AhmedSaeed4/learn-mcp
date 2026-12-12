import { describe, expect, it } from "vitest";
import {
  type GetSalesSummaryResult,
  type ListOrdersResult,
  buildOrderCursor,
} from "../../src/db/queries";
import {
  MAX_REPORT_PAYLOAD_CHARS,
  type ReportStatusPayload,
  budgetReportStatusPayload,
} from "../../src/reports/status";
import {
  MAX_TOOL_RESULT_CHARS,
  type OpenOrderFormResult,
  budgetListOrdersForUi,
  budgetOrderFormResultForUi,
  budgetSalesSummaryResultForUi,
} from "../../src/tools/payload-budget";
import {
  ORDERS_TABLE_WIDGET_HTML,
  ORDER_FORM_WIDGET_HTML,
  SALES_CHART_WIDGET_HTML,
  SALES_DASHBOARD_WIDGET_HTML,
  PLAN_WIDGET_HTML,
  TASK_STATUS_WIDGET_HTML,
} from "../../src/widgets/generated/bundles";
import {
  isSalesReportSummary,
  parseTaskStatusResult,
} from "../../widgets/task-status/parser";

/**
 * Measured minified React 19 + `@modelcontextprotocol/ext-apps` single-file HTML bundles
 * are ~546-549 KB. Keep a realistic 750 KB ceiling on `resources/read` HTML bundles while
 * enforcing the 130 KB `payload-budgeting.md` ceiling separately on tool-result payloads.
 */
const MAX_SINGLE_FILE_WIDGET_BYTES = 750 * 1024;

const widgetSourceModules = (
  import.meta as unknown as {
    glob: (
      pattern: string,
      opts: { query: string; import: string; eager: boolean },
    ) => Record<string, string>;
  }
).glob("../../widgets/**/*.{ts,tsx,html}", {
  query: "?raw",
  import: "default",
  eager: true,
});

describe("MCP Apps React widget bundles and payload budgeting", () => {
  it("bundles all 5 widgets as self-contained single-file HTML within realistic React+ext-apps size limits", () => {
    const bundles = [
      { name: "orders-table.html", html: ORDERS_TABLE_WIDGET_HTML },
      { name: "sales-chart.html", html: SALES_CHART_WIDGET_HTML },
      { name: "dashboard.html", html: SALES_DASHBOARD_WIDGET_HTML },
      { name: "order-form.html", html: ORDER_FORM_WIDGET_HTML },
      { name: "plan.html",html:PLAN_WIDGET_HTML },
      { name: "task-status.html", html: TASK_STATUS_WIDGET_HTML },
    ];

    for (const bundle of bundles) {
      const byteLength = new TextEncoder().encode(bundle.html).byteLength;
      expect(bundle.html.toLowerCase(), bundle.name).toContain("<!doctype html>");
      expect(bundle.html, bundle.name).toContain('<div id="root"></div>');
      expect(bundle.html, bundle.name).toContain("<script type=\"module\"");
      expect(byteLength, bundle.name).toBeGreaterThan(10_000);
      expect(byteLength, bundle.name).toBeLessThanOrEqual(
        MAX_SINGLE_FILE_WIDGET_BYTES,
      );

      // Self-contained: no external CDN script/style/font fetches and no client-specific globals.
      expect(bundle.html, bundle.name).not.toMatch(/https:\/\/esm\.sh/i);
      expect(bundle.html, bundle.name).not.toMatch(/https:\/\/cdn\./i);
      expect(bundle.html, bundle.name).not.toMatch(/https:\/\/unpkg\.com/i);
      expect(bundle.html, bundle.name).not.toMatch(/fonts\.googleapis\.com/i);
      expect(bundle.html, bundle.name).not.toContain("window.openai");
    }
  });

  it("uses safe React text rendering and standard ext-apps APIs in widget sources", () => {
    const entries = Object.entries(widgetSourceModules);
    expect(entries.length).toBeGreaterThanOrEqual(7);

    for (const [file, source] of entries) {
      expect(source, file).not.toContain("dangerouslySetInnerHTML");
      expect(source, file).not.toContain("innerHTML");
      expect(source, file).not.toContain("window.openai");
    }
  });

  it("stops task polling on fatal errors and renders the confirmation from polled state", () => {
    const taskSource =
      Object.entries(widgetSourceModules).find(([file]) =>
        file.includes("task-status/main.tsx"),
      )?.[1] ?? "";
    expect(taskSource).toContain("awaitingConfirmation");
    // Step 18 (M6): while awaiting approval (up to 7 days) the widget slows
    // auto-polling to 15s so it cannot collide with the per-user read rate
    // limit; active states keep the 3s cadence and Refresh stays manual.
    expect(taskSource).toContain("APPROVAL_POLL_INTERVAL_MS");
    expect(taskSource).toContain("15_000");
    expect(taskSource).toContain("pendingInputMessage");
    expect(taskSource).toContain("MAX_CONSECUTIVE_POLL_FAILURES");
    expect(taskSource).toContain("setPollingStopped");
    expect(taskSource).toContain("setReport(null)");
    expect(taskSource).toContain("TaskStatusErrorBoundary");
    expect(taskSource).toContain("isSalesReportSummary");
  });

  it("parses generate_sales_report fallback structuredContent (string summary) into summaryText with summary: null", () => {
    const fallbackMessage =
      'Started sales report rep-123 for "Acme Co" (2026). Call get_report_status with reportId "rep-123" to follow progress; a manager approves it with approve_report.';
    const parsed = parseTaskStatusResult({
      content: [{ type: "text", text: fallbackMessage }],
      structuredContent: {
        organizationId: "org_test",
        reportId: "rep-123",
        runId: "run-456",
        year: 2026,
        endYear: 2026,
        status: "queued",
        summary: fallbackMessage,
      },
    });

    expect(parsed.ok).toBe(true);
    if (!parsed.ok || parsed.data.kind !== "report") {
      throw new Error("Expected a report payload");
    }
    expect(parsed.data.report.reportId).toBe("rep-123");
    expect(parsed.data.report.status).toBe("queued");
    expect(parsed.data.report.summary).toBeNull();
    expect(parsed.data.report.summaryText).toBe(fallbackMessage);

    // Also verifies invalid/partial summary objects are rejected while valid summaries pass.
    expect(isSalesReportSummary(fallbackMessage)).toBe(false);
    expect(isSalesReportSummary(null)).toBe(false);
    expect(isSalesReportSummary({ totals: { revenue: "100" } })).toBe(false);

    const parsedFull = parseTaskStatusResult({
      content: [{ type: "text", text: "Published" }],
      structuredContent: {
        organizationId: "org_test",
        reportId: "rep-123",
        year: 2026,
        endYear: 2026,
        status: "published",
        workflowStatus: "complete",
        currentStep: "published",
        published: true,
        summaryText: "Revenue $100.00 across 2 orders.",
        error: null,
        updatedAt: "2026-12-09T00:00:00.000Z",
        awaitingConfirmation: false,
        pendingInputMessage: null,
        summary: {
          year: 2026,
          endYear: 2026,
          generatedAt: "2026-12-09T00:00:00.000Z",
          totals: {
            orderCount: 2,
            lineCount: 2,
            unitsSold: 5,
            revenue: 100,
            cancelledOrders: 0,
          },
          byMonth: [{ month: "2026-12", orderCount: 2, unitsSold: 5, revenue: 100 }],
          topProducts: [{ productId: "PROD-1", unitsSold: 5, revenue: 100 }],
          topCustomers: [{ customerId: "CUST-1", orderCount: 2, revenue: 100 }],
        },
      },
    });
    expect(parsedFull.ok).toBe(true);
    if (!parsedFull.ok || parsedFull.data.kind !== "report") {
      throw new Error("Expected a full report payload");
    }
    expect(isSalesReportSummary(parsedFull.data.report.summary)).toBe(true);
    expect(parsedFull.data.report.summary?.totals.revenue).toBe(100);
    expect(parsedFull.data.report.summaryText).toBe(
      "Revenue $100.00 across 2 orders.",
    );
  });

  it("keeps combined text + structuredContent within 130,000 chars, rebuilds nextCursor, and preserves prefill customer", () => {
    const bigOrders: ListOrdersResult = {
      organizationId: "org_test",
      orders: Array.from({ length: 50 }, (_, idx) => ({
        orderId: `ORD-2026-${String(idx).padStart(4, "0")}`,
        orderDate: "2026-12-01",
        status: "confirmed",
        customerId: `CUST-${idx}`,
        customerName: `Customer ${idx} ${"X".repeat(1200)}`,
        customerCity: "Lahore",
        lineCount: 1,
        totalUnits: 10,
        orderTotal: 250,
        items: [
          {
            lineNo: 1,
            productId: "PROD-1",
            sku: "SKU-1",
            productName: `Product ${"Y".repeat(1800)}`,
            quantity: 10,
            unitPrice: 25,
            lineTotal: 250,
          },
        ],
      })),
      returned: 50,
      hasMore: false,
      nextCursor: null,
      summary: "Returned 50 orders.",
    };

    const budgetedOrders = budgetListOrdersForUi(bigOrders);
    expect(
      budgetedOrders.text.length +
        JSON.stringify(budgetedOrders.structured).length,
    ).toBeLessThanOrEqual(MAX_TOOL_RESULT_CHARS);
    expect(budgetedOrders.structured.truncatedForUi).toBe(true);
    expect(budgetedOrders.structured.orders.length).toBeGreaterThan(0);
    expect(budgetedOrders.structured.hasMore).toBe(true);
    expect(budgetedOrders.structured.returned).toBe(
      budgetedOrders.structured.orders.length,
    );
    const lastKeptOrder =
      budgetedOrders.structured.orders[
        budgetedOrders.structured.orders.length - 1
      ]!;
    expect(budgetedOrders.structured.nextCursor).toBe(
      buildOrderCursor(lastKeptOrder),
    );

    // Zero-orders-fit case must clear nextCursor and ask for narrower filters.
    const singleHugeOrder: ListOrdersResult = {
      ...bigOrders,
      orders: [bigOrders.orders[0]!],
      returned: 1,
    };
    const zeroFitOrders = budgetListOrdersForUi(singleHugeOrder, 500);
    expect(zeroFitOrders.structured.orders).toEqual([]);
    expect(zeroFitOrders.structured.returned).toBe(0);
    expect(zeroFitOrders.structured.hasMore).toBe(false);
    expect(zeroFitOrders.structured.nextCursor).toBeNull();
    expect(zeroFitOrders.structured.summary).toContain("Narrow your filters");

    const bigSummary: GetSalesSummaryResult = {
      organizationId: "org_test",
      groupBy: "product",
      includeCancelled: false,
      totals: { orderCount: 100, unitsSold: 500, revenue: 12_500 },
      groups: Array.from({ length: 80 }, (_, idx) => ({
        key: `PROD-${idx}`,
        label: `Product ${idx} ${"Z".repeat(2000)}`,
        secondaryLabel: `SKU-${idx}`,
        orderCount: 2,
        unitsSold: 10,
        revenue: 250,
      })),
      totalAvailableGroups: 80,
      truncated: false,
      summary: "Summary",
    };

    const budgetedSummary = budgetSalesSummaryResultForUi(bigSummary);
    expect(
      budgetedSummary.text.length +
        JSON.stringify(budgetedSummary.structured).length,
    ).toBeLessThanOrEqual(MAX_TOOL_RESULT_CHARS);
    expect(budgetedSummary.structured.truncated).toBe(true);
    expect(budgetedSummary.structured.groups.length).toBeLessThan(80);

    const bigForm: OpenOrderFormResult = {
      organizationId: "org_test",
      organizationName: "Test Co",
      customers: Array.from({ length: 60 }, (_, idx) => ({
        customerId: `CUST-${idx}`,
        name: `Customer ${idx} ${"C".repeat(1500)}`,
        city: "Karachi",
      })),
      products: Array.from({ length: 60 }, (_, idx) => ({
        productId: `PROD-${idx}`,
        sku: `SKU-${idx}`,
        name: `Product ${idx} ${"P".repeat(1500)}`,
        catalogPrice: 25,
      })),
      prefill: { customerId: "CUST-59" },
      summary: "Form ready",
    };

    const budgetedForm = budgetOrderFormResultForUi(bigForm);
    expect(
      budgetedForm.text.length + JSON.stringify(budgetedForm.structured).length,
    ).toBeLessThanOrEqual(MAX_TOOL_RESULT_CHARS);
    expect(budgetedForm.structured.truncatedForUi).toBe(true);
    expect(
      budgetedForm.structured.customers.length +
        budgetedForm.structured.products.length,
    ).toBeLessThan(120);
    expect(
      budgetedForm.structured.customers.some((c) => c.customerId === "CUST-59"),
    ).toBe(true);
  });

  it("caps a finished task report payload to the widget budget", () => {
    const base: ReportStatusPayload = {
      organizationId: "org_test",
      reportId: "6f0c2d4e-0000-4000-8000-000000000000",
      year: 2024,
      endYear: 2026,
      status: "published",
      workflowStatus: "complete",
      currentStep: "published",
      published: true,
      summaryText: "x".repeat(50_000),
      error: "e".repeat(5_000),
      updatedAt: "2026-12-08T00:00:00.000Z",
      awaitingConfirmation: false,
      pendingInputMessage: null,
      summary: {
        year: 2024,
        endYear: 2026,
        generatedAt: "2026-12-08T00:00:00.000Z",
        totals: {
          orderCount: 3,
          lineCount: 4,
          unitsSold: 5,
          revenue: 6,
          cancelledOrders: 1,
        },
        byMonth: Array.from({ length: 40 }, (_, index) => ({
          month: `2026-${String((index % 12) + 1).padStart(2, "0")}`,
          orderCount: 1,
          unitsSold: 1,
          revenue: 1,
        })),
        topProducts: Array.from({ length: 30 }, (_, index) => ({
          productId: `P-${index}-${"z".repeat(20_000)}`,
          unitsSold: 1,
          revenue: 1,
        })),
        topCustomers: Array.from({ length: 30 }, (_, index) => ({
          customerId: `C-${index}`,
          orderCount: 1,
          revenue: 1,
        })),
      },
    };

    const budgeted = budgetReportStatusPayload(base);
    expect(JSON.stringify(budgeted).length).toBeLessThanOrEqual(
      MAX_REPORT_PAYLOAD_CHARS,
    );

    // The worst case drops the breakdown instead of flooding the model's context.
    expect(budgeted.summary).toBeNull();
    expect(budgeted.summaryText?.length ?? 0).toBeLessThanOrEqual(1000);
    expect(budgeted.error?.length ?? 0).toBeLessThanOrEqual(1000);

    // A normal report keeps its (already capped) breakdown.
    const normal = budgetReportStatusPayload({
      ...base,
      summaryText: "Sales report for 2024-2026.",
      error: null,
      summary: {
        ...base.summary!,
        topProducts: base.summary!.topProducts.slice(0, 2).map((p) => ({
          ...p,
          productId: "P-1",
        })),
      },
    });
    expect(normal.summary).not.toBeNull();
    expect(normal.summary!.byMonth).toHaveLength(12);
    expect(normal.summary!.topProducts).toHaveLength(2);
  });
});
