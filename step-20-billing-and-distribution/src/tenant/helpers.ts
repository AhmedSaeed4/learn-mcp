export const TENANT_ROLES = ["admin", "member"] as const;
export type TenantRole = (typeof TENANT_ROLES)[number];

export const TENANT_TIERS = ["shared", "enterprise"] as const;
export type TenantTier = (typeof TENANT_TIERS)[number];

export const TENANT_DB_BINDINGS = [
  "HYPERDRIVE",
  "HYPERDRIVE_ENTERPRISE",
] as const;
export type TenantDbBinding = (typeof TENANT_DB_BINDINGS)[number];

const SEGMENT_FORBIDDEN_RE = /[\s\u0000-\u001F\u007F:]/;

export interface TenantContext {
  orgId: string;
  userId: string;
  name: string;
  email: string;
  emailVerified: boolean;
  orgName: string;
  role: TenantRole;
  tier: TenantTier;
  dbBinding: TenantDbBinding;
  requestId: string;
}

/** Envelope carried by background queues, Workflows, Tasks, and Events and re-verified on execution. */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export class TenantScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TenantScopeError";
  }
}

export function isTenantRole(value: unknown): value is TenantRole {
  return value === "admin" || value === "member";
}

export function isTenantTier(value: unknown): value is TenantTier {
  return value === "shared" || value === "enterprise";
}

export function isTenantDbBinding(value: unknown): value is TenantDbBinding {
  return value === "HYPERDRIVE" || value === "HYPERDRIVE_ENTERPRISE";
}

export function expectedBindingForTier(tier: TenantTier): TenantDbBinding {
  return tier === "enterprise" ? "HYPERDRIVE_ENTERPRISE" : "HYPERDRIVE";
}

export function isValidTierBindingPair(
  tier: TenantTier,
  dbBinding: TenantDbBinding,
): boolean {
  return expectedBindingForTier(tier) === dbBinding;
}

function assertSafeSegment(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || SEGMENT_FORBIDDEN_RE.test(trimmed)) {
    throw new TenantScopeError(
      `Invalid ${label}: must be a non-empty identifier without whitespace, control characters, or ':'.`,
    );
  }
  return trimmed;
}

/**
 * Builds a tenant-scoped Workers KV / cache key: `org:<orgId>:<part1>:<part2>...`
 * Rejects empty or malformed segments so companies can never collide in KV.
 */
export function tenantKey(
  ctx: Pick<TenantContext, "orgId">,
  ...parts: string[]
): string {
  const orgId = assertSafeSegment(ctx.orgId, "orgId");
  if (parts.length === 0) {
    throw new TenantScopeError(
      "tenantKey requires at least one key part after the organization ID.",
    );
  }
  const safeParts = parts.map((part, index) =>
    assertSafeSegment(part, `key part[${index}]`),
  );
  return `org:${orgId}:${safeParts.join(":")}`;
}

/**
 * Builds a tenant-scoped Durable Object name from verified context:
 * - `org:<orgId>:user:<userId>` by default (per-user state inside a company)
 * - `org:<orgId>:<scope>` when an explicit company-wide scope is given.
 */
export function tenantObjectName(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  scope?: string,
): string {
  const orgId = assertSafeSegment(ctx.orgId, "orgId");
  if (scope !== undefined) {
    const safeScope = assertSafeSegment(scope, "scope");
    return `org:${orgId}:${safeScope}`;
  }
  const userId = assertSafeSegment(ctx.userId, "userId");
  return `org:${orgId}:user:${userId}`;
}

/**
 * Builds a company-wide Durable Object name (`org:<orgId>:<scope>`) from a
 * verified organization ID alone, for state that belongs to the company as a
 * whole (e.g. the CompanyEvents subscription registry). Background consumers
 * hold only the organization ID from the tenant envelope, not a user context.
 */
export function creditObjectName(orgId:string){return "org:"+assertSafeSegment(orgId,"orgId")}

export function tenantCompanyObjectName(orgId: string, scope: string): string {
  const safeOrgId = assertSafeSegment(orgId, "orgId");
  const safeScope = assertSafeSegment(scope, "scope");
  return `org:${safeOrgId}:${safeScope}`;
}

/** Creates the canonical `TenantEnvelope` carried by background jobs, Workflows, Tasks, and Events. */
export function createTenantEnvelope(
  ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">,
): TenantEnvelope {
  return {
    orgId: assertSafeSegment(ctx.orgId, "orgId"),
    userId: assertSafeSegment(ctx.userId, "userId"),
    requestId: assertSafeSegment(ctx.requestId, "requestId"),
  };
}

/** Formats a tenant-scoped structured log prefix without PII, secrets, or log-injection characters. */
export function tenantLogPrefix(
  ctx: Pick<TenantContext, "orgId" | "requestId">,
): string {
  const safeOrg = assertSafeSegment(ctx.orgId, "orgId");
  const safeReq = assertSafeSegment(ctx.requestId, "requestId");
  return `[org:${safeOrg} req:${safeReq}]`;
}
