import { describe, expect, it } from "vitest";
import type { PgClientLike } from "../../src/db/client";
import {
  CSV_COLUMN_GUIDE,
  SAMPLE_INVENTORY_CSV_EXAMPLE,
  chunkInventoryCsvRows,
  computeCsvSha256,
  parseInventoryCsv,
} from "../../src/queues/csv";
import {
  applyCsvImportBatchInDb,
  buildCsvQueueMessages,
  createCsvImportJobAndBatchesInDb,
  getCsvImportStatusFromDb,
  loadCsvPreviewForStart,
  markCsvImportBatchTerminalFailureInDb,
  markCsvImportDispatchedInDb,
  markCsvImportEnqueueFailedInDb,
  previewInventoryCsvInDb,
} from "../../src/queues/imports";

function createFakeCsvTx() {
  const units = new Map<string, number>([
    ["BAG", 0],
    ["KG", 3],
  ]);
  const categories = new Map<string, { id: string; code: string }>([
    ["STAPLES", { id: "cat_staples", code: "STAPLES" }],
  ]);
  const products = new Map<
    string,
    { product_id: string; sku: string; name: string; unit_code: string; category_id: string; active: boolean }
  >();
  const suppliers = new Map<string, { supplier_id: string; code: string; active: boolean }>([
    ["SUP-FLOUR", { supplier_id: "sup_flour", code: "SUP-FLOUR", active: true }],
  ]);
  const supplierProducts = new Map<string, { agreed_unit_price_pkr: string; active: boolean }>();
  const stock = new Map<string, { qty_on_hand: string; min_qty: string }>();
  const movementProductsByWh = new Set<string>();
  const movements: Array<{ idempotency_key: string; qty_delta: string; reference_type: string }> = [];
  const minAudits: Array<{ audit_id: string; min_qty_after: string }> = [];
  const previews = new Map<string, Record<string, unknown>>();
  const imports = new Map<string, Record<string, unknown>>();
  const batches = new Map<string, Record<string, unknown>>();
  const failures = new Map<string, Record<string, unknown>>();

  const tx = {
    stock,
    movements,
    minAudits,
    previews,
    imports,
    batches,
    failures,
    async query(sql: string, params: unknown[] = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      if (normalized.startsWith("SAVEPOINT") || normalized.startsWith("RELEASE SAVEPOINT")) {
        return { rows: [], rowCount: 0 };
      }
      if (normalized.startsWith("ROLLBACK TO SAVEPOINT")) {
        return { rows: [], rowCount: 0 };
      }
      if (normalized.includes("FROM public.units")) {
        if (normalized.includes("WHERE org_id = $1 AND unit_code = $2")) {
          const d = units.get(String(params[1]).toUpperCase());
          return { rows: d !== undefined ? [{ decimal_places: d }] : [], rowCount: d !== undefined ? 1 : 0 };
        }
        return {
          rows: [...units.entries()].map(([unit_code, decimal_places]) => ({ unit_code, decimal_places })),
          rowCount: units.size,
        };
      }
      if (normalized.startsWith("INSERT INTO public.units")) {
        units.set(String(params[1]).toUpperCase(), Number(params[3]));
        return { rows: [], rowCount: 1 };
      }
      if (normalized.includes("FROM public.categories")) {
        if (normalized.includes("AND code = $2")) {
          const hit = categories.get(String(params[1]).toUpperCase());
          return { rows: hit ? [{ category_id: hit.id }] : [], rowCount: hit ? 1 : 0 };
        }
        return {
          rows: [...categories.values()].map((c) => ({ category_id: c.id, code: c.code })),
          rowCount: categories.size,
        };
      }
      if (normalized.startsWith("INSERT INTO public.categories")) {
        const code = String(params[2]).toUpperCase();
        if (!categories.has(code)) {
          categories.set(code, { id: String(params[1]), code });
        }
        return { rows: [], rowCount: 1 };
      }
      if (normalized.includes("FROM public.products")) {
        if (normalized.includes("UPPER(sku) = UPPER($2)")) {
          const hit = products.get(String(params[1]).toUpperCase());
          return { rows: hit ? [hit] : [], rowCount: hit ? 1 : 0 };
        }
        return { rows: [...products.values()], rowCount: products.size };
      }
      if (normalized.startsWith("INSERT INTO public.products")) {
        const sku = String(params[2]).toUpperCase();
        products.set(sku, {
          product_id: String(params[1]),
          sku,
          name: String(params[3]),
          category_id: String(params[4]),
          unit_code: String(params[5]),
          active: true,
        });
        return { rows: [], rowCount: 1 };
      }
      if (normalized.includes("FROM public.suppliers")) {
        if (normalized.includes("UPPER(code) = UPPER($2)")) {
          const hit = suppliers.get(String(params[1]).toUpperCase());
          return { rows: hit ? [hit] : [], rowCount: hit ? 1 : 0 };
        }
        return { rows: [...suppliers.values()], rowCount: suppliers.size };
      }
      if (normalized.includes("FROM public.supplier_products")) {
        if (normalized.includes("AND supplier_id = $2")) {
          const hit = supplierProducts.get(`${params[1]}:${params[2]}`);
          return { rows: hit ? [hit] : [], rowCount: hit ? 1 : 0 };
        }
        return {
          rows: [...supplierProducts.entries()].map(([k, v]) => {
            const [supplier_id, product_id] = k.split(":");
            return { supplier_id, product_id, ...v };
          }),
          rowCount: supplierProducts.size,
        };
      }
      if (normalized.startsWith("INSERT INTO public.supplier_products")) {
        supplierProducts.set(`${params[1]}:${params[2]}`, {
          agreed_unit_price_pkr: String(params[3]),
          active: true,
        });
        return { rows: [], rowCount: 1 };
      }
      if (normalized.includes("FROM public.warehouse_stock")) {
        if (normalized.includes("AND product_id = $3")) {
          const hit = stock.get(`${params[1]}:${params[2]}`);
          return { rows: hit ? [{ found: 1 }] : [], rowCount: hit ? 1 : 0 };
        }
        const whId = String(params[1]);
        const rows = [...stock.keys()]
          .filter((k) => k.startsWith(`${whId}:`))
          .map((k) => ({ product_id: k.split(":")[1]! }));
        return { rows, rowCount: rows.length };
      }
      if (normalized.startsWith("INSERT INTO public.warehouse_stock")) {
        stock.set(`${params[1]}:${params[2]}`, {
          qty_on_hand: String(params[3]),
          min_qty: String(params[4]),
        });
        return { rows: [], rowCount: 1 };
      }
      if (normalized.includes("FROM public.stock_movements")) {
        if (normalized.includes("AND product_id = $3")) {
          const found = movementProductsByWh.has(`${params[1]}:${params[2]}`);
          return { rows: found ? [{ found: 1 }] : [], rowCount: found ? 1 : 0 };
        }
        const whId = String(params[1]);
        const rows = [...movementProductsByWh]
          .filter((k) => k.startsWith(`${whId}:`))
          .map((k) => ({ product_id: k.split(":")[1]! }));
        return { rows, rowCount: rows.length };
      }
      if (normalized.startsWith("INSERT INTO public.stock_movements")) {
        const key = String(params[10]);
        if (movements.some((m) => m.idempotency_key === key)) {
          throw new Error("duplicate idempotency_key");
        }
        movements.push({
          idempotency_key: key,
          qty_delta: String(params[4]),
          reference_type: "csv_import",
        });
        movementProductsByWh.add(`${params[2]}:${params[3]}`);
        return { rows: [], rowCount: 1 };
      }
      if (normalized.startsWith("INSERT INTO public.warehouse_minimum_audit")) {
        minAudits.push({ audit_id: String(params[1]), min_qty_after: String(params[4]) });
        return { rows: [], rowCount: 1 };
      }
      if (normalized.startsWith("DELETE FROM public.inventory_csv_previews")) {
        return { rows: [], rowCount: 0 };
      }
      if (normalized.startsWith("INSERT INTO public.inventory_csv_previews")) {
        previews.set(String(params[1]), {
          preview_id: params[1],
          warehouse_id: params[2],
          created_by: params[3],
          created_by_membership_id: params[4],
          created_role: params[5],
          csv_sha256: params[6],
          total_rows: params[7],
          valid_rows_json: JSON.parse(String(params[8])),
          expires_at: params[9],
          consumed_at: null,
          consumed_import_id: null,
        });
        return { rows: [], rowCount: 1 };
      }
      if (normalized.includes("FROM public.inventory_csv_previews")) {
        const hit = previews.get(String(params[1]));
        return { rows: hit ? [hit] : [], rowCount: hit ? 1 : 0 };
      }
      if (normalized.startsWith("UPDATE public.inventory_csv_previews")) {
        const hit = previews.get(String(params[1]));
        if (hit) {
          hit.consumed_at = new Date().toISOString();
          hit.consumed_import_id = params[2];
        }
        return { rows: [], rowCount: hit ? 1 : 0 };
      }
      if (normalized.includes("FROM public.inventory_csv_imports")) {
        if (normalized.includes("AND csv_sha256 = $3")) {
          const hit = [...imports.values()].find(
            (r) =>
              r.warehouse_id === params[1] &&
              r.csv_sha256 === params[2] &&
              ["queued", "processing", "completed", "completed_with_errors"].includes(
                String(r.status),
              ),
          );
          return { rows: hit ? [hit] : [], rowCount: hit ? 1 : 0 };
        }
        if (normalized.includes("AND idempotency_key = $2")) {
          const hit = [...imports.values()].find((r) => r.idempotency_key === params[1]);
          return { rows: hit ? [hit] : [], rowCount: hit ? 1 : 0 };
        }
        const hit = imports.get(String(params[1]));
        return {
          rows: hit ? [{ ...hit, warehouse_code: "WH-LHR-1" }] : [],
          rowCount: hit ? 1 : 0,
        };
      }
      if (normalized.startsWith("INSERT INTO public.inventory_csv_imports")) {
        imports.set(String(params[1]), {
          import_id: params[1],
          preview_id: params[2],
          warehouse_id: params[3],
          csv_sha256: params[4],
          idempotency_key: params[5],
          request_fingerprint: params[6],
          started_by: params[7],
          started_by_membership_id: params[8],
          started_role: params[9],
          status: "queued",
          total_rows: params[10],
          batches_total: params[11],
          applied_rows: 0,
          failed_rows: 0,
          refused_reason: null,
          created_at: new Date().toISOString(),
          completed_at: null,
        });
        return { rows: [], rowCount: 1 };
      }
      if (normalized.startsWith("UPDATE public.inventory_csv_imports")) {
        const hit = imports.get(String(params[1]));
        if (hit) {
          if (normalized.includes("SET queue_dispatched_at")) {
            hit.queue_dispatched_at = new Date().toISOString();
            return {rows: [hit], rowCount: 1};
          } else if (normalized.includes("SET status = 'enqueue_failed'")) {
            if (hit.status === "queued" && !hit.queue_dispatched_at) {
              hit.status = "enqueue_failed";
              hit.refused_reason = params[2];
            }
          } else if (normalized.includes("SET status = 'queued'")) {
            hit.status = "queued";
            hit.refused_reason = null;
          } else if (normalized.includes("SET refused_reason")) {
            hit.refused_reason ??= params[2];
          } else if (normalized.includes("SET applied_rows")) {
            hit.applied_rows = params[2];
            hit.failed_rows = params[3];
            hit.status = params[4];
            if (params[5]) hit.completed_at ??= new Date().toISOString();
          }
        }
        return { rows: [], rowCount: hit ? 1 : 0 };
      }
      if (normalized.startsWith("INSERT INTO public.inventory_csv_import_batches")) {
        batches.set(`${params[1]}:${params[2]}`, {
          import_id: params[1],
          batch_index: Number(params[2]),
          status: "pending",
          rows_json: JSON.parse(String(params[3])),
          row_count: params[4],
          applied_count: 0,
          failed_count: 0,
          attempts: 0,
        });
        return { rows: [], rowCount: 1 };
      }
      if (normalized.includes("FROM public.inventory_csv_import_batches")) {
        const impId = String(params[1]);
        if (normalized.includes("AND batch_index = $3")) {
          const hit = batches.get(`${impId}:${params[2]}`);
          return { rows: hit ? [hit] : [], rowCount: hit ? 1 : 0 };
        }
        if (normalized.includes("COALESCE(SUM(applied_count)")) {
          const list = [...batches.values()].filter((b) => b.import_id === impId);
          return {
            rows: [
              {
                applied_rows: String(list.reduce((s, b) => s + Number(b.applied_count), 0)),
                failed_rows: String(list.reduce((s, b) => s + Number(b.failed_count), 0)),
                total_batches: String(list.length),
                pending_batches: String(
                  list.filter((b) =>
                    ["pending", "queued", "processing", "failed"].includes(String(b.status)),
                  ).length,
                ),
                dead_letter_batches: String(list.filter((b) => b.status === "dead_lettered").length),
                refused_batches: String(list.filter((b) => b.status === "refused").length),
              },
            ],
            rowCount: 1,
          };
        }
        if (normalized.includes("FILTER (WHERE status = 'applied')")) {
          const list = [...batches.values()].filter((b) => b.import_id === impId);
          return {
            rows: [
              {
                completed_batches: String(list.filter((b) => b.status === "applied").length),
                failed_batches: String(
                  list.filter((b) => ["dead_lettered", "refused"].includes(String(b.status))).length,
                ),
                pending_batches: String(
                  list.filter((b) =>
                    ["pending", "queued", "processing", "failed"].includes(String(b.status)),
                  ).length,
                ),
              },
            ],
            rowCount: 1,
          };
        }
        const pendingList = [...batches.values()].filter(
          (b) => b.import_id === impId && ["pending", "failed"].includes(String(b.status)),
        );
        return {
          rows: pendingList.map((b) => ({ batch_index: b.batch_index })),
          rowCount: pendingList.length,
        };
      }
      if (normalized.startsWith("UPDATE public.inventory_csv_import_batches")) {
        if (normalized.includes("SET status = 'queued'")) {
          for (const b of batches.values()) {
            if (b.import_id === params[1] && b.status === "pending") b.status = "queued";
          }
          return { rows: [], rowCount: 1 };
        }
        const hit = batches.get(`${params[1]}:${params[2]}`);
        if (hit) {
          if (normalized.includes("SET status = 'processing'")) {
            hit.status = "processing";
            hit.attempts = params[3];
          } else if (normalized.includes("SET status = 'applied'")) {
            hit.status = "applied";
            hit.applied_count = params[3];
            hit.failed_count = params[4];
          } else if (normalized.includes("SET status = $4")) {
            hit.status = params[3];
            hit.applied_count = 0;
            hit.failed_count = params[4];
            hit.error_summary = params[5];
          }
        }
        return { rows: [], rowCount: hit ? 1 : 0 };
      }
      if (normalized.startsWith("INSERT INTO public.inventory_csv_import_failures")) {
        const key = `${params[1]}:${params[3]}`;
        if (!failures.has(key)) {
          failures.set(key, {
            row_number: params[3],
            sku: params[4],
            error_reason: params[5],
          });
        }
        return { rows: [], rowCount: 1 };
      }
      if (normalized.includes("FROM public.inventory_csv_import_failures")) {
        return { rows: [...failures.values()], rowCount: failures.size };
      }
      return { rows: [], rowCount: 0 };
    },
    seedExistingProduct(opts: {
      productId: string;
      sku: string;
      name: string;
      unitCode: string;
      categoryId: string;
      warehouseId?: string;
      stockQty?: string;
      hadPriorMovement?: boolean;
    }) {
      products.set(opts.sku.toUpperCase(), {
        product_id: opts.productId,
        sku: opts.sku.toUpperCase(),
        name: opts.name,
        unit_code: opts.unitCode,
        category_id: opts.categoryId,
        active: true,
      });
      if (opts.warehouseId && opts.stockQty !== undefined) {
        stock.set(`${opts.warehouseId}:${opts.productId}`, {
          qty_on_hand: opts.stockQty,
          min_qty: "5.000",
        });
      }
      if (opts.warehouseId && opts.hadPriorMovement) {
        movementProductsByWh.add(`${opts.warehouseId}:${opts.productId}`);
      }
    },
  };

  return tx;
}

