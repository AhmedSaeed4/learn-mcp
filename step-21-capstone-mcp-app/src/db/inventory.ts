import type { PgClientLike } from "./client";
import { ToolInputError } from "./queries";
import {
  canApprovePurchaseOrder,
  evaluateCorrectionApprovalPolicy, supervisorCorrectionLimit,
  type InventoryRole,
} from "../access/rules";
import {
  computeTransferExpectedArrival,
  isPurchaseOrderOverdue,
  isTransferOverdue,
} from "../inventory/calendar";
import {
  computeLineTotalPaisa,
  formatDbPkr,
  formatDbQuantity,
  formatUnitQuantity,
  paisaToPkrNumber,
  parsePkrToPaisa,
  parseScaledDecimal,
  parseUnitQuantityMillis,
} from "../inventory/money";
import {
  DEFAULT_COMPANY_INVENTORY_SETTINGS,
  ensureCompanyDefaults,
  getCompanySettingsFromDb,
  listCompanyHolidaysFromDb,
} from "./access";

export interface ProductRow {
  productId: string;
  sku: string;
  name: string;
  categoryCode: string;
  categoryName: string;
  unitCode: string;
  decimalPlaces: number;
  active: boolean;
  preferredSupplierCode: string | null;
  preferredSupplierName: string | null;
  preferredUnitPricePaisa: bigint | null;
}

export interface SupplierProductLinkRow {
  supplierId: string;
  supplierCode: string;
  productId: string;
  sku: string;
  productName: string;
  unitCode: string;
  decimalPlaces: number;
  supplierSku: string | null;
  agreedUnitPricePaisa: bigint;
  minOrderQtyMillis: bigint;
  leadTimeDays: number | null;
  isPreferred: boolean;
  active: boolean;
}

export interface SupplierRow {
  supplierId: string;
  code: string;
  name: string;
  contactName: string | null;
  phone: string | null;
  city: string | null;
  leadTimeDays: number;
  active: boolean;
  products: SupplierProductLinkRow[];
}

export interface WarehouseStockRow {
  warehouseId: string;
  warehouseCode: string;
  warehouseName: string;
  productId: string;
  sku: string;
  productName: string;
  categoryCode: string;
  unitCode: string;
  decimalPlaces: number;
  qtyOnHandMillis: bigint;
  qtyInTransitInMillis: bigint;
  minQtyMillis: bigint;
  isLowStock: boolean;
  isZeroStock: boolean;
  preferredUnitPricePaisa: bigint | null;
  version: number;
}

export interface ReorderCandidateRow {
  warehouseId: string;
  warehouseCode: string;
  warehouseName: string;
  productId: string;
  sku: string;
  productName: string;
  unitCode: string;
  decimalPlaces: number;
  qtyOnHandMillis: bigint;
  qtyInTransitInMillis: bigint;
  minQtyMillis: bigint;
  shortfallMillis: bigint;
  projectedShortfallMillis: bigint;
  transfersDueMillis: bigint;
  transfersLateMillis: bigint;
  purchasesDueMillis: bigint;
  purchasesLateMillis: bigint;
  preferredSupplierCode: string | null;
  preferredSupplierName: string | null;
  preferredUnitPricePaisa: bigint | null;
  bestSource: {
    warehouseId: string;
    warehouseCode: string;
    warehouseName: string;
    spareQtyMillis: bigint;
    suggestedQtyMillis: bigint;
  } | null;
}

function dbQtyMillis(raw: string | number | null | undefined): bigint {
  if (raw === null || raw === undefined) {
    return 0n;
  }
  return parseScaledDecimal(raw, 3, "DB quantity", 3);
}

function dbPaisa(raw: string | number | null | undefined): bigint | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  return parsePkrToPaisa(raw, "DB PKR amount");
}

function maxBigInt(a: bigint, b: bigint): bigint {
  return a >= b ? a : b;
}

function minBigInt(a: bigint, b: bigint): bigint {
  return a <= b ? a : b;
}

async function lockOrCreateStockRow(
  tx: PgClientLike,
  orgId: string,
  warehouseId: string,
  productId: string,
  allowCreate: boolean,
): Promise<{
  qtyOnHandMillis: bigint;
  qtyInTransitInMillis: bigint;
  minQtyMillis: bigint;
  version: number;
}> {
  if (allowCreate) {
    await tx.query(
      `INSERT INTO public.warehouse_stock (org_id, warehouse_id, product_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (org_id, warehouse_id, product_id) DO NOTHING`,
      [orgId, warehouseId, productId],
    );
  }
  const res = await tx.query<{
    qty_on_hand: string;
    qty_in_transit_in: string;
    min_qty: string;
    version: string;
  }>(
    `SELECT qty_on_hand::text, qty_in_transit_in::text, min_qty::text, version::text
     FROM public.warehouse_stock
     WHERE org_id = $1 AND warehouse_id = $2 AND product_id = $3
     FOR UPDATE`,
    [orgId, warehouseId, productId],
  );
  const row = res.rows[0];
  if (!row) {
    throw new ToolInputError(
      "Product has no stock balance record in this warehouse yet.",
    );
  }
  return {
    qtyOnHandMillis: dbQtyMillis(row.qty_on_hand),
    qtyInTransitInMillis: dbQtyMillis(row.qty_in_transit_in),
    minQtyMillis: dbQtyMillis(row.min_qty),
    version: Number(row.version),
  };
}

async function applyStockDeltaWithLedger(
  tx: PgClientLike,
  input: {
    orgId: string;
    warehouseId: string;
    productId: string;
    movementKind:
      | "opening_balance"
      | "manual_receipt"
      | "manual_dispatch"
      | "correction_adjustment"
      | "transfer_out"
      | "transfer_in"
      | "po_receipt";
    qtyDeltaMillis: bigint;
    inTransitDeltaMillis?: bigint;
    unitPricePaisa: bigint | null;
    referenceType: "manual" | "correction" | "transfer" | "purchase_order" | "seed";
    referenceId: string;
    reason: string;
    actorUserId: string;
    actorMembershipId: string;
    idempotencyKey?: string | null;
    requestFingerprint?: string | null;
    allowCreateRow?: boolean;
  },
): Promise<{
  movementId: string;
  balanceBeforeMillis: bigint;
  balanceAfterMillis: bigint;
}> {
  if (input.qtyDeltaMillis === 0n) {
    throw new ToolInputError("Stock movement quantity cannot be zero.");
  }

  const locked = await lockOrCreateStockRow(
    tx,
    input.orgId,
    input.warehouseId,
    input.productId,
    input.allowCreateRow ?? input.qtyDeltaMillis > 0n,
  );
  const afterMillis = locked.qtyOnHandMillis + input.qtyDeltaMillis;
  if (afterMillis < 0n) {
    throw new ToolInputError(
      `Insufficient available stock (on hand ${formatDbQuantity(locked.qtyOnHandMillis)}, attempted change ${formatDbQuantity(input.qtyDeltaMillis)}). Negative stock is not allowed.`,
    );
  }
  const nextTransitMillis = maxBigInt(
    0n,
    locked.qtyInTransitInMillis + (input.inTransitDeltaMillis ?? 0n),
  );

  await tx.query(
    `UPDATE public.warehouse_stock
     SET qty_on_hand = $4::numeric(14, 3),
         qty_in_transit_in = $5::numeric(14, 3),
         version = version + 1,
         updated_at = now()
     WHERE org_id = $1 AND warehouse_id = $2 AND product_id = $3`,
    [
      input.orgId,
      input.warehouseId,
      input.productId,
      formatDbQuantity(afterMillis),
      formatDbQuantity(nextTransitMillis),
    ],
  );

  const movementId = `mov_${crypto.randomUUID()}`;
  await tx.query(
    `INSERT INTO public.stock_movements (
       org_id, movement_id, warehouse_id, product_id, movement_kind,
       qty_delta, balance_before, balance_after, unit_price_pkr,
       reference_type, reference_id, reason, actor_user_id, actor_membership_id,
       idempotency_key, request_fingerprint
     )
     VALUES (
       $1, $2, $3, $4, $5,
       $6::numeric(14, 3), $7::numeric(14, 3), $8::numeric(14, 3), $9::numeric(14, 2),
       $10, $11, $12, $13, $14,
       $15, $16
     )`,
    [
      input.orgId,
      movementId,
      input.warehouseId,
      input.productId,
      input.movementKind,
      formatDbQuantity(input.qtyDeltaMillis),
      formatDbQuantity(locked.qtyOnHandMillis),
      formatDbQuantity(afterMillis),
      input.unitPricePaisa !== null ? formatDbPkr(input.unitPricePaisa) : null,
      input.referenceType,
      input.referenceId,
      input.reason,
      input.actorUserId,
      input.actorMembershipId,
      input.idempotencyKey ?? null,
      input.requestFingerprint ?? null,
    ],
  );

  return {
    movementId,
    balanceBeforeMillis: locked.qtyOnHandMillis,
    balanceAfterMillis: afterMillis,
  };
}

export async function getProductBySkuFromDb(
  tx: PgClientLike,
  orgId: string,
  skuOrId: string,
): Promise<{
  productId: string;
  sku: string;
  name: string;
  unitCode: string;
  decimalPlaces: number;
  active: boolean;
} | null> {
  const res = await tx.query<{
    product_id: string;
    sku: string;
    name: string;
    unit_code: string;
    decimal_places: number;
    active: boolean;
  }>(
    `SELECT p.product_id, p.sku, p.name, p.unit_code, u.decimal_places, p.active
     FROM public.products p
     INNER JOIN public.units u
       ON u.org_id = p.org_id AND u.unit_code = p.unit_code
     WHERE p.org_id = $1 AND (p.product_id = $2 OR UPPER(p.sku) = UPPER($2))
     LIMIT 1`,
    [orgId, skuOrId.trim()],
  );
  const row = res.rows[0];
  if (!row) {
    return null;
  }
  return {
    productId: row.product_id,
    sku: row.sku,
    name: row.name,
    unitCode: row.unit_code,
    decimalPlaces: Number(row.decimal_places),
    active: Boolean(row.active),
  };
}

// These aliases are fixed SQL identifiers, never supplied by callers.
function preferredPriceSql(source:"p"|"ws") {
  return `SELECT s.code, s.name, sp.agreed_unit_price_pkr::text AS agreed_unit_price_pkr
       FROM public.supplier_products sp
       JOIN public.suppliers s ON s.org_id=sp.org_id AND s.supplier_id=sp.supplier_id
       WHERE sp.org_id=${source}.org_id AND sp.product_id=${source}.product_id
         AND sp.active AND s.active
       ORDER BY sp.is_preferred DESC, sp.agreed_unit_price_pkr ASC, sp.supplier_id ASC
       LIMIT 1`;
}

export async function getPreferredProductPricePaisaFromDb(
  tx: PgClientLike,
  orgId: string,
  productId: string,
): Promise<{
  supplierId: string;
  supplierCode: string;
  supplierName: string;
  unitPricePaisa: bigint;
} | null> {
  const res = await tx.query<{
    supplier_id: string;
    code: string;
    name: string;
    agreed_unit_price_pkr: string;
  }>(
    `SELECT sp.supplier_id, s.code, s.name, sp.agreed_unit_price_pkr::text
     FROM public.supplier_products sp
     INNER JOIN public.suppliers s
       ON s.org_id = sp.org_id AND s.supplier_id = sp.supplier_id
     WHERE sp.org_id = $1
       AND sp.product_id = $2
       AND sp.active = true
       AND s.active = true
     ORDER BY sp.is_preferred DESC, sp.agreed_unit_price_pkr ASC, sp.supplier_id ASC, s.code ASC
     LIMIT 1`,
    [orgId, productId],
  );
  const row = res.rows[0];
  if (!row) {
    return null;
  }
  return {
    supplierId: row.supplier_id,
    supplierCode: row.code,
    supplierName: row.name,
    unitPricePaisa: parsePkrToPaisa(row.agreed_unit_price_pkr, "Supplier unit price"),
  };
}

export async function listProductsFromDb(
  tx: PgClientLike,
  orgId: string,
  filters: {
    search?: string;
    categoryCode?: string;
    includeInactive?: boolean;
  } = {},
): Promise<ProductRow[]> {
  const pattern = filters.search?.trim() ? `%${filters.search.trim()}%` : null;
  const catCode = filters.categoryCode?.trim()
    ? filters.categoryCode.trim().toUpperCase()
    : null;
  const includeInactive = Boolean(filters.includeInactive);

  const res = await tx.query<{
    product_id: string;
    sku: string;
    name: string;
    category_code: string;
    category_name: string;
    unit_code: string;
    decimal_places: number;
    active: boolean;
    supplier_code: string | null;
    supplier_name: string | null;
    agreed_unit_price_pkr: string | null;
  }>(
    `SELECT p.product_id,
            p.sku,
            p.name,
            c.code AS category_code,
            c.name AS category_name,
            u.unit_code,
            u.decimal_places,
            p.active,
            pref.code AS supplier_code,
            pref.name AS supplier_name,
            pref.agreed_unit_price_pkr
     FROM public.products p
     INNER JOIN public.categories c
       ON c.org_id = p.org_id AND c.category_id = p.category_id
     INNER JOIN public.units u
       ON u.org_id = p.org_id AND u.unit_code = p.unit_code
     LEFT JOIN LATERAL (${preferredPriceSql("p")}) pref ON true
     WHERE p.org_id = $1
       AND ($2::boolean OR p.active = true)
       AND ($3::text IS NULL OR UPPER(c.code) = $3)
       AND ($4::text IS NULL OR p.sku ILIKE $4 OR p.name ILIKE $4)
     ORDER BY p.sku ASC`,
    [orgId, includeInactive, catCode, pattern],
  );

  return res.rows.map((row) => ({
    productId: row.product_id,
    sku: row.sku,
    name: row.name,
    categoryCode: row.category_code,
    categoryName: row.category_name,
    unitCode: row.unit_code,
    decimalPlaces: Number(row.decimal_places),
    active: Boolean(row.active),
    preferredSupplierCode: row.supplier_code,
    preferredSupplierName: row.supplier_name,
    preferredUnitPricePaisa: dbPaisa(row.agreed_unit_price_pkr),
  }));
}

export async function upsertProductInDb(
  tx: PgClientLike,
  input: {
    orgId: string;
    sku: string;
    name: string;
    categoryCode: string;
    categoryName: string;
    unitCode: string;
    unitLabel: string;
    decimalPlaces: number;
    active: boolean;
  },
): Promise<ProductRow> {
  await ensureCompanyDefaults(tx, input.orgId);
  const sku = input.sku.trim().toUpperCase();
  const categoryCode = input.categoryCode.trim().toUpperCase();
  const unitCode = input.unitCode.trim().toUpperCase();

  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ["unit:"+input.orgId]);
  const existingUnit = await tx.query<{ decimal_places: number }>(
    `SELECT decimal_places FROM public.units WHERE org_id = $1 AND unit_code = $2 LIMIT 1`,
    [input.orgId, unitCode],
  );
  if (
    existingUnit.rows[0] &&
    Number(existingUnit.rows[0].decimal_places) !== input.decimalPlaces
  ) {
    throw new ToolInputError(
      `Unit "${unitCode}" already exists with ${existingUnit.rows[0].decimal_places} decimal place(s). Cannot change precision to ${input.decimalPlaces}.`,
    );
  }

  await tx.query(
    `INSERT INTO public.units (org_id, unit_code, label, decimal_places, active)
     VALUES ($1, $2, $3, $4, true)
     ON CONFLICT (org_id, unit_code) DO UPDATE SET
       label = EXCLUDED.label`,
    [input.orgId, unitCode, input.unitLabel.trim(), input.decimalPlaces],
  );

  const catRes = await tx.query<{ category_id: string }>(
    `INSERT INTO public.categories (org_id, category_id, code, name, active)
     VALUES ($1, $2, $3, $4, true)
     ON CONFLICT (org_id, code) DO UPDATE SET
       name = EXCLUDED.name
     RETURNING category_id`,
    [
      input.orgId,
      `cat_${crypto.randomUUID()}`,
      categoryCode,
      input.categoryName.trim(),
    ],
  );
  const categoryId = catRes.rows[0]!.category_id;

  const prodRes = await tx.query<{ product_id: string }>(
    `INSERT INTO public.products (
       org_id, product_id, sku, name, category_id, unit_code, active, updated_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, now())
     ON CONFLICT (org_id, sku) DO UPDATE SET
       name = EXCLUDED.name,
       category_id = EXCLUDED.category_id,
       active = EXCLUDED.active,
       updated_at = now()
     WHERE products.unit_code = EXCLUDED.unit_code
     RETURNING product_id`,
    [
      input.orgId,
      `prod_${crypto.randomUUID()}`,
      sku,
      input.name.trim(),
      categoryId,
      unitCode,
      input.active,
    ],
  );

  if (!prodRes.rows.length) throw new ToolInputError("Existing SKU unit cannot change.");
  const listed = await listProductsFromDb(tx, input.orgId, {
    search: sku,
    includeInactive: true,
  });
  const matched = listed.find((p) => p.productId === prodRes.rows[0]!.product_id);
  if (!matched) {
    throw new Error("Upserted product could not be reloaded.");
  }
  return matched;
}

