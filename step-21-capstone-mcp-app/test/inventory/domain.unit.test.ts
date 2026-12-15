import { describe, expect, it } from "vitest";
import { resolveSeedTarget } from "../../scripts/db-seed";
import { STEP21_NEON_BRANCHES } from "../../scripts/neon-targets";
import {
  canApprovePurchaseOrder,
  canApproveStockCorrection,
  canViewPurchasePrices,
  evaluateCorrectionApprovalPolicy,
} from "../../src/access/rules";
import type { PgClientLike } from "../../src/db/client";
import {
  decideStockCorrectionInDb,
  getDashboardSummaryFromDb,
  requestStockCorrectionInDb,
} from "../../src/db/inventory";
import { seedTwoCompanyDemoData } from "../../src/db/seed";
import {
  computeTransferExpectedArrival,
  getLocalDateTimeParts,
  isPurchaseOrderOverdue,
  isTransferOverdue,
} from "../../src/inventory/calendar";
import {
  computeLineTotalPaisa,
  formatDbPkr,
  formatDbQuantity,
  formatUnitQuantity,
  paisaToPkrNumber,
  parsePkrToPaisa,
  parseUnitQuantityMillis,
  visiblePkrOrNull,
  visiblePkrText,
} from "../../src/inventory/money";
import {
  buildStockValuationView,
  buildTransferSuggestionView,
} from "../../src/inventory/redaction";

