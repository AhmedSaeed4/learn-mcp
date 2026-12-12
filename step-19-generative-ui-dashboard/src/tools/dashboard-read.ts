import {
  getCompanyCurrency, getCompanyPlaybookFromDb, getOrderFormContext,
  getSalesSummary, listOrders, type GetSalesSummaryInput,
} from "../db/queries";
import { listCategoryMarginTargets } from "../db/dashboard-queries";
import { getUserStateStub } from "../durable-objects/user-state";
import { getImportStatusForUser, listImportsForUser } from "../queues/order-imports";
import { SCOPE_ADMIN, hasScope } from "../security/scopes";
import type { TenantContext } from "../tenant/helpers";
import { withTenantDb } from "../tenant/router";
import { dashboardPanelSchema, type DashboardInput, type DashboardPanel, type DashboardResult, type PanelRequest } from "../widgets/dashboard-contract";
import { readReportStatus } from "./get-report-status";
import { handleTenantToolError } from "./context";

function exactTarget(guidance: string | null | undefined, currency: string, period: { dateFrom: string; dateTo: string }) {
  const match = /^Booked revenue target: ([A-Z]{3}) (\d{1,12}(?:\.\d{1,2})?) for (\d{4}-\d{2}-\d{2}) to (\d{4}-\d{2}-\d{2})$/i.exec(guidance ?? "");
  return match && match[1].toUpperCase() === currency && match[3] === period.dateFrom && match[4] === period.dateTo
    ? Number(match[2]) : undefined;
}

const limitText = (value: string) => value.slice(0, 256);
const note = (value: string | null | undefined) =>
  value?.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 500) || null;

