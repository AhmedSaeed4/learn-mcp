import type { PgClientLike } from "./client";
import {
  DEFAULT_CUTOFF_HOUR,
  DEFAULT_TIMEZONE,
  INVENTORY_ROLES,
  SUPERVISOR_MAX_CORRECTION_UNITS,
  SUPERVISOR_MAX_CORRECTION_VALUE_PKR,
  SUPERVISOR_MAX_PO_APPROVAL_PKR,
  WORKING_DAYS_MODES,
  type InventoryRole,
  type WarehouseAccessKind,
  type WarehouseGrantRecord,
  type WarehouseRecord,
  type WorkingDaysMode,
} from "../access/rules";

export interface CompanyInventorySettings {
  orgId: string;
  timezone: string;
  workingDays: WorkingDaysMode;
  cutoffHour: number;
  poManagerThresholdPkr: number;
  supervisorMaxUnits: number;
  supervisorMaxValuePkr: number;
  updatedAt: string | null;
}

export const DEFAULT_COMPANY_INVENTORY_SETTINGS: Omit<
  CompanyInventorySettings,
  "orgId" | "updatedAt"
> = {
  timezone: DEFAULT_TIMEZONE,
  workingDays: "mon-sat",
  cutoffHour: DEFAULT_CUTOFF_HOUR,
  poManagerThresholdPkr: SUPERVISOR_MAX_PO_APPROVAL_PKR,
  supervisorMaxUnits: SUPERVISOR_MAX_CORRECTION_UNITS,
  supervisorMaxValuePkr: SUPERVISOR_MAX_CORRECTION_VALUE_PKR,
};

function isInventoryRoleValue(value: unknown): value is InventoryRole {
  return (
    typeof value === "string" &&
    (INVENTORY_ROLES as readonly string[]).includes(value)
  );
}

function isWorkingDaysMode(value: unknown): value is WorkingDaysMode {
  return (
    typeof value === "string" &&
    (WORKING_DAYS_MODES as readonly string[]).includes(value)
  );
}

// Called only inside authorized tenant write transactions. RLS also checks org_id.
export async function ensureCompanyDefaults(tx: PgClientLike, orgId: string) {
  await tx.query(
    "INSERT INTO public.company_settings (org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING",
    [orgId],
  );
}

export async function getCompanySettingsFromDb(
  tx: PgClientLike,
  orgId: string,
): Promise<CompanyInventorySettings | null> {
  const res = await tx.query<{
    org_id: string;
    timezone: string;
    working_days: string;
    cutoff_hour: number;
    po_manager_threshold_pkr: number;
    supervisor_max_units: number;
    supervisor_max_value_pkr: number;
    updated_at: string;
  }>(
    `SELECT org_id, timezone, working_days, cutoff_hour,
            po_manager_threshold_pkr, supervisor_max_units,
            supervisor_max_value_pkr, updated_at::text
     FROM public.company_settings
     WHERE org_id = $1
     LIMIT 1`,
    [orgId],
  );
  const row = res.rows[0];
  if (!row) {
    return null;
  }
  return {
    orgId: row.org_id,
    timezone: row.timezone,
    workingDays: isWorkingDaysMode(row.working_days) ? row.working_days : "mon-sat",
    cutoffHour: Number(row.cutoff_hour),
    poManagerThresholdPkr: Number(row.po_manager_threshold_pkr),
    supervisorMaxUnits: Number(row.supervisor_max_units),
    supervisorMaxValuePkr: Number(row.supervisor_max_value_pkr),
    updatedAt: row.updated_at,
  };
}

