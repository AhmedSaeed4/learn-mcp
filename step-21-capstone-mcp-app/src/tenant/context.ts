import { getMcpAuthContext } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import {
  type TenantContext,
  type TenantDbBinding,
  type TenantRole,
  type TenantTier,
  isTenantDbBinding,
  isTenantRole,
  isTenantTier,
  isValidTierBindingPair,
} from "./helpers";

export interface TenantRoutingTarget {
  orgId: string;
  orgName: string;
  tier: TenantTier;
  dbBinding: TenantDbBinding;
  requestId: string;
}

export type ImportAuthorityResult =
  | {
      allowed: true;
      tenant: TenantContext;
    }
  | {
      allowed: false;
      routing: TenantRoutingTarget | null;
      reason: string;
      currentRole?: TenantRole;
    };

/**
 * Resolves a company's Hyperdrive routing target from D1 even if a user's membership was removed,
 * so background consumers can mark interrupted imports as refused in the right database.
 */
export async function resolveTenantRoutingForOrg(
  db: D1Database,
  orgId: string,
  requestId: string = crypto.randomUUID(),
): Promise<TenantRoutingTarget | null> {
  const trimmedOrgId = orgId.trim();
  if (!trimmedOrgId) {
    return null;
  }

  const row = await db
    .prepare(
      `SELECT o."id" AS orgId,
              o."name" AS orgName,
              COALESCE(t."tier", 'shared') AS tier,
              COALESCE(t."db_binding", 'HYPERDRIVE') AS dbBinding
       FROM "organization" o
       INNER JOIN "tenants" t ON t."org_id" = o."id"
       WHERE o."id" = ?
       LIMIT 1`,
    )
    .bind(trimmedOrgId)
    .first<{
      orgId: string;
      orgName: string;
      tier: string;
      dbBinding: string;
    }>();

  if (
    !row ||
    !isTenantTier(row.tier) ||
    !isTenantDbBinding(row.dbBinding) ||
    !isValidTierBindingPair(row.tier, row.dbBinding)
  ) {
    return null;
  }

  return {
    orgId: row.orgId,
    orgName: row.orgName,
    tier: row.tier,
    dbBinding: row.dbBinding,
    requestId,
  };
}

/**
 * Re-verifies in D1 at queue execution time that the user who started a bulk order import
 * is still a member of that company with the `admin` role required to import orders.
 */
export async function resolveImportAuthority(
  db: D1Database,
  userId: string,
  orgId: string,
  requestId: string = crypto.randomUUID(),
): Promise<ImportAuthorityResult> {
  const tenant = await resolveTenantContext(db, userId, orgId, requestId);
  if (tenant) {
    if (tenant.role === "admin") {
      return { allowed: true, tenant };
    }
    return {
      allowed: false,
      routing: {
        orgId: tenant.orgId,
        orgName: tenant.orgName,
        tier: tenant.tier,
        dbBinding: tenant.dbBinding,
        requestId: tenant.requestId,
      },
      currentRole: tenant.role,
      reason: `Import refused: user role "${tenant.role}" is no longer permitted to import orders (admin role required).`,
    };
  }

  const routing = await resolveTenantRoutingForOrg(db, orgId, requestId);
  if (!routing) {
    return {
      allowed: false,
      routing: null,
      reason: "Import refused: company or tenant routing record no longer exists.",
    };
  }

  return {
    allowed: false,
    routing,
    reason: "Import refused: user is no longer a member of this company.",
  };
}

/**
 * Resolves the verified `TenantContext` (`orgId`, `userId`, `role`, `tier`, `dbBinding`, `requestId`)
 * directly from D1 on every request. Returns `null` if membership was removed or the tenant
 * routing configuration is invalid (fail closed).
 */
export async function resolveTenantContext(
  db: D1Database,
  userId: string,
  orgId: string,
  requestId: string = crypto.randomUUID(),
): Promise<TenantContext | null> {
  const trimmedUserId = userId.trim();
  const trimmedOrgId = orgId.trim();
  if (!trimmedUserId || !trimmedOrgId) {
    return null;
  }

  const row = await db
    .prepare(
      `SELECT u."id" AS userId,
              u."name" AS userName,
              u."email" AS userEmail,
              u."emailVerified" AS emailVerified,
              o."id" AS orgId,
              o."name" AS orgName,
              m."id" AS membershipId,
              m."role" AS memberRole,
              COALESCE(t."tier", 'shared') AS tier,
              COALESCE(t."db_binding", 'HYPERDRIVE') AS dbBinding
       FROM "member" m
       INNER JOIN "user" u ON u."id" = m."userId"
       INNER JOIN "organization" o ON o."id" = m."organizationId"
       INNER JOIN "tenants" t ON t."org_id" = o."id"
       WHERE m."organizationId" = ? AND m."userId" = ?
       LIMIT 1`,
    )
    .bind(trimmedOrgId, trimmedUserId)
    .first<{
      userId: string;
      userName: string;
      userEmail: string;
      emailVerified: number | boolean;
      orgId: string;
      orgName: string;
      membershipId: string;
      memberRole: string;
      tier: string;
      dbBinding: string;
    }>();

  if (
    !row ||
    !row.membershipId?.trim() ||
    !isTenantRole(row.memberRole) ||
    !isTenantTier(row.tier) ||
    !isTenantDbBinding(row.dbBinding) ||
    !isValidTierBindingPair(row.tier, row.dbBinding)
  ) {
    return null;
  }

  return {
    orgId: row.orgId,
    userId: row.userId,
    membershipId: row.membershipId,
    name: row.userName,
    email: row.userEmail,
    emailVerified: Boolean(row.emailVerified),
    orgName: row.orgName,
    role: row.memberRole,
    tier: row.tier,
    dbBinding: row.dbBinding,
    requestId,
  };
}

export function isTenantContext(value: unknown): value is TenantContext {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.userId === "string" &&
    candidate.userId.length > 0 &&
    typeof candidate.membershipId === "string" &&
    candidate.membershipId.length > 0 &&
    typeof candidate.name === "string" &&
    typeof candidate.email === "string" &&
    typeof candidate.emailVerified === "boolean" &&
    typeof candidate.orgId === "string" &&
    candidate.orgId.length > 0 &&
    typeof candidate.orgName === "string" &&
    isTenantRole(candidate.role) &&
    isTenantTier(candidate.tier) &&
    isTenantDbBinding(candidate.dbBinding) &&
    isValidTierBindingPair(candidate.tier, candidate.dbBinding) &&
    typeof candidate.requestId === "string" &&
    candidate.requestId.length > 0
  );
}

export function getRuntimeEnvFromMcpContext(): Env {
  const props = getMcpAuthContext()?.props;
  if (props && typeof props === "object") {
    const requestEnv = (props as { env?: unknown }).env;
    if (requestEnv && typeof requestEnv === "object") {
      return requestEnv as Env;
    }
  }
  return env;
}

export function getTenantFromMcpContext(): TenantContext | null {
  const props = getMcpAuthContext()?.props;
  if (!props || typeof props !== "object") {
    return null;
  }
  const tenant = (props as { tenant?: unknown }).tenant;
  return isTenantContext(tenant) ? tenant : null;
}

export function requireTenantContext():
  | { ok: true; tenant: TenantContext }
  | { ok: false; message: string } {
  const tenant = getTenantFromMcpContext();
  if (!tenant) {
    return {
      ok: false,
      message:
        "Authentication context is missing. Reconnect your MCP client and sign in again.",
    };
  }
  return { ok: true, tenant };
}
