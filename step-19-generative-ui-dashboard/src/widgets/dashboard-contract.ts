import { z } from "zod";

const date = z.iso.date();
const id = z.string().trim().min(1).max(64).regex(/^[^\s\u0000-\u001f\u007f]+$/);
const reportId = z.uuid();
const importId = z.union([z.string().regex(/^IMP-[0-9a-f]{16}$/i), z.uuid()]);
const status = z.enum(["pending", "confirmed", "shipped", "delivered", "cancelled"]);
const importStatus = z.enum(["queued", "processing", "completed", "completed_with_errors", "refused"]);
const basis = z.enum(["booked", "pending", "non_cancelled", "all"]);
const groupBy = z.enum(["month", "product", "customer"]);
const count = z.number().int().nonnegative();
const amount = z.number().nonnegative();
const currency = z.string().regex(/^[A-Z]{3}$/);
const name = z.string().max(256);
const note = z.string().max(500);
const cursor = z.string().min(1).max(256).regex(/^[A-Za-z0-9_-]+$/);
const timestamp = z.iso.datetime();
const ordered = (range: { dateFrom?: string; dateTo?: string }) =>
  !range.dateFrom || !range.dateTo || range.dateFrom <= range.dateTo;
const period = z.strictObject({ dateFrom: date, dateTo: date }).refine(ordered, "Start date must precede end date.");

const kpiRequest = z.strictObject({
  kind: z.literal("kpi"),
  period,
  comparison: period.optional(),
  basis: basis.default("booked"),
  showTarget: z.boolean().default(false),
  showMarginTargets: z.boolean().default(false),
});
const chartRequest = z.strictObject({
  kind: z.literal("salesChart"),
  period,
  comparison: period.optional(),
  groupBy: groupBy.default("month"),
  basis: basis.default("booked"),
  limit: z.number().int().min(1).max(12).optional(),
}).superRefine((input, ctx) => {
  if (input.groupBy !== "month" && (input.comparison || (input.limit ?? 10) > 10)) {
    ctx.addIssue({ code: "custom", message: "Use monthly grouping for comparisons and at most 10 ranks." });
  }
});
const ordersRequest = z.strictObject({
  kind: z.literal("ordersTable"),
  period: period.optional(),
  status: status.optional(),
  customerId: id.optional(),
  productId: id.optional(),
  cursor: cursor.optional(),
  limit: z.number().int().min(1).max(20).default(10),
});
const formRequest = z.strictObject({
  kind: z.literal("orderForm"),
  mode: z.enum(["draft", "new"]),
});
const importFilters = {
  state: z.enum(["active", "recent"]).default("active"),
  period: period.optional(),
  limit: z.number().int().min(1).max(10).default(10),
};
export const listMyImportsInputSchema = z.strictObject(importFilters);
const taskRequest = z.strictObject({
  kind: z.literal("taskStatus"),
  job: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("report"), reportId }),
    z.strictObject({ type: z.literal("import"), importId }),
    z.strictObject({ type: z.literal("imports"), ...importFilters }),
  ]),
});
const panelRequest = z.discriminatedUnion("kind", [
  kpiRequest, chartRequest, ordersRequest, formRequest, taskRequest,
]);
export const dashboardInputSchema = z.strictObject({
  panels: z.array(panelRequest).min(1).max(4),
});
export type DashboardInput = z.infer<typeof dashboardInputSchema>;
export type PanelRequest = z.infer<typeof panelRequest>;
export type Period = z.infer<typeof period>;

const totals = z.strictObject({ orderCount: count, unitsSold: count, revenue: amount });
const comparison = z.strictObject({ period, totals });
const chartGroup = z.strictObject({
  key: id,
  label: name,
  secondaryLabel: name.nullable(),
  orderCount: count,
  unitsSold: count,
  revenue: amount,
});
const order = z.strictObject({
  orderId: id, orderDate: date, status, customerName: name, orderTotal: amount,
  lineCount: count, totalUnits: count,
});
const product = z.strictObject({ productId: id, sku: name, name, catalogPrice: amount });
const customer = z.strictObject({ customerId: id, name, city: name });
const draft = z.strictObject({
  customerId: id.nullable(), orderDate: date.nullable(), status: status,
  items: z.array(z.strictObject({ productId: id, quantity: count })).max(50),
  expiresAt: timestamp,
});
const importRow = z.strictObject({
  importId, status: importStatus, totalRows: count, rowsDone: count, rowsFailed: count, updatedAt: timestamp,
});
const importDetails = importRow.extend({
  stalled: z.boolean(), refusedReason: note.nullable(),
  failures: z.array(z.strictObject({ rowNumber: count, reason: note })).max(10),
  failuresTruncated: z.boolean(),
});
export const listMyImportsOutputSchema = z.strictObject({
  imports: z.array(importRow).max(10),
});
const report = z.strictObject({
  reportId, year: count, endYear: count,
  status: z.enum(["queued", "running", "awaiting_approval", "published", "refused", "expired", "failed", "cancelled"]),
  currentStep: note.nullable(), published: z.boolean(), totals: totals.nullable(),
  error: note.nullable(), pendingInputMessage: note.nullable(), updatedAt: timestamp,
});
const readyPanel = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("kpi"), filters: kpiRequest, currency, totals,
    comparison: comparison.optional(), targetGuidance: note.nullable().optional(), revenueTarget: amount.optional(),
    marginTargets: z.array(z.strictObject({ category: name, percent: z.number().min(0).max(100) })).max(10).optional(),
    marginNotice: note.optional(),
  }),
  z.strictObject({
    kind: z.literal("salesChart"), filters: chartRequest, currency, totals,
    groups: z.array(chartGroup).max(12), comparison: comparison.extend({ groups: z.array(chartGroup).max(12) }).optional(),
    truncated: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("ordersTable"), filters: ordersRequest, currency, orders: z.array(order).max(20),
    nextCursor: cursor.nullable(),
  }),
  z.strictObject({
    kind: z.literal("orderForm"), filters: formRequest, currency: currency.optional(), data: z.discriminatedUnion("mode", [
      z.strictObject({ mode: z.literal("draft"), draft: draft.nullable() }),
      z.strictObject({ mode: z.literal("new"), customers: z.array(customer).max(100), products: z.array(product).max(100), truncated: z.boolean() }),
    ]),
  }),
  z.strictObject({
    kind: z.literal("taskStatus"), filters: taskRequest, currency, data: z.discriminatedUnion("type", [
      z.strictObject({ type: z.literal("import"), detail: importDetails }),
      z.strictObject({ type: z.literal("imports"), imports: z.array(importRow).max(10) }),
      z.strictObject({ type: z.literal("report"), detail: report }),
    ]),
  }),
]);
export const dashboardPanelSchema = z.union([readyPanel, z.strictObject({
  kind: z.literal("unavailable"), filters: panelRequest, message: note,
})]);
export const dashboardOutputSchema = z.strictObject({
  version: z.literal(1),
  asOf: timestamp,
  panels: z.array(dashboardPanelSchema).min(1).max(4),
});
export type DashboardResult = z.infer<typeof dashboardOutputSchema>;
export type DashboardPanel = DashboardResult["panels"][number];

export function validateDashboard(value: unknown): boolean {
  return dashboardOutputSchema.safeParse(value).success;
}