export async function listSuppliersFromDb(
  tx: PgClientLike,
  orgId: string,
  filters: { search?: string; sku?: string; includeInactive?: boolean } = {},
): Promise<SupplierRow[]> {
  const pattern = filters.search?.trim() ? `%${filters.search.trim()}%` : null;
  const skuFilter = filters.sku?.trim() ? filters.sku.trim().toUpperCase() : null;
  const includeInactive = Boolean(filters.includeInactive);

  const suppliersRes = await tx.query<{
    supplier_id: string;
    code: string;
    name: string;
    contact_name: string | null;
    phone: string | null;
    city: string | null;
    lead_time_days: number;
    active: boolean;
  }>(
    `SELECT s.supplier_id, s.code, s.name, s.contact_name, s.phone, s.city, s.lead_time_days, s.active
     FROM public.suppliers s
     WHERE s.org_id = $1
       AND ($2::boolean OR s.active = true)
       AND ($3::text IS NULL OR s.code ILIKE $3 OR s.name ILIKE $3)
       AND (
         $4::text IS NULL
         OR EXISTS (
           SELECT 1
           FROM public.supplier_products sp
           INNER JOIN public.products p
             ON p.org_id = sp.org_id AND p.product_id = sp.product_id
           WHERE sp.org_id = s.org_id
             AND sp.supplier_id = s.supplier_id
             AND UPPER(p.sku) = $4
         )
       )
     ORDER BY s.code ASC`,
    [orgId, includeInactive, pattern, skuFilter],
  );

  if (suppliersRes.rows.length === 0) {
    return [];
  }

  const linksRes = await tx.query<{
    supplier_id: string;
    supplier_code: string;
    product_id: string;
    sku: string;
    product_name: string;
    unit_code: string;
    decimal_places: number;
    supplier_sku: string | null;
    agreed_unit_price_pkr: string;
    min_order_qty: string;
    lead_time_days: number | null;
    is_preferred: boolean;
    active: boolean;
  }>(
    `SELECT sp.supplier_id,
            s.code AS supplier_code,
            sp.product_id,
            p.sku,
            p.name AS product_name,
            p.unit_code,
            u.decimal_places,
            sp.supplier_sku,
            sp.agreed_unit_price_pkr::text,
            sp.min_order_qty::text,
            sp.lead_time_days,
            sp.is_preferred,
            sp.active
     FROM public.supplier_products sp
     INNER JOIN public.suppliers s
       ON s.org_id = sp.org_id AND s.supplier_id = sp.supplier_id
     INNER JOIN public.products p
       ON p.org_id = sp.org_id AND p.product_id = sp.product_id
     INNER JOIN public.units u
       ON u.org_id = p.org_id AND u.unit_code = p.unit_code
     WHERE sp.org_id = $1
       AND ($2::text IS NULL OR UPPER(p.sku) = $2)
       AND ($3::boolean OR sp.active = true)
     ORDER BY sp.is_preferred DESC, p.sku ASC`,
    [orgId, skuFilter, includeInactive],
  );

  const bySupplier = new Map<string, SupplierProductLinkRow[]>();
  for (const row of linksRes.rows) {
    const arr = bySupplier.get(row.supplier_id) ?? [];
    arr.push({
      supplierId: row.supplier_id,
      supplierCode: row.supplier_code,
      productId: row.product_id,
      sku: row.sku,
      productName: row.product_name,
      unitCode: row.unit_code,
      decimalPlaces: Number(row.decimal_places),
      supplierSku: row.supplier_sku,
      agreedUnitPricePaisa: parsePkrToPaisa(
        row.agreed_unit_price_pkr,
        "Supplier unit price",
      ),
      minOrderQtyMillis: dbQtyMillis(row.min_order_qty),
      leadTimeDays: row.lead_time_days === null ? null : Number(row.lead_time_days),
      isPreferred: Boolean(row.is_preferred),
      active: Boolean(row.active),
    });
    bySupplier.set(row.supplier_id, arr);
  }

  return suppliersRes.rows.map((s) => ({
    supplierId: s.supplier_id,
    code: s.code,
    name: s.name,
    contactName: s.contact_name,
    phone: s.phone,
    city: s.city,
    leadTimeDays: Number(s.lead_time_days),
    active: Boolean(s.active),
    products: bySupplier.get(s.supplier_id) ?? [],
  }));
}

export async function upsertSupplierInDb(
  tx: PgClientLike,
  input: {
    orgId: string;
    actorUserId: string;
    code: string;
    name: string;
    contactName?: string | null;
    phone?: string | null;
    city?: string | null;
    leadTimeDays: number;
    active: boolean;
    catalogItems: Array<{
      sku: string;
      agreedUnitPricePkr: number;
      minOrderQty: number;
      leadTimeDays?: number | null;
      supplierSku?: string | null;
      isPreferred: boolean;
      active: boolean;
    }>;
  },
): Promise<SupplierRow> {
  await ensureCompanyDefaults(tx, input.orgId);
  const code = input.code.trim().toUpperCase();
  const supRes = await tx.query<{ supplier_id: string }>(
    `INSERT INTO public.suppliers (
       org_id, supplier_id, code, name, contact_name, phone, city, lead_time_days, active, updated_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
     ON CONFLICT (org_id, code) DO UPDATE SET
       name = EXCLUDED.name,
       contact_name = EXCLUDED.contact_name,
       phone = EXCLUDED.phone,
       city = EXCLUDED.city,
       lead_time_days = EXCLUDED.lead_time_days,
       active = EXCLUDED.active,
       updated_at = now()
     RETURNING supplier_id`,
    [
      input.orgId,
      `sup_${crypto.randomUUID()}`,
      code,
      input.name.trim(),
      input.contactName?.trim() || null,
      input.phone?.trim() || null,
      input.city?.trim() || null,
      input.leadTimeDays,
      input.active,
    ],
  );
  const supplierId = supRes.rows[0]!.supplier_id;

  for (const item of input.catalogItems) {
    const product = await getProductBySkuFromDb(tx, input.orgId, item.sku);
    if (!product) {
      throw new ToolInputError(`Product SKU "${item.sku}" was not found in your company.`);
    }
    const pricePaisa = parsePkrToPaisa(item.agreedUnitPricePkr, "Agreed unit price PKR");
    if (pricePaisa <= 0n) {
      throw new ToolInputError("Agreed unit price PKR must be greater than zero.");
    }
    const minOrderMillis = parseUnitQuantityMillis(
      item.minOrderQty,
      product.decimalPlaces,
      `Minimum order quantity for ${product.sku}`,
    );
    if (minOrderMillis <= 0n) {
      throw new ToolInputError("Minimum order quantity must be greater than zero.");
    }
    if (item.isPreferred) {
      await tx.query(
        `UPDATE public.supplier_products
         SET is_preferred = false
         WHERE org_id = $1 AND product_id = $2 AND supplier_id <> $3 AND is_preferred = true`,
        [input.orgId, product.productId, supplierId],
      );
    }
    await tx.query(
      `INSERT INTO public.supplier_products (
         org_id, supplier_id, product_id, supplier_sku, agreed_unit_price_pkr,
         min_order_qty, lead_time_days, is_preferred, active, updated_by, updated_at
       )
       VALUES ($1, $2, $3, $4, $5::numeric(14, 2), $6::numeric(14, 3), $7, $8, $9, $10, now())
       ON CONFLICT (org_id, supplier_id, product_id) DO UPDATE SET
         supplier_sku = EXCLUDED.supplier_sku,
         agreed_unit_price_pkr = EXCLUDED.agreed_unit_price_pkr,
         min_order_qty = EXCLUDED.min_order_qty,
         lead_time_days = EXCLUDED.lead_time_days,
         is_preferred = EXCLUDED.is_preferred,
         active = EXCLUDED.active,
         updated_by = EXCLUDED.updated_by,
         updated_at = now()`,
      [
        input.orgId,
        supplierId,
        product.productId,
        item.supplierSku?.trim() || null,
        formatDbPkr(pricePaisa),
        formatDbQuantity(minOrderMillis),
        item.leadTimeDays ?? null,
        item.isPreferred,
        item.active,
        input.actorUserId,
      ],
    );
  }

  const all = await listSuppliersFromDb(tx, input.orgId, {
    search: code,
    includeInactive: true,
  });
  const saved = all.find((s) => s.supplierId === supplierId);
  if (!saved) {
    throw new Error("Upserted supplier could not be reloaded.");
  }
  return saved;
}

export async function listWarehouseStockFromDb(
  tx: PgClientLike,
  orgId: string,
  warehouseIds: string[],
  filters: {
    lowStockOnly?: boolean;
    zeroStockOnly?: boolean;
    search?: string;
  } = {},
): Promise<WarehouseStockRow[]> {
  if (warehouseIds.length === 0) {
    return [];
  }
  const pattern = filters.search?.trim() ? `%${filters.search.trim()}%` : null;
  const lowOnly = Boolean(filters.lowStockOnly);
  const zeroOnly = Boolean(filters.zeroStockOnly);

  const res = await tx.query<{
    warehouse_id: string;
    warehouse_code: string;
    warehouse_name: string;
    product_id: string;
    sku: string;
    product_name: string;
    category_code: string;
    unit_code: string;
    decimal_places: number;
    qty_on_hand: string;
    qty_in_transit_in: string;
    min_qty: string;
    agreed_unit_price_pkr: string | null;
    version: string;
  }>(
    `SELECT ws.warehouse_id,
            w.code AS warehouse_code,
            w.name AS warehouse_name,
            ws.product_id,
            p.sku,
            p.name AS product_name,
            c.code AS category_code,
            p.unit_code,
            u.decimal_places,
            ws.qty_on_hand::text,
            ws.qty_in_transit_in::text,
            ws.min_qty::text,
            pref.agreed_unit_price_pkr,
            ws.version::text
     FROM public.warehouse_stock ws
     INNER JOIN public.warehouses w
       ON w.org_id = ws.org_id AND w.warehouse_id = ws.warehouse_id
     INNER JOIN public.products p
       ON p.org_id = ws.org_id AND p.product_id = ws.product_id
     INNER JOIN public.categories c
       ON c.org_id = p.org_id AND c.category_id = p.category_id
     INNER JOIN public.units u
       ON u.org_id = p.org_id AND u.unit_code = p.unit_code
     LEFT JOIN LATERAL (${preferredPriceSql("ws")}) pref ON true
     WHERE ws.org_id = $1
       AND ws.warehouse_id = ANY($2::text[])
       AND p.active = true
       AND ($3::text IS NULL OR p.sku ILIKE $3 OR p.name ILIKE $3)
       AND (NOT $4::boolean OR ws.qty_on_hand <= ws.min_qty)
       AND (NOT $5::boolean OR ws.qty_on_hand = 0)
     ORDER BY w.code ASC, p.sku ASC`,
    [orgId, warehouseIds, pattern, lowOnly, zeroOnly],
  );

  return res.rows.map((row) => {
    const qtyOnHandMillis = dbQtyMillis(row.qty_on_hand);
    const minQtyMillis = dbQtyMillis(row.min_qty);
    return {
      warehouseId: row.warehouse_id,
      warehouseCode: row.warehouse_code,
      warehouseName: row.warehouse_name,
      productId: row.product_id,
      sku: row.sku,
      productName: row.product_name,
      categoryCode: row.category_code,
      unitCode: row.unit_code,
      decimalPlaces: Number(row.decimal_places),
      qtyOnHandMillis,
      qtyInTransitInMillis: dbQtyMillis(row.qty_in_transit_in),
      minQtyMillis,
      isLowStock: qtyOnHandMillis <= minQtyMillis,
      isZeroStock: qtyOnHandMillis === 0n,
      preferredUnitPricePaisa: dbPaisa(row.agreed_unit_price_pkr),
      version: Number(row.version),
    };
  });
}

export async function updateWarehouseMinimumsInDb(
  tx: PgClientLike,
  input: {
    orgId: string;
    warehouseId: string;
    actorUserId: string;
    actorMembershipId: string;
    reason: string;
    items: Array<{ sku: string; minQty: number }>;
    idempotencyKey?: string;
    requestFingerprint: string;
  },
): Promise<{
  idempotentReplay: boolean;
  updates: Array<{
    sku: string;
    productName: string;
    unitCode: string;
    decimalPlaces: number;
    minQtyBefore: number;
    minQtyAfter: number;
  }>;
}> {
  if (input.idempotencyKey) {
    const existing = await tx.query<{
      audit_id: string;
      warehouse_id: string;
      product_id: string;
      min_qty_before: string;
      min_qty_after: string;
      request_fingerprint: string | null;
    }>(
      `SELECT audit_id, warehouse_id, product_id, min_qty_before::text, min_qty_after::text, request_fingerprint
       FROM public.warehouse_minimum_audit
       WHERE org_id = $1 AND idempotency_key = $2
       LIMIT 1`,
      [input.orgId, input.idempotencyKey],
    );
    if (existing.rows[0]) {
      if (existing.rows[0].request_fingerprint !== input.requestFingerprint) {
        throw new ToolInputError(
          `Idempotency key "${input.idempotencyKey}" was already used for a different minimum update.`,
        );
      }
      return {
        idempotentReplay: true,
        updates: [],
      };
    }
  }

  const updates: Array<{
    sku: string;
    productName: string;
    unitCode: string;
    decimalPlaces: number;
    minQtyBefore: number;
    minQtyAfter: number;
  }> = [];

  for (let i = 0; i < input.items.length; i++) {
    const item = input.items[i]!;
    const product = await getProductBySkuFromDb(tx, input.orgId, item.sku);
    if (!product || !product.active) {
      throw new ToolInputError(`Active product SKU "${item.sku}" was not found.`);
    }
    const nextMinMillis = parseUnitQuantityMillis(
      item.minQty,
      product.decimalPlaces,
      `Minimum quantity for ${product.sku}`,
    );
    if (nextMinMillis < 0n) {
      throw new ToolInputError("Minimum quantity cannot be negative.");
    }

    const locked = await lockOrCreateStockRow(
      tx,
      input.orgId,
      input.warehouseId,
      product.productId,
      true,
    );

    await tx.query(
      `UPDATE public.warehouse_stock
       SET min_qty = $4::numeric(14, 3),
           version = version + 1,
           updated_at = now()
       WHERE org_id = $1 AND warehouse_id = $2 AND product_id = $3`,
      [
        input.orgId,
        input.warehouseId,
        product.productId,
        formatDbQuantity(nextMinMillis),
      ],
    );

    const perRowKey =
      input.idempotencyKey && i === 0
        ? input.idempotencyKey
        : input.idempotencyKey
          ? `${input.idempotencyKey}#${i}`
          : null;

    await tx.query(
      `INSERT INTO public.warehouse_minimum_audit (
         org_id, audit_id, warehouse_id, product_id, min_qty_before, min_qty_after,
         reason, changed_by, changed_by_membership_id, idempotency_key, request_fingerprint
       )
       VALUES ($1, $2, $3, $4, $5::numeric(14, 3), $6::numeric(14, 3), $7, $8, $9, $10, $11)`,
      [
        input.orgId,
        `min_${crypto.randomUUID()}`,
        input.warehouseId,
        product.productId,
        formatDbQuantity(locked.minQtyMillis),
        formatDbQuantity(nextMinMillis),
        input.reason,
        input.actorUserId,
        input.actorMembershipId,
        perRowKey,
        input.requestFingerprint,
      ],
    );

    updates.push({
      sku: product.sku,
      productName: product.name,
      unitCode: product.unitCode,
      decimalPlaces: product.decimalPlaces,
      minQtyBefore: formatUnitQuantity(locked.minQtyMillis, product.decimalPlaces),
      minQtyAfter: formatUnitQuantity(nextMinMillis, product.decimalPlaces),
    });
  }

  return { idempotentReplay: false, updates };
}

type Voucher = {
  orgId:string; warehouseId:string; sku:string; movementKind:"manual_receipt"|"manual_dispatch";
  qty:number; reason:string; idempotencyKey:string;
};
function voucherIntent(v:Voucher) {
  return JSON.stringify([v.warehouseId,v.sku,v.movementKind,v.qty,v.reason]);
}
export async function authorizeVoucher(tx:PgClientLike, v:Voucher, reviewer:string, membership:string) {
  const issued = await tx.query(
    `INSERT INTO public.movement_vouchers(org_id,reference,intent,reviewer,membership)
     VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING reference`,
    [v.orgId,v.idempotencyKey,voucherIntent(v),reviewer,membership]);
  if (!issued.rows.length) throw new ToolInputError("Voucher already registered. Check its status before proceeding.");
}