describe("Stockroom Inventory exact PKR & unit-precision rules", () => {
  it("parses and computes exact PKR amounts without IEEE-754 float drift", () => {
    const unitPaisa = parsePkrToPaisa("133.33", "Unit price");
    expect(unitPaisa).toBe(13_333n);
    const qtyMillis = parseUnitQuantityMillis(3, 0, "Bags");
    expect(qtyMillis).toBe(3_000n);
    const totalPaisa = computeLineTotalPaisa(qtyMillis, unitPaisa);
    expect(totalPaisa).toBe(39_999n);
    expect(formatDbPkr(totalPaisa)).toBe("399.99");
    expect(paisaToPkrNumber(totalPaisa)).toBe(399.99);

    // Exact fractional KG pricing
    const kgMillis = parseUnitQuantityMillis("2.5", 3, "Rice kg");
    const kgPrice = parsePkrToPaisa(310, "Rice price");
    expect(computeLineTotalPaisa(kgMillis, kgPrice)).toBe(77_500n);
    expect(formatDbQuantity(kgMillis)).toBe("2.500");
    expect(formatUnitQuantity(kgMillis, 3)).toBe(2.5);
  });

  it("enforces per-unit decimal precision limits (0 for bags/cartons, up to 3 for kg)", () => {
    expect(parseUnitQuantityMillis(10, 0, "Flour bag")).toBe(10_000n);
    expect(parseUnitQuantityMillis("10.00", 0, "Flour bag")).toBe(10_000n);
    expect(() => parseUnitQuantityMillis(1.5, 0, "Flour bag")).toThrow(
      /at most 0 decimal/,
    );
    expect(parseUnitQuantityMillis("12.345", 3, "Loose kg")).toBe(12_345n);
    expect(() => parseUnitQuantityMillis("12.3456", 3, "Loose kg")).toThrow(
      /at most 3 decimal/,
    );
  });

  it("protects supplier purchase prices from staff while allowing supervisors/managers", () => {
    expect(canViewPurchasePrices("staff")).toBe(false);
    expect(canViewPurchasePrices("supervisor")).toBe(true);
    expect(canViewPurchasePrices("manager")).toBe(true);

    expect(visiblePkrOrNull("staff", 245_000n)).toBeNull();
    expect(visiblePkrText("staff", 245_000n)).toBe("[restricted]");
    expect(visiblePkrOrNull("supervisor", 245_000n)).toBe(2450);
    expect(visiblePkrText("manager", 245_000n)).toContain("2,450.00");

    expect(buildStockValuationView("staff", 245_000n, 10_000n)).toEqual({
      agreedUnitPricePkr: null,
      stockValuePkr: null,
    });
    expect(buildStockValuationView("supervisor", 245_000n, 10_000n)).toEqual({
      agreedUnitPricePkr: 2450,
      stockValuePkr: 24500,
    });
  });

  it("redacts unauthorized source warehouse details in transfer-before-buy suggestions", () => {
    const bestSource = {
      warehouseId: "wh_2",
      warehouseCode: "WH-LHR-2",
      warehouseName: "Badami Bagh Hub",
      spareQty: 20,
      suggestedQty: 10,
    };
    const staffOnlyWh1 = buildTransferSuggestionView({
      sku: "OIL-5LTR",
      productName: "Cooking Oil 5L Carton",
      unitCode: "CTN",
      decimalPlaces: 0,
      shortfallQty: 10,
      bestSource,
      accessibleWarehouseIds: new Set(["wh_1"]),
    });
    expect(staffOnlyWh1.internalTransferRecommended).toBe(true);
    expect(staffOnlyWh1.sourceDetailsVisible).toBe(false);
    expect(staffOnlyWh1.sourceWarehouseCode).toBeNull();
    expect(staffOnlyWh1.sourceWarehouseName).toBeNull();
    expect(staffOnlyWh1.sourceSpareQty).toBeNull();
    expect(staffOnlyWh1.suggestedTransferQty).toBeNull();
    expect(staffOnlyWh1.guidance).not.toContain("WH-LHR-2");
    expect(staffOnlyWh1.guidance).not.toContain("20");

    const manager = buildTransferSuggestionView({
      sku: "OIL-5LTR",
      productName: "Cooking Oil 5L Carton",
      unitCode: "CTN",
      decimalPlaces: 0,
      shortfallQty: 10,
      bestSource,
      accessibleWarehouseIds: new Set(["wh_1", "wh_2"]),
    });
    expect(manager.sourceDetailsVisible).toBe(true);
    expect(manager.sourceWarehouseCode).toBe("WH-LHR-2");
    expect(manager.sourceSpareQty).toBe(20);
    expect(manager.suggestedTransferQty).toBe(10);
  });

  it("checks exact PKR 50,000 PO limit and 10-unit / PKR 10,000 correction limits", () => {
    expect(
      canApprovePurchaseOrder({
        role: "supervisor",
        totalPkr: 50_000,
        createdBy: "u_staff",
        approverId: "u_sup",
      }).allowed,
    ).toBe(true);
    expect(
      canApprovePurchaseOrder({
        role: "supervisor",
        totalPkr: 50_000.01,
        createdBy: "u_staff",
        approverId: "u_sup",
      }).allowed,
    ).toBe(false);
    expect(
      canApprovePurchaseOrder({
        role: "manager",
        totalPkr: 50_000.01,
        createdBy: "u_staff",
        approverId: "u_mgr",
      }).allowed,
    ).toBe(true);
    expect(
      canApprovePurchaseOrder({
        role: "manager",
        totalPkr: 1_000,
        createdBy: "u_mgr",
        approverId: "u_mgr",
      }).allowed,
    ).toBe(false);

    expect(
      canApproveStockCorrection({
        role: "supervisor",
        absUnits: 10,
        totalValuePkr: 10_000,
        requestedBy: "u_staff",
        approverId: "u_sup",
      }).allowed,
    ).toBe(true);
    expect(
      canApproveStockCorrection({
        role: "supervisor",
        absUnits: 10.001,
        totalValuePkr: 5_000,
        requestedBy: "u_staff",
        approverId: "u_sup",
      }).allowed,
    ).toBe(false);
    expect(
      canApproveStockCorrection({
        role: "supervisor",
        absUnits: 5,
        totalValuePkr: 10_000.01,
        requestedBy: "u_staff",
        approverId: "u_sup",
      }).allowed,
    ).toBe(false);
  });
});

