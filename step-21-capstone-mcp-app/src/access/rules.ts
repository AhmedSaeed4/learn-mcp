import type { TenantContext, TenantRole } from "../tenant/helpers";

export const INVENTORY_ROLES = ["staff", "supervisor", "manager"] as const;
export type InventoryRole = (typeof INVENTORY_ROLES)[number];

export const ACCESS_KINDS = ["permanent", "temporary"] as const;
export type WarehouseAccessKind = (typeof ACCESS_KINDS)[number];

export const ACCESS_MODES = ["read", "write"] as const;
export type WarehouseAccessMode = (typeof ACCESS_MODES)[number];

export const WORKING_DAYS_MODES = ["mon-sat", "mon-fri"] as const;
export type WorkingDaysMode = (typeof WORKING_DAYS_MODES)[number];

export const DEFAULT_TEMP_ACCESS_HOURS = 24;
export const MAX_TEMP_ACCESS_DAYS = 7;
export const MAX_TEMP_ACCESS_HOURS = MAX_TEMP_ACCESS_DAYS * 24;
export const MAX_TEMP_ACCESS_MS = MAX_TEMP_ACCESS_DAYS * 24 * 60 * 60 * 1000;

export const SUPERVISOR_MAX_CORRECTION_UNITS = 10;
export const SUPERVISOR_MAX_CORRECTION_VALUE_PKR = 10_000;
export const SUPERVISOR_MAX_PO_APPROVAL_PKR = 50_000;
export const DEFAULT_TIMEZONE = "Asia/Karachi";
export const DEFAULT_CUTOFF_HOUR = 18;

export interface WarehouseRecord {
  orgId: string;
  warehouseId: string;
  code: string;
  name: string;
  isPilot: boolean;
  active: boolean;
}

export interface WarehouseGrantRecord {
  orgId: string;
  accessId: string;
  membershipId: string;
  userId: string;
  warehouseId: string;
  accessKind: WarehouseAccessKind;
  canWrite: boolean;
  grantedBy: string;
  createdAtMs: number;
  expiresAtMs: number | null;
  revokedAtMs: number | null;
}

export type AccessDenialCode =
  | "membership_refused"
  | "role_missing"
  | "warehouse_not_found"
  | "warehouse_inactive"
  | "cross_company_denied"
  | "unassigned_warehouse"
  | "grant_revoked"
  | "grant_expired"
  | "read_only_grant";

export type WarehouseAccessDecision =
  | {
      allowed: true;
      effectiveRole: InventoryRole;
      accessKind: WarehouseAccessKind | "manager_company_wide";
      canWrite: boolean;
      expiresAtMs: number | null;
    }
  | {
      allowed: false;
      code: AccessDenialCode;
      reason: string;
    };

/**
 * Resolves the caller's effective inventory role from live D1 membership (`admin` | `member`)
 * and their Neon `inventory_user_roles` assignment.
 *
 * Fail-closed invariants:
 * - A D1 `admin` acts as `manager`.
 * - A D1 `member` can NEVER hold `manager`, even if a stale Neon row says `manager`.
 * - A D1 `member` with no explicit `staff` or `supervisor` assignment is denied.
 */
export function resolveEffectiveInventoryRole(
  d1Role: TenantRole,
  storedRole: InventoryRole | null,
): InventoryRole | null {
  if (d1Role === "admin") {
    return "manager";
  }
  if (storedRole === "staff" || storedRole === "supervisor") {
    return storedRole;
  }
  return null;
}

/** Validates temporary warehouse grant duration boundaries (default 24h, hard max 7 days). */
export function validateTemporaryExpiry(input: {
  grantedAtMs: number;
  expiresAtMs: number;
}): { ok: true } | { ok: false; reason: string } {
  const { grantedAtMs, expiresAtMs } = input;
  if (!Number.isFinite(grantedAtMs) || !Number.isFinite(expiresAtMs)) {
    return { ok: false, reason: "Grant timestamps must be valid numbers." };
  }
  const spanMs = expiresAtMs - grantedAtMs;
  if (spanMs <= 0) {
    return {
      ok: false,
      reason: "Temporary warehouse access expiry must be after the grant time.",
    };
  }
  if (spanMs > MAX_TEMP_ACCESS_MS) {
    return {
      ok: false,
      reason: `Temporary warehouse access cannot exceed ${MAX_TEMP_ACCESS_DAYS} days (${MAX_TEMP_ACCESS_HOURS} hours).`,
    };
  }
  return { ok: true };
}

