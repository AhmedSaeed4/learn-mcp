import { z } from "zod";
import { DbConfigError } from "../db/client";
import {
  ORDER_STATUSES,
  type OrderStatus,
  ToolInputError,
  orderDateSchema,
  tenantEntityIdSchema,
} from "../db/queries";
import { TenantScopeError } from "../tenant/helpers";

export const IMPORT_BATCH_SIZE = 50;
export const MAX_IMPORT_CSV_BYTES = 128 * 1024;
export const MAX_IMPORT_ROWS = 1_000;
export const MAX_CSV_CELL_CHARS = 512;
export const MAX_UNKNOWN_HEADERS_SHOWN = 5;

const IMPORT_ID_RE = /^IMP-[0-9A-Fa-f]{16}$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const importIdSchema = z
  .string()
  .trim()
  .refine(
    (v) => IMPORT_ID_RE.test(v) || UUID_RE.test(v),
    "Invalid importId format. Expected an import ID returned by bulk_import_orders (for example 'IMP-0123456789ABCDEF') or a UUID.",
  );

/** Strips control characters/newlines and truncates untrusted CSV cell snippets before storing in error reasons. */
export function sanitizeErrorSnippet(raw: string, maxLen = 48): string {
  const cleaned = raw.replace(/[\u0000-\u001F\u007F]+/g, " ").trim();
  if (cleaned.length <= maxLen) {
    return cleaned;
  }
  return `${cleaned.slice(0, maxLen - 3)}...`;
}

const HEADER_ALIASES: Record<
  string,
  "customerId" | "orderDate" | "status" | "productId" | "quantity" | "unitPrice"
> = {
  customer_id: "customerId",
  customerid: "customerId",
  order_date: "orderDate",
  orderdate: "orderDate",
  status: "status",
  product_id: "productId",
  productid: "productId",
  quantity: "quantity",
  qty: "quantity",
  unit_price: "unitPrice",
  unitprice: "unitPrice",
};

const REQUIRED_CSV_FIELDS = [
  "customerId",
  "orderDate",
  "productId",
  "quantity",
] as const;

export const queuedOrderRowSchema = z.object({
  rowNumber: z.number().int().positive(),
  customerId: z.string(),
  orderDate: z.string(),
  status: z.string(),
  productId: z.string(),
  quantity: z.string(),
  unitPrice: z.string(),
  rawError: z.string().optional(),
});

export type QueuedOrderRow = z.infer<typeof queuedOrderRowSchema>;

export interface ParsedCsvImport {
  rows: QueuedOrderRow[];
  totalRows: number;
}

/**
 * Parses RFC-4180 CSV text, validating header columns and size/row limits cleanly.
 * Row-level field/reference validation runs asynchronously in the queue consumer so
 * valid rows succeed while bad rows are recorded with per-row error reasons.
 */