describe("Stockroom Inventory CSV parser & Queue consumer logic", () => {
  it("parses UTF-8 BOM, CRLF, quoted commas, doubled quotes, and a realistic 350-row CSV into 14 batches", async () => {
    expect(CSV_COLUMN_GUIDE).toContain("sku");
    const exampleParsed = await parseInventoryCsv({
      rawCsv: `\uFEFF${SAMPLE_INVENTORY_CSV_EXAMPLE.replaceAll("\n", "\r\n")}\r\n`,
      role: "manager",
    });
    expect(exampleParsed.issues).toEqual([]);
    expect(exampleParsed.validRows).toHaveLength(2);
    expect(exampleParsed.validRows[0]?.productName).toBe("Fine Flour, 20kg Bag");
    expect(exampleParsed.validRows[1]?.productName).toBe('Basmati "Super" Rice 5kg');

    const lines = [
      "sku,product_name,category_code,unit_code,decimal_places,opening_qty,min_qty",
    ];
    for (let i = 1; i <= 350; i++) {
      const code = String(i).padStart(3, "0");
      lines.push(`SKU-${code},"Product ""Item"", ${code}",STAPLES,BAG,0,${10 + (i % 50)},5`);
    }
    const bigCsv = `\uFEFF${lines.join("\r\n")}`;
    const parsed350 = await parseInventoryCsv({ rawCsv: bigCsv, role: "supervisor" });
    expect(parsed350.totalRows).toBe(350);
    expect(parsed350.issues).toEqual([]);
    expect(parsed350.validRows).toHaveLength(350);
    expect(chunkInventoryCsvRows(parsed350.validRows)).toHaveLength(14);
    expect(await computeCsvSha256(bigCsv)).toBe(parsed350.csvSha256);
  });

  it("flags malformed rows, unclosed quotes, duplicate SKUs, precision errors, negatives, and manager-only supplier pricing", async () => {
    const badCsv = [
      "sku,product_name,category_code,unit_code,decimal_places,opening_qty,min_qty,supplier_code,agreed_unit_price_pkr",
      "FLR-20KG,Fine Flour,STAPLES,BAG,0,10,5,,",
      "flr-20kg,Duplicate SKU,STAPLES,BAG,0,5,1,,",
      "OIL-5L,Oil,STAPLES,BAG,0,2.5,1,,",
      "SUG-50KG,Sugar,STAPLES,BAG,0,-4,1,,",
      "TEA-1KG,Tea,STAPLES,BAG,0,4,1,SUP-FLOUR,500",
      "BAD-ROW,OnlySix,STAPLES,BAG,0,1",
    ].join("\n");

    const supParsed = await parseInventoryCsv({ rawCsv: badCsv, role: "supervisor" });
    expect(supParsed.issues.map((i) => i.rowNumber)).toEqual([3, 4, 5, 6, 7]);
    expect(supParsed.issues[0]?.reason).toContain("Duplicate normalized SKU");
    expect(supParsed.issues[1]?.reason).toContain("decimal");
    expect(supParsed.issues[2]?.reason).toContain("negative");
    expect(supParsed.issues[3]?.reason).toContain("manager-only");
    expect(supParsed.issues[4]?.reason).toContain("Malformed row");

    const unclosed = await parseInventoryCsv({
      rawCsv: 'sku,product_name,category_code,unit_code,opening_qty\nA1,"Unclosed',
      role: "manager",
    });
    expect(unclosed.issues[0]?.reason).toContain("Unclosed double quote");
  });

  it("blocks existing or zero-balance used stock, allows first opening balance in a second warehouse, and prevents duplicate job/replay double counting", async () => {
    const db = createFakeCsvTx();
    const tx = db as unknown as PgClientLike;

    // Seed an existing product in WH-1 whose balance is now 0 AND another used only in movement history
    db.seedExistingProduct({
      productId: "prod_zero_used",
      sku: "USED-ZERO",
      name: "Previously Used Flour",
      unitCode: "BAG",
      categoryId: "cat_staples",
      warehouseId: "wh_1",
      stockQty: "0.000",
      hadPriorMovement: true,
    });
    db.seedExistingProduct({
      productId: "prod_wh2_only",
      sku: "MOVE-TO-WH1",
      name: "Existing Product New Warehouse",
      unitCode: "BAG",
      categoryId: "cat_staples",
      warehouseId: "wh_2",
      stockQty: "12.000",
    });

    // Attempt to import USED-ZERO into WH-1 -> MUST reject even though balance is 0!
    const blockedCsv = [
      "sku,product_name,category_code,unit_code,decimal_places,opening_qty,min_qty",
      "USED-ZERO,Previously Used Flour,STAPLES,BAG,0,25,5",
    ].join("\n");
    const blockedPreview = await previewInventoryCsvInDb(tx, {
      orgId: "org_a",
      warehouseId: "wh_1",
      warehouseCode: "WH-LHR-1",
      actorUserId: "u_mgr",
      actorMembershipId: "mem_mgr",
      actorRole: "manager",
      parsed: await parseInventoryCsv({ rawCsv: blockedCsv, role: "manager" }),
    });
    expect(blockedPreview.canStartImport).toBe(false);
    expect(blockedPreview.issues[0]?.reason).toContain("including used items now at 0");

    // Legitimate first opening entry for MOVE-TO-WH1 in WH-1 + brand new item NEW-SKU -> ALLOWED
    const validCsv = [
      "sku,product_name,category_code,unit_code,decimal_places,opening_qty,min_qty,supplier_code,agreed_unit_price_pkr",
      "MOVE-TO-WH1,Existing Product New Warehouse,STAPLES,BAG,0,18,5,,",
      "NEW-SKU,Fresh Salt,STAPLES,BAG,0,30,10,SUP-FLOUR,120.00",
    ].join("\n");
    const okPreview = await previewInventoryCsvInDb(tx, {
      orgId: "org_a",
      warehouseId: "wh_1",
      warehouseCode: "WH-LHR-1",
      actorUserId: "u_mgr",
      actorMembershipId: "mem_mgr",
      actorRole: "manager",
      parsed: await parseInventoryCsv({ rawCsv: validCsv, role: "manager" }),
    });
    expect(okPreview.canStartImport).toBe(true);
    expect(okPreview.previewId).toMatch(/^PRV-/);

    // Membership change before start is rejected cleanly
    await expect(
      loadCsvPreviewForStart(tx, {
        orgId: "org_a",
        previewId: okPreview.previewId!,
        warehouseId: "wh_1",
        callerUserId: "u_mgr",
        callerMembershipId: "mem_mgr_rejoined",
        callerRole: "manager",
      }),
    ).rejects.toThrow(/membership or role/i);

    // Start job -> simulate Queue send failure (`enqueue_failed`) -> safe recovery without duplication
    const request = {
      orgId: "org_a",
      previewId: okPreview.previewId!,
      warehouseId: "wh_1",
      warehouseCode: "WH-LHR-1",
      actorUserId: "u_mgr",
      actorMembershipId: "mem_mgr",
      actorRole: "manager",
      idempotencyKey: "imp-key-1",
      requestFingerprint: "fp-1",
    } as const;
    const firstStart = await createCsvImportJobAndBatchesInDb(tx, request);
    // Crash immediately after commit. No failure handler and the preview TTL elapses.
    db.previews.get(request.previewId)!.expires_at = "2001-01-01T00:00:00Z";
    const replay = () => createCsvImportJobAndBatchesInDb(tx, request);
    const info = await loadCsvPreviewForStart(tx, {
      ...request, callerUserId: "u_mgr", callerMembershipId: "mem_mgr", callerRole: "manager",
    });
    expect(info.existingImport?.importId).toBe(firstStart.importId);
    expect((await replay()).batches).toEqual([{ batchIndex: 0 }]);
    await expect(createCsvImportJobAndBatchesInDb(tx, {...request, requestFingerprint:"changed"})).rejects.toThrow(/identical/);
    const check = () => getCsvImportStatusFromDb(tx, {orgId: "org_a", importId: firstStart.importId});
    expect((await check())?.view).toMatchObject({status:"dispatch_unconfirmed", finished:false});
    expect((await check())?.view.recoveryGuidance).toContain("same previewId");
    expect(firstStart.needsDispatch).toBe(true);
    await markCsvImportEnqueueFailedInDb(tx, "org_a", firstStart.importId);

    expect((await check())?.view.status).toBe("enqueue_failed");
    const recoveredStart = await createCsvImportJobAndBatchesInDb(tx, {
      orgId: "org_a",
      previewId: okPreview.previewId!,
      warehouseId: "wh_1",
      warehouseCode: "WH-LHR-1",
      actorUserId: "u_mgr",
      actorMembershipId: "mem_mgr",
      actorRole: "manager",
      idempotencyKey: "imp-key-1",
      requestFingerprint: "fp-1",
    });
    expect(recoveredStart.importId).toBe(firstStart.importId);
    expect(recoveredStart.needsDispatch).toBe(true);
    // Broker accepted the message but we lost the reply before marking dispatch.
    const deliveries = [...recoveredStart.batches, ...(await replay()).batches];
    expect(deliveries).toHaveLength(2);

    // Duplicate exact file upload with a new job ID is refused
    const dupPreview = await previewInventoryCsvInDb(tx, {
      orgId: "org_a",
      warehouseId: "wh_1",
      warehouseCode: "WH-LHR-1",
      actorUserId: "u_mgr",
      actorMembershipId: "mem_mgr",
      actorRole: "manager",
      parsed: await parseInventoryCsv({ rawCsv: validCsv, role: "manager" }),
    });
    expect(dupPreview.canStartImport).toBe(false);
    expect(dupPreview.issues[0]?.reason).toContain("Duplicate CSV upload refused");

    for (const change of [{ actorMembershipId: "rejoined" }, { actorRole: "supervisor" as const }]) {
      const denied = await applyCsvImportBatchInDb(tx, {
        ...request, ...change, importId: recoveredStart.importId, batchIndex: 0, attempt: 1,
      });
      expect(denied.jobStatus).toBe("refused");
      expect(db.movements).toHaveLength(0);
    }
    // Batch apply succeeds once and sets accurate ledger/counts
    const batch1 = await applyCsvImportBatchInDb(tx, {
      orgId: "org_a",
      importId: recoveredStart.importId,
      batchIndex: 0,
      actorUserId: "u_mgr",
      actorMembershipId: "mem_mgr",
      actorRole: "manager",
      attempt: 1,
    });
    expect(batch1.appliedCount).toBe(2);
    expect(batch1.failedCount).toBe(0);
    expect(batch1.jobStatus).toBe("completed");
    expect(db.movements).toHaveLength(2);

    // Redelivery & late DLQ message after commit MUST NOT double-count or overwrite completed job
    expect(await replay()).toMatchObject({status:"completed", needsDispatch:false, batches:[]});
    expect(await markCsvImportDispatchedInDb(tx, "org_a", recoveredStart.importId)).toBe("completed");
    const redelivery = await applyCsvImportBatchInDb(tx, {
      orgId: "org_a",
      importId: recoveredStart.importId,
      batchIndex: 0,
      actorUserId: "u_mgr",
      actorMembershipId: "mem_mgr",
      actorRole: "manager",
      attempt: 2,
    });
    expect(redelivery.alreadyTerminal).toBe(true);
    expect(db.movements).toHaveLength(2);

    const lateDlq = await markCsvImportBatchTerminalFailureInDb(tx, {
      orgId: "org_a",
      importId: recoveredStart.importId,
      batchIndex: 0,
      status: "dead_lettered",
      reason: "Late DLQ",
    });
    expect(lateDlq.ignoredAlreadyApplied).toBe(true);

    const status = await getCsvImportStatusFromDb(tx, {
      orgId: "org_a",
      importId: recoveredStart.importId,
    });
    expect(status?.view.status).toBe("completed");
    expect(status?.view.appliedRows).toBe(2);
    expect(status?.view.pendingRows).toBe(0);
  });
});