export function computeTemporaryExpiryMs(
  grantedAtMs: number,
  durationHours: number = DEFAULT_TEMP_ACCESS_HOURS,
): { ok: true; expiresAtMs: number } | { ok: false; reason: string } {
  if (!Number.isFinite(durationHours) || durationHours <= 0) {
    return {
      ok: false,
      reason: "Temporary warehouse access duration must be greater than zero hours.",
    };
  }
  const spanMs = Math.round(durationHours * 60 * 60 * 1000);
  const expiresAtMs = grantedAtMs + spanMs;
  const check = validateTemporaryExpiry({ grantedAtMs, expiresAtMs });
  if (!check.ok) {
    return check;
  }
  return { ok: true, expiresAtMs };
}

/**
 * Pure, fixed-clock permission decision combining company, role, warehouse,
 * temporary expiry/revocation, and read-vs-write checks in one place.
 */
export function evaluateWarehouseAccess(input: {
  tenant: Pick<TenantContext, "orgId" | "userId" | "membershipId" | "role"> | null;
  storedInventoryRole: InventoryRole | null;
  warehouse: WarehouseRecord | null;
  grants: readonly WarehouseGrantRecord[];
  accessMode: WarehouseAccessMode;
  nowMs: number;
}): WarehouseAccessDecision {
  const { tenant, storedInventoryRole, warehouse, grants, accessMode, nowMs } = input;

  if (
    !tenant ||
    !tenant.orgId.trim() ||
    !tenant.userId.trim() ||
    !tenant.membershipId.trim()
  ) {
    return {
      allowed: false,
      code: "membership_refused",
      reason: "Company membership could not be verified.",
    };
  }

  const effectiveRole = resolveEffectiveInventoryRole(
    tenant.role,
    storedInventoryRole,
  );
  if (!effectiveRole) {
    return {
      allowed: false,
      code: "role_missing",
      reason:
        "No valid inventory role ('staff' or 'supervisor') is assigned to your user in this company.",
    };
  }

  if (!warehouse) {
    return {
      allowed: false,
      code: "warehouse_not_found",
      reason: "Warehouse not found.",
    };
  }

  if (warehouse.orgId !== tenant.orgId) {
    return {
      allowed: false,
      code: "cross_company_denied",
      reason: "Warehouse not found.",
    };
  }

  if (!warehouse.active) {
    return {
      allowed: false,
      code: "warehouse_inactive",
      reason: `Warehouse "${warehouse.code}" is inactive.`,
    };
  }

  // Managers have company-wide access across active warehouses in their own company only.
  if (effectiveRole === "manager") {
    return {
      allowed: true,
      effectiveRole,
      accessKind: "manager_company_wide",
      canWrite: true,
      expiresAtMs: null,
    };
  }

  const matching = grants.filter(
    (g) =>
      g.orgId === tenant.orgId &&
      g.userId === tenant.userId &&
      g.membershipId === tenant.membershipId &&
      g.warehouseId === warehouse.warehouseId,
  );

  if (matching.length === 0) {
    return {
      allowed: false,
      code: "unassigned_warehouse",
      reason: `You do not have access to warehouse "${warehouse.code}". Ask a manager to assign or grant temporary access.`,
    };
  }

  const activeGrants: WarehouseGrantRecord[] = [];
  let sawRevoked = false;
  let sawExpired = false;

  for (const grant of matching) {
    if (grant.revokedAtMs !== null) {
      sawRevoked = true;
      continue;
    }
    if (grant.accessKind === "temporary") {
      if (
        grant.expiresAtMs === null ||
        !validateTemporaryExpiry({
          grantedAtMs: grant.createdAtMs,
          expiresAtMs: grant.expiresAtMs,
        }).ok
      ) {
        sawExpired = true;
        continue;
      }
      if (nowMs >= grant.expiresAtMs) {
        sawExpired = true;
        continue;
      }
    }
    activeGrants.push(grant);
  }

  if (activeGrants.length === 0) {
    if (sawRevoked && !sawExpired) {
      return {
        allowed: false,
        code: "grant_revoked",
        reason: `Your access to warehouse "${warehouse.code}" was revoked.`,
      };
    }
    if (sawExpired) {
      return {
        allowed: false,
        code: "grant_expired",
        reason: `Your temporary access to warehouse "${warehouse.code}" has expired.`,
      };
    }
    return {
      allowed: false,
      code: "unassigned_warehouse",
      reason: `You do not have active access to warehouse "${warehouse.code}".`,
    };
  }

  // Prefer permanent or write-capable grant when inspecting effective permission.
  const writable = activeGrants.find((g) => g.canWrite);
  if (accessMode === "write" && !writable) {
    return {
      allowed: false,
      code: "read_only_grant",
      reason: `Your access to warehouse "${warehouse.code}" is read-only. A manager must grant explicit write permission.`,
    };
  }

  const chosen = writable ?? activeGrants[0]!;
  return {
    allowed: true,
    effectiveRole,
    accessKind: chosen.accessKind,
    canWrite: chosen.canWrite,
    expiresAtMs: chosen.expiresAtMs,
  };
}

