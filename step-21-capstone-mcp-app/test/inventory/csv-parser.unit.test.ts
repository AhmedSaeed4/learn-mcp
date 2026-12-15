import { describe, expect, it } from "vitest";
import {
  CSV_COLUMN_GUIDE,
  CSV_IMPORT_BATCH_SIZE,
  SAMPLE_INVENTORY_CSV_EXAMPLE,
  chunkInventoryCsvRows,
  computeCsvSha256,
  parseInventoryCsv,
} from "../../src/queues/csv";

describe("Pure-Node CSV parser & batching unit checks", () => {
  it("parses the documented sample example (BOM, CRLF, quoted commas, doubled quotes)", async () => {
    const withBomCrlf = `\uFEFF${SAMPLE_INVENTORY_CSV_EXAMPLE.replace(/\n/g, "\r\n")}`;
    const parsed = await parseInventoryCsv({ rawCsv: withBomCrlf, role: "manager" });
    expect(parsed.issues).toHaveLength(0);
    expect(parsed.validRows).toHaveLength(2);
    expect(parsed.validRows[0]?.productName).toBe("Fine Flour, 20kg Bag");
    expect(parsed.validRows[1]?.productName).toBe('Basmati "Super" Rice 5kg');
    expect(CSV_COLUMN_GUIDE).toContain("manager-only");

    const sha = await computeCsvSha256(withBomCrlf);
    expect(sha).toBe(parsed.csvSha256);
    expect(sha).toMatch(/^[0-9a-f]{64}$/);
  });

  it("validates 350 rows cleanly and chunks into deterministic 25-row batches", async () => {
    const header =
      "sku,product_name,category_code,unit_code,decimal_places,opening_qty,min_qty,supplier_code,agreed_unit_price_pkr";
    const rows = [header];
    for (let i = 1; i <= 350; i += 1) {
      rows.push(`SKU-${String(i).padStart(4, "0")},Product ${i},STAPLES,BAG,0,${i + 5},5,,`);
    }
    const parsed = await parseInventoryCsv({ rawCsv: rows.join("\n"), role: "supervisor" });
    expect(parsed.issues).toHaveLength(0);
    expect(parsed.totalRows).toBe(350);
    expect(parsed.validRows).toHaveLength(350);

    const batches = chunkInventoryCsvRows(parsed.validRows, CSV_IMPORT_BATCH_SIZE);
    expect(batches).toHaveLength(14);
    expect(batches[0]).toHaveLength(25);
    expect(batches[13]).toHaveLength(25);
  });

  it("blocks supervisor-submitted supplier catalog/price columns and duplicate SKUs", async () => {
    const csv = [
      "sku,product_name,category_code,unit_code,decimal_places,opening_qty,min_qty,supplier_code,agreed_unit_price_pkr",
      "flr-20kg,Flour One,STAPLES,BAG,0,10,2,SUP-A,2400",
      "FLR-20KG,Flour Two,STAPLES,BAG,0,5,1,,",
      "NEG-1,Bad Qty,STAPLES,BAG,0,-3,1,,",
    ].join("\n");
    const parsed = await parseInventoryCsv({ rawCsv: csv, role: "supervisor" });
    expect(parsed.issues.length).toBeGreaterThanOrEqual(3);
    expect(parsed.issues.some((i) => i.rowNumber === 2 && /manager/i.test(i.reason))).toBe(true);
    expect(parsed.issues.some((i) => i.rowNumber === 3 && /duplicate/i.test(i.reason))).toBe(true);
    expect(parsed.issues.some((i) => i.rowNumber === 4)).toBe(true);
  });
});
