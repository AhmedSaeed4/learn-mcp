import { describe, expect, it } from "vitest";
import {
  DEFAULT_TEMP_ACCESS_HOURS,
  MAX_TEMP_ACCESS_DAYS,
  MAX_TEMP_ACCESS_HOURS,
  MAX_TEMP_ACCESS_MS,
  SUPERVISOR_MAX_CORRECTION_UNITS,
  SUPERVISOR_MAX_CORRECTION_VALUE_PKR,
  SUPERVISOR_MAX_PO_APPROVAL_PKR,
  canApprovePurchaseOrder,
  canApproveStockCorrection,
  canExportFullCompany,
  canPreviewCsvImport,
  canViewPurchasePrices,
  computeTemporaryExpiryMs,
  evaluateWarehouseAccess,
  resolveEffectiveInventoryRole,
  validateTemporaryExpiry,
  type WarehouseGrantRecord,
  type WarehouseRecord,
} from "../../src/access/rules";

const T0 = 1_800_000_000_000;

const WH_A1: WarehouseRecord = {
  orgId: "org_a",
  warehouseId: "wh_a1",
  code: "WH-LHR-1",
  name: "Lahore Main",
  isPilot: true,
  active: true,
};

const WH_A2: WarehouseRecord = {
  orgId: "org_a",
  warehouseId: "wh_a2",
  code: "WH-LHR-2",
  name: "Lahore South",
  isPilot: false,
  active: true,
};

const WH_B1: WarehouseRecord = {
  orgId: "org_b",
  warehouseId: "wh_b1",
  code: "WH-KHI-1",
  name: "Karachi East",
  isPilot: true,
  active: true,
};

function makeGrant(overrides: Partial<WarehouseGrantRecord> = {}): WarehouseGrantRecord {
  return {
    orgId: "org_a",
    accessId: "wa_1",
    membershipId: "mem_staff_1",
    userId: "user_staff",
    warehouseId: "wh_a1",
    accessKind: "permanent",
    canWrite: true,
    grantedBy: "user_mgr",
    createdAtMs: T0 - 60_000,
    expiresAtMs: null,
    revokedAtMs: null,
    ...overrides,
  };
}