/** Staff may never see supplier purchase prices; supervisors and managers may within scope. */
export function canViewPurchasePrices(role: InventoryRole): boolean {
  return role === "supervisor" || role === "manager";
}

/** Only supervisors and managers may preview or run CSV imports. */
export function canPreviewCsvImport(role: InventoryRole): boolean {
  return role === "supervisor" || role === "manager";
}

/** Full company exports are manager-only. */
export function canExportFullCompany(role: InventoryRole): boolean {
  return role === "manager";
}

/**
 * Purchase order approval rule (Decisions 1 & 2):
 * - Nobody may approve their own purchase order.
 * - Supervisors may approve up to and including PKR 50,000.
 * - Orders above PKR 50,000 require a Manager.
 */
export function canApprovePurchaseOrder(input: {
  role: InventoryRole;
  totalPkr: number;
  createdBy: string;
  approverId: string;
  managerRequiredAtCreation?: boolean;
  maxSupervisorPkr?: number;
}): { allowed: true } | { allowed: false; reason: string } {
  const maxSupervisorPkr =
    input.maxSupervisorPkr ?? SUPERVISOR_MAX_PO_APPROVAL_PKR;
  if (!Number.isFinite(input.totalPkr) || input.totalPkr <= 0) {
    return { allowed: false, reason: "Purchase order total must be positive." };
  }
  if (input.createdBy === input.approverId) {
    return {
      allowed: false,
      reason: "Self-approval is not allowed. A different authorized user must approve this purchase order.",
    };
  }
  if (input.role === "manager") {
    return { allowed: true };
  }
  if (input.role === "supervisor") {
    if (input.managerRequiredAtCreation && input.totalPkr <= maxSupervisorPkr) {
      return { allowed: false, reason: "This order required a manager's approval at creation." };
    }
    if (input.totalPkr <= maxSupervisorPkr) {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason: `Orders above PKR ${maxSupervisorPkr.toLocaleString("en-US")} require a manager's approval.`,
    };
  }
  return {
    allowed: false,
    reason: "Staff cannot approve purchase orders.",
  };
}

/**
 * Stock correction approval rule (Decision 2 & advisor rule):
 * - Nobody may approve their own stock correction.
 * - A supervisor may approve ONLY when abs(units) <= 10 AND purchase value <= PKR 10,000.
 * - Escalate to a manager if either limit is exceeded.
 */
export function canApproveStockCorrection(input: {
  role: InventoryRole;
  absUnits: number;
  totalValuePkr: number;
  requestedBy: string;
  approverId: string;
  maxUnits?: number;
  maxValuePkr?: number;
}): { allowed: true } | { allowed: false; reason: string } {
  const maxUnits = input.maxUnits ?? SUPERVISOR_MAX_CORRECTION_UNITS;
  const maxValuePkr = input.maxValuePkr ?? SUPERVISOR_MAX_CORRECTION_VALUE_PKR;
  if (
    !Number.isFinite(input.absUnits) ||
    input.absUnits < 0 ||
    !Number.isFinite(input.totalValuePkr) ||
    input.totalValuePkr < 0
  ) {
    return { allowed: false, reason: "Correction quantity and value must be non-negative." };
  }
  if (input.requestedBy === input.approverId) {
    return {
      allowed: false,
      reason: "Self-approval is not allowed. A different authorized user must approve this correction.",
    };
  }
  if (input.role === "manager") {
    return { allowed: true };
  }
  if (input.role === "supervisor") {
    if (
      input.absUnits <= maxUnits &&
      input.totalValuePkr <= maxValuePkr
    ) {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason: `Supervisors may approve corrections only up to ${maxUnits} units AND PKR ${maxValuePkr.toLocaleString("en-US")}. Escalate to a manager.`,
    };
  }
  return {
    allowed: false,
    reason: "Staff cannot approve stock corrections.",
  };
}