export async function upsertCompanySettingsInDb(
  tx: PgClientLike,
  orgId: string,
  patch: Partial<{
    timezone: string;
    workingDays: WorkingDaysMode;
    cutoffHour: number;
    poManagerThresholdPkr: number;
    supervisorMaxUnits: number;
    supervisorMaxValuePkr: number;
  }>,
): Promise<CompanyInventorySettings> {
  const existing = await getCompanySettingsFromDb(tx, orgId);
  const next = {
    timezone: patch.timezone ?? existing?.timezone ?? DEFAULT_COMPANY_INVENTORY_SETTINGS.timezone,
    workingDays:
      patch.workingDays ??
      existing?.workingDays ??
      DEFAULT_COMPANY_INVENTORY_SETTINGS.workingDays,
    cutoffHour:
      patch.cutoffHour ??
      existing?.cutoffHour ??
      DEFAULT_COMPANY_INVENTORY_SETTINGS.cutoffHour,
    poManagerThresholdPkr:
      patch.poManagerThresholdPkr ??
      existing?.poManagerThresholdPkr ??
      DEFAULT_COMPANY_INVENTORY_SETTINGS.poManagerThresholdPkr,
    supervisorMaxUnits:
      patch.supervisorMaxUnits ??
      existing?.supervisorMaxUnits ??
      DEFAULT_COMPANY_INVENTORY_SETTINGS.supervisorMaxUnits,
    supervisorMaxValuePkr:
      patch.supervisorMaxValuePkr ??
      existing?.supervisorMaxValuePkr ??
      DEFAULT_COMPANY_INVENTORY_SETTINGS.supervisorMaxValuePkr,
  };

  const res = await tx.query<{
    org_id: string;
    timezone: string;
    working_days: string;
    cutoff_hour: number;
    po_manager_threshold_pkr: number;
    supervisor_max_units: number;
    supervisor_max_value_pkr: number;
    updated_at: string;
  }>(
    `INSERT INTO public.company_settings (
       org_id, timezone, working_days, cutoff_hour,
       po_manager_threshold_pkr, supervisor_max_units,
       supervisor_max_value_pkr, updated_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, now())
     ON CONFLICT (org_id) DO UPDATE SET
       timezone = EXCLUDED.timezone,
       working_days = EXCLUDED.working_days,
       cutoff_hour = EXCLUDED.cutoff_hour,
       po_manager_threshold_pkr = EXCLUDED.po_manager_threshold_pkr,
       supervisor_max_units = EXCLUDED.supervisor_max_units,
       supervisor_max_value_pkr = EXCLUDED.supervisor_max_value_pkr,
       updated_at = now()
     RETURNING org_id, timezone, working_days, cutoff_hour,
               po_manager_threshold_pkr, supervisor_max_units,
               supervisor_max_value_pkr, updated_at::text`,
    [
      orgId,
      next.timezone,
      next.workingDays,
      next.cutoffHour,
      next.poManagerThresholdPkr,
      next.supervisorMaxUnits,
      next.supervisorMaxValuePkr,
    ],
  );
  const row = res.rows[0]!;
  return {
    orgId: row.org_id,
    timezone: row.timezone,
    workingDays: isWorkingDaysMode(row.working_days) ? row.working_days : "mon-sat",
    cutoffHour: Number(row.cutoff_hour),
    poManagerThresholdPkr: Number(row.po_manager_threshold_pkr),
    supervisorMaxUnits: Number(row.supervisor_max_units),
    supervisorMaxValuePkr: Number(row.supervisor_max_value_pkr),
    updatedAt: row.updated_at,
  };
}

export async function getInventoryRoleFromDb(
  tx: PgClientLike,
  orgId: string,
  userId: string,
  membershipId: string,
): Promise<InventoryRole | null> {
  const res = await tx.query<{ role: string }>(
    `SELECT role
     FROM public.inventory_user_roles
     WHERE org_id = $1 AND user_id = $2 AND membership_id = $3
     LIMIT 1`,
    [orgId, userId, membershipId],
  );
  const raw = res.rows[0]?.role;
  return isInventoryRoleValue(raw) ? raw : null;
}

export async function upsertInventoryRoleInDb(
  tx: PgClientLike,
  input: {
    orgId: string;
    membershipId: string;
    userId: string;
    role: InventoryRole;
    assignedBy: string;
  },
): Promise<{
  orgId: string;
  membershipId: string;
  userId: string;
  role: InventoryRole;
  updatedAt: string;
}> {
  const res = await tx.query<{
    org_id: string;
    membership_id: string;
    user_id: string;
    role: string;
    updated_at: string;
  }>(
    `INSERT INTO public.inventory_user_roles (
       org_id, membership_id, user_id, role, assigned_by, updated_at
     )
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (org_id, membership_id) DO UPDATE SET
       user_id = EXCLUDED.user_id,
       role = EXCLUDED.role,
       assigned_by = EXCLUDED.assigned_by,
       updated_at = now()
     RETURNING org_id, membership_id, user_id, role, updated_at::text`,
    [input.orgId, input.membershipId, input.userId, input.role, input.assignedBy],
  );
  const row = res.rows[0]!;
  return {
    orgId: row.org_id,
    membershipId: row.membership_id,
    userId: row.user_id,
    role: isInventoryRoleValue(row.role) ? row.role : "staff",
    updatedAt: row.updated_at,
  };
}