describe("Stockroom Inventory access rules", () => {
  it("keeps role resolution fail-closed and prevents elevation via stored Neon role", () => {
    expect(resolveEffectiveInventoryRole("admin", null)).toBe("manager");
    expect(resolveEffectiveInventoryRole("admin", "staff")).toBe("manager");
    expect(resolveEffectiveInventoryRole("member", "staff")).toBe("staff");
    expect(resolveEffectiveInventoryRole("member", "supervisor")).toBe("supervisor");
    // A D1 member can never become a manager even if a stale Neon row says "manager".
    expect(resolveEffectiveInventoryRole("member", "manager")).toBeNull();
    expect(resolveEffectiveInventoryRole("member", null)).toBeNull();
  });

  it("allows valid company/warehouse access and enforces read-only vs write grants", () => {
    const permanentWrite = makeGrant({ accessKind: "permanent", canWrite: true });
    expect(
      evaluateWarehouseAccess({
        tenant: {
          orgId: "org_a",
          userId: "user_staff",
          membershipId: "mem_staff_1",
          role: "member",
        },
        storedInventoryRole: "staff",
        warehouse: WH_A1,
        grants: [permanentWrite],
        accessMode: "write",
        nowMs: T0,
      }),
    ).toEqual({
      allowed: true,
      effectiveRole: "staff",
      accessKind: "permanent",
      canWrite: true,
      expiresAtMs: null,
    });

    // Read-only temporary grant allows reads but NEVER allows writes, and keeps underlying role ("staff").
    const tempReadOnly = makeGrant({
      accessId: "wa_temp_ro",
      warehouseId: "wh_a2",
      accessKind: "temporary",
      canWrite: false,
      createdAtMs: T0,
      expiresAtMs: T0 + DEFAULT_TEMP_ACCESS_HOURS * 3_600_000,
    });
    expect(
      evaluateWarehouseAccess({
        tenant: {
          orgId: "org_a",
          userId: "user_staff",
          membershipId: "mem_staff_1",
          role: "member",
        },
        storedInventoryRole: "staff",
        warehouse: WH_A2,
        grants: [tempReadOnly],
        accessMode: "read",
        nowMs: T0 + 1_000,
      }),
    ).toMatchObject({
      allowed: true,
      effectiveRole: "staff",
      accessKind: "temporary",
      canWrite: false,
    });

    const writeAttempt = evaluateWarehouseAccess({
      tenant: {
        orgId: "org_a",
        userId: "user_staff",
        membershipId: "mem_staff_1",
        role: "member",
      },
      storedInventoryRole: "staff",
      warehouse: WH_A2,
      grants: [tempReadOnly],
      accessMode: "write",
      nowMs: T0 + 1_000,
    });
    expect(writeAttempt).toMatchObject({
      allowed: false,
      code: "read_only_grant",
    });
  });

  it("denies different company (even for managers), unassigned warehouses, inactive sites, and removed roles", () => {
    // Manager sees both own warehouses in Company A, but is denied Company B's warehouse.
    expect(
      evaluateWarehouseAccess({
        tenant: {
          orgId: "org_a",
          userId: "user_mgr",
          membershipId: "mem_mgr_1",
          role: "admin",
        },
        storedInventoryRole: null,
        warehouse: WH_A2,
        grants: [],
        accessMode: "write",
        nowMs: T0,
      }),
    ).toMatchObject({ allowed: true, effectiveRole: "manager", accessKind: "manager_company_wide" });

    expect(
      evaluateWarehouseAccess({
        tenant: {
          orgId: "org_a",
          userId: "user_mgr",
          membershipId: "mem_mgr_1",
          role: "admin",
        },
        storedInventoryRole: null,
        warehouse: WH_B1,
        grants: [],
        accessMode: "read",
        nowMs: T0,
      }),
    ).toMatchObject({ allowed: false, code: "cross_company_denied" });

    // Staff assigned to WH-LHR-1 is denied unassigned WH-LHR-2.
    expect(
      evaluateWarehouseAccess({
        tenant: {
          orgId: "org_a",
          userId: "user_staff",
          membershipId: "mem_staff_1",
          role: "member",
        },
        storedInventoryRole: "staff",
        warehouse: WH_A2,
        grants: [makeGrant({ warehouseId: "wh_a1" })],
        accessMode: "read",
        nowMs: T0,
      }),
    ).toMatchObject({ allowed: false, code: "unassigned_warehouse" });

    // Removed/missing role denies access even if a warehouse grant still exists.
    expect(
      evaluateWarehouseAccess({
        tenant: {
          orgId: "org_a",
          userId: "user_staff",
          membershipId: "mem_staff_1",
          role: "member",
        },
        storedInventoryRole: null,
        warehouse: WH_A1,
        grants: [makeGrant()],
        accessMode: "read",
        nowMs: T0,
      }),
    ).toMatchObject({ allowed: false, code: "role_missing" });

    // Inactive warehouse denies everyone.
    expect(
      evaluateWarehouseAccess({
        tenant: {
          orgId: "org_a",
          userId: "user_mgr",
          membershipId: "mem_mgr_1",
          role: "admin",
        },
        storedInventoryRole: null,
        warehouse: { ...WH_A1, active: false },
        grants: [],
        accessMode: "read",
        nowMs: T0,
      }),
    ).toMatchObject({ allowed: false, code: "warehouse_inactive" });
  });

  it("enforces fixed-clock temporary expiry boundaries (24h default, exact 7d allowed, >7d rejected) and revocation", () => {
    expect(DEFAULT_TEMP_ACCESS_HOURS).toBe(24);
    expect(MAX_TEMP_ACCESS_DAYS).toBe(7);
    expect(MAX_TEMP_ACCESS_HOURS).toBe(168);

    // Exactly 7 days is allowed; 7 days + 1ms or >168h is rejected.
    expect(
      validateTemporaryExpiry({ grantedAtMs: T0, expiresAtMs: T0 + MAX_TEMP_ACCESS_MS }),
    ).toEqual({ ok: true });
    expect(
      validateTemporaryExpiry({ grantedAtMs: T0, expiresAtMs: T0 + MAX_TEMP_ACCESS_MS + 1 }),
    ).toMatchObject({ ok: false });
    expect(computeTemporaryExpiryMs(T0, 168)).toEqual({
      ok: true,
      expiresAtMs: T0 + MAX_TEMP_ACCESS_MS,
    });
    expect(computeTemporaryExpiryMs(T0, 169)).toMatchObject({ ok: false });
    expect(computeTemporaryExpiryMs(T0, 0)).toMatchObject({ ok: false });

    const grant7d = makeGrant({
      accessKind: "temporary",
      canWrite: false,
      createdAtMs: T0,
      expiresAtMs: T0 + MAX_TEMP_ACCESS_MS,
    });

    // Allowed 1ms before expiry; denied right at expiresAtMs.
    expect(
      evaluateWarehouseAccess({
        tenant: {
          orgId: "org_a",
          userId: "user_staff",
          membershipId: "mem_staff_1",
          role: "member",
        },
        storedInventoryRole: "staff",
        warehouse: WH_A1,
        grants: [grant7d],
        accessMode: "read",
        nowMs: T0 + MAX_TEMP_ACCESS_MS - 1,
      }).allowed,
    ).toBe(true);

    expect(
      evaluateWarehouseAccess({
        tenant: {
          orgId: "org_a",
          userId: "user_staff",
          membershipId: "mem_staff_1",
          role: "member",
        },
        storedInventoryRole: "staff",
        warehouse: WH_A1,
        grants: [grant7d],
        accessMode: "read",
        nowMs: T0 + MAX_TEMP_ACCESS_MS,
      }),
    ).toMatchObject({ allowed: false, code: "grant_expired" });

    // Revoked grant denies immediately regardless of expiry timestamp.
    expect(
      evaluateWarehouseAccess({
        tenant: {
          orgId: "org_a",
          userId: "user_staff",
          membershipId: "mem_staff_1",
          role: "member",
        },
        storedInventoryRole: "staff",
        warehouse: WH_A1,
        grants: [{ ...grant7d, revokedAtMs: T0 + 5_000 }],
        accessMode: "read",
        nowMs: T0 + 10_000,
      }),
    ).toMatchObject({ allowed: false, code: "grant_revoked" });
  });

  it("enforces visibility and approval thresholds (no self-approval, PO 50k limit, correction 10 units AND PKR 10k)", () => {
    expect(canViewPurchasePrices("staff")).toBe(false);
    expect(canViewPurchasePrices("supervisor")).toBe(true);
    expect(canViewPurchasePrices("manager")).toBe(true);

    expect(canPreviewCsvImport("staff")).toBe(false);
    expect(canPreviewCsvImport("supervisor")).toBe(true);
    expect(canPreviewCsvImport("manager")).toBe(true);

    expect(canExportFullCompany("staff")).toBe(false);
    expect(canExportFullCompany("supervisor")).toBe(false);
    expect(canExportFullCompany("manager")).toBe(true);

    // PO approvals: supervisor up to PKR 50,000; > 50,000 requires manager; no self-approval.
    expect(SUPERVISOR_MAX_PO_APPROVAL_PKR).toBe(50_000);
    expect(
      canApprovePurchaseOrder({
        role: "supervisor",
        totalPkr: 50_000,
        createdBy: "u_staff",
        approverId: "u_sup",
      }),
    ).toEqual({ allowed: true });
    expect(
      canApprovePurchaseOrder({
        role: "supervisor",
        totalPkr: 50_001,
        createdBy: "u_staff",
        approverId: "u_sup",
      }).allowed,
    ).toBe(false);
    expect(
      canApprovePurchaseOrder({
        role: "manager",
        totalPkr: 250_000,
        createdBy: "u_staff",
        approverId: "u_mgr",
      }),
    ).toEqual({ allowed: true });
    expect(
      canApprovePurchaseOrder({
        role: "manager",
        totalPkr: 10_000,
        createdBy: "u_mgr",
        approverId: "u_mgr",
      }).allowed,
    ).toBe(false);

    // Stock corrections: supervisor allowed ONLY when abs(units) <= 10 AND value <= PKR 10,000.
    expect(SUPERVISOR_MAX_CORRECTION_UNITS).toBe(10);
    expect(SUPERVISOR_MAX_CORRECTION_VALUE_PKR).toBe(10_000);
    expect(
      canApproveStockCorrection({
        role: "supervisor",
        absUnits: 10,
        totalValuePkr: 10_000,
        requestedBy: "u_staff",
        approverId: "u_sup",
      }),
    ).toEqual({ allowed: true });
    expect(
      canApproveStockCorrection({
        role: "supervisor",
        absUnits: 11,
        totalValuePkr: 1_000,
        requestedBy: "u_staff",
        approverId: "u_sup",
      }).allowed,
    ).toBe(false);
    expect(
      canApproveStockCorrection({
        role: "supervisor",
        absUnits: 2,
        totalValuePkr: 10_001,
        requestedBy: "u_staff",
        approverId: "u_sup",
      }).allowed,
    ).toBe(false);
    expect(
      canApproveStockCorrection({
        role: "manager",
        absUnits: 25,
        totalValuePkr: 40_000,
        requestedBy: "u_sup",
        approverId: "u_mgr",
      }),
    ).toEqual({ allowed: true });
    expect(
      canApproveStockCorrection({
        role: "supervisor",
        absUnits: 2,
        totalValuePkr: 500,
        requestedBy: "u_sup",
        approverId: "u_sup",
      }).allowed,
    ).toBe(false);
  });

  it("never revives roles or unexpired warehouse grants when a removed member rejoins with the same userId (new membershipId)", () => {
    const unexpiredGrantFromOldMembership = makeGrant({
      orgId: "org_a",
      accessId: "wa_old_sup",
      membershipId: "mem_old_sup",
      userId: "user_sana",
      warehouseId: "wh_a1",
      accessKind: "temporary",
      canWrite: true,
      createdAtMs: T0,
      expiresAtMs: T0 + MAX_TEMP_ACCESS_MS,
      revokedAtMs: null,
    });
    const separateCompanyBGrant = makeGrant({
      orgId: "org_b",
      accessId: "wa_other_co",
      membershipId: "mem_b_sana",
      userId: "user_sana",
      warehouseId: "wh_b1",
      accessKind: "permanent",
      canWrite: true,
      revokedAtMs: null,
    });

    // Under old membership, supervisor + unexpired temporary grant is allowed.
    expect(
      evaluateWarehouseAccess({
        tenant: {
          orgId: "org_a",
          userId: "user_sana",
          membershipId: "mem_old_sup",
          role: "member",
        },
        storedInventoryRole: "supervisor",
        warehouse: WH_A1,
        grants: [unexpiredGrantFromOldMembership, separateCompanyBGrant],
        accessMode: "write",
        nowMs: T0 + 60_000,
      }),
    ).toMatchObject({ allowed: true, effectiveRole: "supervisor", canWrite: true });

    // User is removed and later re-invited to Company A -> new membershipId "mem_new_sana", no role yet.
    expect(
      evaluateWarehouseAccess({
        tenant: {
          orgId: "org_a",
          userId: "user_sana",
          membershipId: "mem_new_sana",
          role: "member",
        },
        storedInventoryRole: null,
        warehouse: WH_A1,
        grants: [unexpiredGrantFromOldMembership, separateCompanyBGrant],
        accessMode: "read",
        nowMs: T0 + 120_000,
      }),
    ).toMatchObject({ allowed: false, code: "role_missing" });

    // Even after a manager assigns "staff" to the new membership, the old still-unexpired grant
    // remains bound to "mem_old_sup" and MUST NOT revive access for "mem_new_sana".
    expect(
      evaluateWarehouseAccess({
        tenant: {
          orgId: "org_a",
          userId: "user_sana",
          membershipId: "mem_new_sana",
          role: "member",
        },
        storedInventoryRole: "staff",
        warehouse: WH_A1,
        grants: [unexpiredGrantFromOldMembership, separateCompanyBGrant],
        accessMode: "read",
        nowMs: T0 + 120_000,
      }),
    ).toMatchObject({ allowed: false, code: "unassigned_warehouse" });

    // A fresh grant bound to the new membershipId restores access cleanly.
    const freshGrant = makeGrant({
      orgId: "org_a",
      accessId: "wa_new_sana",
      membershipId: "mem_new_sana",
      userId: "user_sana",
      warehouseId: "wh_a1",
      accessKind: "permanent",
      canWrite: false,
    });
    expect(
      evaluateWarehouseAccess({
        tenant: {
          orgId: "org_a",
          userId: "user_sana",
          membershipId: "mem_new_sana",
          role: "member",
        },
        storedInventoryRole: "staff",
        warehouse: WH_A1,
        grants: [unexpiredGrantFromOldMembership, freshGrant, separateCompanyBGrant],
        accessMode: "read",
        nowMs: T0 + 120_000,
      }),
    ).toMatchObject({ allowed: true, effectiveRole: "staff", canWrite: false });

    // Access in Company B under the same userId remains unaffected.
    expect(
      evaluateWarehouseAccess({
        tenant: {
          orgId: "org_b",
          userId: "user_sana",
          membershipId: "mem_b_sana",
          role: "member",
        },
        storedInventoryRole: "supervisor",
        warehouse: WH_B1,
        grants: [unexpiredGrantFromOldMembership, separateCompanyBGrant],
        accessMode: "write",
        nowMs: T0 + 120_000,
      }),
    ).toMatchObject({ allowed: true, effectiveRole: "supervisor", canWrite: true });
  });
});

it("requires a manager above either PO limit and permits equality without self-approval",()=>{
  const check=(managerRequiredAtCreation:boolean,maxSupervisorPkr:number)=>canApprovePurchaseOrder({
    role:"supervisor",createdBy:"author",approverId:"reviewer",totalPkr:50000,
    managerRequiredAtCreation,maxSupervisorPkr
  }).allowed;
  expect(check(true,60000)).toBe(false);
  expect(check(false,49999)).toBe(false);
  expect(check(false,50000)).toBe(true);
});