export async function recordManualStockMovementInDb(
  tx: PgClientLike,
  input: {
    orgId: string;
    warehouseId: string;
    sku: string;
    movementKind: "manual_receipt" | "manual_dispatch";
    actorRole: InventoryRole;
    verifyReviewer:(user:string,membership:string)=>Promise<boolean>;
    qty: number;
    reason: string;
    actorUserId: string;
    actorMembershipId: string;
    idempotencyKey: string;
    requestFingerprint: string;
  },
): Promise<{
  idempotentReplay: boolean;
  movementId: string;
  sku: string;
  productName: string;
  unitCode: string;
  decimalPlaces: number;
  qtyDelta: number;
  balanceBefore: number;
  balanceAfter: number;
}> {
  const product = await getProductBySkuFromDb(tx, input.orgId, input.sku);
  if (!product || !product.active) {
    throw new ToolInputError(`Active product SKU "${input.sku}" was not found.`);
  }
  if (input.movementKind === "manual_receipt" && !["supervisor", "manager"].includes(input.actorRole)) {
    throw new ToolInputError("Receipt requires supervisor or manager.");
  }
  const absQtyMillis = parseUnitQuantityMillis(
    input.qty,
    product.decimalPlaces,
    `Quantity for ${product.sku}`,
  );
  if (absQtyMillis <= 0n) {
    throw new ToolInputError("Quantity must be greater than zero.");
  }

  if (input.idempotencyKey) {
    // The voucher lock alone comes too late for a waiting retry to see the committed movement.
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      [JSON.stringify(["movement", input.orgId, input.idempotencyKey])]);
    const existing = await tx.query<{
      movement_id: string;
      qty_delta: string;
      balance_before: string;
      balance_after: string;
      request_fingerprint: string | null;
    }>(
      `SELECT movement_id, qty_delta::text, balance_before::text, balance_after::text, request_fingerprint
       FROM public.stock_movements
       WHERE org_id = $1 AND idempotency_key = $2
       LIMIT 1`,
      [input.orgId, input.idempotencyKey],
    );
    const row = existing.rows[0];
    if (row) {
      if (row.request_fingerprint !== input.requestFingerprint) {
        throw new ToolInputError(
          `Idempotency key "${input.idempotencyKey}" was already used with different movement details.`,
        );
      }
      return {
        idempotentReplay: true,
        movementId: row.movement_id,
        sku: product.sku,
        productName: product.name,
        unitCode: product.unitCode,
        decimalPlaces: product.decimalPlaces,
        qtyDelta: formatUnitQuantity(dbQtyMillis(row.qty_delta), product.decimalPlaces),
        balanceBefore: formatUnitQuantity(
          dbQtyMillis(row.balance_before),
          product.decimalPlaces,
        ),
        balanceAfter: formatUnitQuantity(
          dbQtyMillis(row.balance_after),
          product.decimalPlaces,
        ),
      };
    }
  }

  const voucher = (await tx.query<{reviewer:string;membership:string}>(
    `SELECT reviewer,membership FROM public.movement_vouchers
     WHERE org_id=$1 AND reference=$2 AND intent=$3 AND consumed_at IS NULL
       AND issued_at > now()-interval '24 hours' FOR UPDATE`,
    [input.orgId,input.idempotencyKey,voucherIntent(input)])).rows[0];
  if (!voucher || voucher.reviewer===input.actorUserId ||
      !await input.verifyReviewer(voucher.reviewer,voucher.membership)) {
    throw new ToolInputError("A matching unused voucher from a different current manager is required. Use request_stock_correction for losses or adjustments.");
  }
  await tx.query("UPDATE public.movement_vouchers SET consumed_at=now() WHERE org_id=$1 AND reference=$2",[input.orgId,input.idempotencyKey]);
  const deltaMillis =
    input.movementKind === "manual_dispatch" ? -absQtyMillis : absQtyMillis;
  const applied = await applyStockDeltaWithLedger(tx, {
    orgId: input.orgId,
    warehouseId: input.warehouseId,
    productId: product.productId,
    movementKind: input.movementKind,
    qtyDeltaMillis: deltaMillis,
    unitPricePaisa: null,
    referenceType: "manual",
    referenceId: input.idempotencyKey ?? `man_${crypto.randomUUID()}`,
    reason: input.reason,
    actorUserId: input.actorUserId,
    actorMembershipId: input.actorMembershipId,
    idempotencyKey: input.idempotencyKey ?? null,
    requestFingerprint: input.requestFingerprint,
    allowCreateRow: input.movementKind === "manual_receipt",
  });

  return {
    idempotentReplay: false,
    movementId: applied.movementId,
    sku: product.sku,
    productName: product.name,
    unitCode: product.unitCode,
    decimalPlaces: product.decimalPlaces,
    qtyDelta: formatUnitQuantity(deltaMillis, product.decimalPlaces),
    balanceBefore: formatUnitQuantity(
      applied.balanceBeforeMillis,
      product.decimalPlaces,
    ),
    balanceAfter: formatUnitQuantity(
      applied.balanceAfterMillis,
      product.decimalPlaces,
    ),
  };
}

export async function requestStockCorrectionInDb(
  tx: PgClientLike,
  input: {
    orgId: string;
    warehouseId: string;
    sku: string;
    correctionType: "count_adjustment" | "spoilage" | "write_off" | "damage";
    targetQty: number;
    reason: string;
    confirmedSnapshot: {
      productId: string;
      warehouseId: string;
      expectedQtyBeforeMillis: bigint;
      expectedUnitPricePaisa: bigint | null;
    };
    actorUserId: string;
    actorMembershipId: string;
    idempotencyKey?: string;
    requestFingerprint: string;
  },
): Promise<{
  idempotentReplay: boolean;
  correctionId: string;
  sku: string;
  productName: string;
  unitCode: string;
  decimalPlaces: number;
  recordedQtyBefore: number;
  targetQty: number;
  qtyDelta: number;
  absUnits: number;
  unitPricePaisa: bigint | null;
  estimatedValuePaisa: bigint | null;
  requiresManager: boolean;
  status: string;
}> {
  if (input.warehouseId !== input.confirmedSnapshot.warehouseId) {
    throw new ToolInputError(
      "Warehouse selection changed after confirmation was requested. Request a fresh confirmation.",
    );
  }
  const product = await getProductBySkuFromDb(tx, input.orgId, input.sku);
  if (!product || !product.active) {
    throw new ToolInputError(`Active product SKU "${input.sku}" was not found.`);
  }
  if (product.productId !== input.confirmedSnapshot.productId) {
    throw new ToolInputError(
      `Product SKU "${product.sku}" changed after confirmation was requested. Request a fresh confirmation.`,
    );
  }

  const targetMillis = parseUnitQuantityMillis(
    input.targetQty,
    product.decimalPlaces,
    `Target quantity for ${product.sku}`,
  );
  if (targetMillis < 0n) {
    throw new ToolInputError("Target quantity cannot be negative.");
  }

  if (input.idempotencyKey) {
    const existing = await tx.query<{
      correction_id: string;
      recorded_qty_before: string;
      target_qty: string;
      qty_delta: string;
      abs_units: string;
      unit_price_pkr: string | null;
      estimated_value_pkr: string | null;
      requires_manager: boolean;
      status: string;
      request_fingerprint: string | null;
    }>(
      `SELECT correction_id, recorded_qty_before::text, target_qty::text, qty_delta::text,
              abs_units::text, unit_price_pkr::text, estimated_value_pkr::text,
              requires_manager, status, request_fingerprint
       FROM public.stock_correction_requests
       WHERE org_id = $1 AND idempotency_key = $2
       LIMIT 1`,
      [input.orgId, input.idempotencyKey],
    );
    const row = existing.rows[0];
    if (row) {
      if (row.request_fingerprint !== input.requestFingerprint) {
        throw new ToolInputError(
          `Idempotency key "${input.idempotencyKey}" was already used for a different correction request.`,
        );
      }
      return {
        idempotentReplay: true,
        correctionId: row.correction_id,
        sku: product.sku,
        productName: product.name,
        unitCode: product.unitCode,
        decimalPlaces: product.decimalPlaces,
        recordedQtyBefore: formatUnitQuantity(
          dbQtyMillis(row.recorded_qty_before),
          product.decimalPlaces,
        ),
        targetQty: formatUnitQuantity(
          dbQtyMillis(row.target_qty),
          product.decimalPlaces,
        ),
        qtyDelta: formatUnitQuantity(
          dbQtyMillis(row.qty_delta),
          product.decimalPlaces,
        ),
        absUnits: formatUnitQuantity(
          dbQtyMillis(row.abs_units),
          product.decimalPlaces,
        ),
        unitPricePaisa: dbPaisa(row.unit_price_pkr),
        estimatedValuePaisa: dbPaisa(row.estimated_value_pkr),
        requiresManager: Boolean(row.requires_manager),
        status: row.status,
      };
    }
  }

  // Lock any existing warehouse_stock row BEFORE creating anything so stale confirmations abort with zero writes.
  const stockRes = await tx.query<{ qty_on_hand: string }>(
    `SELECT qty_on_hand::text
     FROM public.warehouse_stock
     WHERE org_id = $1 AND warehouse_id = $2 AND product_id = $3
     FOR UPDATE`,
    [input.orgId, input.warehouseId, product.productId],
  );
  const stockRowExists = Boolean(stockRes.rows[0]);
  const actualBeforeMillis = stockRes.rows[0]
    ? dbQtyMillis(stockRes.rows[0].qty_on_hand)
    : 0n;

  if (actualBeforeMillis !== input.confirmedSnapshot.expectedQtyBeforeMillis) {
    throw new ToolInputError(
      `Warehouse stock for ${product.sku} changed from ${formatUnitQuantity(input.confirmedSnapshot.expectedQtyBeforeMillis, product.decimalPlaces)} to ${formatUnitQuantity(actualBeforeMillis, product.decimalPlaces)} ${product.unitCode} after confirmation was requested. Request a fresh confirmation to review the current stock.`,
    );
  }

  const preferredPrice = await getPreferredProductPricePaisaFromDb(
    tx,
    input.orgId,
    product.productId,
  );
  const unitPricePaisa = preferredPrice?.unitPricePaisa ?? null;
  if (unitPricePaisa !== input.confirmedSnapshot.expectedUnitPricePaisa) {
    throw new ToolInputError(
      `Active supplier price for ${product.sku} changed after confirmation was requested. Request a fresh confirmation to review the updated pricing.`,
    );
  }

  const deltaMillis = targetMillis - actualBeforeMillis;
  if (deltaMillis === 0n) {
    throw new ToolInputError(
      `Target quantity (${formatUnitQuantity(targetMillis, product.decimalPlaces)}) already matches the current balance.`,
    );
  }
  if (input.correctionType !== "count_adjustment" && deltaMillis > 0n) {
    throw new ToolInputError(
      `Correction type "${input.correctionType}" can only reduce stock (targetQty must be lower than current stock).`,
    );
  }

  const absMillis = deltaMillis < 0n ? -deltaMillis : deltaMillis;
  const settings =
    (await getCompanySettingsFromDb(tx, input.orgId)) ?? {
      ...DEFAULT_COMPANY_INVENTORY_SETTINGS,
      orgId: input.orgId,
      updatedAt: null,
    };

  const estimatedValuePaisa =
    unitPricePaisa !== null
      ? computeLineTotalPaisa(absMillis, unitPricePaisa)
      : null;

  // Missing supplier price NEVER counts as 0: forces manager escalation.
  const supervisorMaxMillis = BigInt(settings.supervisorMaxUnits) * 1000n;
  const supervisorMaxPaisa = BigInt(settings.supervisorMaxValuePkr) * 100n;
  const requiresManager =
    unitPricePaisa === null ||
    estimatedValuePaisa === null ||
    absMillis > supervisorMaxMillis ||
    estimatedValuePaisa > supervisorMaxPaisa;

  if (!stockRowExists) {
    await lockOrCreateStockRow(
      tx,
      input.orgId,
      input.warehouseId,
      product.productId,
      true,
    );
  }

  const correctionId = `cor_${crypto.randomUUID()}`;
  await tx.query(
    `INSERT INTO public.stock_correction_requests (
       org_id, correction_id, warehouse_id, product_id, correction_type,
       recorded_qty_before, target_qty, qty_delta, abs_units,
       unit_price_pkr, estimated_value_pkr, requires_manager,
       reason, status, requested_by, requested_by_membership_id,
       idempotency_key, request_fingerprint
     )
     VALUES (
       $1, $2, $3, $4, $5,
       $6::numeric(14, 3), $7::numeric(14, 3), $8::numeric(14, 3), $9::numeric(14, 3),
       $10::numeric(14, 2), $11::numeric(14, 2), $12,
       $13, 'pending_approval', $14, $15,
       $16, $17
     )`,
    [
      input.orgId,
      correctionId,
      input.warehouseId,
      product.productId,
      input.correctionType,
      formatDbQuantity(actualBeforeMillis),
      formatDbQuantity(targetMillis),
      formatDbQuantity(deltaMillis),
      formatDbQuantity(absMillis),
      unitPricePaisa !== null ? formatDbPkr(unitPricePaisa) : null,
      estimatedValuePaisa !== null ? formatDbPkr(estimatedValuePaisa) : null,
      requiresManager,
      input.reason,
      input.actorUserId,
      input.actorMembershipId,
      input.idempotencyKey ?? null,
      input.requestFingerprint,
    ],
  );

  return {
    idempotentReplay: false,
    correctionId,
    sku: product.sku,
    productName: product.name,
    unitCode: product.unitCode,
    decimalPlaces: product.decimalPlaces,
    recordedQtyBefore: formatUnitQuantity(
      actualBeforeMillis,
      product.decimalPlaces,
    ),
    targetQty: formatUnitQuantity(targetMillis, product.decimalPlaces),
    qtyDelta: formatUnitQuantity(deltaMillis, product.decimalPlaces),
    absUnits: formatUnitQuantity(absMillis, product.decimalPlaces),
    unitPricePaisa,
    estimatedValuePaisa,
    requiresManager,
    status: "pending_approval",
  };
}

export async function getStockCorrectionFromDb(
  tx: PgClientLike,
  orgId: string,
  correctionId: string,
): Promise<{
  correctionId: string;
  warehouseId: string;
  warehouseCode: string;
  productId: string;
  sku: string;
  productName: string;
  unitCode: string;
  decimalPlaces: number;
  correctionType: string;
  recordedQtyBeforeMillis: bigint;
  targetQtyMillis: bigint;
  qtyDeltaMillis: bigint;
  absUnitsMillis: bigint;
  snapshotUnitPricePaisa: bigint | null;
  snapshotEstimatedValuePaisa: bigint | null;
  requiresManager: boolean;
  reason: string;
  status: string;
  requestedBy: string;
} | null> {
  const res = await tx.query<{
    correction_id: string;
    warehouse_id: string;
    warehouse_code: string;
    product_id: string;
    sku: string;
    product_name: string;
    unit_code: string;
    decimal_places: number;
    correction_type: string;
    recorded_qty_before: string;
    target_qty: string;
    qty_delta: string;
    abs_units: string;
    unit_price_pkr: string | null;
    estimated_value_pkr: string | null;
    requires_manager: boolean;
    reason: string;
    status: string;
    requested_by: string;
  }>(
    `SELECT c.correction_id, c.warehouse_id, w.code AS warehouse_code,
            c.product_id, p.sku, p.name AS product_name, p.unit_code, u.decimal_places,
            c.correction_type, c.recorded_qty_before::text, c.target_qty::text,
            c.qty_delta::text, c.abs_units::text, c.unit_price_pkr::text,
            c.estimated_value_pkr::text, c.requires_manager, c.reason,
            c.status, c.requested_by
     FROM public.stock_correction_requests c
     INNER JOIN public.warehouses w
       ON w.org_id = c.org_id AND w.warehouse_id = c.warehouse_id
     INNER JOIN public.products p
       ON p.org_id = c.org_id AND p.product_id = c.product_id
     INNER JOIN public.units u
       ON u.org_id = p.org_id AND u.unit_code = p.unit_code
     WHERE c.org_id = $1 AND c.correction_id = $2
     LIMIT 1`,
    [orgId, correctionId],
  );
  const row = res.rows[0];
  if (!row) {
    return null;
  }
  return {
    correctionId: row.correction_id,
    warehouseId: row.warehouse_id,
    warehouseCode: row.warehouse_code,
    productId: row.product_id,
    sku: row.sku,
    productName: row.product_name,
    unitCode: row.unit_code,
    decimalPlaces: Number(row.decimal_places),
    correctionType: row.correction_type,
    recordedQtyBeforeMillis: dbQtyMillis(row.recorded_qty_before),
    targetQtyMillis: dbQtyMillis(row.target_qty),
    qtyDeltaMillis: dbQtyMillis(row.qty_delta),
    absUnitsMillis: dbQtyMillis(row.abs_units),
    snapshotUnitPricePaisa: dbPaisa(row.unit_price_pkr),
    snapshotEstimatedValuePaisa: dbPaisa(row.estimated_value_pkr),
    requiresManager: Boolean(row.requires_manager),
    reason: row.reason,
    status: row.status,
    requestedBy: row.requested_by,
  };
}

