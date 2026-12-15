import type { PgClientLike } from "./client.ts";
import { computeTransferExpectedArrival } from "../inventory/calendar.ts";

export interface SeedAccessDefaultsResult {
  orgId: string;
  settingsCreated: boolean;
}

export interface DemoCompanyFixtureIds {
  orgAId: string;
  orgBId: string;
  managerAUserId: string;
  managerAMembershipId: string;
  supervisorA1UserId: string;
  supervisorA1MembershipId: string;
  staffA1UserId: string;
  staffA1MembershipId: string;
  managerBUserId: string;
  managerBMembershipId: string;
  supervisorB1UserId: string;
  supervisorB1MembershipId: string;
  staffB1UserId: string;
  staffB1MembershipId: string;
}

export interface SeedTwoCompanyDemoResult {
  orgAId: string;
  orgBId: string;
  alreadySeeded: boolean;
  movementsInserted: number;
  nowIso: string;
}

const DEFAULT_DEMO_IDS: DemoCompanyFixtureIds = {
  orgAId: "org_demo_al_madina",
  orgBId: "org_demo_ravi_traders",
  managerAUserId: "usr_demo_a_mgr",
  managerAMembershipId: "mem_demo_a_mgr",
  supervisorA1UserId: "usr_demo_a_sup1",
  supervisorA1MembershipId: "mem_demo_a_sup1",
  staffA1UserId: "usr_demo_a_stf1",
  staffA1MembershipId: "mem_demo_a_stf1",
  managerBUserId: "usr_demo_b_mgr",
  managerBMembershipId: "mem_demo_b_mgr",
  supervisorB1UserId: "usr_demo_b_sup1",
  supervisorB1MembershipId: "mem_demo_b_sup1",
  staffB1UserId: "usr_demo_b_stf1",
  staffB1MembershipId: "mem_demo_b_stf1",
};

function assertValidTenantId(targetOrgId: string): string {
  const orgId = targetOrgId.trim();
  if (!orgId || /\s/.test(orgId) || /[\u0000-\u001F\u007F]/.test(orgId)) {
    throw new Error(
      "Target organization ID must be a non-empty identifier without whitespace or control characters.",
    );
  }
  return orgId;
}

/**
 * Seeds baseline Stockroom Inventory settings for `targetOrgId` under `FORCE ROW LEVEL SECURITY`.
 */
