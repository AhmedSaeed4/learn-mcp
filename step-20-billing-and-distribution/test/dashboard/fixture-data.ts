import {
  encodeCursor, validateGetSalesSummaryInput, validateListOrdersInput,
  type GetSalesSummaryInput, type GetSalesSummaryResult, type ListOrdersInput, type ListOrdersResult,
  type OrderStatus,
} from "../../src/db/queries";
import type { ReportRecord } from "../../src/reports/queries";
import type { TenantContext } from "../../src/tenant/helpers";
import { activeImportId, clock, importId, otherImportId, otherReportId, reportId } from "./manifest";

export const hostileLabel = "<strong>Imported product</strong>";
export const sampleCaller = (identity: "member" | "enterprise" | undefined): TenantContext => {
  const enterprise = identity === "enterprise";
  return {
    orgId: enterprise ? "company-b" : "company-a", userId: identity === "member" ? "member-a" : "manager-a",
    orgName: enterprise ? "Enterprise fixture" : "Shared fixture", role: identity === "member" ? "member" : "admin",
    tier: enterprise ? "enterprise" : "shared", dbBinding: enterprise ? "HYPERDRIVE_ENTERPRISE" : "HYPERDRIVE",
    requestId: "fixture-request", name: "Fixture user", email: "example@example.invalid", emailVerified: true,
  };
};

function sale(orderId: string, orderDate: string, status: OrderStatus, revenue: number, productId = "P001", label = "Widget Rice") {
  return { orderId, orderDate, status, revenue, productId, label };
}
const ledger = {
  "company-a": [
    sale("ORD-2025", "2025-11-20", "confirmed", 600), sale("ORD-2026", "2026-03-20", "shipped", 1200),
    sale("ORD-1", "2026-04-10", "pending", 140, "P002", "Widget Beans"), sale("ORD-2", "2026-04-20", "pending", 100),
    sale("ORD-3", "2026-04-12", "confirmed", 700), sale("ORD-4", "2026-05-08", "pending", 150),
    ...Array.from({ length: 10 }, (_, i) => sale("SAMPLE-" + i, "2026-04-25", "confirmed", 0, "FREE-" + i, "Sample " + i)),
    sale("ORD-5", "2026-05-18", "confirmed", 300),
  ],
  "company-b": [sale("ORD-B", "2026-04-02", "confirmed", 900, "P010", hostileLabel)],
} as const;
const rowsFor = (orgId: string) => Object.hasOwn(ledger, orgId) ? ledger[orgId as keyof typeof ledger] : [];
const inDates = (value: string, from?: string, to?: string) => (!from || value >= from) && (!to || value <= to);

export function fixtureSales(orgId: string, input: GetSalesSummaryInput): GetSalesSummaryResult {
  validateGetSalesSummaryInput(input);
  const basis = input.basis ?? (input.includeCancelled ? "all" : "non_cancelled");
  const rows = rowsFor(orgId).filter((row) =>
    inDates(row.orderDate, input.dateFrom, input.dateTo)
    && (basis === "all" || (basis === "pending" ? row.status === "pending" :
      row.status !== "cancelled" && (basis !== "booked" || row.status !== "pending"))));
  const groups = new Map<string, GetSalesSummaryResult["groups"][number]>();
  for (const row of rows) {
    const key = input.groupBy === "month" ? row.orderDate.slice(0, 7) : input.groupBy === "product" ? row.productId : "C001";
    const label = input.groupBy === "product" ? row.label : input.groupBy === "customer" ? "Northwind" : key;
    const group = groups.get(key) ?? { key, label, secondaryLabel: null, orderCount: 0, unitsSold: 0, revenue: 0 };
    group.orderCount++;
    group.unitsSold++;
    group.revenue += row.revenue;
    groups.set(key, group);
  }
  const ranked = [...groups.values()].sort((a, b) => input.groupBy === "month" ? a.key.localeCompare(b.key) : b.revenue - a.revenue);
  return {
    organizationId: orgId, groupBy: input.groupBy, basis, includeCancelled: input.includeCancelled,
    totals: { orderCount: rows.length, unitsSold: rows.length, revenue: rows.reduce((sum, row) => sum + row.revenue, 0) },
    groups: ranked.slice(0, input.limit), truncated: ranked.length > input.limit, totalAvailableGroups: ranked.length,
    summary: "Fixture sales summary.",
  };
}