export interface CorrectionApprovalPolicyInput {
  role: InventoryRole;
  absUnitsMillis: bigint;
  currentUnitPricePaisa: bigint | null;
  originallyRequiresManager: boolean;
  requestedBy: string;
  approverId: string;
  maxUnits?: number;
  maxValuePkr?: number;
}

export type CorrectionApprovalPolicyResult =
  | { allowed: true; currentEstimatedValuePaisa: bigint | null }
  | { allowed: false; currentEstimatedValuePaisa: bigint | null; reason: string };

/**
 * Shared stock correction approval policy evaluated identically in tool previews and DB writes:
 * - Never substitutes an old snapshot price when no active supplier price currently exists (`null !== 0`).
 * - Preserves an original `requiresManager` escalation even if supplier prices later fall.
 * - Enforces exact BigInt unit & PKR limits from company settings alongside no self-approval.
 */
export function evaluateCorrectionApprovalPolicy(
  input: CorrectionApprovalPolicyInput,
): CorrectionApprovalPolicyResult {
  const limit = supervisorCorrectionLimit(input);
  const {currentEstimatedValuePaisa} = limit;

  if (input.absUnitsMillis <= 0n) {
    return {
      allowed: false,
      currentEstimatedValuePaisa,
      reason: "Correction quantity must be positive.",
    };
  }
  if (input.currentUnitPricePaisa !== null && input.currentUnitPricePaisa < 0n) {
    return {
      allowed: false,
      currentEstimatedValuePaisa,
      reason: "Supplier purchase price cannot be negative.",
    };
  }
  if (input.requestedBy === input.approverId) {
    return {
      allowed: false,
      currentEstimatedValuePaisa,
      reason:
        "Self-approval is not allowed. A different authorized user must approve this correction.",
    };
  }
  if (input.role === "manager") {
    return { allowed: true, currentEstimatedValuePaisa };
  }
  if (input.role !== "supervisor") {
    return {
      allowed: false,
      currentEstimatedValuePaisa,
      reason: "Staff cannot approve stock corrections.",
    };
  }
  return limit;
}

export function supervisorCorrectionLimit(
  input: Pick<CorrectionApprovalPolicyInput,"absUnitsMillis"|"currentUnitPricePaisa"|"originallyRequiresManager"|"maxUnits"|"maxValuePkr">,
): CorrectionApprovalPolicyResult {
  const currentEstimatedValuePaisa = input.currentUnitPricePaisa === null ? null :
    (input.absUnitsMillis * input.currentUnitPricePaisa + 500n) / 1000n;
  const maxUnits = input.maxUnits ?? SUPERVISOR_MAX_CORRECTION_UNITS;
  const maxValuePkr = input.maxValuePkr ?? SUPERVISOR_MAX_CORRECTION_VALUE_PKR;
  if (input.originallyRequiresManager) {
    return {
      allowed: false,
      currentEstimatedValuePaisa,
      reason:
        "This correction was escalated for manager approval at request time and remains manager-only even if supplier prices later fell.",
    };
  }
  if (
    input.currentUnitPricePaisa === null ||
    currentEstimatedValuePaisa === null
  ) {
    return {
      allowed: false,
      currentEstimatedValuePaisa: null,
      reason:
        "No active supplier purchase price is currently configured for this product (missing prices never count as PKR 0); a manager must approve it.",
    };
  }

  const maxUnitsMillis = BigInt(maxUnits) * 1000n;
  const maxValuePaisa = BigInt(maxValuePkr) * 100n;
  if (
    input.absUnitsMillis <= maxUnitsMillis &&
    currentEstimatedValuePaisa <= maxValuePaisa
  ) {
    return { allowed: true, currentEstimatedValuePaisa };
  }
  return {
    allowed: false,
    currentEstimatedValuePaisa,
    reason: `Supervisors may approve corrections only up to ${maxUnits} units AND PKR ${maxValuePkr.toLocaleString("en-US")}. Escalate to a manager.`,
  };
}