describe("Working-day 6 PM Asia/Karachi transfer cutoff & PO due date rules", () => {
  it("skips Sundays on mon-sat schedule and computes 18:00 Asia/Karachi cutoff", () => {
    // Saturday 2026-12-12 10:00 PKT -> 05:00Z -> next working day is Monday 2026-12-14 18:00 PKT (13:00Z)
    const satMorningUtc = Date.parse("2026-12-12T05:00:00Z");
    const res = computeTransferExpectedArrival({
      dispatchedAtMs: satMorningUtc,
      timezone: "Asia/Karachi",
      workingDays: "mon-sat",
      cutoffHour: 18,
    });
    const localCutoff = getLocalDateTimeParts(
      res.expectedArrivalAtUtcMs,
      "Asia/Karachi",
    );
    expect(localCutoff).toMatchObject({
      dateStr: "2026-12-14",
      weekday: 1,
      hour: 18,
      minute: 0,
    });
    expect(res.agreedLaterArrival).toBe(false);

    expect(
      isTransferOverdue({
        status: "in_transit",
        expectedArrivalAtMs: res.expectedArrivalAtUtcMs,
        nowMs: res.expectedArrivalAtUtcMs,
      }),
    ).toBe(false);
    expect(
      isTransferOverdue({
        status: "in_transit",
        expectedArrivalAtMs: res.expectedArrivalAtUtcMs,
        nowMs: res.expectedArrivalAtUtcMs + 1,
      }),
    ).toBe(true);
  });

  it("skips configured company holidays and supports agreed later arrival", () => {
    // Saturday 2026-12-12 with Monday 2026-12-14 configured as a holiday -> Tuesday 2026-12-15 18:00 PKT
    const satMorningUtc = Date.parse("2026-12-12T05:00:00Z");
    const holidayResult = computeTransferExpectedArrival({
      dispatchedAtMs: satMorningUtc,
      holidayDates: ["2026-12-14"],
    });
    expect(
      getLocalDateTimeParts(holidayResult.expectedArrivalAtUtcMs, "Asia/Karachi")
        .dateStr,
    ).toBe("2026-12-15");

    // Agreed later date (Thursday 2026-12-17) overrides default Tuesday cutoff cleanly
    const agreed = computeTransferExpectedArrival({
      dispatchedAtMs: satMorningUtc,
      holidayDates: ["2026-12-14"],
      agreedArrivalDate: "2026-12-17",
    });
    expect(agreed.agreedLaterArrival).toBe(true);
    expect(
      getLocalDateTimeParts(agreed.expectedArrivalAtUtcMs, "Asia/Karachi").dateStr,
    ).toBe("2026-12-17");

    // Same or earlier agreed date is rejected
    expect(() =>
      computeTransferExpectedArrival({
        dispatchedAtMs: satMorningUtc,
        holidayDates: ["2026-12-14"],
        agreedArrivalDate: "2026-12-15",
      }),
    ).toThrow(/must be later/);
  });

  it("evaluates purchase order due dates independently of transfer cutoffs", () => {
    const dueFridayAfternoon = Date.parse("2026-12-18T14:00:00Z");
    const saturdayMorning = Date.parse("2026-12-19T04:00:00Z");
    expect(
      isPurchaseOrderOverdue({
        status: "approved",
        dueDateStr: "2026-12-18",
        nowMs: dueFridayAfternoon,
      }),
    ).toBe(false);
    expect(
      isPurchaseOrderOverdue({
        status: "approved",
        dueDateStr: "2026-12-18",
        nowMs: saturdayMorning,
      }),
    ).toBe(true);
    expect(
      isPurchaseOrderOverdue({
        status: "received",
        dueDateStr: "2026-12-18",
        nowMs: saturdayMorning,
      }),
    ).toBe(false);
  });
});

