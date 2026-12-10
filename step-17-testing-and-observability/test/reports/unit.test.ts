import { describe, expect, it } from "vitest";
import {
  aggregateOrderPage,
  countOrdersForYear,
  emptyReportPartial,
  evaluateReportPublishAuthority,
  mergeReportPartials,
  salesReportParamsSchema,
  type PageLine,
  type PageOrder,
} from "../../src/reports/queries";
import type { PgClientLike } from "../../src/db/client";

function order(overrides: Partial<PageOrder> = {}): PageOrder {
  return {
    orderId: "o1",
    orderDate: "2026-01-10",
    status: "delivered",
    customerId: "c1",
    ...overrides,
  };
}

function line(overrides: Partial<PageLine> = {}): PageLine {
  return {
    orderId: "o1",
    productId: "p1",
    quantity: 1,
    unitPriceCents: 1000,
    ...overrides,
  };
}

describe("aggregateOrderPage", () => {
  it("aggregates a page in integer cents and excludes cancelled orders", () => {
    const partial = aggregateOrderPage(
      [
        order({ orderId: "o1", customerId: "c1", orderDate: "2026-01-10" }),
        order({
          orderId: "o2",
          customerId: "c2",
          orderDate: "2026-02-01",
          status: "cancelled",
        }),
        order({
          orderId: "o3",
          customerId: "c1",
          orderDate: "2026-01-20",
          status: "shipped",
        }),
      ],
      [
        line({ orderId: "o1", productId: "p1", quantity: 2, unitPriceCents: 1050 }),
        line({ orderId: "o1", productId: "p2", quantity: 1, unitPriceCents: 500 }),
        line({ orderId: "o2", productId: "p1", quantity: 3, unitPriceCents: 1000 }),
        line({ orderId: "o3", productId: "p1", quantity: 4, unitPriceCents: 1000 }),
      ],
    );

    expect(partial.orderCount).toBe(3);
    expect(partial.cancelledOrders).toBe(1);
    expect(partial.lineCount).toBe(4);
    expect(partial.unitsSold).toBe(7);
    expect(partial.revenueCents).toBe(6600);
    expect(partial.byMonth).toEqual({
      "2026-01": { orderCount: 2, unitsSold: 7, revenueCents: 6600 },
    });
    expect(partial.byProduct).toEqual({
      p1: { unitsSold: 6, revenueCents: 6100 },
      p2: { unitsSold: 1, revenueCents: 500 },
    });
    expect(partial.byCustomer).toEqual({
      c1: { orderCount: 2, revenueCents: 6600 },
    });
  });
});

describe("mergeReportPartials", () => {
  it("merges page partials without penny drift and converts cents once", () => {
    const summary = mergeReportPartials({
      year: 2026,
      endYear: 2026,
      generatedAt: "2026-12-08T00:00:00.000Z",
      partials: [
        {
          ...emptyReportPartial(),
          lineCount: 2,
          orderCount: 1,
          unitsSold: 2,
          revenueCents: 10 + 10,
          byMonth: {
            "2026-01": { orderCount: 1, unitsSold: 2, revenueCents: 20 },
          },
          byProduct: { p1: { unitsSold: 2, revenueCents: 20 } },
          byCustomer: { c1: { orderCount: 1, revenueCents: 20 } },
        },
        {
          ...emptyReportPartial(),
          lineCount: 1,
          orderCount: 1,
          unitsSold: 1,
          revenueCents: 30,
          byMonth: {
            "2026-01": { orderCount: 1, unitsSold: 1, revenueCents: 30 },
            "2026-02": { orderCount: 1, unitsSold: 1, revenueCents: 30 },
          },
          byProduct: { p1: { unitsSold: 1, revenueCents: 30 } },
          byCustomer: { c1: { orderCount: 1, revenueCents: 30 } },
        },
      ],
    });

    expect(summary.totals).toEqual({
      orderCount: 2,
      lineCount: 3,
      unitsSold: 3,
      revenue: 0.5,
      cancelledOrders: 0,
    });
    expect(summary.byMonth).toEqual([
      { month: "2026-01", orderCount: 2, unitsSold: 3, revenue: 0.5 },
      { month: "2026-02", orderCount: 1, unitsSold: 1, revenue: 0.3 },
    ]);
    expect(summary.topProducts).toEqual([
      { productId: "p1", unitsSold: 3, revenue: 0.5 },
    ]);
    expect(summary.topCustomers).toEqual([
      { customerId: "c1", orderCount: 2, revenue: 0.5 },
    ]);
  });

  it("keeps only the top 10 products by revenue", () => {
    const partial = emptyReportPartial();
    for (let index = 0; index < 12; index += 1) {
      partial.byProduct[`p${String(index).padStart(2, "0")}`] = {
        unitsSold: index + 1,
        revenueCents: (index + 1) * 100,
      };
    }
    const summary = mergeReportPartials({
      year: 2026,
      endYear: 2027,
      generatedAt: "2026-12-08T00:00:00.000Z",
      partials: [partial],
    });
    expect(summary.topProducts).toHaveLength(10);
    expect(summary.endYear).toBe(2027);
    expect(summary.topProducts[0]?.productId).toBe("p11");
  });
});

describe("countOrdersForYear", () => {
  it("counts a multi-year span with an exclusive upper bound", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const tx = {
      on() {
        return this;
      },
      async connect() {},
      async query(sql: string, params?: unknown[]) {
        calls.push({ sql, params: params ?? [] });
        return { rows: [{ order_count: 0 }], rowCount: 0 };
      },
      async end() {},
    } as unknown as PgClientLike;

    await countOrdersForYear(tx, "org_a", 2024, 2026);

    expect(calls[0]?.params).toEqual(["org_a", "2024-01-01", "2027-01-01"]);
    expect(calls[0]?.sql).toContain("order_date >= $2::date");
    expect(calls[0]?.sql).toContain("order_date < $3::date");
  });
});

describe("evaluateReportPublishAuthority", () => {
  it("allows publishing only while the approver is still an admin", () => {
    expect(
      evaluateReportPublishAuthority({
        starter: { role: "member" },
        approver: { role: "admin" },
      }),
    ).toEqual({ allowed: true, reason: null });

    const demoted = evaluateReportPublishAuthority({
      starter: { role: "member" },
      approver: { role: "member" },
    });
    expect(demoted.allowed).toBe(false);
    expect(demoted.allowed ? "" : demoted.reason).toContain("admin");

    expect(
      evaluateReportPublishAuthority({
        starter: { role: "admin" },
        approver: null,
      }).allowed,
    ).toBe(false);
    expect(
      evaluateReportPublishAuthority({
        starter: null,
        approver: { role: "admin" },
      }).allowed,
    ).toBe(false);
  });
});

describe("salesReportParamsSchema", () => {
  it("accepts a tenant envelope with a valid year and rejects out-of-range input", () => {
    const valid = {
      orgId: "org_a",
      userId: "user_a",
      requestId: "req_a",
      reportId: crypto.randomUUID(),
      year: 2026,
      endYear: 2026,
      confirmLargeReport: false,
    };
    expect(salesReportParamsSchema.safeParse(valid).success).toBe(true);
    expect(
      salesReportParamsSchema.safeParse({ ...valid, year: 1999 }).success,
    ).toBe(false);
    expect(
      salesReportParamsSchema.safeParse({ ...valid, orgId: "" }).success,
    ).toBe(false);
    // The span must be ordered, which is what gates the large-report confirmation.
    expect(
      salesReportParamsSchema.safeParse({ ...valid, endYear: 2025 }).success,
    ).toBe(false);
  });
});