export function parseOrderImportCsv(rawCsv: string): ParsedCsvImport {
  if (typeof rawCsv !== "string" || rawCsv.trim().length === 0) {
    throw new ToolInputError("CSV input cannot be empty.");
  }

  const normalizedText = rawCsv.replace(/^\uFEFF/, "");
  const byteLength = new TextEncoder().encode(normalizedText).byteLength;
  if (byteLength > MAX_IMPORT_CSV_BYTES) {
    throw new ToolInputError(
      `CSV payload exceeds the ${MAX_IMPORT_CSV_BYTES / 1024} KB (${MAX_IMPORT_CSV_BYTES} bytes) inline limit (got ${byteLength} bytes). Split the file into smaller chunks for now.`,
    );
  }

  const records = parseCsvRecords(normalizedText);
  if (records.length === 0) {
    throw new ToolInputError(
      "CSV input must include a header row and at least one data row.",
    );
  }

  const headerCells = records[0]!;
  if (headerCells.length === 0 || headerCells.every((c) => c.trim() === "")) {
    throw new ToolInputError("CSV header row cannot be empty.");
  }

  type CsvField =
    | "customerId"
    | "orderDate"
    | "status"
    | "productId"
    | "quantity"
    | "unitPrice";
  const columnMap = new Map<CsvField, number>();
  const unknownHeaders: string[] = [];

  for (let i = 0; i < headerCells.length; i += 1) {
    const rawHeader = headerCells[i]!.trim();
    const key = rawHeader.toLowerCase();
    const mapped = HEADER_ALIASES[key];
    if (!mapped) {
      unknownHeaders.push(
        sanitizeErrorSnippet(rawHeader || `<column ${i + 1}>`, 32),
      );
      continue;
    }
    if (columnMap.has(mapped)) {
      throw new ToolInputError(
        `Duplicate CSV header column "${sanitizeErrorSnippet(rawHeader, 32)}". Keep each column once.`,
      );
    }
    columnMap.set(mapped, i);
  }

  if (unknownHeaders.length > 0) {
    const shown = unknownHeaders.slice(0, MAX_UNKNOWN_HEADERS_SHOWN);
    const extraCount = unknownHeaders.length - shown.length;
    const unknownList =
      extraCount > 0
        ? `${shown.join(", ")}, ... and ${extraCount} more`
        : shown.join(", ");
    throw new ToolInputError(
      `Unexpected CSV column(s): ${unknownList}. Allowed columns are customer_id, order_date, status, product_id, quantity, and optional unit_price. Company scope always comes from your signed-in session.`,
    );
  }

  const missingRequired = REQUIRED_CSV_FIELDS.filter((f) => !columnMap.has(f));
  if (missingRequired.length > 0) {
    throw new ToolInputError(
      `Missing required CSV header column(s): ${missingRequired
        .map((f) =>
          f === "customerId"
            ? "customer_id"
            : f === "orderDate"
              ? "order_date"
              : f === "productId"
                ? "product_id"
                : "quantity",
        )
        .join(", ")}. Required header: customer_id,order_date,product_id,quantity (optional: status, unit_price).`,
    );
  }

  const dataRecords = records
    .slice(1)
    .filter((cells) => !(cells.length === 1 && cells[0]!.trim() === ""));

  if (dataRecords.length === 0) {
    throw new ToolInputError(
      "CSV includes a header row but no data rows. Provide at least 1 order row.",
    );
  }

  if (dataRecords.length > MAX_IMPORT_ROWS) {
    throw new ToolInputError(
      `CSV has ${dataRecords.length} data rows, exceeding the ${MAX_IMPORT_ROWS}-row limit per call. Split the file into smaller imports.`,
    );
  }

  const expectedCols = headerCells.length;
  const rows: QueuedOrderRow[] = dataRecords.map((cells, idx) => {
    const rowNumber = idx + 1;
    if (cells.length !== expectedCols) {
      return {
        rowNumber,
        customerId: "",
        orderDate: "",
        status: "",
        productId: "",
        quantity: "",
        unitPrice: "",
        rawError: `Row ${rowNumber} has ${cells.length} column(s), expected ${expectedCols}.`,
      };
    }
    const readCol = (field: CsvField): string => {
      const colIdx = columnMap.get(field);
      return colIdx === undefined ? "" : (cells[colIdx] ?? "").trim();
    };
    const rowValues = {
      customerId: readCol("customerId"),
      orderDate: readCol("orderDate"),
      status: readCol("status"),
      productId: readCol("productId"),
      quantity: readCol("quantity"),
      unitPrice: readCol("unitPrice"),
    };
    const oversizedField = Object.values(rowValues).some(
      (v) => v.length > MAX_CSV_CELL_CHARS,
    );
    if (oversizedField) {
      return {
        rowNumber,
        customerId: "",
        orderDate: "",
        status: "",
        productId: "",
        quantity: "",
        unitPrice: "",
        rawError: `Row ${rowNumber} has a field exceeding the ${MAX_CSV_CELL_CHARS}-character limit.`,
      };
    }
    return {
      rowNumber,
      ...rowValues,
    };
  });

  return {
    rows,
    totalRows: rows.length,
  };
}

function parseCsvRecords(text: string): string[][] {
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentField = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          currentField += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        currentField += ch;
      }
      continue;
    }

    if (ch === '"') {
      if (currentField.trim().length > 0) {
        throw new ToolInputError(
          "Malformed CSV: unexpected quote inside an unquoted field.",
        );
      }
      currentField = "";
      inQuotes = true;
    } else if (ch === ",") {
      currentRow.push(currentField);
      currentField = "";
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") {
        i += 1;
      }
      currentRow.push(currentField);
      rows.push(currentRow);
      currentRow = [];
      currentField = "";
    } else if (ch === "\n") {
      currentRow.push(currentField);
      rows.push(currentRow);
      currentRow = [];
      currentField = "";
    } else {
      currentField += ch;
    }
  }

  if (inQuotes) {
    throw new ToolInputError("Malformed CSV: unclosed quoted field.");
  }

  if (currentField.length > 0 || currentRow.length > 0) {
    currentRow.push(currentField);
    rows.push(currentRow);
  }

  return rows;
}

/** Splits an array into fixed-size chunks (default 50 rows per queue message). */
export function chunkOrderImportRows(
  rows: QueuedOrderRow[],
  batchSize: number = IMPORT_BATCH_SIZE,
): QueuedOrderRow[][] {
  const chunks: QueuedOrderRow[][] = [];
  for (let i = 0; i < rows.length; i += batchSize) {
    chunks.push(rows.slice(i, i + batchSize));
  }
  return chunks;
}

/**
 * Derives a deterministic order ID from `(orgId, importId, rowNumber)` so at-least-once
 * queue retries always target the exact same `(org_id, order_id)` primary key.
 */
