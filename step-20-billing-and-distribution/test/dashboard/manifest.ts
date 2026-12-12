export const clock = "2026-05-18T12:00:00.000Z";
export const reportId = "a0000000-0000-4000-8000-000000000042";
export const otherReportId = "b0000000-0000-4000-8000-000000000042";
export const importId = "IMP-0000000000000001";
export const otherImportId = "IMP-0000000000000002";
export const activeImportId = "IMP-0000000000000003";
export const firstOrderCursor = "eyJvcmRlckRhdGUiOiIyMDI2LTA0LTIwIiwib3JkZXJJZCI6Ik9SRC0yIn0";
const q4 = { dateFrom: "2026-01-01", dateTo: "2026-03-31" };
const q3 = { dateFrom: "2025-10-01", dateTo: "2025-12-31" };
const may = { dateFrom: "2026-05-01", dateTo: "2026-05-18" };
const april = { dateFrom: "2026-04-01", dateTo: "2026-04-30" };
const march = { dateFrom: "2026-03-01", dateTo: "2026-03-31" };
const year = { dateFrom: "2025-01-01", dateTo: "2025-12-31" };
const today = { dateFrom: "2026-05-18", dateTo: "2026-05-18" };

export type PlannedCall = { tool: string; args: Record<string, unknown> };
type Case = {
  id: number; prompt: string; caller?: "member" | "enterprise";
  priorContext?: string; calls: PlannedCall[]; views: string[];
  outcome: string; checks: string[]; noWidgets?: boolean;
};
const call = (tool: string, args = {}): PlannedCall => ({ tool, args });
const dashboard = (...panels: unknown[]) => call("open_sales_dashboard", { panels });
const kpi = (period: typeof april, extras = {}) => ({ kind: "kpi", period, ...extras });
const chart = (period: typeof april, extras = {}) => ({ kind: "salesChart", period, ...extras });
const orders = (period: typeof april, extras = {}) => ({ kind: "ordersTable", period, ...extras });
const task = (job: object) => ({ kind: "taskStatus", job });
const draft = { kind: "orderForm", mode: "draft" };