export function fixtureOrders(orgId: string, input: ListOrdersInput): ListOrdersResult {
  const { decodedCursor } = validateListOrdersInput(input);
  const rows = rowsFor(orgId).filter((row) =>
    (!input.status || row.status === input.status) && (!input.customerId || input.customerId === "C001")
    && (!input.productId || input.productId === row.productId) && inDates(row.orderDate, input.dateFrom, input.dateTo)
    && (!decodedCursor || row.orderDate < decodedCursor.orderDate
      || (row.orderDate === decodedCursor.orderDate && row.orderId < decodedCursor.orderId)))
    .sort((a, b) => b.orderDate.localeCompare(a.orderDate) || b.orderId.localeCompare(a.orderId));
  const orders = rows.slice(0, input.limit).map((row) => ({
    orderId: row.orderId, orderDate: row.orderDate, customerId: "C001", customerName: "Northwind", customerCity: "Madison",
    status: row.status, orderTotal: row.revenue, totalUnits: 1, lineCount: 1,
    items: [{ lineNo: 1, productId: row.productId, sku: row.productId, productName: row.label, quantity: 1,
      unitPrice: row.revenue, lineTotal: row.revenue }],
  }));
  const last = orders.at(-1);
  return {
    organizationId: orgId, orders, returned: orders.length, hasMore: rows.length > input.limit,
    nextCursor: last && rows.length > input.limit ? encodeCursor(last.orderDate, last.orderId) : null,
    summary: "Fixture orders.",
  };
}

export function fixtureReport(orgId: string, id: string): ReportRecord | null {
  if (orgId === "company-a" ? id !== reportId : id !== otherReportId) return null;
  return {
    reportId: id, startedByUserId: "manager-a", year: 2025, endYear: 2025, status: "awaiting_approval",
    currentStep: "Waiting for approval", approvedByUserId: null, publishedAt: null,
    summary: {
      year: 2025, endYear: 2025, generatedAt: clock,
      totals: { orderCount: 1, lineCount: 1, unitsSold: 1, revenue: 600, cancelledOrders: 0 },
      byMonth: [], topProducts: [], topCustomers: [],
    },
    refusedReason: null, errorReason: null, pendingInput: null, pendingInputUpdatedAt: null,
    createdAt: clock, updatedAt: clock,
  };
}

export function fixtureQuery(
  caller: TenantContext, statements: string[], sql: string, params: unknown[] = [],
): { rows: unknown[] } {
  if (params[0] !== caller.orgId) throw new Error("Fixture query did not use the verified company.");
  statements.push(sql.includes("target_margin_pct") ? "category_margins" : sql.includes("import_rows") ? "import_rows" : "imports");
  if (sql.includes("target_margin_pct")) return { rows: [{ category: "Grocery", percent: 24 }] };
  if (sql.includes("import_rows")) return { rows: [{ row_number: 3, status: "failed", error_reason: "Unknown product" }] };
  const base = { total_rows: 8, rows_done: 7, rows_failed: 1, refused_reason: null,
    updated_at: clock, finished_at: clock };
  const owned = [
    { ...base, import_id: importId, owner: "manager-a", status: "completed_with_errors", created_at: "2026-04-03T00:00:00.000Z" },
    { ...base, import_id: otherImportId, owner: "member-a", status: "completed", created_at: "2026-04-04T00:00:00.000Z" },
    { ...base, import_id: activeImportId, owner: "manager-a", status: "processing", created_at: clock,
      rows_done: 3, rows_failed: 0, finished_at: null },
  ];
  const jobs = caller.orgId === "company-a" ? owned : [];
  if (sql.includes("started_by_user_id = $3")) {
    return { rows: jobs.filter((job) => job.import_id === params[1] && job.owner === params[2]) };
  }
  if (sql.includes("started_by_user_id = $2")) {
    const from = typeof params[3] === "string" ? params[3] : undefined;
    const to = typeof params[4] === "string" ? params[4] : undefined;
    return { rows: jobs.filter((job) => job.owner === params[1] &&
      (params[2] === "recent" || job.status === "processing")
      && inDates(job.created_at.slice(0, 10), from, to)).slice(0, Number(params[5])) };
  }
  throw new Error("Unexpected fixture query.");
}