export async function decideStockCorrectionInDb(
  tx: PgClientLike,
  input: {
    orgId: string;
    correctionId: string;
    decision: "approve" | "reject";
    decisionNote?: string | null;
    expectedApprovalSnapshot: {
      currentUnitPricePaisa: bigint | null;
      originallyRequiresManager: boolean;
      maxUnits: number;
      maxValuePkr: number;
    };
    actorUserId: string;
    actorMembershipId: string;
    actorRole: InventoryRole;
  },
): Promise<{
  correctionId: string;
  warehouseCode: string;
  sku: string;
  productName: string;
  unitCode: string;
  decimalPlaces: number;
  status: "approved" | "rejected";
  qtyDelta: number;
  balanceBefore: number | null;
  balanceAfter: number | null;
  estimatedValuePaisa: bigint | null;
  movementId: string | null;
}> {
  const lockedReq = await tx.query<{
    correction_id: string;
    warehouse_id: string;
    product_id: string;
    correction_type: string;
    recorded_qty_before: string;
    qty_delta: string;
    abs_units: string;
    requires_manager: boolean;
    status: string;
    requested_by: string;
    reason: string;
  }>(
    `SELECT correction_id, warehouse_id, product_id, correction_type,
            recorded_qty_before::text, qty_delta::text, abs_units::text,
            requires_manager, status, requested_by, reason
     FROM public.stock_correction_requests
     WHERE org_id = $1 AND correction_id = $2
     FOR UPDATE`,
    [input.orgId, input.correctionId],
  );
  const row = lockedReq.rows[0];
  if (!row) {
    throw new ToolInputError(`Correction request "${input.correctionId}" was not found.`);
  }
  if (row.status !== "pending_approval") {
    throw new ToolInputError(
      `Correction "${input.correctionId}" is already ${row.status} and cannot be decided again.`,
    );
  }
  if (row.requested_by === input.actorUserId) {
    throw new ToolInputError(
      "Self-approval is not allowed. A different authorized supervisor or manager must decide this correction.",
    );
  }

  const meta = await getStockCorrectionFromDb(tx, input.orgId, input.correctionId);
  if (!meta) {
    throw new ToolInputError(`Correction "${input.correctionId}" could not be loaded.`);
  }

  const absMillis = dbQtyMillis(row.abs_units);
  const deltaMillis = dbQtyMillis(row.qty_delta);
  const recordedBeforeMillis = dbQtyMillis(row.recorded_qty_before);

  const livePrice = await getPreferredProductPricePaisaFromDb(
    tx,
    input.orgId,
    row.product_id,
  );
  // NEVER fall back to historical request-time price when no active supplier price exists.
  const currentUnitPricePaisa = livePrice?.unitPricePaisa ?? null;
  const settings =
    (await getCompanySettingsFromDb(tx, input.orgId)) ?? {
      ...DEFAULT_COMPANY_INVENTORY_SETTINGS,
      orgId: input.orgId,
      updatedAt: null,
    };

  const policy = evaluateCorrectionApprovalPolicy({
    role: input.actorRole,
    absUnitsMillis: absMillis,
    currentUnitPricePaisa,
    originallyRequiresManager: Boolean(row.requires_manager),
    requestedBy: row.requested_by,
    approverId: input.actorUserId,
    maxUnits: settings.supervisorMaxUnits,
    maxValuePkr: settings.supervisorMaxValuePkr,
  });

  if (input.decision === "approve") {
    if (
      currentUnitPricePaisa !==
        input.expectedApprovalSnapshot.currentUnitPricePaisa ||
      Boolean(row.requires_manager) !==
        input.expectedApprovalSnapshot.originallyRequiresManager ||
      settings.supervisorMaxUnits !== input.expectedApprovalSnapshot.maxUnits ||
      settings.supervisorMaxValuePkr !==
        input.expectedApprovalSnapshot.maxValuePkr
    ) {
      throw new ToolInputError(
        `Active supplier price or approval limits for "${meta.sku}" changed after confirmation was requested. Request a fresh confirmation to review the current valuation.`,
      );
    }
    if (!policy.allowed) {
      throw new ToolInputError(policy.reason);
    }

    const stockRow = await lockOrCreateStockRow(
      tx,
      input.orgId,
      row.warehouse_id,
      row.product_id,
      false,
    );
    if (
      row.correction_type === "count_adjustment" &&
      stockRow.qtyOnHandMillis !== recordedBeforeMillis
    ) {
      throw new ToolInputError(
        `Warehouse stock for ${meta.sku} changed from ${formatUnitQuantity(recordedBeforeMillis, meta.decimalPlaces)} to ${formatUnitQuantity(stockRow.qtyOnHandMillis, meta.decimalPlaces)} since this correction was requested. Submit a fresh count correction instead.`,
      );
    }

    const movement = await applyStockDeltaWithLedger(tx, {
      orgId: input.orgId,
      warehouseId: row.warehouse_id,
      productId: row.product_id,
      movementKind: "correction_adjustment",
      qtyDeltaMillis: deltaMillis,
      unitPricePaisa: currentUnitPricePaisa,
      referenceType: "correction",
      referenceId: row.correction_id,
      reason: `${row.correction_type}: ${row.reason}`,
      actorUserId: input.actorUserId,
      actorMembershipId: input.actorMembershipId,
      allowCreateRow: false,
    });

    await tx.query(
      `UPDATE public.stock_correction_requests
       SET status = 'approved',
           decided_by = $3,
           decided_by_membership_id = $4,
           decided_at = now(),
           decision_note = $5,
           movement_id = $6
       WHERE org_id = $1 AND correction_id = $2`,
      [
        input.orgId,
        row.correction_id,
        input.actorUserId,
        input.actorMembershipId,
        input.decisionNote?.trim() || null,
        movement.movementId,
      ],
    );

    return {
      correctionId: row.correction_id,
      warehouseCode: meta.warehouseCode,
      sku: meta.sku,
      productName: meta.productName,
      unitCode: meta.unitCode,
      decimalPlaces: meta.decimalPlaces,
      status: "approved",
      qtyDelta: formatUnitQuantity(deltaMillis, meta.decimalPlaces),
      balanceBefore: formatUnitQuantity(
        movement.balanceBeforeMillis,
        meta.decimalPlaces,
      ),
      balanceAfter: formatUnitQuantity(
        movement.balanceAfterMillis,
        meta.decimalPlaces,
      ),
      estimatedValuePaisa: policy.currentEstimatedValuePaisa,
      movementId: movement.movementId,
    };
  }

  // Rejection (supervisors for assigned warehouse scope or managers; never self-decide).
  if (input.actorRole === "staff") {
    throw new ToolInputError("Staff cannot reject stock corrections.");
  }
  await tx.query(
    `UPDATE public.stock_correction_requests
     SET status = 'rejected',
         decided_by = $3,
         decided_by_membership_id = $4,
         decided_at = now(),
         decision_note = $5
     WHERE org_id = $1 AND correction_id = $2`,
    [
      input.orgId,
      row.correction_id,
      input.actorUserId,
      input.actorMembershipId,
      input.decisionNote?.trim() || null,
    ],
  );

  return {
    correctionId: row.correction_id,
    warehouseCode: meta.warehouseCode,
    sku: meta.sku,
    productName: meta.productName,
    unitCode: meta.unitCode,
    decimalPlaces: meta.decimalPlaces,
    status: "rejected",
    qtyDelta: formatUnitQuantity(deltaMillis, meta.decimalPlaces),
    balanceBefore: null,
    balanceAfter: null,
    estimatedValuePaisa: policy.currentEstimatedValuePaisa,
    movementId: null,
  };
}

export async function getReorderCandidatesFromDb(
  tx: PgClientLike,
  orgId: string,
  destWarehouseId: string,
  skuFilter?: string,
): Promise<ReorderCandidateRow[]> {
  const normalizedSku = skuFilter?.trim() ? skuFilter.trim().toUpperCase() : null;

  const destRes = await tx.query<{
    transfers_due: string | null;
    transfers_late: string | null;
    purchases_due: string | null;
    purchases_late: string | null;
    warehouse_id: string;
    warehouse_code: string;
    warehouse_name: string;
    product_id: string;
    sku: string;
    product_name: string;
    unit_code: string;
    decimal_places: number;
    qty_on_hand: string;
    qty_in_transit_in: string;
    min_qty: string;
    supplier_code: string | null;
    supplier_name: string | null;
    agreed_unit_price_pkr: string | null;
  }>(
    `WITH inbound AS (
       SELECT l.product_id, 'transfer' AS kind, t.expected_arrival_at < now() AS late,
              greatest(0, l.qty_dispatched - l.qty_usable_received - l.qty_damaged - l.qty_shortage) AS remaining
       FROM public.transfers t
       JOIN public.transfer_lines l ON l.org_id = t.org_id AND l.transfer_id = t.transfer_id
       WHERE t.org_id = $1 AND t.dest_warehouse_id = $2
         AND t.status IN ('in_transit', 'partially_received')
       UNION ALL
       SELECT l.product_id, 'purchase', po.due_date < (now() AT TIME ZONE coalesce(cs.timezone, $4))::date,
              greatest(0, l.qty_ordered - l.qty_usable_received - l.qty_damaged - l.qty_shortage)
       FROM public.purchase_orders po
       JOIN public.purchase_order_lines l ON l.org_id = po.org_id AND l.po_id = po.po_id
       LEFT JOIN public.company_settings cs ON cs.org_id = po.org_id
       WHERE po.org_id = $1 AND po.warehouse_id = $2
         AND po.status IN ('approved', 'partially_received')
     ), supply AS (
       SELECT product_id,
              sum(remaining) FILTER (WHERE kind = 'transfer' AND NOT late) AS transfers_due,
              sum(remaining) FILTER (WHERE kind = 'transfer' AND late) AS transfers_late,
              sum(remaining) FILTER (WHERE kind = 'purchase' AND NOT late) AS purchases_due,
              sum(remaining) FILTER (WHERE kind = 'purchase' AND late) AS purchases_late
       FROM inbound GROUP BY product_id
     )
     SELECT supply.transfers_due::text, supply.transfers_late::text,
            supply.purchases_due::text, supply.purchases_late::text,
            ws.warehouse_id,
            w.code AS warehouse_code,
            w.name AS warehouse_name,
            ws.product_id,
            p.sku,
            p.name AS product_name,
            p.unit_code,
            u.decimal_places,
            ws.qty_on_hand::text,
            ws.qty_in_transit_in::text,
            ws.min_qty::text,
            pref.code AS supplier_code,
            pref.name AS supplier_name,
            pref.agreed_unit_price_pkr
     FROM public.warehouse_stock ws
     LEFT JOIN supply ON supply.product_id = ws.product_id
     INNER JOIN public.warehouses w
       ON w.org_id = ws.org_id AND w.warehouse_id = ws.warehouse_id
     INNER JOIN public.products p
       ON p.org_id = ws.org_id AND p.product_id = ws.product_id
     INNER JOIN public.units u
       ON u.org_id = p.org_id AND u.unit_code = p.unit_code
     LEFT JOIN LATERAL (${preferredPriceSql("ws")}) pref ON true
     WHERE ws.org_id = $1
       AND ws.warehouse_id = $2
       AND p.active = true
       AND (
         ($3::text IS NOT NULL AND UPPER(p.sku) = $3)
         OR ($3::text IS NULL AND ws.qty_on_hand <= ws.min_qty)
       )
     ORDER BY (ws.min_qty - ws.qty_on_hand) DESC, p.sku ASC`,
    [orgId, destWarehouseId, normalizedSku, DEFAULT_COMPANY_INVENTORY_SETTINGS.timezone],
  );

  const candidates: ReorderCandidateRow[] = [];
  for (const row of destRes.rows) {
    const qtyOnHandMillis = dbQtyMillis(row.qty_on_hand);
    const inTransitMillis = dbQtyMillis(row.qty_in_transit_in);
    const minQtyMillis = dbQtyMillis(row.min_qty);
    const shortfallMillis = maxBigInt(0n, minQtyMillis - qtyOnHandMillis);

    // The stock counter mirrors transfer lines. Never add it to the dated receipts.
    const transfersDueMillis = dbQtyMillis(row.transfers_due);
    const transfersLateMillis = dbQtyMillis(row.transfers_late);
    const purchasesDueMillis = dbQtyMillis(row.purchases_due);
    const purchasesLateMillis = dbQtyMillis(row.purchases_late);
    const projectedShortfallMillis = maxBigInt(0n, shortfallMillis - transfersDueMillis - purchasesDueMillis);
    const otherRes = projectedShortfallMillis === 0n ? { rows: [] } : await tx.query<{
      warehouse_id: string;
      code: string;
      name: string;
      spare_qty: string;
    }>(
      `SELECT ws.warehouse_id, w.code, w.name,
              (ws.qty_on_hand - ws.min_qty)::text AS spare_qty
       FROM public.warehouse_stock ws
       INNER JOIN public.warehouses w
         ON w.org_id = ws.org_id AND w.warehouse_id = ws.warehouse_id
       WHERE ws.org_id = $1
         AND ws.product_id = $2
         AND ws.warehouse_id <> $3
         AND w.active = true
         AND ws.qty_on_hand > ws.min_qty
       ORDER BY (ws.qty_on_hand - ws.min_qty) DESC, w.code ASC
       LIMIT 1`,
      [orgId, row.product_id, destWarehouseId],
    );

    const other = otherRes.rows[0];
    const spareMillis = other ? dbQtyMillis(other.spare_qty) : 0n;
    const bestSource =
      other && spareMillis > 0n
        ? {
            warehouseId: other.warehouse_id,
            warehouseCode: other.code,
            warehouseName: other.name,
            spareQtyMillis: spareMillis,
            suggestedQtyMillis: minBigInt(spareMillis, projectedShortfallMillis),
          }
        : null;

    candidates.push({
      warehouseId: row.warehouse_id,
      warehouseCode: row.warehouse_code,
      warehouseName: row.warehouse_name,
      productId: row.product_id,
      sku: row.sku,
      productName: row.product_name,
      unitCode: row.unit_code,
      decimalPlaces: Number(row.decimal_places),
      qtyOnHandMillis,
      qtyInTransitInMillis: inTransitMillis,
      minQtyMillis,
      shortfallMillis, projectedShortfallMillis,
      transfersDueMillis, transfersLateMillis, purchasesDueMillis, purchasesLateMillis,
      preferredSupplierCode: row.supplier_code,
      preferredSupplierName: row.supplier_name,
      preferredUnitPricePaisa: dbPaisa(row.agreed_unit_price_pkr),
      bestSource,
    });
  }

  return candidates;
}