export async function seedCompanyAccessDefaults(
  client: PgClientLike,
  targetOrgId: string,
): Promise<SeedAccessDefaultsResult> {
  const orgId = assertValidTenantId(targetOrgId);

  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const res = await client.query(
      `INSERT INTO public.company_settings (org_id)
       VALUES ($1)
       ON CONFLICT (org_id) DO NOTHING`,
      [orgId],
    );
    await client.query("COMMIT");
    return {
      orgId,
      settingsCreated: (res.rowCount ?? 0) > 0,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

async function seedCompanyCatalogAndStock(
  client: PgClientLike,
  input: {
    orgId: string;
    companyTag: "A" | "B";
    managerUserId: string;
    managerMembershipId: string;
    supervisor1UserId: string;
    supervisor1MembershipId: string;
    staff1UserId: string;
    staff1MembershipId: string;
    warehouses: [
      { id: string; code: string; name: string; isPilot: boolean },
      { id: string; code: string; name: string; isPilot: boolean },
    ];
    prices: {
      flour: string;
      riceBag: string;
      riceLoose: string;
      oil: string;
      sugar: string;
      tea: string;
    };
    stock: {
      wh1: {
        flour: string;
        riceBag: string;
        riceLoose: string;
        oil: string;
        sugar: string;
        teaOpening: string;
      };
      wh2: {
        flour: string;
        riceBagOpening: string;
        riceLoose: string;
        oil: string;
        sugar: string;
        tea: string;
      };
    };
    includePartialPoAndOverdueTransfer: boolean;
    nowMs: number;
  },
): Promise<{ alreadySeeded: boolean; movementsInserted: number }> {
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [
    input.orgId,
  ]);

  let movementsInserted = 0;

  await client.query(
    `INSERT INTO public.company_settings (
       org_id, timezone, working_days, cutoff_hour,
       po_manager_threshold_pkr, supervisor_max_units, supervisor_max_value_pkr
     )
     VALUES ($1, 'Asia/Karachi', 'mon-sat', 18, 50000, 10, 10000)
     ON CONFLICT (org_id) DO NOTHING`,
    [input.orgId],
  );

  await client.query(
    `INSERT INTO public.company_holidays (org_id, holiday_date, label, created_by)
     VALUES ($1, '2026-03-23', 'Pakistan Day', $2)
     ON CONFLICT (org_id, holiday_date) DO NOTHING`,
    [input.orgId, input.managerUserId],
  );

  const [wh1, wh2] = input.warehouses;
  for (const wh of [wh1, wh2]) {
    await client.query(
      `INSERT INTO public.warehouses (org_id, warehouse_id, code, name, is_pilot, active)
       VALUES ($1, $2, $3, $4, $5, true)
       ON CONFLICT (org_id, warehouse_id) DO NOTHING`,
      [input.orgId, wh.id, wh.code, wh.name, wh.isPilot],
    );
  }

  for (const roleRow of [
    {
      membershipId: input.managerMembershipId,
      userId: input.managerUserId,
      role: "manager",
    },
    {
      membershipId: input.supervisor1MembershipId,
      userId: input.supervisor1UserId,
      role: "supervisor",
    },
    {
      membershipId: input.staff1MembershipId,
      userId: input.staff1UserId,
      role: "staff",
    },
  ]) {
    await client.query(
      `INSERT INTO public.inventory_user_roles (
         org_id, membership_id, user_id, role, assigned_by
       )
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (org_id, membership_id) DO NOTHING`,
      [
        input.orgId,
        roleRow.membershipId,
        roleRow.userId,
        roleRow.role,
        input.managerUserId,
      ],
    );
  }

  for (const grant of [
    {
      accessId: `acc_${input.companyTag}_sup1_wh1`,
      membershipId: input.supervisor1MembershipId,
      userId: input.supervisor1UserId,
    },
    {
      accessId: `acc_${input.companyTag}_stf1_wh1`,
      membershipId: input.staff1MembershipId,
      userId: input.staff1UserId,
    },
  ]) {
    await client.query(
      `INSERT INTO public.warehouse_access (
         org_id, access_id, membership_id, user_id, warehouse_id,
         access_kind, can_write, granted_by, expires_at
       )
       VALUES ($1, $2, $3, $4, $5, 'permanent', true, $6, NULL)
       ON CONFLICT (org_id, access_id) DO NOTHING`,
      [
        input.orgId,
        grant.accessId,
        grant.membershipId,
        grant.userId,
        wh1.id,
        input.managerUserId,
      ],
    );
  }

  for (const unit of [
    { code: "BAG", label: "Bag", dec: 0 },
    { code: "CTN", label: "Carton", dec: 0 },
    { code: "KG", label: "Kilogram", dec: 3 },
  ]) {
    await client.query(
      `INSERT INTO public.units (org_id, unit_code, label, decimal_places, active)
       VALUES ($1, $2, $3, $4, true)
       ON CONFLICT (org_id, unit_code) DO NOTHING`,
      [input.orgId, unit.code, unit.label, unit.dec],
    );
  }

  const catStaples = `cat_${input.companyTag}_staples`;
  const catOils = `cat_${input.companyTag}_oils`;
  const catBeverages = `cat_${input.companyTag}_beverages`;
  for (const cat of [
    { id: catStaples, code: "STAPLES", name: "Flour, Rice & Sugar" },
    { id: catOils, code: "OILS", name: "Cooking Oils & Ghee" },
    { id: catBeverages, code: "BEVERAGES", name: "Tea & Drinks" },
  ]) {
    await client.query(
      `INSERT INTO public.categories (org_id, category_id, code, name, active)
       VALUES ($1, $2, $3, $4, true)
       ON CONFLICT (org_id, category_id) DO NOTHING`,
      [input.orgId, cat.id, cat.code, cat.name],
    );
  }

  const supMill = `sup_${input.companyTag}_mill`;
  const supOil = `sup_${input.companyTag}_oil`;
  await client.query(
    `INSERT INTO public.suppliers (org_id, supplier_id, code, name, contact_name, phone, city, lead_time_days, active)
     VALUES
       ($1, $2, 'SUP-ANM', $3, 'Tariq Mehmood', '+92-300-1112233', 'Lahore', 2, true),
       ($1, $4, 'SUP-KOH', $5, 'Kamran Siddiq', '+92-321-4445566', 'Lahore', 3, true)
     ON CONFLICT (org_id, supplier_id) DO NOTHING`,
    [
      input.orgId,
      supMill,
      input.companyTag === "A" ? "Al-Noor Flour & Rice Mill" : "Punjab Grain & Rice Co.",
      supOil,
      input.companyTag === "A" ? "Kohinoor Oils & Staples" : "Ravi Oil & Beverages",
    ],
  );

  const prodFlour = `prod_${input.companyTag}_flour`;
  const prodRiceBag = `prod_${input.companyTag}_rice5`;
  const prodRiceKg = `prod_${input.companyTag}_ricekg`;
  const prodOil = `prod_${input.companyTag}_oil5`;
  const prodSugar = `prod_${input.companyTag}_sugar50`;
  const prodTea = `prod_${input.companyTag}_tea1`;

  const products = [
    { id: prodFlour, sku: "FLR-20KG", name: "Ashraf Chakki Flour 20kg Bag", cat: catStaples, unit: "BAG", sup: supMill, price: input.prices.flour },
    { id: prodRiceBag, sku: "RICE-5KG", name: "Super Kernel Basmati 5kg Bag", cat: catStaples, unit: "BAG", sup: supMill, price: input.prices.riceBag },
    { id: prodRiceKg, sku: "RICE-KG", name: "Loose Sella Basmati Rice (kg)", cat: catStaples, unit: "KG", sup: supMill, price: input.prices.riceLoose },
    { id: prodOil, sku: "OIL-5LTR", name: "Cooking Oil 5L Carton", cat: catOils, unit: "CTN", sup: supOil, price: input.prices.oil },
    { id: prodSugar, sku: "SUG-50KG", name: "White Sugar 50kg Bag", cat: catStaples, unit: "BAG", sup: supMill, price: input.prices.sugar },
    { id: prodTea, sku: "TEA-1KG", name: "Black Tea 1kg Carton", cat: catBeverages, unit: "CTN", sup: supOil, price: input.prices.tea },
  ];

  for (const p of products) {
    await client.query(
      `INSERT INTO public.products (org_id, product_id, sku, name, category_id, unit_code, active)
       VALUES ($1, $2, $3, $4, $5, $6, true)
       ON CONFLICT (org_id, product_id) DO NOTHING`,
      [input.orgId, p.id, p.sku, p.name, p.cat, p.unit],
    );
    await client.query(
      `INSERT INTO public.supplier_products (
         org_id, supplier_id, product_id, agreed_unit_price_pkr, min_order_qty, is_preferred, active, updated_by
       )
       VALUES ($1, $2, $3, $4::numeric(14, 2), 1.000, true, true, $5)
       ON CONFLICT (org_id, supplier_id, product_id) DO NOTHING`,
      [input.orgId, p.sup, p.id, p.price, input.managerUserId],
    );
  }

  const sentinelKey = `seed:${input.companyTag}:opening_complete`;
  const existingCheck = await client.query<{ movement_id: string }>(
    `SELECT movement_id FROM public.stock_movements WHERE org_id = $1 AND idempotency_key = $2 LIMIT 1`,
    [input.orgId, sentinelKey],
  );
  if (existingCheck.rows[0]) {
    return { alreadySeeded: true, movementsInserted: 0 };
  }

  const stockRows = [
    { keySuffix: "wh1:FLR-20KG", whId: wh1.id, prodId: prodFlour, qty: input.stock.wh1.flour, min: "15.000", inTransit: "0.000" },
    { keySuffix: "wh1:RICE-5KG", whId: wh1.id, prodId: prodRiceBag, qty: input.stock.wh1.riceBag, min: "15.000", inTransit: input.includePartialPoAndOverdueTransfer ? "6.000" : "0.000" },
    { keySuffix: "wh1:RICE-KG", whId: wh1.id, prodId: prodRiceKg, qty: input.stock.wh1.riceLoose, min: "25.000", inTransit: "0.000" },
    { keySuffix: "wh1:OIL-5LTR", whId: wh1.id, prodId: prodOil, qty: input.stock.wh1.oil, min: "10.000", inTransit: "0.000" },
    { keySuffix: "wh1:SUG-50KG", whId: wh1.id, prodId: prodSugar, qty: input.stock.wh1.sugar, min: "12.000", inTransit: "0.000" },
    { keySuffix: "wh1:TEA-1KG", whId: wh1.id, prodId: prodTea, qty: input.stock.wh1.teaOpening, min: "10.000", inTransit: "0.000" },
    { keySuffix: "wh2:FLR-20KG", whId: wh2.id, prodId: prodFlour, qty: input.stock.wh2.flour, min: "10.000", inTransit: "0.000" },
    { keySuffix: "wh2:RICE-5KG", whId: wh2.id, prodId: prodRiceBag, qty: input.stock.wh2.riceBagOpening, min: "10.000", inTransit: "0.000" },
    { keySuffix: "wh2:RICE-KG", whId: wh2.id, prodId: prodRiceKg, qty: input.stock.wh2.riceLoose, min: "20.000", inTransit: "0.000" },
    { keySuffix: "wh2:OIL-5LTR", whId: wh2.id, prodId: prodOil, qty: input.stock.wh2.oil, min: "8.000", inTransit: "0.000" },
    { keySuffix: "wh2:SUG-50KG", whId: wh2.id, prodId: prodSugar, qty: input.stock.wh2.sugar, min: "10.000", inTransit: "0.000" },
    { keySuffix: "wh2:TEA-1KG", whId: wh2.id, prodId: prodTea, qty: input.stock.wh2.tea, min: "8.000", inTransit: "0.000" },
  ];

  for (let i = 0; i < stockRows.length; i++) {
    const s = stockRows[i]!;
    await client.query(
      `INSERT INTO public.warehouse_stock (org_id, warehouse_id, product_id, qty_on_hand, qty_in_transit_in, min_qty)
       VALUES ($1, $2, $3, $4::numeric(14, 3), $5::numeric(14, 3), $6::numeric(14, 3))
       ON CONFLICT (org_id, warehouse_id, product_id) DO NOTHING`,
      [input.orgId, s.whId, s.prodId, s.qty, s.inTransit, s.min],
    );
    if (Number(s.qty) > 0) {
      await client.query(
        `INSERT INTO public.stock_movements (
           org_id, movement_id, warehouse_id, product_id, movement_kind,
           qty_delta, balance_before, balance_after, unit_price_pkr,
           reference_type, reference_id, reason, actor_user_id, actor_membership_id, idempotency_key
         )
         VALUES ($1, $2, $3, $4, 'opening_balance', $5::numeric(14, 3), 0, $5::numeric(14, 3), NULL, 'seed', 'seed_v1', 'Demo opening balance', $6, $7, $8)
         ON CONFLICT (org_id, idempotency_key) DO NOTHING`,
        [
          input.orgId,
          `mov_seed_${input.companyTag}_${i}`,
          s.whId,
          s.prodId,
          s.qty,
          input.managerUserId,
          input.managerMembershipId,
          i === 0 ? sentinelKey : `seed:${input.companyTag}:${s.keySuffix}`,
        ],
      );
      movementsInserted += 1;
    }
  }

  if (input.includePartialPoAndOverdueTransfer) {
    const trDispatchMs = input.nowMs - 4 * 24 * 60 * 60 * 1000;
    const trExpected = computeTransferExpectedArrival({
      dispatchedAtMs: trDispatchMs,
      timezone: "Asia/Karachi",
      workingDays: "mon-sat",
      cutoffHour: 18,
    });
    const trId = `tr_${input.companyTag}_1001`;
    await client.query(
      `INSERT INTO public.transfers (
         org_id, transfer_id, transfer_number, source_warehouse_id, dest_warehouse_id,
         status, dispatched_by, dispatched_by_membership_id, dispatched_at,
         expected_arrival_at, agreed_later_arrival, note, idempotency_key
       )
       VALUES ($1, $2, 'TR-A-1001', $3, $4, 'in_transit', $5, $6, $7::timestamptz, $8::timestamptz, false, 'Replenish WH1 Basmati 5kg', 'seed:A:tr1001')
       ON CONFLICT (org_id, transfer_id) DO NOTHING`,
      [
        input.orgId,
        trId,
        wh2.id,
        wh1.id,
        input.managerUserId,
        input.managerMembershipId,
        new Date(trDispatchMs).toISOString(),
        new Date(trExpected.expectedArrivalAtUtcMs).toISOString(),
      ],
    );
    await client.query(
      `INSERT INTO public.transfer_lines (org_id, transfer_id, line_no, product_id, qty_dispatched)
       VALUES ($1, $2, 1, $3, 6.000)
       ON CONFLICT (org_id, transfer_id, line_no) DO NOTHING`,
      [input.orgId, trId, prodRiceBag],
    );
    await client.query(
      `UPDATE public.warehouse_stock
       SET qty_on_hand = 12.000, version = version + 1, updated_at = now()
       WHERE org_id = $1 AND warehouse_id = $2 AND product_id = $3 AND qty_on_hand = 18.000`,
      [input.orgId, wh2.id, prodRiceBag],
    );
    await client.query(
      `INSERT INTO public.stock_movements (
         org_id, movement_id, warehouse_id, product_id, movement_kind,
         qty_delta, balance_before, balance_after, unit_price_pkr,
         reference_type, reference_id, reason, actor_user_id, actor_membership_id, idempotency_key
       )
       VALUES ($1, 'mov_seed_A_tr1001_out', $2, $3, 'transfer_out', -6.000, 18.000, 12.000, NULL, 'transfer', $4, 'Demo overdue transfer TR-A-1001 dispatch', $5, $6, 'seed:A:tr1001:out')
       ON CONFLICT (org_id, idempotency_key) DO NOTHING`,
      [
        input.orgId,
        wh2.id,
        prodRiceBag,
        trId,
        input.managerUserId,
        input.managerMembershipId,
      ],
    );
    movementsInserted += 1;

    const poId = `po_${input.companyTag}_1001`;
    const dueStr = new Date(input.nowMs + 2 * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);
    await client.query(
      `INSERT INTO public.purchase_orders (
         org_id, po_id, po_number, supplier_id, warehouse_id, status,
         total_pkr, requires_manager, due_date, note,
         created_by, created_by_membership_id, decided_by, decided_by_membership_id, decided_at, idempotency_key
       )
       VALUES ($1, $2, 'PO-A-1001', $3, $4, 'partially_received', 84000.00, true, $5::date, 'Monthly tea restock (partial arrival)', $6, $7, $8, $9, now(), 'seed:A:po1001')
       ON CONFLICT (org_id, po_id) DO NOTHING`,
      [
        input.orgId,
        poId,
        supOil,
        wh1.id,
        dueStr,
        input.supervisor1UserId,
        input.supervisor1MembershipId,
        input.managerUserId,
        input.managerMembershipId,
      ],
    );
    await client.query(
      `INSERT INTO public.purchase_order_lines (
         org_id, po_id, line_no, product_id, qty_ordered, agreed_unit_price_pkr, line_total_pkr,
         qty_usable_received, qty_damaged, qty_shortage
       )
       VALUES ($1, $2, 1, $3, 20.000, 4200.00, 84000.00, 14.000, 1.000, 0.000)
       ON CONFLICT (org_id, po_id, line_no) DO NOTHING`,
      [input.orgId, poId, prodTea],
    );
    const rcpId = `rcp_${input.companyTag}_1001`;
    await client.query(
      `INSERT INTO public.inventory_receipts (
         org_id, receipt_id, source_kind, po_id, warehouse_id, reference_note,
         received_by, received_by_membership_id, idempotency_key
       )
       VALUES ($1, $2, 'purchase_order', $3, $4, 'Partial delivery GRN-1001 (1 carton water-damaged)', $5, $6, 'seed:A:po1001:rcp1')
       ON CONFLICT (org_id, receipt_id) DO NOTHING`,
      [
        input.orgId,
        rcpId,
        poId,
        wh1.id,
        input.supervisor1UserId,
        input.supervisor1MembershipId,
      ],
    );
    await client.query(
      `INSERT INTO public.inventory_receipt_lines (
         org_id, receipt_id, line_no, product_id, usable_qty, damaged_qty, shortage_qty, damage_or_shortage_note
       )
       VALUES ($1, $2, 1, $3, 14.000, 1.000, 0.000, '1 carton damaged on truck')
       ON CONFLICT (org_id, receipt_id, line_no) DO NOTHING`,
      [input.orgId, rcpId, prodTea],
    );
    await client.query(
      `UPDATE public.warehouse_stock
       SET qty_on_hand = 19.000, version = version + 1, updated_at = now()
       WHERE org_id = $1 AND warehouse_id = $2 AND product_id = $3`,
      [input.orgId, wh1.id, prodTea],
    );
    await client.query(
      `INSERT INTO public.stock_movements (
         org_id, movement_id, warehouse_id, product_id, movement_kind,
         qty_delta, balance_before, balance_after, unit_price_pkr,
         reference_type, reference_id, reason, actor_user_id, actor_membership_id, idempotency_key
       )
       VALUES ($1, 'mov_seed_A_po1001_in', $2, $3, 'po_receipt', 14.000, 5.000, 19.000, 4200.00, 'purchase_order', $4, 'Partial PO-A-1001 receipt (14 usable, 1 damaged)', $5, $6, 'seed:A:po1001:in')
       ON CONFLICT (org_id, idempotency_key) DO NOTHING`,
      [
        input.orgId,
        wh1.id,
        prodTea,
        rcpId,
        input.supervisor1UserId,
        input.supervisor1MembershipId,
      ],
    );
    movementsInserted += 1;
  }

  return { alreadySeeded: false, movementsInserted };
}

/**
 * Repeatable sample dataset for two wholesale companies (dev & test branches only):
 * - Two warehouses each, overlapping SKUs (`FLR-20KG`, `RICE-5KG`, `RICE-KG`, `OIL-5LTR`, `SUG-50KG`, `TEA-1KG`)
 * - Deliberately different counts and supplier PKR prices
 * - Zero-stock oil in WH1 with spare in WH2, sugar exactly at min (12), partial PO-A-1001, overdue TR-A-1001.
 */
export async function seedTwoCompanyDemoData(
  client: PgClientLike,
  fixtures: Partial<DemoCompanyFixtureIds> = {},
  nowMs = Date.now(),
): Promise<SeedTwoCompanyDemoResult> {
  const ids: DemoCompanyFixtureIds = { ...DEFAULT_DEMO_IDS, ...fixtures };
  assertValidTenantId(ids.orgAId);
  assertValidTenantId(ids.orgBId);
  if (ids.orgAId === ids.orgBId) {
    throw new Error("Two-company demo seed requires distinct company IDs.");
  }

  await client.query("BEGIN");
  try {
    const resA = await seedCompanyCatalogAndStock(client, {
      orgId: ids.orgAId,
      companyTag: "A",
      managerUserId: ids.managerAUserId,
      managerMembershipId: ids.managerAMembershipId,
      supervisor1UserId: ids.supervisorA1UserId,
      supervisor1MembershipId: ids.supervisorA1MembershipId,
      staff1UserId: ids.staffA1UserId,
      staff1MembershipId: ids.staffA1MembershipId,
      warehouses: [
        { id: "wh_A_lhr1", code: "WH-LHR-1", name: "Shah Alam Pilot", isPilot: true },
        { id: "wh_A_lhr2", code: "WH-LHR-2", name: "Badami Bagh Hub", isPilot: false },
      ],
      prices: {
        flour: "2450.00",
        riceBag: "1650.00",
        riceLoose: "310.00",
        oil: "2800.00",
        sugar: "6900.00",
        tea: "4200.00",
      },
      stock: {
        wh1: { flour: "45.000", riceBag: "30.000", riceLoose: "62.500", oil: "0.000", sugar: "12.000", teaOpening: "5.000" },
        wh2: { flour: "22.000", riceBagOpening: "18.000", riceLoose: "40.000", oil: "28.000", sugar: "24.000", tea: "12.000" },
      },
      includePartialPoAndOverdueTransfer: true,
      nowMs,
    });

    const resB = await seedCompanyCatalogAndStock(client, {
      orgId: ids.orgBId,
      companyTag: "B",
      managerUserId: ids.managerBUserId,
      managerMembershipId: ids.managerBMembershipId,
      supervisor1UserId: ids.supervisorB1UserId,
      supervisor1MembershipId: ids.supervisorB1MembershipId,
      staff1UserId: ids.staffB1UserId,
      staff1MembershipId: ids.staffB1MembershipId,
      warehouses: [
        { id: "wh_B_lhr1", code: "WH-LHR-1", name: "Ravi North Depot", isPilot: true },
        { id: "wh_B_guj1", code: "WH-GUJ-1", name: "Gujranwala Branch", isPilot: false },
      ],
      prices: {
        flour: "2520.00",
        riceBag: "1720.00",
        riceLoose: "325.00",
        oil: "2890.00",
        sugar: "7050.00",
        tea: "4350.00",
      },
      stock: {
        wh1: { flour: "80.000", riceBag: "14.000", riceLoose: "18.250", oil: "19.000", sugar: "30.000", teaOpening: "16.000" },
        wh2: { flour: "12.000", riceBagOpening: "40.000", riceLoose: "55.000", oil: "15.000", sugar: "18.000", tea: "9.000" },
      },
      includePartialPoAndOverdueTransfer: false,
      nowMs,
    });

    await client.query("COMMIT");
    return {
      orgAId: ids.orgAId,
      orgBId: ids.orgBId,
      alreadySeeded: resA.alreadySeeded && resB.alreadySeeded,
      movementsInserted: resA.movementsInserted + resB.movementsInserted,
      nowIso: new Date(nowMs).toISOString(),
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}
