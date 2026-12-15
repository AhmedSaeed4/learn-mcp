import { z } from "zod";
import type { InventoryRole } from "../access/rules";
import {
  QTY_DB_SCALE,
  parsePkrToPaisa,
  parseUnitQuantityMillis,
} from "../inventory/money";

export const CSV_IMPORT_BATCH_SIZE = 25;
export const MAX_INVENTORY_CSV_BYTES = 256 * 1024;
export const MAX_INVENTORY_CSV_ROWS = 500;
export const MAX_INVENTORY_CSV_CELL_CHARS = 240;
export const MAX_PREVIEW_ERRORS_SHOWN = 25;
export const CSV_PREVIEW_TTL_SECONDS = 900;

export const SAMPLE_INVENTORY_CSV_EXAMPLE = [
  "sku,product_name,category_code,unit_code,decimal_places,opening_qty,min_qty,supplier_code,agreed_unit_price_pkr",
  'FLR-20KG,"Fine Flour, 20kg Bag",STAPLES,BAG,0,40,15,SUP-FLOUR,2400.00',
  'RICE-5KG,"Basmati ""Super"" Rice 5kg",STAPLES,BAG,0,25,10,,',
].join("\n");

export const CSV_COLUMN_GUIDE =
  "Required columns: sku, product_name (or name), category_code (or category), unit_code (or unit), opening_qty (or qty). " +
  "Optional columns: decimal_places (0-3), min_qty (default 0), and manager-only supplier_code + agreed_unit_price_pkr. " +
  "Supervisors must omit supplier_code and agreed_unit_price_pkr. UTF-8 BOM, CRLF/LF, quoted commas, and doubled quotes (\"\") are supported.";

const IMPORT_ID_RE = /^IMP-[A-Za-z0-9_-]{8,64}$/;
const PREVIEW_ID_RE = /^PRV-[A-Za-z0-9_-]{8,64}$/;

export const csvImportIdSchema = z
  .string()
  .trim()
  .refine(
    (v) => IMPORT_ID_RE.test(v),
    "Invalid importId format (expected 'IMP-...').",
  );

export const csvPreviewIdSchema = z
  .string()
  .trim()
  .refine(
    (v) => PREVIEW_ID_RE.test(v),
    "Invalid previewId format (expected 'PRV-...').",
  );

export type CsvColumnField =
  | "sku"
  | "productName"
  | "categoryCode"
  | "unitCode"
  | "decimalPlaces"
  | "openingQty"
  | "minQty"
  | "supplierCode"
  | "agreedUnitPricePkr";

const HEADER_ALIASES: Record<string, CsvColumnField> = {
  sku: "sku",
  product_sku: "sku",
  product_name: "productName",
  productname: "productName",
  name: "productName",
  category_code: "categoryCode",
  categorycode: "categoryCode",
  category: "categoryCode",
  unit_code: "unitCode",
  unitcode: "unitCode",
  unit: "unitCode",
  decimal_places: "decimalPlaces",
  decimalplaces: "decimalPlaces",
  decimals: "decimalPlaces",
  opening_qty: "openingQty",
  openingqty: "openingQty",
  opening_balance: "openingQty",
  openingbalance: "openingQty",
  qty: "openingQty",
  quantity: "openingQty",
  min_qty: "minQty",
  minqty: "minQty",
  minimum_qty: "minQty",
  minimumqty: "minQty",
  supplier_code: "supplierCode",
  suppliercode: "supplierCode",
  supplier: "supplierCode",
  agreed_unit_price_pkr: "agreedUnitPricePkr",
  agreedunitpricepkr: "agreedUnitPricePkr",
  unit_price_pkr: "agreedUnitPricePkr",
  purchase_price_pkr: "agreedUnitPricePkr",
};

const REQUIRED_FIELDS: readonly CsvColumnField[] = [
  "sku",
  "productName",
  "categoryCode",
  "unitCode",
  "openingQty",
];

const SKU_RE = /^[A-Z0-9][A-Z0-9_-]{0,47}$/;
const CODE_RE = /^[A-Z0-9][A-Z0-9_-]{0,31}$/;

export const validatedInventoryCsvRowSchema = z.object({
  rowNumber: z.number().int().min(2),
  sku: z.string().min(1).max(48),
  productName: z.string().min(1).max(160),
  categoryCode: z.string().min(1).max(32),
  unitCode: z.string().min(1).max(16),
  decimalPlaces: z.number().int().min(0).max(QTY_DB_SCALE),
  openingQty: z.number().nonnegative(),
  minQty: z.number().nonnegative(),
  supplierCode: z.string().min(1).max(32).nullable(),
  agreedUnitPricePkr: z.number().nonnegative().nullable(),
});

