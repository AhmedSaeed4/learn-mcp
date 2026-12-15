import {
  getInventoryRoleFromDb,
  getWarehouseInDb,
  listWarehousesInDb,
  listWarehouseGrantsForUserInDb,
} from "../db/access";
import { resolveTenantContext } from "../tenant/context";
import type { TenantContext } from "../tenant/helpers";
import { withTenantDb } from "../tenant/router";
import {
  resolveEffectiveInventoryRole,
  evaluateWarehouseAccess,
  type InventoryRole,
  type WarehouseAccessDecision,
  type WarehouseAccessMode,
  type WarehouseRecord,
} from "./rules";

export type LiveMembershipCheckResult =
  | { ok: true; tenant: TenantContext }
  | { ok: false; reason: string };

export type WarehouseAuthorizationResult =
  | {
      ok: true;
      tenant: TenantContext;
      warehouse: WarehouseRecord;
      decision: Extract<WarehouseAccessDecision, { allowed: true }>;
    }
  | {
      ok: false;
      reason: string;
      code: Extract<WarehouseAccessDecision, { allowed: false }>["code"];
    };

/**
 * Re-verifies company membership in D1 right before any guarded action or confirmation
 * execution, ensuring removed or demoted users are blocked immediately.
 */
export async function verifyLiveCompanyMembership(
  env: Env,
  caller: Pick<TenantContext, "orgId" | "userId" | "requestId">,
): Promise<LiveMembershipCheckResult> {
  if (!env.AUTH_DB) {
    return {
      ok: false,
      reason: "Auth database binding AUTH_DB is not configured.",
    };
  }
  const liveTenant = await resolveTenantContext(
    env.AUTH_DB,
    caller.userId,
    caller.orgId,
    caller.requestId,
  );
  if (!liveTenant) {
    return {
      ok: false,
      reason: "Your membership in this company is no longer active.",
    };
  }
  return { ok: true, tenant: liveTenant };
}

/**
 * Shared server-side manager guard: verifies live D1 membership and confirms
 * the caller still holds the `admin` (manager) role.
 */
export async function authorizeManagerAction(
  env: Env,
  caller: Pick<TenantContext, "orgId" | "userId" | "requestId">,
): Promise<LiveMembershipCheckResult> {
  const membership = await verifyLiveCompanyMembership(env, caller);
  if (!membership.ok) {
    return membership;
  }
  if (membership.tenant.role !== "admin") {
    return {
      ok: false,
      reason: `403 Forbidden: Only company managers ('admin') can perform this action. Your current role in "${membership.tenant.orgName}" is "${membership.tenant.role}".`,
    };
  }
  return membership;
}

/**
 * Single shared server-side guard for company, role, warehouse assignment, and
 * temporary grant checks. Uses live D1 membership + Neon RLS (`withTenantDb`) and
 * supports an injectable `nowMs` clock for deterministic boundary testing.
 */
export async function authorizeWarehouseAction(input: {
  env: Env;
  caller: Pick<TenantContext, "orgId" | "userId" | "requestId">;
  warehouseIdOrCode: string;
  accessMode: WarehouseAccessMode;
  nowMs?: number;
}): Promise<WarehouseAuthorizationResult> {
  const membership = await verifyLiveCompanyMembership(input.env, input.caller);
  if (!membership.ok) {
    return {
      ok: false,
      code: "membership_refused",
      reason: membership.reason,
    };
  }

  const liveTenant = membership.tenant;
  const nowMs = input.nowMs ?? Date.now();

  const state = await withTenantDb(input.env, liveTenant, async (tx) => {
    const [storedRole, warehouse, grants] = await Promise.all([
      getInventoryRoleFromDb(
        tx,
        liveTenant.orgId,
        liveTenant.userId,
        liveTenant.membershipId,
      ),
      getWarehouseInDb(tx, liveTenant.orgId, input.warehouseIdOrCode),
      listWarehouseGrantsForUserInDb(
        tx,
        liveTenant.orgId,
        liveTenant.userId,
        liveTenant.membershipId,
      ),
    ]);
    return { storedRole, warehouse, grants };
  });

  const decision = evaluateWarehouseAccess({
    tenant: liveTenant,
    storedInventoryRole: state.storedRole,
    warehouse: state.warehouse,
    grants: state.grants,
    accessMode: input.accessMode,
    nowMs,
  });

  if (!decision.allowed || !state.warehouse) {
    return {
      ok: false,
      code: decision.allowed ? "warehouse_not_found" : decision.code,
      reason: decision.allowed ? "Warehouse not found." : decision.reason,
    };
  }

  return {
    ok: true,
    tenant: liveTenant,
    warehouse: state.warehouse,
    decision,
  };
}