export async function createWarehouseTransferInDb(
  tx: PgClientLike,
  input: {
    orgId: string;
    sourceWarehouseId: string;
    sourceWarehouseCode: string;
    destWarehouseId: string;
    destWarehouseCode: string;
    lines: Array<{ sku: string; qty: number }>;
    agreedArrivalDate?: string | null;
    note?: string | null;
    actorUserId: string;
    actorMembershipId: string;
    idempotencyKey?: string;
    requestFingerprint: string;
    nowMs?: number;
  },
): Promise<{
  idempotentReplay: boolean;
  transferId: string;
  transferNumber: string;
  status: string;
  expectedArrivalAt: string;
  agreedLaterArrival: boolean;
  lines: Array<{
    sku: string;
    productName: string;
    unitCode: string;
    decimalPlaces: number;
    qtyDispatched: number;
  }>;
}> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["transfer:"+input.orgId]);
  if (input.sourceWarehouseId === input.destWarehouseId) {
    throw new ToolInputError(
      "Source and destination warehouses must be different.",
    );
  }

  if (input.idempotencyKey) {
    const existing = await tx.query<{
      transfer_id: string;
      transfer_number: string;
      status: string;
      expected_arrival_at: string;
      agreed_later_arrival: boolean;
      request_fingerprint: string | null;
    }>(
      `SELECT transfer_id, transfer_number, status, expected_arrival_at::text, agreed_later_arrival, request_fingerprint
       FROM public.transfers
       WHERE org_id = $1 AND idempotency_key = $2
       LIMIT 1`,
      [input.orgId, input.idempotencyKey],
    );
    const row = existing.rows[0];
    if (row) {
      if (row.request_fingerprint !== input.requestFingerprint) {
        throw new ToolInputError(
          `Idempotency key "${input.idempotencyKey}" was already used with different transfer details.`,
        );
      }
      const lineRows = await tx.query<{
        sku: string;
        name: string;
        unit_code: string;
        decimal_places: number;
        qty_dispatched: string;
      }>(
        `SELECT p.sku, p.name, p.unit_code, u.decimal_places, tl.qty_dispatched::text
         FROM public.transfer_lines tl
         INNER JOIN public.products p
           ON p.org_id = tl.org_id AND p.product_id = tl.product_id
         INNER JOIN public.units u
           ON u.org_id = p.org_id AND u.unit_code = p.unit_code
         WHERE tl.org_id = $1 AND tl.transfer_id = $2
         ORDER BY tl.line_no ASC`,
        [input.orgId, row.transfer_id],
      );
      return {
        idempotentReplay: true,
        transferId: row.transfer_id,
        transferNumber: row.transfer_number,
        status: row.status,
        expectedArrivalAt: row.expected_arrival_at,
        agreedLaterArrival: Boolean(row.agreed_later_arrival),
        lines: lineRows.rows.map((l) => ({
          sku: l.sku,
          productName: l.name,
          unitCode: l.unit_code,
          decimalPlaces: Number(l.decimal_places),
          qtyDispatched: formatUnitQuantity(
            dbQtyMillis(l.qty_dispatched),
            Number(l.decimal_places),
          ),
        })),
      };
    }
  }

  // Resolve and deduplicate products first, then lock in deterministic product_id order.
  const resolvedLines: Array<{
    lineNo: number;
    productId: string;
    sku: string;
    productName: string;
    unitCode: string;
    decimalPlaces: number;
    qtyMillis: bigint;
  }> = [];
  const seenProducts = new Set<string>();
  for (let i = 0; i < input.lines.length; i++) {
    const raw = input.lines[i]!;
    const product = await getProductBySkuFromDb(tx, input.orgId, raw.sku);
    if (!product || !product.active) {
      throw new ToolInputError(`Active product SKU "${raw.sku}" was not found.`);
    }
    if (seenProducts.has(product.productId)) {
      throw new ToolInputError(
        `Duplicate SKU "${product.sku}" in transfer lines; combine quantities into one line.`,
      );
    }
    seenProducts.add(product.productId);
    const qtyMillis = parseUnitQuantityMillis(
      raw.qty,
      product.decimalPlaces,
      `Transfer quantity for ${product.sku}`,
    );
    if (qtyMillis <= 0n) {
      throw new ToolInputError(
        `Transfer quantity for ${product.sku} must be positive.`,
      );
    }
    resolvedLines.push({
      lineNo: i + 1,
      productId: product.productId,
      sku: product.sku,
      productName: product.name,
      unitCode: product.unitCode,
      decimalPlaces: product.decimalPlaces,
      qtyMillis,
    });
  }

  const settings =
    (await getCompanySettingsFromDb(tx, input.orgId)) ?? {
      ...DEFAULT_COMPANY_INVENTORY_SETTINGS,
      orgId: input.orgId,
      updatedAt: null,
    };
  const holidays = await listCompanyHolidaysFromDb(tx, input.orgId);
  const nowMs = input.nowMs ?? Date.now();
  const arrival = computeTransferExpectedArrival({
    dispatchedAtMs: nowMs,
    timezone: settings.timezone,
    workingDays: settings.workingDays,
    cutoffHour: settings.cutoffHour,
    holidayDates: holidays.map((h) => h.holidayDate),
    agreedArrivalDate: input.agreedArrivalDate ?? null,
  });

  const transferId = `tr_${crypto.randomUUID()}`;
  const transferNumber = `TR-${transferId.slice(3, 11).toUpperCase()}`;
  const dispatchedIso = new Date(nowMs).toISOString();
  const expectedIso = new Date(arrival.expectedArrivalAtUtcMs).toISOString();

  await tx.query(
    `INSERT INTO public.transfers (
       org_id, transfer_id, transfer_number, source_warehouse_id, dest_warehouse_id,
       status, dispatched_by, dispatched_by_membership_id, dispatched_at,
       expected_arrival_at, agreed_later_arrival, note, idempotency_key, request_fingerprint
     )
     VALUES (
       $1, $2, $3, $4, $5,
       'in_transit', $6, $7, $8::timestamptz,
       $9::timestamptz, $10, $11, $12, $13
     )`,
    [
      input.orgId,
      transferId,
      transferNumber,
      input.sourceWarehouseId,
      input.destWarehouseId,
      input.actorUserId,
      input.actorMembershipId,
      dispatchedIso,
      expectedIso,
      arrival.agreedLaterArrival,
      input.note?.trim() || null,
      input.idempotencyKey ?? null,
      input.requestFingerprint,
    ],
  );

  // Lock & deduct source stock in sorted productId order, and credit destination in-transit.
  const sortedForLock = [...resolvedLines].sort((a, b) =>
    a.productId.localeCompare(b.productId),
  );
  for (const line of sortedForLock) {
    await applyStockDeltaWithLedger(tx, {
      orgId: input.orgId,
      warehouseId: input.sourceWarehouseId,
      productId: line.productId,
      movementKind: "transfer_out",
      qtyDeltaMillis: -line.qtyMillis,
      unitPricePaisa: null,
      referenceType: "transfer",
      referenceId: transferId,
      reason: `Dispatched transfer ${transferNumber} (${input.sourceWarehouseCode} -> ${input.destWarehouseCode})`,
      actorUserId: input.actorUserId,
      actorMembershipId: input.actorMembershipId,
      allowCreateRow: false,
    });

    await lockOrCreateStockRow(
      tx,
      input.orgId,
      input.destWarehouseId,
      line.productId,
      true,
    );
    await tx.query(
      `UPDATE public.warehouse_stock
       SET qty_in_transit_in = qty_in_transit_in + $4::numeric(14, 3),
           version = version + 1,
           updated_at = now()
       WHERE org_id = $1 AND warehouse_id = $2 AND product_id = $3`,
      [
        input.orgId,
        input.destWarehouseId,
        line.productId,
        formatDbQuantity(line.qtyMillis),
      ],
    );
  }

  for (const line of resolvedLines) {
    await tx.query(
      `INSERT INTO public.transfer_lines (
         org_id, transfer_id, line_no, product_id, qty_dispatched
       )
       VALUES ($1, $2, $3, $4, $5::numeric(14, 3))`,
      [
        input.orgId,
        transferId,
        line.lineNo,
        line.productId,
        formatDbQuantity(line.qtyMillis),
      ],
    );
  }

  return {
    idempotentReplay: false,
    transferId,
    transferNumber,
    status: "in_transit",
    expectedArrivalAt: expectedIso,
    agreedLaterArrival: arrival.agreedLaterArrival,
    lines: resolvedLines.map((line) => ({
      sku: line.sku,
      productName: line.productName,
      unitCode: line.unitCode,
      decimalPlaces: line.decimalPlaces,
      qtyDispatched: formatUnitQuantity(line.qtyMillis, line.decimalPlaces),
    })),
  };
}

export interface PurchaseOrderLineDetail {
  lineNo: number;
  productId: string;
  sku: string;
  productName: string;
  unitCode: string;
  decimalPlaces: number;
  qtyOrderedMillis: bigint;
  agreedUnitPricePaisa: bigint;
  lineTotalPaisa: bigint;
  qtyUsableReceivedMillis: bigint;
  qtyDamagedMillis: bigint;
  qtyShortageMillis: bigint;
}

export interface PurchaseOrderDetail {
  poId: string;
  poNumber: string;
  supplierId: string;
  supplierCode: string;
  supplierName: string;
  warehouseId: string;
  warehouseCode: string;
  warehouseName: string;
  status: string;
  totalPaisa: bigint;
  requiresManager: boolean;
  dueDate: string;
  isOverdue: boolean;
  note: string | null;
  createdBy: string;
  createdAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  lines: PurchaseOrderLineDetail[];
}

export async function resolvePurchaseOrderPreviewFromDb(
  tx: PgClientLike,
  input: {
    orgId: string;
    supplierCode: string;
    lines: Array<{ sku: string; qty: number }>;
  },
): Promise<{
  supplierId: string;
  supplierCode: string;
  supplierName: string;
  totalPaisa: bigint;
  requiresManager: boolean;
  timezone: string;
  managerThresholdPkr: number;
  resolvedLines: Array<{
    lineNo: number;
    productId: string;
    sku: string;
    productName: string;
    unitCode: string;
    decimalPlaces: number;
    qtyMillis: bigint;
    agreedUnitPricePaisa: bigint;
    lineTotalPaisa: bigint;
  }>;
}> {
  const supRes = await tx.query<{
    supplier_id: string;
    code: string;
    name: string;
    active: boolean;
  }>(
    `SELECT supplier_id, code, name, active
     FROM public.suppliers
     WHERE org_id = $1 AND (supplier_id = $2 OR UPPER(code) = UPPER($2))
     LIMIT 1`,
    [input.orgId, input.supplierCode.trim()],
  );
  const supplier = supRes.rows[0];
  if (!supplier || !supplier.active) {
    throw new ToolInputError(
      `Active supplier "${input.supplierCode}" was not found in your company.`,
    );
  }

  const resolvedLines: Array<{
    lineNo: number;
    productId: string;
    sku: string;
    productName: string;
    unitCode: string;
    decimalPlaces: number;
    qtyMillis: bigint;
    agreedUnitPricePaisa: bigint;
    lineTotalPaisa: bigint;
  }> = [];
  const seenProducts = new Set<string>();
  let totalPaisa = 0n;

  for (let i = 0; i < input.lines.length; i++) {
    const rawLine = input.lines[i]!;
    const product = await getProductBySkuFromDb(tx, input.orgId, rawLine.sku);
    if (!product || !product.active) {
      throw new ToolInputError(`Active product SKU "${rawLine.sku}" was not found.`);
    }
    if (seenProducts.has(product.productId)) {
      throw new ToolInputError(
        `Duplicate SKU "${product.sku}" in purchase order lines; combine quantities into one line.`,
      );
    }
    seenProducts.add(product.productId);

    const qtyMillis = parseUnitQuantityMillis(
      rawLine.qty,
      product.decimalPlaces,
      `Order quantity for ${product.sku}`,
    );
    if (qtyMillis <= 0n) {
      throw new ToolInputError(
        `Order quantity for ${product.sku} must be positive.`,
      );
    }

    const linkRes = await tx.query<{
      agreed_unit_price_pkr: string;
      min_order_qty: string;
      active: boolean;
    }>(
      `SELECT agreed_unit_price_pkr::text, min_order_qty::text, active
       FROM public.supplier_products
       WHERE org_id = $1 AND supplier_id = $2 AND product_id = $3
       LIMIT 1 FOR SHARE`,
      [input.orgId, supplier.supplier_id, product.productId],
    );
    const link = linkRes.rows[0];
    if (!link || !link.active) {
      throw new ToolInputError(
        `No active agreed purchase price is configured for ${product.sku} from supplier ${supplier.code}. Ask a manager to configure supplier pricing first.`,
      );
    }
    const minOrderMillis = dbQtyMillis(link.min_order_qty);
    if (qtyMillis < minOrderMillis) {
      throw new ToolInputError(
        `Order quantity for ${product.sku} (${formatUnitQuantity(qtyMillis, product.decimalPlaces)}) is below supplier ${supplier.code}'s minimum order quantity (${formatUnitQuantity(minOrderMillis, product.decimalPlaces)}).`,
      );
    }

    const agreedUnitPricePaisa = parsePkrToPaisa(
      link.agreed_unit_price_pkr,
      "Agreed unit price",
    );
    const lineTotalPaisa = computeLineTotalPaisa(qtyMillis, agreedUnitPricePaisa);
    totalPaisa += lineTotalPaisa;
    resolvedLines.push({
      lineNo: i + 1,
      productId: product.productId,
      sku: product.sku,
      productName: product.name,
      unitCode: product.unitCode,
      decimalPlaces: product.decimalPlaces,
      qtyMillis,
      agreedUnitPricePaisa,
      lineTotalPaisa,
    });
  }

  const settings =
    (await getCompanySettingsFromDb(tx, input.orgId)) ?? {
      ...DEFAULT_COMPANY_INVENTORY_SETTINGS,
      orgId: input.orgId,
      updatedAt: null,
    };
  const thresholdPaisa = BigInt(settings.poManagerThresholdPkr) * 100n;

  return {
    supplierId: supplier.supplier_id,
    supplierCode: supplier.code,
    supplierName: supplier.name,
    totalPaisa,
    requiresManager: totalPaisa > thresholdPaisa,
    timezone: settings.timezone,
    managerThresholdPkr: settings.poManagerThresholdPkr,
    resolvedLines,
  };
}

// A limit increase cannot release a creation-time manager requirement.
async function managerRequiredForPendingOrder(tx: PgClientLike, orgId: string, row: {
  status:string; requires_manager:boolean; total_pkr:string;
}) {
  if (row.requires_manager || row.status !== "pending_approval") return row.requires_manager;
  const settings = await getCompanySettingsFromDb(tx, orgId) ?? DEFAULT_COMPANY_INVENTORY_SETTINGS;
  return parsePkrToPaisa(row.total_pkr, "PO total") > BigInt(settings.poManagerThresholdPkr) * 100n;
}

export async function createPurchaseOrderInDb(
  tx: PgClientLike,
  input: {
    orgId: string;
    warehouseId: string;
    supplierCode: string;
    dueDate: string;
    note?: string | null;
    lines: Array<{ sku: string; qty: number }>;
    expectedLinePricesFingerprint: string;
    actorUserId: string;
    actorMembershipId: string;
    idempotencyKey?: string;
    requestFingerprint: string;
  },
): Promise<{
  idempotentReplay: boolean;
  poId: string;
  poNumber: string;
  status: string;
  totalPaisa: bigint;
  requiresManager: boolean;
  dueDate: string;
}> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["po:"+input.orgId]);
  if (input.idempotencyKey) {
    const existing = await tx.query<{
      po_id: string;
      po_number: string;
      status: string;
      total_pkr: string;
      requires_manager: boolean;
      created_by:string; created_by_membership_id:string; warehouse_id:string;
      due_date: string;
      request_fingerprint: string | null;
    }>(
      `SELECT po_id, po_number, status, total_pkr::text, requires_manager, due_date::text, request_fingerprint, created_by, created_by_membership_id, warehouse_id
       FROM public.purchase_orders
       WHERE org_id = $1 AND idempotency_key = $2
       LIMIT 1`,
      [input.orgId, input.idempotencyKey],
    );
    const row = existing.rows[0];
    if (row) {
      if (
        row.created_by !== input.actorUserId ||
        row.created_by_membership_id !== input.actorMembershipId ||
        row.warehouse_id !== input.warehouseId ||
        row.request_fingerprint !== input.requestFingerprint
      ) {
        throw new ToolInputError(
          `Idempotency key "${input.idempotencyKey}" was already used for a different purchase order.`,
        );
      }
      return {
        idempotentReplay: true,
        poId: row.po_id,
        poNumber: row.po_number,
        status: row.status,
        totalPaisa: parsePkrToPaisa(row.total_pkr, "PO total"),
        requiresManager: await managerRequiredForPendingOrder(tx, input.orgId, row),
        dueDate: row.due_date,
      };
    }
  }

  await tx.query("SELECT org_id FROM public.company_settings WHERE org_id=$1 FOR SHARE", [input.orgId]);
  const preview = await resolvePurchaseOrderPreviewFromDb(tx, {
    orgId: input.orgId,
    supplierCode: input.supplierCode,
    lines: input.lines,
  });

  {
    const livePriceDigest = preview.resolvedLines
      .map(
        (l) =>
          `${l.productId}:${l.qtyMillis.toString()}:${l.agreedUnitPricePaisa.toString()}`,
      )
      .join("|");
    if (livePriceDigest !== input.expectedLinePricesFingerprint) {
      throw new ToolInputError(
        "Agreed supplier prices changed after confirmation was requested. Request a fresh confirmation to review updated prices.",
      );
    }
  }

  // Prevent accidental duplicate open PO to the same supplier & warehouse for the same due date
  // A fresh retry key is never consent to duplicate an open order.
  const openRes = await tx.query<{ po_number: string }>(
    `SELECT po.po_number
     FROM public.purchase_orders po
     WHERE po.org_id = $1
       AND po.supplier_id = $2
       AND po.warehouse_id = $3
       AND po.due_date = $4::date
       AND po.status IN ('pending_approval', 'approved', 'partially_received')
       AND po.total_pkr = $5::numeric(14, 2)
       AND (
         SELECT COUNT(*) FROM public.purchase_order_lines pol
         WHERE pol.org_id = po.org_id AND pol.po_id = po.po_id
       ) = $6
       AND NOT EXISTS (
         SELECT pol.product_id, pol.qty_ordered, pol.agreed_unit_price_pkr
         FROM public.purchase_order_lines pol
         WHERE pol.org_id=po.org_id AND pol.po_id=po.po_id
         EXCEPT ALL
         SELECT * FROM unnest($7::text[], $8::numeric[], $9::numeric[])
       )
     LIMIT 1`,
    [
      input.orgId,
      preview.supplierId,
      input.warehouseId,
      input.dueDate,
      formatDbPkr(preview.totalPaisa),
      preview.resolvedLines.length,
      preview.resolvedLines.map(l=>l.productId),
      preview.resolvedLines.map(l=>formatDbQuantity(l.qtyMillis)),
      preview.resolvedLines.map(l=>formatDbPkr(l.agreedUnitPricePaisa)),
    ],
  );
  if (openRes.rows[0]) {
    throw new ToolInputError(
      `An open matching purchase order (${openRes.rows[0].po_number}) already exists for this supplier, warehouse, due date, and exact lines. Review it with get_purchase_order.`,
    );
  }

  const poId = `po_${crypto.randomUUID()}`;
  const poNumber = `PO-${poId.slice(3, 11).toUpperCase()}`;

  await tx.query(
    `INSERT INTO public.purchase_orders (
       org_id, po_id, po_number, supplier_id, warehouse_id, status,
       total_pkr, requires_manager, due_date, note,
       created_by, created_by_membership_id, idempotency_key, request_fingerprint
     )
     VALUES (
       $1, $2, $3, $4, $5, 'pending_approval',
       $6::numeric(14, 2), $7, $8::date, $9,
       $10, $11, $12, $13
     )`,
    [
      input.orgId,
      poId,
      poNumber,
      preview.supplierId,
      input.warehouseId,
      formatDbPkr(preview.totalPaisa),
      preview.requiresManager,
      input.dueDate,
      input.note?.trim() || null,
      input.actorUserId,
      input.actorMembershipId,
      input.idempotencyKey ?? null,
      input.requestFingerprint,
    ],
  );

  for (const line of preview.resolvedLines) {
    await tx.query(
      `INSERT INTO public.purchase_order_lines (
         org_id, po_id, line_no, product_id, qty_ordered, agreed_unit_price_pkr, line_total_pkr
       )
       VALUES ($1, $2, $3, $4, $5::numeric(14, 3), $6::numeric(14, 2), $7::numeric(14, 2))`,
      [
        input.orgId,
        poId,
        line.lineNo,
        line.productId,
        formatDbQuantity(line.qtyMillis),
        formatDbPkr(line.agreedUnitPricePaisa),
        formatDbPkr(line.lineTotalPaisa),
      ],
    );
  }

  return {
    idempotentReplay: false,
    poId,
    poNumber,
    status: "pending_approval",
    totalPaisa: preview.totalPaisa,
    requiresManager: preview.requiresManager,
    dueDate: input.dueDate,
  };
}

