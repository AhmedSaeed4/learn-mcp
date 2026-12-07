import { describe, expect, it } from "vitest";
import {
  type GetSalesSummaryResult,
  type ListOrdersResult,
  buildOrderCursor,
} from "../../src/db/queries";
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
} from "../../src/widgets/generated/bundles";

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
  it("bundles all 3 widgets as self-contained single-file HTML within realistic React+ext-apps size limits", () => {
    const bundles = [
      { name: "orders-table.html", html: ORDERS_TABLE_WIDGET_HTML },
      { name: "sales-chart.html", html: SALES_CHART_WIDGET_HTML },
      { name: "order-form.html", html: ORDER_FORM_WIDGET_HTML },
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
});
