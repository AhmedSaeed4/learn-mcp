import {
  DbConfigError,
  type PgClientLike,
  type PgConnectionOptions,
  forTenant,
  sanitizeDbError,
} from "../db/client";
import {
  type TenantContext,
  type TenantDbBinding,
  isValidTierBindingPair,
  tenantLogPrefix,
} from "./helpers";

/**
 * Resolves the Hyperdrive binding for the tenant's verified isolation tier.
 * Tools and resources never choose a database directly; they route through this helper.
 */
export function getHyperdriveBindingForTenant(
  tenant: Pick<TenantContext, "orgId" | "tier" | "dbBinding">,
): TenantDbBinding {
  if (!isValidTierBindingPair(tenant.tier, tenant.dbBinding)) {
    throw new DbConfigError(
      `Invalid tenant database routing configuration for tier "${tenant.tier}".`,
    );
  }
  return tenant.dbBinding;
}

export function getHyperdriveForTenant(
  env: Env,
  tenant: Pick<TenantContext, "orgId" | "tier" | "dbBinding">,
): Hyperdrive {
  const bindingName = getHyperdriveBindingForTenant(tenant);
  const hyperdrive = (env as unknown as Record<string, Hyperdrive | undefined>)[
    bindingName
  ];
  if (!hyperdrive?.connectionString?.trim()) {
    throw new DbConfigError(
      `Hyperdrive binding ${bindingName} is missing. Configure it in wrangler.jsonc and .dev.vars.`,
    );
  }
  return hyperdrive;
}

/**
 * Routes a tenant-scoped query to either the shared (`HYPERDRIVE`) or dedicated (`HYPERDRIVE_ENTERPRISE`)
 * Neon database inside one transaction with `app.tenant_id` set locally for defense-in-depth RLS.
 */
export async function withTenantDb<TResult>(
  env: Env,
  tenant: Pick<TenantContext, "orgId" | "tier" | "dbBinding" | "requestId">,
  fn: (tx: PgClientLike) => Promise<TResult>,
  options: PgConnectionOptions = {},
): Promise<TResult> {
  const dbBinding = getHyperdriveBindingForTenant(tenant);
  const logPrefix = tenantLogPrefix(tenant);

  return forTenant(
    {
      env,
      orgId: tenant.orgId,
      dbBinding,
    },
    fn,
    {
      ...options,
      onSocketError:
        options.onSocketError ??
        ((safeMessage: string) => {
          console.error(
            `${logPrefix} [pg-client] Socket error (${dbBinding}): ${sanitizeDbError(safeMessage)}`,
          );
        }),
    },
  );
}