export async function getPurchaseOrderFromDb(
  tx: PgClientLike,
  orgId: string,
  poIdOrNumber: string,
  timezone = DEFAULT_COMPANY_INVENTORY_SETTINGS.timezone,
  nowMs = Date.now(),
): Promise<PurchaseOrderDetail | null> {
  const poRes = await tx.query<{
    po_id: string;
    po_number: string;
    supplier_id: string;
    supplier_code: string;
    supplier_name: string;
    warehouse_id: string;
    warehouse_code: string;
    warehouse_name: string;
    status: string;
    total_pkr: string;
    requires_manager: boolean;
    due_date: string;
    note: string | null;
    created_by: string;
    created_at: string;
    decided_by: string | null;
    decided_at: string | null;
    decision_note: string | null;
  }>(
    `SELECT po.po_id, po.po_number, po.supplier_id,
            s.code AS supplier_code, s.name AS supplier_name,
            po.warehouse_id, w.code AS warehouse_code, w.name AS warehouse_name,
            po.status, po.total_pkr::text, po.requires_manager,
            po.due_date::text, po.note, po.created_by, po.created_at::text,
            po.decided_by, po.decided_at::text, po.decision_note
     FROM public.purchase_orders po
     INNER JOIN public.suppliers s
       ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id
     INNER JOIN public.warehouses w
       ON w.org_id = po.org_id AND w.warehouse_id = po.warehouse_id
     WHERE po.org_id = $1 AND (po.po_id = $2 OR UPPER(po.po_number) = UPPER($2))
     LIMIT 1`,
    [orgId, poIdOrNumber.trim()],
  );
  const po = poRes.rows[0];
  if (!po) {
    return null;
  }

  const linesRes = await tx.query<{
    line_no: number;
    product_id: string;
    sku: string;
    product_name: string;
    unit_code: string;
    decimal_places: number;
    qty_ordered: string;
    agreed_unit_price_pkr: string;
    line_total_pkr: string;
    qty_usable_received: string;
    qty_damaged: string;
    qty_shortage: string;
  }>(
    `SELECT pol.line_no, pol.product_id, p.sku, p.name AS product_name,
            p.unit_code, u.decimal_places, pol.qty_ordered::text,
            pol.agreed_unit_price_pkr::text, pol.line_total_pkr::text,
            pol.qty_usable_received::text, pol.qty_damaged::text, pol.qty_shortage::text
     FROM public.purchase_order_lines pol
     INNER JOIN public.products p
       ON p.org_id = pol.org_id AND p.product_id = pol.product_id
     INNER JOIN public.units u
       ON u.org_id = p.org_id AND u.unit_code = p.unit_code
     WHERE pol.org_id = $1 AND pol.po_id = $2
     ORDER BY pol.line_no ASC`,
    [orgId, po.po_id],
  );

  return {
    poId: po.po_id,
    poNumber: po.po_number,
    supplierId: po.supplier_id,
    supplierCode: po.supplier_code,
    supplierName: po.supplier_name,
    warehouseId: po.warehouse_id,
    warehouseCode: po.warehouse_code,
    warehouseName: po.warehouse_name,
    status: po.status,
    totalPaisa: parsePkrToPaisa(po.total_pkr, "PO total"),
    requiresManager: await managerRequiredForPendingOrder(tx, orgId, po),
    dueDate: po.due_date,
    isOverdue: isPurchaseOrderOverdue({
      status: po.status,
      dueDateStr: po.due_date,
      timezone,
      nowMs,
    }),
    note: po.note,
    createdBy: po.created_by,
    createdAt: po.created_at,
    decidedBy: po.decided_by,
    decidedAt: po.decided_at,
    decisionNote: po.decision_note,
    lines: linesRes.rows.map((l) => ({
      lineNo: Number(l.line_no),
      productId: l.product_id,
      sku: l.sku,
      productName: l.product_name,
      unitCode: l.unit_code,
      decimalPlaces: Number(l.decimal_places),
      qtyOrderedMillis: dbQtyMillis(l.qty_ordered),
      agreedUnitPricePaisa: parsePkrToPaisa(l.agreed_unit_price_pkr, "Line price"),
      lineTotalPaisa: parsePkrToPaisa(l.line_total_pkr, "Line total"),
      qtyUsableReceivedMillis: dbQtyMillis(l.qty_usable_received),
      qtyDamagedMillis: dbQtyMillis(l.qty_damaged),
      qtyShortageMillis: dbQtyMillis(l.qty_shortage),
    })),
  };
}

export async function decidePurchaseOrderInDb(
  tx: PgClientLike,
  input: {
    orgId: string;
    poIdOrNumber: string;
    decision: "approve" | "reject";
    decisionNote?: string | null;
    actorUserId: string;
    actorMembershipId: string;
    actorRole: InventoryRole;
  },
): Promise<{
  poId: string;
  poNumber: string;
  warehouseCode: string;
  status: "approved" | "rejected";
  totalPaisa: bigint;
  dueDate: string;
}> {
  const poRes = await tx.query<{
    po_id: string;
    po_number: string;
    warehouse_id: string;
    status: string;
    total_pkr: string;
    due_date: string;
    requires_manager: boolean;
    created_by: string;
  }>(
    `SELECT po_id, po_number, warehouse_id, status, total_pkr::text, due_date::text, requires_manager, created_by
     FROM public.purchase_orders
     WHERE org_id = $1 AND (po_id = $2 OR UPPER(po_number) = UPPER($2))
     FOR UPDATE`,
    [input.orgId, input.poIdOrNumber.trim()],
  );
  const po = poRes.rows[0];
  if (!po) {
    throw new ToolInputError(`Purchase order "${input.poIdOrNumber}" was not found.`);
  }
  if (po.status !== "pending_approval") {
    throw new ToolInputError(
      `Purchase order "${po.po_number}" is already ${po.status} and cannot be decided again.`,
    );
  }
  const totalPaisa = parsePkrToPaisa(po.total_pkr, "PO total");

  if (input.decision === "approve") {
    await tx.query("SELECT org_id FROM public.company_settings WHERE org_id=$1 FOR SHARE", [input.orgId]);
    const settings =
      (await getCompanySettingsFromDb(tx, input.orgId)) ?? {
        ...DEFAULT_COMPANY_INVENTORY_SETTINGS,
        orgId: input.orgId,
        updatedAt: null,
      };
    const authDecision = canApprovePurchaseOrder({
      role: input.actorRole,
      totalPkr: paisaToPkrNumber(totalPaisa),
      createdBy: po.created_by,
      approverId: input.actorUserId,
      managerRequiredAtCreation: po.requires_manager,
      maxSupervisorPkr: settings.poManagerThresholdPkr,
    });
    if (!authDecision.allowed) {
      throw new ToolInputError(authDecision.reason);
    }
  } else {
    if (po.created_by === input.actorUserId) {
      throw new ToolInputError(
        "Self-decision is not allowed. A different authorized supervisor or manager must decide this purchase order.",
      );
    }
    if (input.actorRole === "staff") {
      throw new ToolInputError("Staff cannot reject purchase orders.");
    }
  }

  const nextStatus = input.decision === "approve" ? "approved" : "rejected";
  await tx.query(
    `UPDATE public.purchase_orders
     SET status = $3,
         decided_by = $4,
         decided_by_membership_id = $5,
         decided_at = now(),
         decision_note = $6
     WHERE org_id = $1 AND po_id = $2`,
    [
      input.orgId,
      po.po_id,
      nextStatus,
      input.actorUserId,
      input.actorMembershipId,
      input.decisionNote?.trim() || null,
    ],
  );

  const whRes = await tx.query<{ code: string }>(
    `SELECT code FROM public.warehouses WHERE org_id = $1 AND warehouse_id = $2 LIMIT 1`,
    [input.orgId, po.warehouse_id],
  );

  return {
    poId: po.po_id,
    poNumber: po.po_number,
    warehouseCode: whRes.rows[0]?.code ?? po.warehouse_id,
    status: nextStatus,
    totalPaisa,
    dueDate: po.due_date,
  };
}

async function receiptVersion(tx:PgClientLike,org:string,type:string,id:string) {
  const col=type==="transfer"?"transfer_id":"po_id";
  const result=await tx.query<{n:number}>(
    `SELECT count(*)::int AS n FROM public.inventory_receipts WHERE org_id=$1 AND ${col}=$2`,[org,id]);
  return result.rows[0]!.n;
}

export async function resolveReceiptTargetWarehouseFromDb(
  tx: PgClientLike,
  orgId: string,
  targetType: "transfer" | "purchase_order",
  targetIdOrNumber: string,
): Promise<{
  version:number;
  id: string;
  number: string;
  destWarehouseId: string;
  status: string;
} | null> {
  if (targetType === "transfer") {
    const res = await tx.query<{
      transfer_id: string;
      transfer_number: string;
      dest_warehouse_id: string;
      status: string;
    }>(
      `SELECT transfer_id, transfer_number, dest_warehouse_id, status
       FROM public.transfers
       WHERE org_id = $1 AND (transfer_id = $2 OR UPPER(transfer_number) = UPPER($2))
       LIMIT 1`,
      [orgId, targetIdOrNumber.trim()],
    );
    const row = res.rows[0];
    return row
      ? {
          version:await receiptVersion(tx,orgId,targetType,row.transfer_id),
          id: row.transfer_id,
          number: row.transfer_number,
          destWarehouseId: row.dest_warehouse_id,
          status: row.status,
        }
      : null;
  }

  const res = await tx.query<{
    po_id: string;
    po_number: string;
    warehouse_id: string;
    status: string;
  }>(
    `SELECT po_id, po_number, warehouse_id, status
     FROM public.purchase_orders
     WHERE org_id = $1 AND (po_id = $2 OR UPPER(po_number) = UPPER($2))
     LIMIT 1`,
    [orgId, targetIdOrNumber.trim()],
  );
  const row = res.rows[0];
  return row
    ? {
        version:await receiptVersion(tx,orgId,targetType,row.po_id),
        id: row.po_id,
        number: row.po_number,
        destWarehouseId: row.warehouse_id,
        status: row.status,
      }
    : null;
}

