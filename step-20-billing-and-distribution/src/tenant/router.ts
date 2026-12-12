import { verifiedBillingOwner } from "../db/client";
import { inSpan } from "../telemetry/spans";
import {
  DbConfigError,
  type PgClientLike,
  type PgConnectionOptions,
  forTenant,
} from "../db/client";
import {
  type TenantContext,
  type TenantDbBinding,
  isValidTierBindingPair,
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
      `Hyperdrive binding ${bindingName} is missing. Configure it in cloudflare.config.ts and .dev.vars.`,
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

  return inSpan("stockroom.neon.transaction", tenant, () =>
    forTenant(
      {
        env,
        orgId: tenant.orgId,
        dbBinding,
      },
      fn,
      { ...options, requestId: tenant.requestId },
    ),
  );
}

export async function lookupBillingRoute(env: Env, ref: string) {
  const hits = await Promise.all(
    (["HYPERDRIVE", "HYPERDRIVE_ENTERPRISE"] as const).map(
      async (dbBinding) => ({
        dbBinding,
        orgId: await verifiedBillingOwner(env, dbBinding, ref),
      }),
    ),
  );
  const found = hits.filter((h) => h.orgId);
  if (found.length > 1) throw Error("Ambiguous payment reference");
  return found[0]?.orgId
    ? { orgId: found[0].orgId, dbBinding: found[0].dbBinding }
    : null;
}
