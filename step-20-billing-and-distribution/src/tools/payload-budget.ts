import type { z } from "zod";
import {
  type GetSalesSummaryResult,
  type ListOrdersResult,
  buildOrderCursor,
  openOrderFormOutputSchema,
} from "../db/queries";

export type OpenOrderFormResult = z.infer<typeof openOrderFormOutputSchema>;

/** Host tool-result size guard (~130 KB) covering both `content[0].text` and `structuredContent`. */
export const MAX_TOOL_RESULT_CHARS = 130_000;

export interface BudgetedToolPayload<T> {
  structured: T;
  text: string;
}

function combinedPayloadChars(text: string, structured: unknown): number {
  return text.length + JSON.stringify(structured).length;
}

function formatAmount(value: number, currency?: string): string {
  return currency ? `${currency} ${value.toFixed(2)}` : `$${value.toFixed(2)}`;
}

export function formatListOrdersText(result: ListOrdersResult): string {
  const lines = result.orders.map((o) => {
    const itemSummary =
      o.items.length > 0
        ? ` | items: ${o.items.map((i) => `${i.productId} x${i.quantity}`).join(", ")}`
        : "";
    return `- ${o.orderId} | ${o.orderDate} | ${o.status} | ${o.customerName} (${o.customerId}) | ${o.lineCount} line(s), ${o.totalUnits} unit(s), ${formatAmount(o.orderTotal, result.currency)}${itemSummary}`;
  });
  const parts = [result.summary, ...lines];
  if (result.nextCursor) {
    parts.push(`nextCursor: ${result.nextCursor}`);
  }
  return parts.join("\n");
}

export function formatSalesSummaryText(result: GetSalesSummaryResult): string {
  const lines = result.groups.map((g) => {
    const idPrefix = g.key !== g.label ? `${g.key} | ` : "";
    const label = g.secondaryLabel
      ? `${g.label} (${g.secondaryLabel})`
      : g.label;
    return `- ${idPrefix}${label}: ${g.orderCount} order(s), ${g.unitsSold} unit(s), ${formatAmount(g.revenue, result.currency)}`;
  });
  const totalsLine =
    result.groups.length > 0
      ? `Totals: ${result.totals.orderCount} order(s), ${result.totals.unitsSold} unit(s), ${formatAmount(result.totals.revenue, result.currency)}`
      : null;
  return [
    result.summary,
    ...(totalsLine ? [totalsLine] : []),
    ...lines,
  ].join("\n");
}

export function formatOrderFormText(result: OpenOrderFormResult): string {
  const customerPreview = result.customers
    .slice(0, 10)
    .map((c) => `  - ${c.customerId}: ${c.name} (${c.city})`);
  const productPreview = result.products
    .slice(0, 10)
    .map(
      (p) =>
        `  - ${p.productId} (${p.sku}): ${p.name} — ${formatAmount(p.catalogPrice, result.currency)}`,
    );
  const parts = [
    result.summary,
    ...(customerPreview.length > 0
      ? ["Customers:", ...customerPreview]
      : ["Customers: none found"]),
    ...(productPreview.length > 0
      ? ["Active products:", ...productPreview]
      : ["Active products: none found"]),
  ];
  if (result.truncatedForUi) {
    parts.push(
      "Note: Customer or product list was truncated; use find_products to locate specific SKUs and call create_order directly if needed.",
    );
  }
  parts.push(
    "If your client does not render widgets, pass customerId and items[] directly to create_order.",
  );
  return parts.join("\n");
}

/**
 * Trims trailing orders if `content[0].text` + `structuredContent` exceeds the widget payload budget,
 * rebuilding `nextCursor` from the last kept order so pagination resumes without skipping rows.
 */
export function budgetListOrdersForUi(
  result: ListOrdersResult,
  maxChars = MAX_TOOL_RESULT_CHARS,
): BudgetedToolPayload<ListOrdersResult> {
  const initialText = formatListOrdersText(result);
  if (combinedPayloadChars(initialText, result) <= maxChars) {
    return { structured: result, text: initialText };
  }

  const trimmedOrders = [...result.orders];
  while (trimmedOrders.length > 0) {
    trimmedOrders.pop();
    if (trimmedOrders.length === 0) {
      break;
    }
    const lastKept = trimmedOrders[trimmedOrders.length - 1]!;
    const candidate: ListOrdersResult = {
      ...result,
      orders: trimmedOrders,
      returned: trimmedOrders.length,
      hasMore: true,
      nextCursor: buildOrderCursor(lastKept),
      truncatedForUi: true,
      summary: `${result.summary} (Trimmed to ${trimmedOrders.length} order(s) for widget payload budget.)`,
    };
    const text = formatListOrdersText(candidate);
    if (combinedPayloadChars(text, candidate) <= maxChars) {
      return { structured: candidate, text };
    }
  }

  const emptyCandidate: ListOrdersResult = {
    ...result,
    orders: [],
    returned: 0,
    hasMore: false,
    nextCursor: null,
    truncatedForUi: true,
    summary: `Orders omitted to stay under ${maxChars}-char widget payload budget. Narrow your filters (dateFrom/dateTo, customerId, status, or smaller limit).`,
  };
  return {
    structured: emptyCandidate,
    text: formatListOrdersText(emptyCandidate),
  };
}