it("recovers only the pending batch after broker acceptance and a lost reply without a key", async () => {
  const db = createFakeCsvTx();
  const tx = db as unknown as PgClientLike;
  const actor = {
    orgId: "org_a", warehouseId: "wh_1", warehouseCode: "WH-LHR-1",
    actorUserId: "u_mgr", actorMembershipId: "mem_mgr", actorRole: "manager",
  } as const;
  const rawCsv = [
    "sku,product_name,category_code,unit_code,decimal_places,opening_qty,min_qty",
    ...Array.from({length:26}, (_,i) => "SALT-" + i + ",Salt " + i + ",STAPLES,BAG,0,10,2"),
  ].join("\n");
  const preview = await previewInventoryCsvInDb(tx, {
    ...actor, parsed: await parseInventoryCsv({rawCsv, role: "manager"}),
  });
  const previewId = preview.previewId!;
  const start = () => createCsvImportJobAndBatchesInDb(tx, {
    ...actor, previewId, requestFingerprint: "fingerprint-without-key",
  });
  const repeated = await previewInventoryCsvInDb(tx, {
    ...actor, parsed: await parseInventoryCsv({rawCsv,role:"manager"}),
  });
  expect(repeated.previewId).not.toBe(previewId);
  const job = await start();
  const accepted: number[] = [];
  async function lostReply() {
    const messages = buildCsvQueueMessages({
      ...job, role: "manager",
      caller: {
        orgId: actor.orgId, userId: actor.actorUserId, membershipId: actor.actorMembershipId,
        requestId: "req", orgName: "Test", tier: "shared", dbBinding: "HYPERDRIVE",
        name: "", email: "", emailVerified: true, role: "admin",
      },
    });
    accepted.push(...messages.map(m => m.body.batchIndex));
    throw new Error("simulated lost acknowledgement");
  }
  await expect(lostReply()).rejects.toThrow("lost acknowledgement");
  expect(accepted).toEqual([0, 1]);
  const deliver = (batchIndex: number) => applyCsvImportBatchInDb(tx, {
    ...actor, importId: job.importId, batchIndex, attempt: 1,
  });
  const query=db.query.bind(db);
  db.query=async(sql,params)=>{
    if(sql.includes("SELECT decimal_places FROM public.units")) throw Error("simulated database interruption");
    return query(sql,params);
  };
  await expect(deliver(0)).rejects.toThrow("simulated database interruption");
  expect(db.failures.size).toBe(0);
  db.query=query;
  expect((await deliver(0)).jobStatus).toBe("processing");
  db.previews.get(previewId)!.expires_at = "2000-01-01T00:00:00Z";
  await loadCsvPreviewForStart(tx, {
    ...actor, previewId, callerUserId: actor.actorUserId, callerMembershipId: actor.actorMembershipId,
    callerRole: actor.actorRole,
  });
  expect(await start()).toMatchObject({status:"processing", batches:[{batchIndex:1}]});
  await markCsvImportDispatchedInDb(tx, actor.orgId, job.importId);
  expect((await start()).needsDispatch).toBe(false);
  expect((await deliver(1)).jobStatus).toBe("completed");
  expect((await deliver(1)).alreadyTerminal).toBe(true);
  expect(db.movements).toHaveLength(26);
  for(let i=2;i<=27;i++) db.failures.set(String(i),{row_number:i,sku:"SALT-"+i,error_reason:"Bad quantity"});
  db.query=async(sql,params)=>{
    if(sql.includes("FROM public.inventory_csv_import_failures")) expect(sql).not.toMatch(/LIMIT 25/);
    return query(sql,params);
  };
  const status=await getCsvImportStatusFromDb(tx,{orgId:actor.orgId,importId:job.importId});
  expect(status?.view.failures.map(f=>f.rowNumber)).toEqual(Array.from({length:26},(_,i)=>i+2));
});