export async function confirmReceiptInDb(
  tx: PgClientLike,
  input: {
    version:number;
    actorRole:InventoryRole;
    orgId: string;
    targetType: "transfer" | "purchase_order";
    targetIdOrNumber: string;
    warehouseId: string;
    referenceNote?: string | null;
    lines: Array<{
      sku: string;
      usableQty: number;
      damagedQty: number;
      shortageQty: number;
      damageOrShortageNote?: string | null;
    }>;
    actorUserId: string;
    actorMembershipId: string;
    idempotencyKey?: string;
    requestFingerprint: string;
  },
): Promise<{
  idempotentReplay: boolean;
  receiptId: string;
  targetType: "transfer" | "purchase_order";
  targetNumber: string;
  status: string;
  lines: Array<{
    sku: string;
    productName: string;
    unitCode: string;
    decimalPlaces: number;
    usableQty: number;
    damagedQty: number;
    shortageQty: number;
    remainingOpenQty: number;
  }>;
}> {
  if (!["supervisor","manager"].includes(input.actorRole)) throw new ToolInputError("Supervisor or manager required.");
  if (input.idempotencyKey) {
    const existing = await tx.query<{
      receipt_id: string;
      request_fingerprint: string | null;
    }>(
      `SELECT receipt_id, request_fingerprint
       FROM public.inventory_receipts
       WHERE org_id = $1 AND idempotency_key = $2
       LIMIT 1`,
      [input.orgId, input.idempotencyKey],
    );
    if (existing.rows[0]) {
      if (existing.rows[0].request_fingerprint !== input.requestFingerprint) {
        throw new ToolInputError(
          `Idempotency key "${input.idempotencyKey}" was already used with different receipt details.`,
        );
      }
      return {
        idempotentReplay: true,
        receiptId: existing.rows[0].receipt_id,
        targetType: input.targetType,
        targetNumber: input.targetIdOrNumber.trim().toUpperCase(),
        status: "already_recorded",
        lines: [],
      };
    }
  }

  let targetId: string;
  let targetNumber: string;
  let currentStatus: string;

  if (input.targetType === "transfer") {
    const headerRes = await tx.query<{
      transfer_id: string;
      transfer_number: string;
      dest_warehouse_id: string;
      status: string;
    }>(
      `SELECT transfer_id, transfer_number, dest_warehouse_id, status
       FROM public.transfers
       WHERE org_id = $1 AND (transfer_id = $2 OR UPPER(transfer_number) = UPPER($2))
       FOR UPDATE`,
      [input.orgId, input.targetIdOrNumber.trim()],
    );
    const header = headerRes.rows[0];
    if (!header) {
      throw new ToolInputError(`Transfer "${input.targetIdOrNumber}" was not found.`);
    }
    if (header.dest_warehouse_id !== input.warehouseId) {
      throw new ToolInputError("Transfer destination warehouse mismatch.");
    }
    if (
      header.status !== "in_transit" &&
      header.status !== "partially_received"
    ) {
      throw new ToolInputError(
        `Transfer "${header.transfer_number}" has status "${header.status}" and cannot receive additional lines.`,
      );
    }
    targetId = header.transfer_id;
    targetNumber = header.transfer_number;
    currentStatus = header.status;
  } else {
    const headerRes = await tx.query<{
      po_id: string;
      po_number: string;
      warehouse_id: string;
      status: string;
    }>(
      `SELECT po_id, po_number, warehouse_id, status
       FROM public.purchase_orders
       WHERE org_id = $1 AND (po_id = $2 OR UPPER(po_number) = UPPER($2))
       FOR UPDATE`,
      [input.orgId, input.targetIdOrNumber.trim()],
    );
    const header = headerRes.rows[0];
    if (!header) {
      throw new ToolInputError(`Purchase order "${input.targetIdOrNumber}" was not found.`);
    }
    if (header.warehouse_id !== input.warehouseId) {
      throw new ToolInputError("Purchase order warehouse mismatch.");
    }
    if (
      header.status !== "approved" &&
      header.status !== "partially_received"
    ) {
      throw new ToolInputError(
        `Purchase order "${header.po_number}" has status "${header.status}". Only approved or partially received orders can be received.`,
      );
    }
    targetId = header.po_id;
    targetNumber = header.po_number;
    currentStatus = header.status;
  }

  void currentStatus;
  if (input.version !== await receiptVersion(tx,input.orgId,input.targetType,targetId)) {
    throw new ToolInputError("A receipt was recorded since review. Check remaining quantities and confirm a fresh delivery.");
  }

  const lineTable =
    input.targetType === "transfer" ? "transfer_lines" : "purchase_order_lines";
  const keyCol = input.targetType === "transfer" ? "transfer_id" : "po_id";
  const expectedCol =
    input.targetType === "transfer" ? "qty_dispatched" : "qty_ordered";

  const dbLinesRes = await tx.query<{
    line_no: number;
    product_id: string;
    sku: string;
    product_name: string;
    unit_code: string;
    decimal_places: number;
    expected_qty: string;
    qty_usable_received: string;
    qty_damaged: string;
    qty_shortage: string;
    agreed_unit_price_pkr: string | null;
  }>(
    `SELECT l.line_no, l.product_id, p.sku, p.name AS product_name,
            p.unit_code, u.decimal_places,
            l.${expectedCol}::text AS expected_qty,
            l.qty_usable_received::text, l.qty_damaged::text, l.qty_shortage::text,
            ${input.targetType === "purchase_order" ? "l.agreed_unit_price_pkr::text" : "NULL::text AS agreed_unit_price_pkr"}
     FROM public.${lineTable} l
     INNER JOIN public.products p
       ON p.org_id = l.org_id AND p.product_id = l.product_id
     INNER JOIN public.units u
       ON u.org_id = p.org_id AND u.unit_code = p.unit_code
     WHERE l.org_id = $1 AND l.${keyCol} = $2
     ORDER BY l.line_no ASC
     FOR UPDATE OF l`,
    [input.orgId, targetId],
  );

  const bySku = new Map(dbLinesRes.rows.map((r) => [r.sku.toUpperCase(), r]));
  const receiptId = `rcp_${crypto.randomUUID()}`;
  await tx.query(
    `INSERT INTO public.inventory_receipts (
       org_id, receipt_id, source_kind, transfer_id, po_id, warehouse_id,
       reference_note, received_by, received_by_membership_id,
       idempotency_key, request_fingerprint
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      input.orgId,
      receiptId,
      input.targetType,
      input.targetType === "transfer" ? targetId : null,
      input.targetType === "purchase_order" ? targetId : null,
      input.warehouseId,
      input.referenceNote?.trim() || null,
      input.actorUserId,
      input.actorMembershipId,
      input.idempotencyKey ?? null,
      input.requestFingerprint,
    ],
  );

  const lineUpdates: Array<{
    row: (typeof dbLinesRes.rows)[number];
    usableMillis: bigint;
    damagedMillis: bigint;
    shortageMillis: bigint;
    nextUsableMillis: bigint;
    nextDamagedMillis: bigint;
    nextShortageMillis: bigint;
    remainingAfterMillis: bigint;
    damageOrShortageNote: string | null;
  }> = [];
  const seenSkus = new Set<string>();

  for (const item of input.lines) {
    const skuKey = item.sku.trim().toUpperCase();
    if (seenSkus.has(skuKey)) {
      throw new ToolInputError(`Duplicate SKU "${skuKey}" in receipt lines.`);
    }
    seenSkus.add(skuKey);
    const dbLine = bySku.get(skuKey);
    if (!dbLine) {
      throw new ToolInputError(
        `SKU "${skuKey}" is not part of ${targetNumber}.`,
      );
    }
    const decimals = Number(dbLine.decimal_places);
    const usableMillis = parseUnitQuantityMillis(
      item.usableQty,
      decimals,
      `Usable quantity for ${dbLine.sku}`,
    );
    const damagedMillis = parseUnitQuantityMillis(
      item.damagedQty,
      decimals,
      `Damaged quantity for ${dbLine.sku}`,
    );
    const shortageMillis = parseUnitQuantityMillis(
      item.shortageQty,
      decimals,
      `Shortage quantity for ${dbLine.sku}`,
    );
    if (usableMillis < 0n || damagedMillis < 0n || shortageMillis < 0n) {
      throw new ToolInputError("Receipt quantities cannot be negative.");
    }
    const handledNow = usableMillis + damagedMillis + shortageMillis;
    if (handledNow <= 0n) {
      throw new ToolInputError(
        `Receipt line for ${dbLine.sku} must report at least one positive usable, damaged, or shortage quantity.`,
      );
    }

    const expectedMillis = dbQtyMillis(dbLine.expected_qty);
    const prevUsable = dbQtyMillis(dbLine.qty_usable_received);
    const prevDamaged = dbQtyMillis(dbLine.qty_damaged);
    const prevShortage = dbQtyMillis(dbLine.qty_shortage);
    const prevTotal = prevUsable + prevDamaged + prevShortage;

    if (prevTotal + handledNow > expectedMillis) {
      const openMillis = expectedMillis - prevTotal;
      throw new ToolInputError(
        `Cannot receive ${formatUnitQuantity(handledNow, decimals)} ${dbLine.unit_code} of ${dbLine.sku}: only ${formatUnitQuantity(openMillis, decimals)} remains open on ${targetNumber}.`,
      );
    }

    lineUpdates.push({
      row: dbLine,
      usableMillis,
      damagedMillis,
      shortageMillis,
      nextUsableMillis: prevUsable + usableMillis,
      nextDamagedMillis: prevDamaged + damagedMillis,
      nextShortageMillis: prevShortage + shortageMillis,
      remainingAfterMillis: expectedMillis - (prevTotal + handledNow),
      damageOrShortageNote: item.damageOrShortageNote?.trim() || null,
    });
  }

  // Deterministic lock order on warehouse_stock.
  const sortedUpdates = [...lineUpdates].sort((a, b) =>
    a.row.product_id.localeCompare(b.row.product_id),
  );
  for (const upd of sortedUpdates) {
    const clearedTransit =
      input.targetType === "transfer"
        ? -(upd.usableMillis + upd.damagedMillis + upd.shortageMillis)
        : 0n;

    if (upd.usableMillis > 0n) {
      await applyStockDeltaWithLedger(tx, {
        orgId: input.orgId,
        warehouseId: input.warehouseId,
        productId: upd.row.product_id,
        movementKind:
          input.targetType === "transfer" ? "transfer_in" : "po_receipt",
        qtyDeltaMillis: upd.usableMillis,
        inTransitDeltaMillis: clearedTransit,
        unitPricePaisa: dbPaisa(upd.row.agreed_unit_price_pkr),
        referenceType: input.targetType,
        referenceId: receiptId,
        reason: `Usable receipt for ${targetNumber} (damaged=${formatUnitQuantity(upd.damagedMillis, Number(upd.row.decimal_places))}, shortage=${formatUnitQuantity(upd.shortageMillis, Number(upd.row.decimal_places))})`,
        actorUserId: input.actorUserId,
        actorMembershipId: input.actorMembershipId,
        allowCreateRow: true,
      });
    } else if (input.targetType === "transfer" && clearedTransit < 0n) {
      const locked = await lockOrCreateStockRow(
        tx,
        input.orgId,
        input.warehouseId,
        upd.row.product_id,
        true,
      );
      await tx.query(
        `UPDATE public.warehouse_stock
         SET qty_in_transit_in = $4::numeric(14, 3),
             version = version + 1,
             updated_at = now()
         WHERE org_id = $1 AND warehouse_id = $2 AND product_id = $3`,
        [
          input.orgId,
          input.warehouseId,
          upd.row.product_id,
          formatDbQuantity(maxBigInt(0n, locked.qtyInTransitInMillis + clearedTransit)),
        ],
      );
    }
  }

  for (let i = 0; i < lineUpdates.length; i++) {
    const upd = lineUpdates[i]!;
    await tx.query(
      `INSERT INTO public.inventory_receipt_lines (
         org_id, receipt_id, line_no, product_id, usable_qty, damaged_qty, shortage_qty, damage_or_shortage_note
       )
       VALUES ($1, $2, $3, $4, $5::numeric(14, 3), $6::numeric(14, 3), $7::numeric(14, 3), $8)`,
      [
        input.orgId,
        receiptId,
        i + 1,
        upd.row.product_id,
        formatDbQuantity(upd.usableMillis),
        formatDbQuantity(upd.damagedMillis),
        formatDbQuantity(upd.shortageMillis),
        upd.damageOrShortageNote,
      ],
    );

    await tx.query(
      `UPDATE public.${lineTable}
       SET qty_usable_received = $4::numeric(14, 3),
           qty_damaged = $5::numeric(14, 3),
           qty_shortage = $6::numeric(14, 3)
       WHERE org_id = $1 AND ${keyCol} = $2 AND line_no = $3`,
      [
        input.orgId,
        targetId,
        upd.row.line_no,
        formatDbQuantity(upd.nextUsableMillis),
        formatDbQuantity(upd.nextDamagedMillis),
        formatDbQuantity(upd.nextShortageMillis),
      ],
    );
  }

  const summaryRes = await tx.query<{
    has_open: boolean;
    has_discrepancy: boolean;
  }>(
    `SELECT
       BOOL_OR(qty_usable_received + qty_damaged + qty_shortage < ${expectedCol}) AS has_open,
       BOOL_OR(qty_damaged > 0 OR qty_shortage > 0) AS has_discrepancy
     FROM public.${lineTable}
     WHERE org_id = $1 AND ${keyCol} = $2`,
    [input.orgId, targetId],
  );
  const agg = summaryRes.rows[0]!;
  const nextStatus = agg.has_open
    ? "partially_received"
    : agg.has_discrepancy
      ? "received_with_discrepancy"
      : "received";

  const headerTable =
    input.targetType === "transfer" ? "transfers" : "purchase_orders";
  await tx.query(
    `UPDATE public.${headerTable}
     SET status = $3
     WHERE org_id = $1 AND ${keyCol} = $2`,
    [input.orgId, targetId, nextStatus],
  );

  return {
    idempotentReplay: false,
    receiptId,
    targetType: input.targetType,
    targetNumber,
    status: nextStatus,
    lines: lineUpdates.map((u) => {
      const dec = Number(u.row.decimal_places);
      return {
        sku: u.row.sku,
        productName: u.row.product_name,
        unitCode: u.row.unit_code,
        decimalPlaces: dec,
        usableQty: formatUnitQuantity(u.usableMillis, dec),
        damagedQty: formatUnitQuantity(u.damagedMillis, dec),
        shortageQty: formatUnitQuantity(u.shortageMillis, dec),
        remainingOpenQty: formatUnitQuantity(u.remainingAfterMillis, dec),
      };
    }),
  };
}

export async function getDashboardSummaryFromDb(
  tx: PgClientLike,
  orgId: string,
  accessibleWarehouseIds: string[],
  nowMs = Date.now(),
  sourceGrants = accessibleWarehouseIds,
  viewerId?: string,
  page = 1,
): Promise<{
  historyCounts:{pending:number;history:number;discrepancies:number};
  timezone: string;
  stockLineCount: number;
  zeroStockCount: number;
  lowStockCount: number;
  totalValuationPaisa: bigint;
  unpricedStockItemsCount: number;
  inTransitTransfersCount: number;
  lowAndZeroStockItems: Array<{
    warehouseCode: string;
    sku: string;
    productName: string;
    unitCode: string;
    decimalPlaces: number;
    qtyOnHand: number;
    qtyInTransitIn: number;
    minQty: number;
    isZeroStock: boolean;
    isAtMinimum: boolean;
  }>;
  inTransitTransfers: Array<{
    sourceWarehouseCode: string|null;
    sku:string; unitCode:string; dispatchedQty:number; outstandingQty:number;
    transferId: string;
    transferNumber: string;
    destWarehouseCode: string;
    status: string;
    expectedArrivalAt: string;
    isOverdue: boolean;
  }>;
  overdueTransfers: Array<{
    transferId: string;
    transferNumber: string;
    destWarehouseCode: string;
    status: string;
    expectedArrivalAt: string;
  }>;
  pendingPurchaseOrders: Array<{
    poNumber: string;
    warehouseCode: string;
    supplierCode: string;
    status: string;
    totalPaisa: bigint;
    dueDate: string;
    requiresManager: boolean;
  }>;
  outstandingDeliveries: Array<{
    poNumber: string;
    warehouseCode: string;
    supplierCode: string;
    status: string;
    totalPaisa: bigint;
    dueDate: string;
    isOverdue: boolean;
  }>;
  overduePurchaseOrders: Array<{
    poNumber: string;
    warehouseCode: string;
    supplierCode: string;
    status: string;
    totalPaisa: bigint;
    dueDate: string;
  }>;
  recentDiscrepancies: Array<{
    receiptId: string;
    targetType: "transfer" | "purchase_order";
    targetNumber: string;
    warehouseCode: string;
    sku: string;
    unitCode: string;
    damagedQty: number;
    shortageQty: number;
    note: string | null;
    receivedAt: string;
  }>;
  pendingCorrections: Array<{
    unitCode:string; ownRequest:boolean;
    correctionId: string;
    warehouseCode: string;
    sku: string;
    correctionType: string;
    qtyDelta: number;
    estimatedValuePaisa: bigint | null;
    requiresManager: boolean;
    requestedAt: string;
  }>;
  recentCorrections: Array<{
    unitCode:string;
    correctionId: string;
    warehouseCode: string;
    sku: string;
    status: string;
    qtyDelta: number;
    reason: string;
    requestedBy: string;
    decidedBy: string | null;
    decidedAt: string | null;
  }>;
}> {
  const settings =
    (await getCompanySettingsFromDb(tx, orgId)) ?? {
      ...DEFAULT_COMPANY_INVENTORY_SETTINGS,
      orgId,
      updatedAt: null,
    };

  if (accessibleWarehouseIds.length === 0) {
    return {
      timezone: settings.timezone,
      historyCounts:{pending:0,history:0,discrepancies:0},
      stockLineCount: 0,
      zeroStockCount: 0,
      lowStockCount: 0,
      totalValuationPaisa: 0n,
      unpricedStockItemsCount: 0,
      inTransitTransfersCount: 0,
      lowAndZeroStockItems: [],
      inTransitTransfers: [],
      overdueTransfers: [],
      pendingPurchaseOrders: [],
      outstandingDeliveries: [],
      overduePurchaseOrders: [],
      recentDiscrepancies: [],
      pendingCorrections: [],
      recentCorrections: [],
    };
  }

  const stockRows = await listWarehouseStockFromDb(tx, orgId, accessibleWarehouseIds);
  let zeroStockCount = 0;
  let lowStockCount = 0;
  let totalValuationPaisa = 0n;
  let unpricedStockItemsCount = 0;
  const allLowAndZeroStockItems: Array<{
    warehouseCode: string;
    sku: string;
    productName: string;
    unitCode: string;
    decimalPlaces: number;
    qtyOnHand: number;
    qtyInTransitIn: number;
    minQty: number;
    isZeroStock: boolean;
    isAtMinimum: boolean;
  }> = [];

  for (const row of stockRows) {
    if (row.isZeroStock) zeroStockCount += 1;
    if (row.isLowStock) {
      lowStockCount += 1;
      allLowAndZeroStockItems.push({
        warehouseCode: row.warehouseCode,
        sku: row.sku,
        productName: row.productName,
        unitCode: row.unitCode,
        decimalPlaces: row.decimalPlaces,
        qtyOnHand: formatUnitQuantity(row.qtyOnHandMillis, row.decimalPlaces),
        qtyInTransitIn: formatUnitQuantity(
          row.qtyInTransitInMillis,
          row.decimalPlaces,
        ),
        minQty: formatUnitQuantity(row.minQtyMillis, row.decimalPlaces),
        isZeroStock: row.isZeroStock,
        isAtMinimum: !row.isZeroStock && row.qtyOnHandMillis === row.minQtyMillis,
      });
    }
    if (row.qtyOnHandMillis > 0n) {
      if (row.preferredUnitPricePaisa !== null) {
        totalValuationPaisa += computeLineTotalPaisa(
          row.qtyOnHandMillis,
          row.preferredUnitPricePaisa,
        );
      } else {
        unpricedStockItemsCount += 1;
      }
    }
  }

  // Prioritize zero-stock items, then strictly below-minimum items, then at-minimum items
  // before truncating to 15 so zero-stock risks never drop out of the dashboard preview.
  allLowAndZeroStockItems.sort((a, b) => {
    if (a.isZeroStock !== b.isZeroStock) return a.isZeroStock ? -1 : 1;
    if (a.isAtMinimum !== b.isAtMinimum) return a.isAtMinimum ? 1 : -1;
    const whCmp = a.warehouseCode.localeCompare(b.warehouseCode);
    if (whCmp !== 0) return whCmp;
    return a.sku.localeCompare(b.sku);
  });
  const lowAndZeroStockItems = allLowAndZeroStockItems.slice(0, 15);

  const trRes = await tx.query<{
    transfer_id: string;
    transfer_number: string;
    source_code:string|null; sku:string; unit_code:string; decimal_places:number;
    dispatched:string; outstanding:string;
    dest_code: string;
    status: string;
    expected_arrival_at: string;
  }>(
    `SELECT t.transfer_id, t.transfer_number, w.code AS dest_code,
            t.status, t.expected_arrival_at::text, src.code AS source_code,
            p.sku, p.unit_code, u.decimal_places, l.qty_dispatched::text AS dispatched,
            (l.qty_dispatched-l.qty_usable_received-l.qty_damaged-l.qty_shortage)::text AS outstanding
     FROM public.transfers t
     JOIN public.transfer_lines l ON l.org_id=t.org_id AND l.transfer_id=t.transfer_id
     JOIN public.products p ON p.org_id=l.org_id AND p.product_id=l.product_id
     JOIN public.units u ON u.org_id=p.org_id AND u.unit_code=p.unit_code
     LEFT JOIN public.warehouses src ON src.org_id=t.org_id AND src.warehouse_id=t.source_warehouse_id
       AND src.warehouse_id=ANY($3::text[])
     INNER JOIN public.warehouses w
       ON w.org_id = t.org_id AND w.warehouse_id = t.dest_warehouse_id
     WHERE t.org_id = $1
       AND t.dest_warehouse_id = ANY($2::text[])
       AND t.status IN ('in_transit', 'partially_received')
     ORDER BY t.expected_arrival_at, t.transfer_id, l.line_no`,
    [orgId, accessibleWarehouseIds, sourceGrants],
  );

  const inTransitTransfers = trRes.rows.map((row) => ({
    sourceWarehouseCode: row.source_code,
    sku: row.sku, unitCode: row.unit_code,
    dispatchedQty: formatUnitQuantity(dbQtyMillis(row.dispatched), Number(row.decimal_places)),
    outstandingQty: formatUnitQuantity(dbQtyMillis(row.outstanding), Number(row.decimal_places)),
    transferId: row.transfer_id,
    transferNumber: row.transfer_number,
    destWarehouseCode: row.dest_code,
    status: row.status,
    expectedArrivalAt: row.expected_arrival_at,
    isOverdue: isTransferOverdue({
      status: row.status,
      expectedArrivalAtMs: Date.parse(row.expected_arrival_at),
      nowMs,
    }),
  }));

  const overdueTransfers = inTransitTransfers
    .filter((t) => t.isOverdue)
    .map(({ isOverdue: _ignored, ...rest }) => rest);

  const poRes = await tx.query<{
    po_number: string;
    warehouse_code: string;
    supplier_code: string;
    status: string;
    total_pkr: string;
    due_date: string;
    requires_manager: boolean;
  }>(
    `SELECT po.po_number, w.code AS warehouse_code, s.code AS supplier_code,
            po.status, po.total_pkr::text, po.due_date::text, po.requires_manager
     FROM public.purchase_orders po
     INNER JOIN public.warehouses w
       ON w.org_id = po.org_id AND w.warehouse_id = po.warehouse_id
     INNER JOIN public.suppliers s
       ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id
     WHERE po.org_id = $1
       AND po.warehouse_id = ANY($2::text[])
       AND po.status IN ('pending_approval', 'approved', 'partially_received')
     ORDER BY po.due_date ASC, po.created_at DESC, po.po_id`,
    [orgId, accessibleWarehouseIds],
  );

  const pendingPurchaseOrders = poRes.rows
    .filter((r) => r.status === "pending_approval")
    .map((r) => ({
      poNumber: r.po_number,
      warehouseCode: r.warehouse_code,
      supplierCode: r.supplier_code,
      status: r.status,
      totalPaisa: parsePkrToPaisa(r.total_pkr, "PO total"),
      dueDate: r.due_date,
      requiresManager: Boolean(r.requires_manager) || parsePkrToPaisa(r.total_pkr, "PO total") > BigInt(settings.poManagerThresholdPkr) * 100n,
    }));

  const outstandingDeliveries = poRes.rows
    .filter((r) => r.status === "approved" || r.status === "partially_received")
    .map((r) => ({
      poNumber: r.po_number,
      warehouseCode: r.warehouse_code,
      supplierCode: r.supplier_code,
      status: r.status,
      totalPaisa: parsePkrToPaisa(r.total_pkr, "PO total"),
      dueDate: r.due_date,
      isOverdue: isPurchaseOrderOverdue({
        status: r.status,
        dueDateStr: r.due_date,
        timezone: settings.timezone,
        nowMs,
      }),
    }));

  const overduePurchaseOrders = outstandingDeliveries
    .filter((po) => po.isOverdue)
    .map(({ isOverdue: _ignored, ...rest }) => rest);

  const start=(page-1)*10;
  const discRes = await tx.query<{
    rn:string; total:string;
    receipt_id: string;
    source_kind: string;
    target_number: string;
    warehouse_code: string;
    sku: string;
    unit_code: string;
    decimal_places: number;
    damaged_qty: string;
    shortage_qty: string;
    damage_or_shortage_note: string | null;
    received_at: string;
  }>(
    `WITH ranked AS (
     SELECT row_number() OVER(ORDER BY r.received_at DESC,r.receipt_id,rl.line_no) AS rn,
            count(*) OVER() AS total, r.receipt_id,
            r.source_kind,
            COALESCE(t.transfer_number, po.po_number, r.receipt_id) AS target_number,
            w.code AS warehouse_code,
            p.sku,
            p.unit_code,
            u.decimal_places,
            rl.damaged_qty::text,
            rl.shortage_qty::text,
            CASE WHEN t.transfer_id IS NULL OR t.source_warehouse_id=ANY($4::text[])
                 THEN rl.damage_or_shortage_note END AS damage_or_shortage_note,
            r.received_at::text
     FROM public.inventory_receipt_lines rl
     INNER JOIN public.inventory_receipts r
       ON r.org_id = rl.org_id AND r.receipt_id = rl.receipt_id
     INNER JOIN public.warehouses w
       ON w.org_id = r.org_id AND w.warehouse_id = r.warehouse_id
     INNER JOIN public.products p
       ON p.org_id = rl.org_id AND p.product_id = rl.product_id
     INNER JOIN public.units u
       ON u.org_id = p.org_id AND u.unit_code = p.unit_code
     LEFT JOIN public.transfers t
       ON t.org_id = r.org_id AND t.transfer_id = r.transfer_id
     LEFT JOIN public.purchase_orders po
       ON po.org_id = r.org_id AND po.po_id = r.po_id
     WHERE r.org_id = $1
       AND r.warehouse_id = ANY($2::text[])
       AND (rl.damaged_qty > 0 OR rl.shortage_qty > 0)
     ) SELECT * FROM ranked WHERE rn=1 OR rn BETWEEN $3::int+1 AND $3::int+10 ORDER BY rn`,
    [orgId, accessibleWarehouseIds,start,sourceGrants],
  );

  const recentDiscrepancies = discRes.rows.filter(r=>Number(r.rn)>start).map((r) => ({
    receiptId: r.receipt_id,
    targetType:
      r.source_kind === "transfer"
        ? ("transfer" as const)
        : ("purchase_order" as const),
    targetNumber: r.target_number,
    warehouseCode: r.warehouse_code,
    sku: r.sku,
    unitCode: r.unit_code,
    damagedQty: formatUnitQuantity(
      dbQtyMillis(r.damaged_qty),
      Number(r.decimal_places),
    ),
    shortageQty: formatUnitQuantity(
      dbQtyMillis(r.shortage_qty),
      Number(r.decimal_places),
    ),
    note: r.damage_or_shortage_note,
    receivedAt: r.received_at,
  }));

  const corrRes = await tx.query<{
    rn:string; total:string;
    unit_code:string; abs_units:string; current_price:string|null;
    correction_id: string;
    warehouse_code: string;
    sku: string;
    decimal_places: number;
    correction_type: string;
    qty_delta: string;
    estimated_value_pkr: string | null;
    requires_manager: boolean;
    status: string;
    reason: string;
    requested_by: string;
    requested_at: string;
    decided_by: string | null;
    decided_at: string | null;
  }>(
    `WITH ranked AS (
       SELECT c.*, row_number() OVER (PARTITION BY (status='pending_approval')
         ORDER BY coalesce(decided_at,requested_at) DESC, correction_id) AS rn,
         count(*) OVER (PARTITION BY (status='pending_approval')) AS total
       FROM public.stock_correction_requests c
       WHERE org_id=$1 AND warehouse_id=ANY($2::text[])
     )
     SELECT c.rn, c.total, c.correction_id, w.code AS warehouse_code, p.sku, u.decimal_places, p.unit_code,
            c.abs_units::text, pref.agreed_unit_price_pkr AS current_price,
            c.correction_type, c.qty_delta::text, c.estimated_value_pkr::text,
            c.requires_manager, c.status, c.reason, c.requested_by, c.requested_at::text,
            c.decided_by, c.decided_at::text
     FROM ranked c
     JOIN public.warehouses w ON w.org_id=c.org_id AND w.warehouse_id=c.warehouse_id
     JOIN public.products p ON p.org_id=c.org_id AND p.product_id=c.product_id
     JOIN public.units u ON u.org_id=p.org_id AND u.unit_code=p.unit_code
     LEFT JOIN LATERAL (${preferredPriceSql("p")}) pref ON true
     WHERE c.rn=1 OR c.rn BETWEEN $3::int+1 AND $3::int+10 ORDER BY c.rn`,
    [orgId, accessibleWarehouseIds,start],
  );

  // Keep rank 1 for section counts even when another section has more pages.
  const current=corrRes.rows.filter(r=>Number(r.rn)>start);
  const pendingCorrections = current
    .filter((r) => r.status === "pending_approval")
    .map((r) => {
      const policy = supervisorCorrectionLimit({
        absUnitsMillis:dbQtyMillis(r.abs_units),
        currentUnitPricePaisa:dbPaisa(r.current_price), originallyRequiresManager:r.requires_manager,
        maxUnits:settings.supervisorMaxUnits, maxValuePkr:settings.supervisorMaxValuePkr,
      });
      return {
      ownRequest:r.requested_by === viewerId, unitCode:r.unit_code,
      correctionId: r.correction_id,
      warehouseCode: r.warehouse_code,
      sku: r.sku,
      correctionType: r.correction_type,
      qtyDelta: formatUnitQuantity(
        dbQtyMillis(r.qty_delta),
        Number(r.decimal_places),
      ),
      estimatedValuePaisa: policy.currentEstimatedValuePaisa,
      requiresManager: !policy.allowed,
      requestedAt: r.requested_at,
    }; });

  const recentCorrections = current.filter(r=>r.status!=="pending_approval").map((r) => ({
    unitCode:r.unit_code,
    correctionId: r.correction_id,
    warehouseCode: r.warehouse_code,
    sku: r.sku,
    status: r.status,
    qtyDelta: formatUnitQuantity(
      dbQtyMillis(r.qty_delta),
      Number(r.decimal_places),
    ),
    reason: r.reason,
    requestedBy: r.requested_by,
    decidedBy: r.decided_by,
    decidedAt: r.decided_at,
  }));

  return {
    timezone: settings.timezone,
    historyCounts:{
      pending:Number(corrRes.rows.find(r=>r.status==="pending_approval")?.total??0),
      history:Number(corrRes.rows.find(r=>r.status!=="pending_approval")?.total??0),
      discrepancies:Number(discRes.rows[0]?.total??0),
    },
    stockLineCount: stockRows.length,
    zeroStockCount,
    lowStockCount,
    totalValuationPaisa,
    unpricedStockItemsCount,
    inTransitTransfersCount: new Set(trRes.rows.map(t=>t.transfer_id)).size,
    lowAndZeroStockItems,
    inTransitTransfers,
    overdueTransfers,
    pendingPurchaseOrders,
    outstandingDeliveries,
    overduePurchaseOrders,
    recentDiscrepancies,
    pendingCorrections,
    recentCorrections,
  };
}

export async function exportInventorySnapshotFromDb(
  tx: PgClientLike,
  orgId: string,
): Promise<{
  exportedAt: string;
  warehousesCount: number;
  productsCount: number;
  suppliersCount: number;
  stockRowsCount: number;
  openPurchaseOrdersCount: number;
  csv: string;
}> {
  const [warehouses, stockRes, poRes, movRes] = await Promise.all([
    tx.query<{ warehouse_id: string; code: string }>(
      `SELECT warehouse_id, code FROM public.warehouses WHERE org_id = $1 ORDER BY code ASC`,
      [orgId],
    ),
    tx.query<{
      warehouse_code: string;
      sku: string;
      product_name: string;
      unit_code: string;
      qty_on_hand: string;
      qty_in_transit_in: string;
      min_qty: string;
      agreed_unit_price_pkr: string | null;
    }>(
      `SELECT w.code AS warehouse_code, p.sku, p.name AS product_name, p.unit_code,
              ws.qty_on_hand::text, ws.qty_in_transit_in::text, ws.min_qty::text,
              pref.agreed_unit_price_pkr
       FROM public.warehouse_stock ws
       INNER JOIN public.warehouses w
         ON w.org_id = ws.org_id AND w.warehouse_id = ws.warehouse_id
       INNER JOIN public.products p
         ON p.org_id = ws.org_id AND p.product_id = ws.product_id
       LEFT JOIN LATERAL (${preferredPriceSql("ws")}) pref ON true
       WHERE ws.org_id = $1
       ORDER BY w.code ASC, p.sku ASC`,
      [orgId],
    ),
    tx.query<{
      po_number: string;
      status: string;
      total_pkr: string;
      due_date: string;
    }>(
      `SELECT po_number, status, total_pkr::text, due_date::text
       FROM public.purchase_orders
       WHERE org_id = $1
       ORDER BY created_at DESC
       LIMIT 100`,
      [orgId],
    ),
    tx.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM public.products WHERE org_id = $1`,
      [orgId],
    ),
  ]);

  const supCountRes = await tx.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM public.suppliers WHERE org_id = $1`,
    [orgId],
  );

  const escapeCsv = (value: string | number | null): string => {
    const raw = value === null ? "" : String(value);
    const cleaned = raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ");
    // Prefix spreadsheet formula triggers (=, +, @, tab, CR, non-numeric leading '-')
    // so Excel/Sheets cannot execute exported catalog/PO/product strings as formulas.
    const safe = /^(?:[=+\t\r@]|-(?!\d+(?:\.\d+)?$))/.test(cleaned)
      ? `'${cleaned}`
      : cleaned;
    if (/[",\n\r']/.test(safe) && safe.startsWith("'")) {
      return `"${safe.replace(/"/g, '""')}"`;
    }
    if (/[",\n\r]/.test(safe)) {
      return `"${safe.replace(/"/g, '""')}"`;
    }
    return safe;
  };

  const lines = [
    "section,warehouse_or_number,sku_or_status,name_or_due,unit,qty_on_hand,in_transit_in,min_qty,pkr_amount",
    ...stockRes.rows.map((r) =>
      [
        "stock",
        r.warehouse_code,
        r.sku,
        r.product_name,
        r.unit_code,
        r.qty_on_hand,
        r.qty_in_transit_in,
        r.min_qty,
        r.agreed_unit_price_pkr ?? "",
      ]
        .map(escapeCsv)
        .join(","),
    ),
    ...poRes.rows.map((po) =>
      [
        "purchase_order",
        po.po_number,
        po.status,
        po.due_date,
        "PKR",
        "",
        "",
        "",
        po.total_pkr,
      ]
        .map(escapeCsv)
        .join(","),
    ),
  ];

  const openPoCount = poRes.rows.filter((r) =>
    ["pending_approval", "approved", "partially_received"].includes(r.status),
  ).length;

  return {
    exportedAt: new Date().toISOString(),
    warehousesCount: warehouses.rows.length,
    productsCount: Number(movRes.rows[0]?.count ?? 0),
    suppliersCount: Number(supCountRes.rows[0]?.count ?? 0),
    stockRowsCount: stockRes.rows.length,
    openPurchaseOrdersCount: openPoCount,
    csv: lines.join("\n"),
  };
}