export type ValidatedInventoryCsvRow = z.infer<
  typeof validatedInventoryCsvRowSchema
>;

export interface CsvRowIssue {
  rowNumber: number;
  sku: string | null;
  reason: string;
}

export interface ParsedInventoryCsvPreview {
  totalRows: number;
  validRows: ValidatedInventoryCsvRow[];
  issues: CsvRowIssue[];
  csvSha256: string;
}

/** Strips control characters and truncates untrusted text before placing into safe error messages. */
export function sanitizeCsvMessageText(raw: string, maxLen = 64): string {
  const cleaned = raw.replace(/[\u0000-\u001F\u007F]+/g, " ").trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLen - 3))}...`;
}

/** Computes lowercase hex SHA-256 of normalized CSV text (UTF-8 BOM stripped, CRLF normalized). */
export async function computeCsvSha256(rawCsv: string): Promise<string> {
  const normalized = normalizeCsvText(rawCsv);
  const bytes = new TextEncoder().encode(normalized);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function normalizeCsvText(rawCsv: string): string {
  return rawCsv.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function parseRfc4180Records(
  text: string,
): { ok: true; records: Array<{ rowNumber: number; cells: string[] }> } | { ok: false; issue: CsvRowIssue } {
  const records: Array<{ rowNumber: number; cells: string[] }> = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  let fieldStart = true;
  let recordStartRow = 1;
  let currentLine = 1;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
          fieldStart = false;
        }
      } else {
        if (ch === "\n") currentLine += 1;
        cell += ch;
      }
      if (cell.length > MAX_INVENTORY_CSV_CELL_CHARS) {
        return {
          ok: false,
          issue: {
            rowNumber: recordStartRow,
            sku: null,
            reason: `A cell exceeds ${MAX_INVENTORY_CSV_CELL_CHARS} characters.`,
          },
        };
      }
      continue;
    }

    if (ch === '"') {
      if (!fieldStart) {
        return {
          ok: false,
          issue: {
            rowNumber: recordStartRow,
            sku: null,
            reason: "Unexpected quote inside unquoted CSV field.",
          },
        };
      }
      inQuotes = true;
      fieldStart = false;
      continue;
    }

    if (ch === ",") {
      row.push(cell);
      cell = "";
      fieldStart = true;
      continue;
    }

    if (ch === "\n") {
      row.push(cell);
      const isTrailingEmptyLine =
        i === text.length - 1 && row.length === 1 && row[0] === "";
      if (!isTrailingEmptyLine) {
        records.push({ rowNumber: recordStartRow, cells: row });
      }
      row = [];
      cell = "";
      fieldStart = true;
      currentLine += 1;
      recordStartRow = currentLine;
      continue;
    }

    fieldStart = false;
    cell += ch;
    if (cell.length > MAX_INVENTORY_CSV_CELL_CHARS) {
      return {
        ok: false,
        issue: {
          rowNumber: recordStartRow,
          sku: null,
          reason: `A cell exceeds ${MAX_INVENTORY_CSV_CELL_CHARS} characters.`,
        },
      };
    }
  }

  if (inQuotes) {
    return {
      ok: false,
      issue: {
        rowNumber: recordStartRow,
        sku: null,
        reason: "Unclosed double quote in CSV record.",
      },
    };
  }

  if (row.length > 0 || cell.length > 0) {
    row.push(cell);
    records.push({ rowNumber: recordStartRow, cells: row });
  }

  return { ok: true, records };
}

function defaultDecimalPlacesForUnit(unitCode: string): number {
  const upper = unitCode.trim().toUpperCase();
  return upper === "KG" || upper === "LTR" || upper === "L" || upper === "G"
    ? 3
    : 0;
}

/**
 * Parses and syntactically validates an inventory opening-balance CSV for Stockroom Inventory.
 * Performs strict header checks, size caps, normalized SKU deduplication, decimal precision,
 * negative checks, and manager-only supplier column enforcement without modifying any data.
 */
export async function parseInventoryCsv(input: {
  rawCsv: string;
  role: InventoryRole;
}): Promise<ParsedInventoryCsvPreview> {
  if (typeof input.rawCsv !== "string" || input.rawCsv.trim().length === 0) {
    return {
      totalRows: 0,
      validRows: [],
      issues: [{ rowNumber: 1, sku: null, reason: "CSV input cannot be empty." }],
      csvSha256: await computeCsvSha256(""),
    };
  }

  const normalized = normalizeCsvText(input.rawCsv);
  const byteLength = new TextEncoder().encode(normalized).byteLength;
  const csvSha256 = await computeCsvSha256(normalized);

  if (byteLength > MAX_INVENTORY_CSV_BYTES) {
    return {
      totalRows: 0,
      validRows: [],
      issues: [
        {
          rowNumber: 1,
          sku: null,
          reason: `CSV exceeds the ${MAX_INVENTORY_CSV_BYTES / 1024} KB inline limit (${byteLength} bytes). Split into smaller files.`,
        },
      ],
      csvSha256,
    };
  }

  const parsed = parseRfc4180Records(normalized);
  if (!parsed.ok) {
    return {
      totalRows: 0,
      validRows: [],
      issues: [parsed.issue],
      csvSha256,
    };
  }

  const nonEmptyRecords = parsed.records.filter(
    (rec) => !rec.cells.every((c) => c.trim() === ""),
  );
  if (nonEmptyRecords.length < 2) {
    return {
      totalRows: 0,
      validRows: [],
      issues: [
        {
          rowNumber: 1,
          sku: null,
          reason: "CSV must include a header row and at least one data row.",
        },
      ],
      csvSha256,
    };
  }

  const headerRecord = nonEmptyRecords[0]!;
  const columnMap = new Map<CsvColumnField, number>();
  const issues: CsvRowIssue[] = [];

  for (let colIdx = 0; colIdx < headerRecord.cells.length; colIdx++) {
    const rawHeader = headerRecord.cells[colIdx]!.trim().toLowerCase();
    if (!rawHeader) {
      issues.push({
        rowNumber: headerRecord.rowNumber,
        sku: null,
        reason: `Column ${colIdx + 1} header cannot be empty.`,
      });
      continue;
    }
    const mapped = HEADER_ALIASES[rawHeader];
    if (!mapped) {
      issues.push({
        rowNumber: headerRecord.rowNumber,
        sku: null,
        reason: `Unsupported CSV column "${sanitizeCsvMessageText(rawHeader, 32)}".`,
      });
      continue;
    }
    if (columnMap.has(mapped)) {
      issues.push({
        rowNumber: headerRecord.rowNumber,
        sku: null,
        reason: `Duplicate column for ${mapped}.`,
      });
      continue;
    }
    columnMap.set(mapped, colIdx);
  }

  for (const required of REQUIRED_FIELDS) {
    if (!columnMap.has(required)) {
      issues.push({
        rowNumber: headerRecord.rowNumber,
        sku: null,
        reason: `Missing required CSV column "${required}".`,
      });
    }
  }

  const dataRecords = nonEmptyRecords.slice(1);
  if (dataRecords.length > MAX_INVENTORY_CSV_ROWS) {
    issues.push({
      rowNumber: 1,
      sku: null,
      reason: `CSV has ${dataRecords.length} data rows, exceeding the maximum of ${MAX_INVENTORY_CSV_ROWS} rows per import.`,
    });
  }

  if (issues.length > 0) {
    return {
      totalRows: dataRecords.length,
      validRows: [],
      issues: issues.slice(0, MAX_PREVIEW_ERRORS_SHOWN),
      csvSha256,
    };
  }

  const expectedCols = headerRecord.cells.length;
  const seenSkus = new Map<string, number>();
  const validRows: ValidatedInventoryCsvRow[] = [];

  for (const rec of dataRecords) {
    if (rec.cells.length !== expectedCols) {
      issues.push({
        rowNumber: rec.rowNumber,
        sku: null,
        reason: `Malformed row: expected ${expectedCols} column(s), found ${rec.cells.length}.`,
      });
      continue;
    }

    const getCell = (field: CsvColumnField): string => {
      const idx = columnMap.get(field);
      return idx === undefined ? "" : (rec.cells[idx] ?? "").trim();
    };

    const rawSku = getCell("sku").toUpperCase();
    const safeSku = rawSku ? sanitizeCsvMessageText(rawSku, 48) : null;
    if (!rawSku || !SKU_RE.test(rawSku)) {
      issues.push({
        rowNumber: rec.rowNumber,
        sku: safeSku,
        reason:
          "Invalid sku (must be 1-48 uppercase alphanumeric characters, '_' or '-').",
      });
      continue;
    }

    const firstSeenRow = seenSkus.get(rawSku);
    if (firstSeenRow !== undefined) {
      issues.push({
        rowNumber: rec.rowNumber,
        sku: rawSku,
        reason: `Duplicate normalized SKU "${rawSku}" (first seen at row ${firstSeenRow}).`,
      });
      continue;
    }
    seenSkus.set(rawSku, rec.rowNumber);

    const productName = getCell("productName").replace(/[\u0000-\u001F\u007F]+/g, " ");
    if (!productName || productName.length > 160) {
      issues.push({
        rowNumber: rec.rowNumber,
        sku: rawSku,
        reason: "product_name is required and must be at most 160 characters.",
      });
      continue;
    }

    const categoryCode = getCell("categoryCode").toUpperCase();
    if (!categoryCode || !CODE_RE.test(categoryCode)) {
      issues.push({
        rowNumber: rec.rowNumber,
        sku: rawSku,
        reason:
          "Invalid category_code (must be 1-32 alphanumeric characters, '_' or '-').",
      });
      continue;
    }

    const unitCode = getCell("unitCode").toUpperCase();
    if (!unitCode || !/^[A-Z0-9_-]{1,16}$/.test(unitCode)) {
      issues.push({
        rowNumber: rec.rowNumber,
        sku: rawSku,
        reason: "Invalid unit_code (must be 1-16 uppercase characters).",
      });
      continue;
    }

    const rawDecimals = getCell("decimalPlaces");
    let decimalPlaces: number;
    if (!rawDecimals) {
      decimalPlaces = defaultDecimalPlacesForUnit(unitCode);
    } else if (!/^[0-3]$/.test(rawDecimals)) {
      issues.push({
        rowNumber: rec.rowNumber,
        sku: rawSku,
        reason: `decimal_places must be an integer 0-3 (got "${sanitizeCsvMessageText(rawDecimals, 16)}").`,
      });
      continue;
    } else {
      decimalPlaces = Number(rawDecimals);
    }

    const rawOpeningQty = getCell("openingQty");
    let openingQty: number;
    try {
      const millis = parseUnitQuantityMillis(rawOpeningQty, decimalPlaces, "opening_qty");
      if (millis < 0n) {
        throw new Error("opening_qty cannot be negative.");
      }
      openingQty = Number(rawOpeningQty);
    } catch (err) {
      issues.push({
        rowNumber: rec.rowNumber,
        sku: rawSku,
        reason: err instanceof Error ? err.message : "Invalid opening_qty.",
      });
      continue;
    }

    const rawMinQty = getCell("minQty");
    let minQty = 0;
    if (rawMinQty !== "") {
      try {
        const minMillis = parseUnitQuantityMillis(rawMinQty, decimalPlaces, "min_qty");
        if (minMillis < 0n) {
          throw new Error("min_qty cannot be negative.");
        }
        minQty = Number(rawMinQty);
      } catch (err) {
        issues.push({
          rowNumber: rec.rowNumber,
          sku: rawSku,
          reason: err instanceof Error ? err.message : "Invalid min_qty.",
        });
        continue;
      }
    }

    const rawSupplierCode = getCell("supplierCode").toUpperCase();
    const rawPrice = getCell("agreedUnitPricePkr");

    if (rawSupplierCode || rawPrice) {
      if (input.role !== "manager") {
        issues.push({
          rowNumber: rec.rowNumber,
          sku: rawSku,
          reason:
            "Supplier catalog and agreed_unit_price_pkr columns are manager-only; omit them or ask a manager to import.",
        });
        continue;
      }
      if (!rawSupplierCode || !rawPrice) {
        issues.push({
          rowNumber: rec.rowNumber,
          sku: rawSku,
          reason:
            "Provide both supplier_code and agreed_unit_price_pkr together, or leave both empty.",
        });
        continue;
      }
      if (!CODE_RE.test(rawSupplierCode)) {
        issues.push({
          rowNumber: rec.rowNumber,
          sku: rawSku,
          reason: "Invalid supplier_code format.",
        });
        continue;
      }
      try {
        const paisa = parsePkrToPaisa(rawPrice, "agreed_unit_price_pkr");
        if (paisa <= 0n) {
          throw new Error("agreed_unit_price_pkr must be positive.");
        }
      } catch (err) {
        issues.push({
          rowNumber: rec.rowNumber,
          sku: rawSku,
          reason:
            err instanceof Error ? err.message : "Invalid agreed_unit_price_pkr.",
        });
        continue;
      }
    }

    validRows.push({
      rowNumber: rec.rowNumber,
      sku: rawSku,
      productName,
      categoryCode,
      unitCode,
      decimalPlaces,
      openingQty,
      minQty,
      supplierCode: rawSupplierCode || null,
      agreedUnitPricePkr: rawPrice ? Number(rawPrice) : null,
    });
  }

  return {
    totalRows: dataRecords.length,
    validRows,
    issues,
    csvSha256,
  };
}

export function chunkInventoryCsvRows<T>(
  rows: readonly T[],
  batchSize = CSV_IMPORT_BATCH_SIZE,
): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < rows.length; i += batchSize) {
    chunks.push(rows.slice(i, i + batchSize));
  }
  return chunks;
}