/** Resolves a member in the caller's verified active company by email (never trusting IDs from UI/tool input). */
export async function resolveCompanyMemberByEmailFromD1(
  db: D1Database,
  orgId: string,
  email: string,
): Promise<{
  membershipId: string;
  userId: string;
  name: string;
  email: string;
  d1Role: "admin" | "member";
} | null> {
  const normalizedEmail = email.trim().toLowerCase();
  if (!normalizedEmail) {
    return null;
  }
  const row = await db
    .prepare(
      `SELECT m."id" AS membershipId,
              u."id" AS userId,
              u."name" AS name,
              u."email" AS email,
              m."role" AS d1Role
       FROM "member" m
       INNER JOIN "user" u ON u."id" = m."userId"
       WHERE m."organizationId" = ? AND LOWER(u."email") = ?
       LIMIT 1`,
    )
    .bind(orgId, normalizedEmail)
    .first<{
      membershipId: string;
      userId: string;
      name: string;
      email: string;
      d1Role: string;
    }>();

  if (
    !row ||
    !row.membershipId?.trim() ||
    (row.d1Role !== "admin" && row.d1Role !== "member")
  ) {
    return null;
  }
  return {
    membershipId: row.membershipId,
    userId: row.userId,
    name: row.name,
    email: row.email,
    d1Role: row.d1Role,
  };
}

export function formatEffectiveRoleLabel(role: InventoryRole): string {
  return role;
}

export async function authorizeCompanyInventoryMember(input: {
  env: Env;
  caller: Pick<TenantContext, "orgId" | "userId" | "requestId">;
}): Promise<
  | {
      ok: true;
      tenant: TenantContext;
      effectiveRole: InventoryRole;
    }
  | { ok: false; reason: string }
> {
  const membership = await verifyLiveCompanyMembership(input.env, input.caller);
  if (!membership.ok) {
    return membership;
  }
  const liveTenant = membership.tenant;
  const storedRole = liveTenant.role === "admin" ? null : await withTenantDb(input.env, liveTenant, (tx) =>
    getInventoryRoleFromDb(
      tx,
      liveTenant.orgId,
      liveTenant.userId,
      liveTenant.membershipId,
    ),
  );
  const effectiveRole = resolveEffectiveInventoryRole(liveTenant.role, storedRole);
  if (!effectiveRole) {
    return {
      ok: false,
      reason:
        "You do not have an assigned inventory role in this company yet. Ask a manager to set your role (staff or supervisor).",
    };
  }
  return { ok: true, tenant: liveTenant, effectiveRole };
}

export interface AuthorizedWarehouseEntry {
  warehouse: WarehouseRecord;
  decision: Extract<WarehouseAccessDecision, { allowed: true }>;
}

/**
 * Resolves live company membership + inventory role + all active warehouses the
 * caller may access (`read` or `write`) within their verified company.
 */
export async function listAuthorizedWarehousesForCaller(input: {
  env: Env;
  caller: Pick<TenantContext, "orgId" | "userId" | "requestId">;
  accessMode?: WarehouseAccessMode;
  nowMs?: number;
}): Promise<
  | {
      ok: true;
      tenant: TenantContext;
      effectiveRole: InventoryRole;
      warehouses: AuthorizedWarehouseEntry[];
    }
  | { ok: false; reason: string }
> {
  const membership = await verifyLiveCompanyMembership(input.env, input.caller);
  if (!membership.ok) {
    return membership;
  }

  const liveTenant = membership.tenant;
  const nowMs = input.nowMs ?? Date.now();
  const accessMode = input.accessMode ?? "read";

  const state = await withTenantDb(input.env, liveTenant, async (tx) => {
    const [storedRole, warehouses, grants] = await Promise.all([
      getInventoryRoleFromDb(
        tx,
        liveTenant.orgId,
        liveTenant.userId,
        liveTenant.membershipId,
      ),
      listWarehousesInDb(tx, liveTenant.orgId),
      listWarehouseGrantsForUserInDb(
        tx,
        liveTenant.orgId,
        liveTenant.userId,
        liveTenant.membershipId,
      ),
    ]);
    return { storedRole, warehouses, grants };
  });

  const effectiveRole: InventoryRole | null =
    resolveEffectiveInventoryRole(liveTenant.role, state.storedRole);
  if (!effectiveRole) {
    return {
      ok: false,
      reason:
        "You do not have an assigned inventory role in this company yet. Ask a manager to set your role (staff or supervisor).",
    };
  }

  const authorized: AuthorizedWarehouseEntry[] = [];
  for (const warehouse of state.warehouses) {
    const decision = evaluateWarehouseAccess({
      tenant: liveTenant,
      storedInventoryRole: state.storedRole,
      warehouse,
      grants: state.grants,
      accessMode,
      nowMs,
    });
    if (decision.allowed) {
      authorized.push({ warehouse, decision });
    }
  }

  return {
    ok: true,
    tenant: liveTenant,
    effectiveRole,
    warehouses: authorized,
  };
}