async function readPanel(
  env: Env, caller: TenantContext, filters: PanelRequest, mayReadMargins: boolean,
): Promise<DashboardPanel> {
  const { orgId, userId } = caller;
  const unavailable = (message: string): DashboardPanel => ({ kind: "unavailable", filters, message });

  if (filters.kind === "orderForm" && filters.mode === "draft") {
    const draft = await getUserStateStub(env, caller).getDraft();
    return {
      kind: "orderForm", filters, data: {
        mode: "draft",
        draft: draft && {
          customerId: draft.customerId, orderDate: draft.orderDate, status: draft.status,
          items: draft.items, expiresAt: new Date(draft.expiresAtMs).toISOString(),
        },
      },
    };
  }

  if (filters.kind === "taskStatus" && filters.job.type === "report") {
    const report = await readReportStatus(env, caller, filters.job.reportId);
    if (!report) return unavailable("That report is unavailable in your company.");
    const currency = report.currency ?? await withTenantDb(env, caller, (tx) => getCompanyCurrency(tx, orgId));
    return {
      kind: "taskStatus", filters, currency, data: {
        type: "report",
        detail: {
          reportId: report.reportId, year: report.year, endYear: report.endYear, status: report.status,
          currentStep: note(report.currentStep), published: report.published,
          totals: report.summary && {
            orderCount: report.summary.totals.orderCount, unitsSold: report.summary.totals.unitsSold,
            revenue: report.summary.totals.revenue,
          },
          error: note(report.error), pendingInputMessage: note(report.pendingInputMessage),
          updatedAt: new Date(report.updatedAt).toISOString(),
        },
      },
    };
  }

  return withTenantDb(env, caller, async (tx): Promise<DashboardPanel> => {
    const currency = await getCompanyCurrency(tx, orgId);
    switch (filters.kind) {
      case "kpi":
      case "salesChart": {
        const groupBy = filters.kind === "kpi" ? "month" : filters.groupBy;
        const limit = filters.kind === "kpi" ? 1 : filters.limit ?? (groupBy === "month" ? 12 : 10);
        const params: GetSalesSummaryInput = {
          ...filters.period, groupBy, limit, basis: filters.basis, includeCancelled: filters.basis === "all",
        };
        const current = await getSalesSummary(tx, orgId, params);
        const previous = filters.comparison && await getSalesSummary(tx, orgId, { ...params, ...filters.comparison });
        const comparison = previous && filters.comparison
          ? { period: filters.comparison, totals: previous.totals }
          : undefined;
        if (filters.kind === "salesChart") {
          const projectGroup = (group: typeof current.groups[number]) => ({
            ...group, label: limitText(group.label),
            secondaryLabel: group.secondaryLabel === null ? null : limitText(group.secondaryLabel),
          });
          return {
            kind: "salesChart", filters, currency, totals: current.totals, groups: current.groups.map(projectGroup),
            truncated: current.truncated || (previous?.truncated ?? false),
            ...(comparison && previous && { comparison: { ...comparison, groups: previous.groups.map(projectGroup) } }),
          };
        }
        const targetGuidance = filters.showTarget ? note((await getCompanyPlaybookFromDb(tx, orgId))?.salesTargets) : undefined;
        const revenueTarget = filters.basis === "booked" ? exactTarget(targetGuidance, currency, filters.period) : undefined;
        const marginTargets = filters.showMarginTargets && mayReadMargins
          ? await listCategoryMarginTargets(tx, orgId) : undefined;
        return {
          kind: "kpi", filters, currency, totals: current.totals,
          ...(comparison && { comparison }),
          ...(filters.showTarget && { targetGuidance: targetGuidance ?? null }),
          ...(revenueTarget !== undefined && { revenueTarget }),
          ...(marginTargets && { marginTargets }),
          ...(filters.showMarginTargets && !mayReadMargins && {
            marginNotice: "Category margin targets require a current company admin and admin scope.",
          }),
        };
      }
      case "ordersTable": {
        const { orders, nextCursor } = await listOrders(tx, orgId, {
          ...filters.period, customerId: filters.customerId, productId: filters.productId,
          status: filters.status, limit: filters.limit, cursor: filters.cursor,
        });
        return {
          kind: "ordersTable", filters, currency, nextCursor,
          orders: orders.map(({ orderId, orderDate, status, customerName, orderTotal, lineCount, totalUnits }) =>
            ({ orderId, orderDate, status, customerName: limitText(customerName), orderTotal, lineCount, totalUnits })),
        };
      }
      case "orderForm": {
        const form = await getOrderFormContext(tx, orgId);
        return {
          kind: "orderForm", filters, currency,
          data: {
            mode: "new",
            customers: form.customers.map((customer) => ({ ...customer, name: limitText(customer.name), city: limitText(customer.city) })),
            products: form.products.map((product) => ({ ...product, name: limitText(product.name), sku: limitText(product.sku) })),
            truncated: form.customersTruncated || form.productsTruncated,
          },
        };
      }
      case "taskStatus": {
        const { job } = filters;
        if (job.type === "report") return unavailable("That report is unavailable in your company.");
        if (job.type === "imports") {
          const imports = await listImportsForUser(tx, orgId, userId, job);
          return { kind: "taskStatus", filters, currency, data: { type: "imports", imports } };
        }
        const record = await getImportStatusForUser(tx, orgId, userId, job.importId);
        if (!record) return unavailable("That import is unavailable for your account.");
        return {
          kind: "taskStatus", filters, currency,
          data: {
            type: "import",
            detail: {
              importId: record.importId, status: record.status, rowsDone: record.rowsDone,
              rowsFailed: record.rowsFailed, totalRows: record.totalRows,
              updatedAt: new Date(record.updatedAt).toISOString(), stalled: record.stalled,
              refusedReason: note(record.refusedReason),
              failures: record.failureDetails.slice(0, 10).map(({ rowNumber, reason }) =>
                ({ rowNumber, reason: note(reason) ?? "Reason unavailable." })),
              failuresTruncated: record.failuresTruncated || record.failureDetails.length > 10,
            },
          },
        };
      }
    }
  });
}

export async function readDashboard(
  env: Env, caller: TenantContext, scopes: readonly string[], input: DashboardInput,
): Promise<DashboardResult> {
  const mayReadMargins = caller.role === "admin" && hasScope(scopes, SCOPE_ADMIN);
  const panels: DashboardPanel[] = [];
  for (const filters of input.panels) {
    try {
      const result = dashboardPanelSchema.safeParse(await readPanel(env, caller, filters, mayReadMargins));
      panels.push(result.success ? result.data : {
        kind: "unavailable", filters, message: "This view returned incomplete data. Try the matching single-view tool.",
      });
    } catch (error) {
      const response = handleTenantToolError(caller, "open_sales_dashboard", "This dashboard view is temporarily unavailable.", error);
      panels.push({ kind: "unavailable", filters, message: response.content[0].text.slice(0, 500) });
    }
  }
  return { version: 1, asOf: new Date().toISOString(), panels };
}