describe("Two-company demo seed safety & repeat-run guard (mocked Pg boundary)", () => {
  it("allows db:seed --demo only on development or test targets, never staging/production", () => {
    const devTarget = resolveSeedTarget(["--demo"], {
      processEnv: {},
      devVars: {},
      ownerVars: {
        OWNER_DATABASE_URL: `postgresql://neondb_owner:pw@${STEP21_NEON_BRANCHES.development.endpoint}/neondb?sslmode=verify-full`,
      },
      testVars: {},
    });
    expect(devTarget.mode).toBe("development");
    expect(devTarget.demo).toBe(true);
    expect(devTarget.orgId).toBe("org_demo_al_madina");
    expect(devTarget.orgBId).toBe("org_demo_ravi_traders");

    expect(() =>
      resolveSeedTarget(["--demo", "--staging"], {
        processEnv: {},
        devVars: {},
        ownerVars: {},
        testVars: {},
      }),
    ).toThrow(/unknown or misspelled flag/i);
  });

  it("short-circuits repeated demo runs cleanly when opening sentinel already exists (note: not a real DB isolation proof)", async () => {
    const queries: string[] = [];
    const seenMovements = new Set<string>();
    const fakeClient: PgClientLike = {
      on() {
        return this;
      },
      async connect() {},
      async end() {},
      query: (async (sql: unknown, params?: unknown[]) => {
        const text = typeof sql === "string" ? sql : String((sql as { text?: string })?.text ?? "");
        queries.push(text);
        if (text.includes("FROM public.stock_movements WHERE org_id = $1 AND idempotency_key = $2")) {
          const key = `${String(params?.[0])}:${String(params?.[1])}`;
          return {
            rows: seenMovements.has(key) ? [{ movement_id: "mov_existing" }] : [],
            rowCount: seenMovements.has(key) ? 1 : 0,
          };
        }
        if (text.includes("INSERT INTO public.stock_movements")) {
          const key = `${String(params?.[0])}:${String(params?.[params.length - 1])}`;
          seenMovements.add(key);
        }
        return { rows: [], rowCount: 1 };
      }) as PgClientLike["query"],
    };

    const first = await seedTwoCompanyDemoData(fakeClient, {}, 1_800_000_000_000);
    expect(first.alreadySeeded).toBe(false);
    expect(first.movementsInserted).toBeGreaterThan(0);

    const second = await seedTwoCompanyDemoData(fakeClient, {}, 1_800_000_000_000);
    expect(second.alreadySeeded).toBe(true);
    expect(second.movementsInserted).toBe(0);
    expect(queries.some((q) => q.includes("set_config('app.tenant_id'"))).toBe(true);
  });
});