export async function createWarehouseInDb(
  tx: PgClientLike,
  input: {
    orgId: string;
    warehouseId: string;
    code: string;
    name: string;
    isPilot: boolean;
  },
): Promise<WarehouseRecord> {
  await ensureCompanyDefaults(tx, input.orgId);
  const res = await tx.query<{
    org_id: string;
    warehouse_id: string;
    code: string;
    name: string;
    is_pilot: boolean;
    active: boolean;
  }>(
    `INSERT INTO public.warehouses (org_id, warehouse_id, code, name, is_pilot, active)
     VALUES ($1, $2, $3, $4, $5, true)
     RETURNING org_id, warehouse_id, code, name, is_pilot, active`,
    [input.orgId, input.warehouseId, input.code, input.name, input.isPilot],
  );
  const row = res.rows[0]!;
  return {
    orgId: row.org_id,
    warehouseId: row.warehouse_id,
    code: row.code,
    name: row.name,
    isPilot: Boolean(row.is_pilot),
    active: Boolean(row.active),
  };
}

export async function listWarehousesInDb(
  tx: PgClientLike,
  orgId: string,
): Promise<WarehouseRecord[]> {
  const res = await tx.query<{
    org_id: string;
    warehouse_id: string;
    code: string;
    name: string;
    is_pilot: boolean;
    active: boolean;
  }>(
    `SELECT org_id, warehouse_id, code, name, is_pilot, active
     FROM public.warehouses
     WHERE org_id = $1
     ORDER BY code ASC`,
    [orgId],
  );
  return res.rows.map((row) => ({
    orgId: row.org_id,
    warehouseId: row.warehouse_id,
    code: row.code,
    name: row.name,
    isPilot: Boolean(row.is_pilot),
    active: Boolean(row.active),
  }));
}

export async function getWarehouseInDb(
  tx: PgClientLike,
  orgId: string,
  warehouseIdOrCode: string,
): Promise<WarehouseRecord | null> {
  const res = await tx.query<{
    org_id: string;
    warehouse_id: string;
    code: string;
    name: string;
    is_pilot: boolean;
    active: boolean;
  }>(
    `SELECT org_id, warehouse_id, code, name, is_pilot, active
     FROM public.warehouses
     WHERE org_id = $1 AND (warehouse_id = $2 OR UPPER(code) = UPPER($2))
     LIMIT 1`,
    [orgId, warehouseIdOrCode],
  );
  const row = res.rows[0];
  if (!row) {
    return null;
  }
  return {
    orgId: row.org_id,
    warehouseId: row.warehouse_id,
    code: row.code,
    name: row.name,
    isPilot: Boolean(row.is_pilot),
    active: Boolean(row.active),
  };
}

export async function listWarehouseGrantsForUserInDb(
  tx: PgClientLike,
  orgId: string,
  userId: string,
  membershipId: string,
): Promise<WarehouseGrantRecord[]> {
  const res = await tx.query<{
    org_id: string;
    access_id: string;
    membership_id: string;
    user_id: string;
    warehouse_id: string;
    access_kind: string;
    can_write: boolean;
    granted_by: string;
    created_at: string;
    expires_at: string | null;
    revoked_at: string | null;
  }>(
    `SELECT org_id, access_id, membership_id, user_id, warehouse_id, access_kind, can_write,
            granted_by, created_at::text, expires_at::text, revoked_at::text
     FROM public.warehouse_access
     WHERE org_id = $1 AND user_id = $2 AND membership_id = $3
     ORDER BY created_at DESC`,
    [orgId, userId, membershipId],
  );
  return res.rows.map((row) => ({
    orgId: row.org_id,
    accessId: row.access_id,
    membershipId: row.membership_id,
    userId: row.user_id,
    warehouseId: row.warehouse_id,
    accessKind: row.access_kind === "temporary" ? "temporary" : "permanent",
    canWrite: Boolean(row.can_write),
    grantedBy: row.granted_by,
    createdAtMs: Date.parse(row.created_at),
    expiresAtMs: row.expires_at ? Date.parse(row.expires_at) : null,
    revokedAtMs: row.revoked_at ? Date.parse(row.revoked_at) : null,
  }));
}