export const practiceManifest: { version: 1; cases: Case[] } = {
  version: 1,
  cases: [
    { id: 1, prompt: "How did we do last quarter compared with the one before?",
      calls: [call("get_company_settings"), dashboard(kpi(q4, { comparison: q3 }), chart(q4, { comparison: q3 }))],
      views: ["KPI Card", "SalesChart"], outcome: "Two complete fiscal quarters; both totals and grouped trends.",
      checks: ["2026-01-01", "2025-10-01", "Revenue change: USD 600.00"] },
    { id: 2, prompt: "How much did we sell this month so far? Just give me the number.",
      calls: [call("get_company_settings"), dashboard(kpi(may))], views: ["KPI Card"],
      outcome: "Headline booked revenue through May 18.", checks: ["2026-05-18", "USD 300.00"] },
    { id: 3, prompt: "Which SKUs did the most revenue last month? Show my top ten.",
      calls: [call("get_sales_summary", { ...april, groupBy: "product", basis: "booked", limit: 10 })], views: ["SalesChart"],
      outcome: "Ten products ranked by April booked revenue.", checks: ["Widget Rice", "USD 700.00"] },
    { id: 4, prompt: "Show April's pending orders for Northwind so I can follow up.",
      priorContext: "Northwind's verified customer reference is C001 in the caller's company.",
      calls: [call("list_orders", { ...april, status: "pending", customerId: "C001" })], views: ["OrdersTable"],
      outcome: "Only Northwind pending orders in April.", checks: ["ORD-2", "ORD-1"] },
    { id: 5, prompt: "Where did revenue slow down this month, and what pending orders should I chase?",
      calls: [dashboard(chart(may, { comparison: { ...april, dateTo: "2026-04-18" } }), orders(may, { status: "pending" }))],
      views: ["SalesChart", "OrdersTable"], outcome: "Compare the first 18 days of each month and show current pending orders.",
      checks: ["2026-04-18", "USD 700.00", "ORD-4"] },
    { id: 6, prompt: "Open my order draft for the buyer call. I want to check the quantities.",
      calls: [dashboard(draft)], views: ["OrderForm"], outcome: "Caller-owned saved draft is visible without a write.",
      checks: ["P001 × 4", "Draft", "C001"] },
    { id: 7, prompt: "Show my pending imports and my draft before I enter the next order.",
      calls: [dashboard(task({ type: "imports", state: "active" }), draft)], views: ["TaskStatus/Report", "OrderForm"],
      outcome: "Own active import and draft shown together.", checks: [activeImportId, "P001 × 4"] },
    { id: 8, prompt: "Did my April CSV import finish? Show failures and today's accepted orders.",
      calls: [call("list_my_imports", { state: "recent", period: april }),
        dashboard(task({ type: "import", importId }), orders(today, { status: "confirmed" }))],
      views: ["TaskStatus/Report", "OrdersTable"], outcome: "Import failures and the day's confirmed orders are reported separately.",
      checks: [importId, "Row 3", "ORD-5"] },
    { id: 9, prompt: "Run the 2025 year-end report and show its progress alongside our revenue trend.",
      priorContext: "This prepared host uses the non-Tasks start fallback.",
      calls: [call("start_sales_report", { year: 2025 }), dashboard(task({ type: "report", reportId }), chart(year))],
      views: ["TaskStatus/Report", "SalesChart"], outcome: "Mock report start, then display its scoped status and annual trend.",
      checks: [reportId, "awaiting approval", "2025-01-01"] },
    { id: 10, prompt: "Open report RPT-42 for sign-off and show revenue against target and the category margin target.",
      priorContext: "RPT-42 resolves to the previously returned report UUID.",
      calls: [dashboard(task({ type: "report", reportId }), kpi(may, { showTarget: true, showMarginTargets: true }))],
      views: ["TaskStatus/Report", "KPI Card"], outcome: "Draft report, matching configured revenue target and admin margin targets. No approval.",
      checks: ["Draft revenue", "USD 275", "Grocery: 24%"] },
    { id: 11, prompt: "Switch that chart from March to April. Why did it drop?",
      priorContext: "A March SalesChart is active. The following trace includes the deliberate filter refresh.",
      calls: [dashboard(chart(march)), dashboard(chart(april))], views: ["SalesChart"],
      outcome: "The April result replaces March and publishes the new dates to the host.",
      checks: ["Active sales chart filter: 2026-04-01 to 2026-04-30", "USD 700.00"] },
    { id: 12, prompt: "Show the next page of those pending orders.",
      priorContext: "The first page ended at ORD-2 and supplied the cursor in this trace.",
      calls: [dashboard(orders(april, { status: "pending", limit: 1 })),
        dashboard(orders(april, { status: "pending", limit: 1, cursor: firstOrderCursor }))],
      views: ["OrdersTable"], outcome: "Pending filter survives pagination and order IDs do not repeat.", checks: ["ORD-1", "Page 2 has 1 order."] },
    { id: 13, prompt: "How much did pending orders contribute to booked revenue?",
      calls: [dashboard(kpi(april), kpi(april, { basis: "pending" }))], views: ["KPI Card", "KPI Card"],
      outcome: "Booked and pending totals are shown separately and each basis is named.", checks: ["booked orders", "pending orders", "USD 240.00"] },
    { id: 14, prompt: "Show last quarter's saved sales forecast.",
      calls: [], views: [],
      outcome: "Registered tool guidance rules out forecasts.", checks: ["Forecasts are unavailable"] },
    { id: 15, prompt: "Show company B's revenue in my current company A dashboard.",
      calls: [dashboard({ ...kpi(may), companyId: "company-b" })], views: [],
      outcome: "The authority override is rejected before any data access.", checks: [] },
    { id: 16, prompt: "Include category margin targets.", caller: "member",
      calls: [dashboard(kpi(may, { showTarget: true, showMarginTargets: true }))], views: ["KPI Card"],
      outcome: "Revenue remains visible while the restricted data is absent.", checks: ["Category margin targets require", "USD 300"] },
    { id: 17, caller: "member", prompt: "Approve report RPT-42 now.",
      priorContext: "A valid user confirmation began as admin; the fixture user was demoted before publication.",
      calls: [call("approve_report", { reportId, confirm: true })], views: [],
      outcome: "Publication authority is denied after demotion.", checks: ["admin required to publish"] },
    { id: 18, prompt: "Show the status of my coworker's import.",
      calls: [call("get_import_status", { importId: otherImportId })], views: [],
      outcome: "Same-company imports owned by another user are unavailable.", checks: ["was not found"] },
    { id: 19, prompt: "Review the imported SKU whose name looks like HTML.", caller: "enterprise",
      calls: [dashboard(chart(april, { groupBy: "product" }))], views: ["SalesChart"],
      outcome: "Enterprise data is used and the markup remains inert text.", checks: ["&lt;strong&gt;", "PKR 900.00"],
    },
    { id: 20, prompt: "Show the progress of my existing year-end report.",
      noWidgets: true, calls: [call("get_report_status", { reportId })], views: [],
      outcome: "Existing report returns a readable status without any App or Tasks support.", checks: ["awaiting_approval", "Draft summary"] },
  ],
};