/** Trims trailing summary groups if `content[0].text` + `structuredContent` exceeds the widget payload budget. */
export function budgetSalesSummaryResultForUi(
  result: GetSalesSummaryResult,
  maxChars = MAX_TOOL_RESULT_CHARS,
): BudgetedToolPayload<GetSalesSummaryResult> {
  const initialText = formatSalesSummaryText(result);
  if (combinedPayloadChars(initialText, result) <= maxChars) {
    return { structured: result, text: initialText };
  }

  const trimmedGroups = [...result.groups];
  while (trimmedGroups.length > 0) {
    trimmedGroups.pop();
    const candidate: GetSalesSummaryResult = {
      ...result,
      groups: trimmedGroups,
      truncated: true,
      summary: `${result.summary} (Trimmed to ${trimmedGroups.length} group(s) for widget payload budget.)`,
    };
    const text = formatSalesSummaryText(candidate);
    if (combinedPayloadChars(text, candidate) <= maxChars) {
      return { structured: candidate, text };
    }
  }

  const emptyCandidate: GetSalesSummaryResult = {
    ...result,
    groups: [],
    truncated: true,
    summary: `Summary groups omitted to stay under ${maxChars}-char widget payload budget. Narrow date filters or lower limit.`,
  };
  return {
    structured: emptyCandidate,
    text: formatSalesSummaryText(emptyCandidate),
  };
}

function popNonPrefillCustomer(
  customers: OpenOrderFormResult["customers"],
  prefillCustomerId?: string,
): boolean {
  if (!prefillCustomerId) {
    return customers.pop() !== undefined;
  }
  for (let i = customers.length - 1; i >= 0; i--) {
    if (customers[i]?.customerId !== prefillCustomerId) {
      customers.splice(i, 1);
      return true;
    }
  }
  return false;
}

/**
 * Trims trailing customers/products if `content[0].text` + `structuredContent` exceeds the widget
 * payload budget, always preserving any `prefill.customerId` entry if present.
 */
export function budgetOrderFormResultForUi(
  result: OpenOrderFormResult,
  maxChars = MAX_TOOL_RESULT_CHARS,
): BudgetedToolPayload<OpenOrderFormResult> {
  const initialText = formatOrderFormText(result);
  if (combinedPayloadChars(initialText, result) <= maxChars) {
    return { structured: result, text: initialText };
  }

  const trimmedCustomers = [...result.customers];
  const trimmedProducts = [...result.products];
  const prefillCustomerId = result.prefill?.customerId;

  while (trimmedCustomers.length > 0 || trimmedProducts.length > 0) {
    const removableCustomers = prefillCustomerId
      ? trimmedCustomers.filter((c) => c.customerId !== prefillCustomerId).length
      : trimmedCustomers.length;

    let removed = false;
    if (
      trimmedProducts.length >= removableCustomers &&
      trimmedProducts.length > 0
    ) {
      trimmedProducts.pop();
      removed = true;
    } else if (removableCustomers > 0) {
      removed = popNonPrefillCustomer(trimmedCustomers, prefillCustomerId);
    } else if (trimmedProducts.length > 0) {
      trimmedProducts.pop();
      removed = true;
    } else if (trimmedCustomers.length > 0) {
      // Only reached if even a single prefilled customer still overflows maxChars.
      trimmedCustomers.pop();
      removed = true;
    }

    if (!removed) {
      break;
    }

    const candidate: OpenOrderFormResult = {
      ...result,
      customers: trimmedCustomers,
      products: trimmedProducts,
      truncatedForUi: true,
      summary: `${result.summary} (Trimmed to ${trimmedCustomers.length} customer(s) and ${trimmedProducts.length} product(s) for widget payload budget; use find_products + create_order if an item is missing.)`,
    };
    const text = formatOrderFormText(candidate);
    if (combinedPayloadChars(text, candidate) <= maxChars) {
      return { structured: candidate, text };
    }
  }

  const emptyCandidate: OpenOrderFormResult = {
    ...result,
    customers: [],
    products: [],
    truncatedForUi: true,
    summary: `Order form lists omitted to stay under ${maxChars}-char widget payload budget. Use find_products + create_order directly.`,
  };
  return {
    structured: emptyCandidate,
    text: formatOrderFormText(emptyCandidate),
  };
}