export async function deriveDeterministicImportOrderId(
  orgId: string,
  importId: string,
  rowNumber: number,
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${orgId}:${importId}:${rowNumber}`),
  );
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 16)
    .toUpperCase();
  return `ORD-IMP-${hex}`;
}

/**
 * Classifies whether a queue consumer error is transient and therefore safe to retry,
 * vs permanent (validation, config, or PG data/constraint/RLS SQLSTATE `22*`/`23*`/`42*`).
 * Unknown errors default to transient so the DLQ acts as a bounded backstop.
 */
export function isTransientQueueError(error: unknown): boolean {
  if (
    error instanceof ToolInputError ||
    error instanceof DbConfigError ||
    error instanceof TenantScopeError ||
    error instanceof z.ZodError
  ) {
    return false;
  }

  const errObj =
    error && typeof error === "object"
      ? (error as { code?: unknown; message?: unknown })
      : null;
  const code = typeof errObj?.code === "string" ? errObj.code : "";
  if (
    /^08/.test(code) ||
    code === "40001" ||
    code === "40P01" ||
    /^53/.test(code) ||
    code === "55P03" ||
    code === "57014" ||
    /^57P/.test(code)
  ) {
    return true;
  }
  if (/^22/.test(code) || /^23/.test(code) || /^42/.test(code)) {
    return false;
  }

  return true;
}

export type ValidatedImportRow =
  | {
      ok: true;
      rowNumber: number;
      customerId: string;
      orderDate: string;
      status: OrderStatus;
      productId: string;
      quantity: number;
      unitPrice: number | null;
    }
  | {
      ok: false;
      rowNumber: number;
      reason: string;
    };

export function validateQueuedRowShape(row: QueuedOrderRow): ValidatedImportRow {
  if (row.rawError) {
    return { ok: false, rowNumber: row.rowNumber, reason: row.rawError };
  }

  const customerParsed = tenantEntityIdSchema.safeParse(row.customerId);
  if (!customerParsed.success) {
    return {
      ok: false,
      rowNumber: row.rowNumber,
      reason: "Invalid or missing customer_id.",
    };
  }

  const dateParsed = orderDateSchema.safeParse(row.orderDate.trim());
  if (!dateParsed.success) {
    return {
      ok: false,
      rowNumber: row.rowNumber,
      reason:
        dateParsed.error.issues[0]?.message ??
        "Invalid order_date (must be YYYY-MM-DD between 2000-01-01 and 2099-12-31).",
    };
  }

  const normalizedStatus = row.status.trim().toLowerCase() || "pending";
  if (!(ORDER_STATUSES as readonly string[]).includes(normalizedStatus)) {
    return {
      ok: false,
      rowNumber: row.rowNumber,
      reason: `Invalid order status "${sanitizeErrorSnippet(row.status)}". Allowed: ${ORDER_STATUSES.join(", ")}.`,
    };
  }

  const productParsed = tenantEntityIdSchema.safeParse(row.productId);
  if (!productParsed.success) {
    return {
      ok: false,
      rowNumber: row.rowNumber,
      reason: "Invalid or missing product_id.",
    };
  }

  const qtyTrimmed = row.quantity.trim();
  if (!/^\d+$/.test(qtyTrimmed)) {
    return {
      ok: false,
      rowNumber: row.rowNumber,
      reason: `Invalid quantity "${sanitizeErrorSnippet(qtyTrimmed) || "<empty>"}": must be a positive integer (1–10,000).`,
    };
  }
  const quantity = Number(qtyTrimmed);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10_000) {
    return {
      ok: false,
      rowNumber: row.rowNumber,
      reason: `Quantity ${sanitizeErrorSnippet(qtyTrimmed)} out of range (must be between 1 and 10,000).`,
    };
  }

  let unitPrice: number | null = null;
  const priceTrimmed = row.unitPrice.trim();
  if (priceTrimmed.length > 0) {
    const parsedPrice = Number(priceTrimmed);
    const roundedPrice = Number.isFinite(parsedPrice)
      ? Number(parsedPrice.toFixed(2))
      : NaN;
    if (
      !Number.isFinite(roundedPrice) ||
      roundedPrice <= 0 ||
      roundedPrice > 1_000_000
    ) {
      return {
        ok: false,
        rowNumber: row.rowNumber,
        reason: `Invalid unit_price "${sanitizeErrorSnippet(priceTrimmed)}": must round to > 0.00 and <= 1,000,000.00.`,
      };
    }
    unitPrice = roundedPrice;
  }

  return {
    ok: true,
    rowNumber: row.rowNumber,
    customerId: customerParsed.data,
    orderDate: dateParsed.data,
    status: normalizedStatus as OrderStatus,
    productId: productParsed.data,
    quantity,
    unitPrice,
  };
}