describe("Stock correction current-price policy and confirmed snapshot enforcement", () => {
  it("evaluates current price, keeps 0 distinct from null, and preserves sticky manager escalation", () => {
    // Missing current active price -> supervisor denied, manager allowed, value unavailable (null !== 0)
    const unpricedSup = evaluateCorrectionApprovalPolicy({
      role: "supervisor",
      absUnitsMillis: 5_000n,
      currentUnitPricePaisa: null,
      originallyRequiresManager: false,
      requestedBy: "u_staff",
      approverId: "u_sup",
    });
    expect(unpricedSup.allowed).toBe(false);
    expect(unpricedSup.currentEstimatedValuePaisa).toBeNull();

    const unpricedMgr = evaluateCorrectionApprovalPolicy({
      role: "manager",
      absUnitsMillis: 5_000n,
      currentUnitPricePaisa: null,
      originallyRequiresManager: false,
      requestedBy: "u_staff",
      approverId: "u_mgr",
    });
    expect(unpricedMgr).toEqual({
      allowed: true,
      currentEstimatedValuePaisa: null,
    });

    // Zero price stays distinct from null (0n yields 0n value, null yields null)
    const zeroPriceSup = evaluateCorrectionApprovalPolicy({
      role: "supervisor",
      absUnitsMillis: 5_000n,
      currentUnitPricePaisa: 0n,
      originallyRequiresManager: false,
      requestedBy: "u_staff",
      approverId: "u_sup",
    });
    expect(zeroPriceSup).toEqual({
      allowed: true,
      currentEstimatedValuePaisa: 0n,
    });

    // Price increase crossing PKR 10,000 blocks supervisor, allows manager with current value
    const crossedSup = evaluateCorrectionApprovalPolicy({
      role: "supervisor",
      absUnitsMillis: 5_000n,
      currentUnitPricePaisa: 220_000n, // 5 x PKR 2,200 = PKR 11,000
      originallyRequiresManager: false,
      requestedBy: "u_staff",
      approverId: "u_sup",
    });
    expect(crossedSup.allowed).toBe(false);
    expect(crossedSup.currentEstimatedValuePaisa).toBe(1_100_000n);

    // In-limit price change is shown accurately and allowed for supervisor
    const inLimitSup = evaluateCorrectionApprovalPolicy({
      role: "supervisor",
      absUnitsMillis: 4_000n,
      currentUnitPricePaisa: 200_000n, // 4 x PKR 2,000 = PKR 8,000
      originallyRequiresManager: false,
      requestedBy: "u_staff",
      approverId: "u_sup",
    });
    expect(inLimitSup).toEqual({
      allowed: true,
      currentEstimatedValuePaisa: 800_000n,
    });

    // Sticky manager requirement stays manager-only even if price later falls below PKR 10,000
    const stickySup = evaluateCorrectionApprovalPolicy({
      role: "supervisor",
      absUnitsMillis: 5_000n,
      currentUnitPricePaisa: 120_000n, // 5 x PKR 1,200 = PKR 6,000 (below 10k)
      originallyRequiresManager: true,
      requestedBy: "u_staff",
      approverId: "u_sup",
    });
    expect(stickySup.allowed).toBe(false);
    expect(stickySup.currentEstimatedValuePaisa).toBe(600_000n);

    // Self-approval stays refused for managers too
    expect(
      evaluateCorrectionApprovalPolicy({
        role: "manager",
        absUnitsMillis: 1_000n,
        currentUnitPricePaisa: 100_000n,
        originallyRequiresManager: false,
        requestedBy: "u_mgr",
        approverId: "u_mgr",
      }).allowed,
    ).toBe(false);
  });

  function createFakeCorrectionTx(initial: {
    qtyOnHand: string;
    activeUnitPricePkr: string | null;
  }) {
    const state = {
      qtyOnHand: initial.qtyOnHand,
      activeUnitPricePkr: initial.activeUnitPricePkr,
      corrections: new Map<string, Record<string, unknown>>(),
      movements: [] as Array<Record<string, unknown>>,
    };

    const tx: PgClientLike = {
      on() {
        return this;
      },
      async connect() {},
      async end() {},
      query: (async (sql: unknown, params: unknown[] = []) => {
        const text =
          typeof sql === "string"
            ? sql
            : String((sql as { text?: string })?.text ?? "");

        if (text.includes("FROM public.products p")) {
          return {
            rows: [
              {
                product_id: "prod_flr",
                sku: "FLR-20KG",
                name: "Flour 20kg",
                unit_code: "BAG",
                decimal_places: 0,
                active: true,
              },
            ],
            rowCount: 1,
          };
        }
        if (text.includes("FROM public.stock_correction_requests") && text.includes("idempotency_key = $2")) {
          const idKey = String(params[1]);
          const found = [...state.corrections.values()].find(
            (c) => c.idempotency_key === idKey,
          );
          return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
        }
        if (text.includes("FROM public.warehouse_stock")) {
          return {
            rows: [
              {
                qty_on_hand: state.qtyOnHand,
                qty_in_transit_in: "0.000",
                min_qty: "10.000",
                version: "1",
              },
            ],
            rowCount: 1,
          };
        }
        if (text.includes("FROM public.supplier_products sp")) {
          if (state.activeUnitPricePkr === null) {
            return { rows: [], rowCount: 0 };
          }
          return {
            rows: [
              {
                supplier_id: "sup_1",
                code: "SUP-ANM",
                name: "Al-Noor",
                agreed_unit_price_pkr: state.activeUnitPricePkr,
              },
            ],
            rowCount: 1,
          };
        }
        if (text.includes("FROM public.company_settings")) {
          return {
            rows: [
              {
                org_id: "org_a",
                timezone: "Asia/Karachi",
                working_days: "mon-sat",
                cutoff_hour: 18,
                po_manager_threshold_pkr: 50_000,
                supervisor_max_units: 10,
                supervisor_max_value_pkr: 10_000,
                updated_at: "2026-12-14T00:00:00Z",
              },
            ],
            rowCount: 1,
          };
        }
        if (text.includes("INSERT INTO public.stock_correction_requests")) {
          const rec = {
            correction_id: String(params[1]),
            warehouse_id: String(params[2]),
            product_id: String(params[3]),
            correction_type: String(params[4]),
            recorded_qty_before: String(params[5]),
            target_qty: String(params[6]),
            qty_delta: String(params[7]),
            abs_units: String(params[8]),
            unit_price_pkr: params[9] ?? null,
            estimated_value_pkr: params[10] ?? null,
            requires_manager: Boolean(params[11]),
            reason: String(params[12]),
            status: "pending_approval",
            requested_by: String(params[13]),
            idempotency_key: params[15] ?? null,
            request_fingerprint: params[16] ?? null,
          };
          state.corrections.set(String(params[1]), rec);
          return { rows: [], rowCount: 1 };
        }
        if (text.includes("FROM public.stock_correction_requests c")) {
          const c = state.corrections.get(String(params[1]));
          return {
            rows: c
              ? [
                  {
                    ...c,
                    warehouse_code: "WH-LHR-1",
                    sku: "FLR-20KG",
                    product_name: "Flour 20kg",
                    unit_code: "BAG",
                    decimal_places: 0,
                  },
                ]
              : [],
            rowCount: c ? 1 : 0,
          };
        }
        if (text.includes("FROM public.stock_correction_requests") && text.includes("FOR UPDATE")) {
          const c = state.corrections.get(String(params[1]));
          return { rows: c ? [c] : [], rowCount: c ? 1 : 0 };
        }
        if (text.includes("UPDATE public.warehouse_stock")) {
          state.qtyOnHand = String(params[3]);
          return { rows: [], rowCount: 1 };
        }
        if (text.includes("INSERT INTO public.stock_movements")) {
          state.movements.push({
            movement_id: params[1],
            qty_delta: params[5],
            unit_price_pkr: params[8],
          });
          return { rows: [], rowCount: 1 };
        }
        if (text.includes("UPDATE public.stock_correction_requests")) {
          const c = state.corrections.get(String(params[1]));
          if (c) {
            c.status = text.includes("'approved'") ? "approved" : "rejected";
            c.decided_by = params[2];
          }
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }) as PgClientLike["query"],
    };
    return { tx, state };
  }

  it("rejects requestStockCorrectionInDb with zero writes when stock or price changes after confirmation, while preserving idempotent replay", async () => {
    const { tx, state } = createFakeCorrectionTx({
      qtyOnHand: "20.000",
      activeUnitPricePkr: "1500.00",
    });

    // Simulate concurrent receipt changing stock from 20 -> 30 before write executes
    state.qtyOnHand = "30.000";
    await expect(
      requestStockCorrectionInDb(tx, {
        orgId: "org_a",
        warehouseId: "wh_1",
        sku: "FLR-20KG",
        correctionType: "count_adjustment",
        targetQty: 18,
        reason: "Physical recount",
        confirmedSnapshot: {
          productId: "prod_flr",
          warehouseId: "wh_1",
          expectedQtyBeforeMillis: 20_000n,
          expectedUnitPricePaisa: 150_000n,
        },
        actorUserId: "u_staff",
        actorMembershipId: "mem_staff",
        idempotencyKey: "cor-stale-qty",
        requestFingerprint: "fp_1",
      }),
    ).rejects.toThrow(/changed.*after confirmation/i);
    expect(state.corrections.size).toBe(0);
    expect(state.movements.length).toBe(0);

    // Price change after confirmation also aborts with zero writes
    state.qtyOnHand = "20.000";
    state.activeUnitPricePkr = "1800.00";
    await expect(
      requestStockCorrectionInDb(tx, {
        orgId: "org_a",
        warehouseId: "wh_1",
        sku: "FLR-20KG",
        correctionType: "count_adjustment",
        targetQty: 18,
        reason: "Physical recount",
        confirmedSnapshot: {
          productId: "prod_flr",
          warehouseId: "wh_1",
          expectedQtyBeforeMillis: 20_000n,
          expectedUnitPricePaisa: 150_000n,
        },
        actorUserId: "u_staff",
        actorMembershipId: "mem_staff",
        idempotencyKey: "cor-stale-price",
        requestFingerprint: "fp_2",
      }),
    ).rejects.toThrow(/price.*changed/i);
    expect(state.corrections.size).toBe(0);

    // Valid confirmed request succeeds and keeps idempotent replay even if stock changes later
    state.activeUnitPricePkr = "1500.00";
    const created = await requestStockCorrectionInDb(tx, {
      orgId: "org_a",
      warehouseId: "wh_1",
      sku: "FLR-20KG",
      correctionType: "count_adjustment",
      targetQty: 18,
      reason: "Physical recount",
      confirmedSnapshot: {
        productId: "prod_flr",
        warehouseId: "wh_1",
        expectedQtyBeforeMillis: 20_000n,
        expectedUnitPricePaisa: 150_000n,
      },
      actorUserId: "u_staff",
      actorMembershipId: "mem_staff",
      idempotencyKey: "cor-valid-1",
      requestFingerprint: "fp_valid_1",
    });
    expect(created.qtyDelta).toBe(-2);
    expect(state.corrections.size).toBe(1);

    state.qtyOnHand = "25.000"; // Even if stock moves afterward, identical retry replays safely
    const replayed = await requestStockCorrectionInDb(tx, {
      orgId: "org_a",
      warehouseId: "wh_1",
      sku: "FLR-20KG",
      correctionType: "count_adjustment",
      targetQty: 18,
      reason: "Physical recount",
      confirmedSnapshot: {
        productId: "prod_flr",
        warehouseId: "wh_1",
        expectedQtyBeforeMillis: 25_000n,
        expectedUnitPricePaisa: 150_000n,
      },
      actorUserId: "u_staff",
      actorMembershipId: "mem_staff",
      idempotencyKey: "cor-valid-1",
      requestFingerprint: "fp_valid_1",
    });
    expect(replayed.idempotentReplay).toBe(true);
    expect(replayed.correctionId).toBe(created.correctionId);
  });

  it("decideStockCorrectionInDb refuses historical price fallback when active price is deactivated and aborts on mid-confirmation price change", async () => {
    const { tx, state } = createFakeCorrectionTx({
      qtyOnHand: "20.000",
      activeUnitPricePkr: "1500.00",
    });
    const req = await requestStockCorrectionInDb(tx, {
      orgId: "org_a",
      warehouseId: "wh_1",
      sku: "FLR-20KG",
      correctionType: "spoilage",
      targetQty: 16,
      reason: "Damaged bags",
      confirmedSnapshot: {
        productId: "prod_flr",
        warehouseId: "wh_1",
        expectedQtyBeforeMillis: 20_000n,
        expectedUnitPricePaisa: 150_000n,
      },
      actorUserId: "u_staff",
      actorMembershipId: "mem_staff",
      requestFingerprint: "fp_req_1",
    });
    expect(req.requiresManager).toBe(false);

    // Price increases in-limit (1500 -> 2000 => PKR 8,000): supervisor approved against confirmed current price
    state.activeUnitPricePkr = "2000.00";
    // First test stale expected snapshot mismatch -> zero movements written
    await expect(
      decideStockCorrectionInDb(tx, {
        orgId: "org_a",
        correctionId: req.correctionId,
        decision: "approve",
        expectedApprovalSnapshot: {
          currentUnitPricePaisa: 150_000n, // Stale confirmed price!
          originallyRequiresManager: false,
          maxUnits: 10,
          maxValuePkr: 10_000,
        },
        actorUserId: "u_sup",
        actorMembershipId: "mem_sup",
        actorRole: "supervisor",
      }),
    ).rejects.toThrow(/changed after confirmation/i);
    expect(state.movements.length).toBe(0);

    // Deactivate sole supplier price -> supervisor cannot fall back to historical 1500.00; manager CAN approve or supervisor CAN reject!
    state.activeUnitPricePkr = null;
    await expect(
      decideStockCorrectionInDb(tx, {
        orgId: "org_a",
        correctionId: req.correctionId,
        decision: "approve",
        expectedApprovalSnapshot: {
          currentUnitPricePaisa: null,
          originallyRequiresManager: false,
          maxUnits: 10,
          maxValuePkr: 10_000,
        },
        actorUserId: "u_sup",
        actorMembershipId: "mem_sup",
        actorRole: "supervisor",
      }),
    ).rejects.toThrow(/No active supplier purchase price/i);
    expect(state.movements.length).toBe(0);

    // Manager approves unpriced item cleanly; original snapshot in stock_correction_requests remains intact
    const mgrDecided = await decideStockCorrectionInDb(tx, {
      orgId: "org_a",
      correctionId: req.correctionId,
      decision: "approve",
      expectedApprovalSnapshot: {
        currentUnitPricePaisa: null,
        originallyRequiresManager: false,
        maxUnits: 10,
        maxValuePkr: 10_000,
      },
      actorUserId: "u_mgr",
      actorMembershipId: "mem_mgr",
      actorRole: "manager",
    });
    expect(mgrDecided.status).toBe("approved");
    expect(mgrDecided.estimatedValuePaisa).toBeNull();
    expect(mgrDecided.balanceAfter).toBe(16);
    expect(state.corrections.get(req.correctionId)?.unit_price_pkr).toBe("1500.00");

    // Supervisor can still reject a pending unpriced or escalated correction in their warehouse
    const req2 = await requestStockCorrectionInDb(tx, {
      orgId: "org_a",
      warehouseId: "wh_1",
      sku: "FLR-20KG",
      correctionType: "write_off",
      targetQty: 14,
      reason: "Test write-off",
      confirmedSnapshot: {
        productId: "prod_flr",
        warehouseId: "wh_1",
        expectedQtyBeforeMillis: 16_000n,
        expectedUnitPricePaisa: null,
      },
      actorUserId: "u_staff",
      actorMembershipId: "mem_staff",
      requestFingerprint: "fp_req_2",
    });
    expect(req2.requiresManager).toBe(true);
    const rejected = await decideStockCorrectionInDb(tx, {
      orgId: "org_a",
      correctionId: req2.correctionId,
      decision: "reject",
      decisionNote: "Recount needed",
      expectedApprovalSnapshot: {
        currentUnitPricePaisa: null,
        originallyRequiresManager: true,
        maxUnits: 10,
        maxValuePkr: 10_000,
      },
      actorUserId: "u_sup",
      actorMembershipId: "mem_sup",
      actorRole: "supervisor",
    });
    expect(rejected.status).toBe("rejected");
  });

  it("prioritizes zero-stock items before truncating lowAndZeroStockItems at 15 while keeping exact counts", async () => {
    // 16 non-zero low-stock items sorting alphabetically first, plus a zero-stock item sorting last!
    const stockRows = Array.from({ length: 16 }, (_, idx) => {
      const code = String(idx + 1).padStart(2, "0");
      return {
        warehouse_id: "wh_1",
        warehouse_code: "WH-LHR-1",
        warehouse_name: "Lahore Central",
        product_id: `prod_${code}`,
        sku: `A-LOW-${code}`,
        product_name: `Low Item ${code}`,
        category_code: "STAPLES",
        unit_code: "BAG",
        decimal_places: 0,
        qty_on_hand: idx === 0 ? "10.000" : "3.000", // item 01 is at-minimum (10==10)
        qty_in_transit_in: "0.000",
        min_qty: "10.000",
        agreed_unit_price_pkr: "100.00",
        version: "1",
      };
    });
    stockRows.push({
      warehouse_id: "wh_1",
      warehouse_code: "WH-LHR-1",
      warehouse_name: "Lahore Central",
      product_id: "prod_zero",
      sku: "Z-ZERO-LAST",
      product_name: "Zero Last Item",
      category_code: "STAPLES",
      unit_code: "BAG",
      decimal_places: 0,
      qty_on_hand: "0.000",
      qty_in_transit_in: "0.000",
      min_qty: "12.000",
      agreed_unit_price_pkr: "250.00",
      version: "1",
    });

    const tx = {
      async query(sql: string) {
        if (sql.includes("FROM public.company_settings")) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes("FROM public.warehouse_stock")) {
          return {
            rows: stockRows,
            rowCount: stockRows.length,
          };
        }
        return { rows: [], rowCount: 0 };
      },
    } as unknown as PgClientLike;

    const summary = await getDashboardSummaryFromDb(tx, "org_a", ["wh_1"]);
    expect(summary.zeroStockCount).toBe(1);
    expect(summary.lowStockCount).toBe(17);
    expect(summary.lowAndZeroStockItems).toHaveLength(15);
    expect(summary.lowAndZeroStockItems[0]?.sku).toBe("Z-ZERO-LAST");
    expect(summary.lowAndZeroStockItems[0]?.isZeroStock).toBe(true);
    // Access boundaries: empty accessibleWarehouseIds must yield zero items and counts
    const emptyScope = await getDashboardSummaryFromDb(tx, "org_a", []);
    expect(emptyScope.zeroStockCount).toBe(0);
    expect(emptyScope.lowStockCount).toBe(0);
    expect(emptyScope.lowAndZeroStockItems).toEqual([]);
  });
});