export async function grantWarehouseAccessInDb(
  tx: PgClientLike,
  input: {
    orgId: string;
    accessId: string;
    membershipId: string;
    userId: string;
    warehouseId: string;
    accessKind: WarehouseAccessKind;
    canWrite: boolean;
    grantedBy: string;
    createdAtIso: string;
    expiresAtIso: string | null;
  },
): Promise<WarehouseGrantRecord> {
  // Supersede previous active grants for this exact membership generation + warehouse.
  await tx.query(
    `UPDATE public.warehouse_access
     SET revoked_at = $5::timestamptz, revoked_by = $6
     WHERE org_id = $1 AND membership_id = $2 AND user_id = $3 AND warehouse_id = $4 AND revoked_at IS NULL`,
    [
      input.orgId,
      input.membershipId,
      input.userId,
      input.warehouseId,
      input.createdAtIso,
      input.grantedBy,
    ],
  );

  const res = await tx.query<{
    org_id: string;
    access_id: string;
    membership_id: string;
    user_id: string;
    warehouse_id: string;
    access_kind: string;
    can_write: boolean;
    granted_by: string;
    created_at: string;
    expires_at: string | null;
    revoked_at: string | null;
  }>(
    `INSERT INTO public.warehouse_access (
       org_id, access_id, membership_id, user_id, warehouse_id, access_kind,
       can_write, granted_by, expires_at, created_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz, $10::timestamptz)
     RETURNING org_id, access_id, membership_id, user_id, warehouse_id, access_kind, can_write,
               granted_by, created_at::text, expires_at::text, revoked_at::text`,
    [
      input.orgId,
      input.accessId,
      input.membershipId,
      input.userId,
      input.warehouseId,
      input.accessKind,
      input.canWrite,
      input.grantedBy,
      input.expiresAtIso,
      input.createdAtIso,
    ],
  );
  const row = res.rows[0]!;
  return {
    orgId: row.org_id,
    accessId: row.access_id,
    membershipId: row.membership_id,
    userId: row.user_id,
    warehouseId: row.warehouse_id,
    accessKind: row.access_kind === "temporary" ? "temporary" : "permanent",
    canWrite: Boolean(row.can_write),
    grantedBy: row.granted_by,
    createdAtMs: Date.parse(row.created_at),
    expiresAtMs: row.expires_at ? Date.parse(row.expires_at) : null,
    revokedAtMs: row.revoked_at ? Date.parse(row.revoked_at) : null,
  };
}

export async function revokeWarehouseAccessInDb(
  tx: PgClientLike,
  input: {
    orgId: string;
    membershipId: string;
    userId: string;
    warehouseId: string;
    revokedBy: string;
    revokedAtIso: string;
  },
): Promise<number> {
  const res = await tx.query(
    `UPDATE public.warehouse_access
     SET revoked_at = $5::timestamptz, revoked_by = $6
     WHERE org_id = $1 AND membership_id = $2 AND user_id = $3 AND warehouse_id = $4 AND revoked_at IS NULL`,
    [
      input.orgId,
      input.membershipId,
      input.userId,
      input.warehouseId,
      input.revokedAtIso,
      input.revokedBy,
    ],
  );
  return res.rowCount ?? 0;
}

export interface CompanyHolidayRecord {
  orgId: string;
  holidayDate: string;
  label: string;
  createdBy: string;
  createdAt: string;
}

export async function listCompanyHolidaysFromDb(
  tx: PgClientLike,
  orgId: string,
): Promise<CompanyHolidayRecord[]> {
  const res = await tx.query<{
    org_id: string;
    holiday_date: string;
    label: string;
    created_by: string;
    created_at: string;
  }>(
    `SELECT org_id, holiday_date::text, label, created_by, created_at::text
     FROM public.company_holidays
     WHERE org_id = $1
     ORDER BY holiday_date ASC`,
    [orgId],
  );
  return res.rows.map((row) => ({
    orgId: row.org_id,
    holidayDate: row.holiday_date,
    label: row.label,
    createdBy: row.created_by,
    createdAt: row.created_at,
  }));
}

export async function upsertCompanyHolidayInDb(
  tx: PgClientLike,
  input: {
    orgId: string;
    holidayDate: string;
    label: string;
    createdBy: string;
  },
): Promise<void> {
  await ensureCompanyDefaults(tx, input.orgId);
  await tx.query(
    `INSERT INTO public.company_holidays (org_id, holiday_date, label, created_by)
     VALUES ($1, $2::date, $3, $4)
     ON CONFLICT (org_id, holiday_date) DO UPDATE SET
       label = EXCLUDED.label`,
    [input.orgId, input.holidayDate, input.label, input.createdBy],
  );
}

export async function deleteCompanyHolidayInDb(
  tx: PgClientLike,
  orgId: string,
  holidayDate: string,
): Promise<number> {
  const res = await tx.query(
    `DELETE FROM public.company_holidays
     WHERE org_id = $1 AND holiday_date = $2::date`,
    [orgId, holidayDate],
  );
  return res.rowCount ?? 0;
}
