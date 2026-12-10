import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { resolveBaseUrl } from "../../src/auth/better-auth";
import { DbConfigError, type PgClientLike } from "../../src/db/client";
import { resolveTenantContext } from "../../src/tenant/context";
import {
  type TenantContext,
  TenantScopeError,
  createTenantEnvelope,
  expectedBindingForTier,
  isValidTierBindingPair,
  tenantKey,
  tenantLogPrefix,
  tenantObjectName,
} from "../../src/tenant/helpers";
import {
  getHyperdriveBindingForTenant,
  withTenantDb,
} from "../../src/tenant/router";

function makeTenantCtx(overrides: Partial<TenantContext> = {}): TenantContext {
  return {
    orgId: "org_alpha",
    userId: "user_1",
    name: "Amina",
    email: "amina@alpha.test",
    emailVerified: true,
    orgName: "Alpha Wholesale",
    role: "admin",
    tier: "shared",
    dbBinding: "HYPERDRIVE",
    requestId: "req_123",
    ...overrides,
  };
}

async function clearD1AuthTables(): Promise<void> {
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare('DELETE FROM "invitation"'),
    env.AUTH_DB.prepare('DELETE FROM "member"'),
    env.AUTH_DB.prepare('DELETE FROM "tenants"'),
    env.AUTH_DB.prepare('DELETE FROM "organization"'),
    env.AUTH_DB.prepare('DELETE FROM "session"'),
    env.AUTH_DB.prepare('DELETE FROM "account"'),
    env.AUTH_DB.prepare('DELETE FROM "user"'),
  ]);
}

describe("src/tenant unit tests: helpers, context resolution, and router", () => {
  beforeEach(async () => {
    await clearD1AuthTables();
  });

  it("builds tenant-scoped KV keys, Durable Object names, envelopes, and log prefixes, rejecting unsafe segments", () => {
    const ctx = makeTenantCtx();
    expect(tenantKey(ctx, "settings")).toBe("org:org_alpha:settings");
    expect(tenantKey(ctx, "cache", "summary", "2025")).toBe(
      "org:org_alpha:cache:summary:2025",
    );
    expect(tenantObjectName(ctx)).toBe("org:org_alpha:user:user_1");
    expect(tenantObjectName(ctx, "rate-limit")).toBe(
      "org:org_alpha:rate-limit",
    );
    expect(createTenantEnvelope(ctx)).toEqual({
      orgId: "org_alpha",
      userId: "user_1",
      requestId: "req_123",
    });
    expect(tenantLogPrefix(ctx)).toBe("[org:org_alpha req:req_123]");

    expect(() => tenantKey(ctx)).toThrow(TenantScopeError);
    expect(() => tenantKey(ctx, "")).toThrow(TenantScopeError);
    expect(() => tenantKey(ctx, "bad key")).toThrow(TenantScopeError);
    expect(() => tenantKey(ctx, "bad:part")).toThrow(TenantScopeError);
    expect(() => tenantKey(makeTenantCtx({ orgId: "   " }), "settings")).toThrow(
      TenantScopeError,
    );
    expect(() => tenantObjectName(ctx, "bad scope")).toThrow(TenantScopeError);
    expect(() =>
      createTenantEnvelope(makeTenantCtx({ requestId: "req\nbad" })),
    ).toThrow(TenantScopeError);
    expect(() =>
      tenantLogPrefix(makeTenantCtx({ orgId: "bad\norg" })),
    ).toThrow(TenantScopeError);

    expect(
      resolveBaseUrl(new Request("https://ignored.example/mcp"), {
        ...env,
        BETTER_AUTH_URL: "  https://learn-mcp-step-17.example/\r\n",
      } as Env),
    ).toBe("https://learn-mcp-step-17.example");
  });

  it("validates tier-to-binding pairs and fails closed on mismatched routing", () => {
    expect(expectedBindingForTier("shared")).toBe("HYPERDRIVE");
    expect(expectedBindingForTier("enterprise")).toBe("HYPERDRIVE_ENTERPRISE");
    expect(isValidTierBindingPair("shared", "HYPERDRIVE")).toBe(true);
    expect(
      isValidTierBindingPair("enterprise", "HYPERDRIVE_ENTERPRISE"),
    ).toBe(true);
    expect(isValidTierBindingPair("shared", "HYPERDRIVE_ENTERPRISE")).toBe(
      false,
    );
    expect(isValidTierBindingPair("enterprise", "HYPERDRIVE")).toBe(false);

    expect(
      getHyperdriveBindingForTenant({
        orgId: "org_a",
        tier: "shared",
        dbBinding: "HYPERDRIVE",
      }),
    ).toBe("HYPERDRIVE");
    expect(
      getHyperdriveBindingForTenant({
        orgId: "org_b",
        tier: "enterprise",
        dbBinding: "HYPERDRIVE_ENTERPRISE",
      }),
    ).toBe("HYPERDRIVE_ENTERPRISE");

    expect(() =>
      getHyperdriveBindingForTenant({
        orgId: "org_bad",
        tier: "enterprise",
        dbBinding: "HYPERDRIVE",
      }),
    ).toThrow(DbConfigError);
  });

  it("resolves TenantContext from D1 and fails closed when membership is removed or tenant routing is invalid", async () => {
    const now = new Date().toISOString();
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare(
        'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?)',
      ).bind("u1", "Tariq", "tariq@ent.test", 1, now, now),
      env.AUTH_DB.prepare(
        'INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)',
      ).bind("org_ent", "Enterprise Retail", "enterprise-retail", now),
      env.AUTH_DB.prepare(
        'INSERT INTO "tenants" ("org_id", "tier", "db_binding", "created_at", "updated_at") VALUES (?, ?, ?, ?, ?)',
      ).bind("org_ent", "enterprise", "HYPERDRIVE_ENTERPRISE", now, now),
      env.AUTH_DB.prepare(
        'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
      ).bind("m1", "org_ent", "u1", "admin", now),
    ]);

    const resolved = await resolveTenantContext(
      env.AUTH_DB,
      "u1",
      "org_ent",
      "req_abc",
    );
    expect(resolved).toEqual({
      orgId: "org_ent",
      userId: "u1",
      name: "Tariq",
      email: "tariq@ent.test",
      emailVerified: true,
      orgName: "Enterprise Retail",
      role: "admin",
      tier: "enterprise",
      dbBinding: "HYPERDRIVE_ENTERPRISE",
      requestId: "req_abc",
    });

    // Empty identifiers fail closed.
    expect(await resolveTenantContext(env.AUTH_DB, "", "org_ent")).toBeNull();
    expect(await resolveTenantContext(env.AUTH_DB, "u1", "  ")).toBeNull();

    // Demoted admin reflects updated role immediately on next resolution.
    await env.AUTH_DB.prepare('UPDATE "member" SET "role" = ? WHERE "id" = ?')
      .bind("member", "m1")
      .run();
    const demoted = await resolveTenantContext(env.AUTH_DB, "u1", "org_ent");
    expect(demoted?.role).toBe("member");

    // Removed member immediately returns null.
    await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "id" = ?')
      .bind("m1")
      .run();
    expect(await resolveTenantContext(env.AUTH_DB, "u1", "org_ent")).toBeNull();

    // Re-insert member, then remove `tenants` routing row -> fails closed (returns null).
    await env.AUTH_DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
    )
      .bind("m2", "org_ent", "u1", "admin", now)
      .run();
    await env.AUTH_DB.prepare('DELETE FROM "tenants" WHERE "org_id" = ?')
      .bind("org_ent")
      .run();
    expect(await resolveTenantContext(env.AUTH_DB, "u1", "org_ent")).toBeNull();
  });

  it("routes withTenantDb to the binding selected by TenantContext and binds app.tenant_id per transaction", async () => {
    const calls: string[] = [];
    const fakeClient = (): PgClientLike => ({
      on() {
        return this;
      },
      async connect() {},
      query: (async (sql: string, params?: unknown[]) => {
        calls.push(params ? `${sql} :: ${JSON.stringify(params)}` : sql);
        return { rows: [], rowCount: 0 };
      }) as unknown as PgClientLike["query"],
      async end() {},
    });

    const fakeEnv = {
      ...env,
      HYPERDRIVE: {
        connectionString: "postgresql://stockroom_app:pw@127.0.0.1:5432/neondb",
      } as unknown as Hyperdrive,
      HYPERDRIVE_ENTERPRISE: {
        connectionString:
          "postgresql://stockroom_app:pw@127.0.0.1:5432/stockroom_enterprise",
      } as unknown as Hyperdrive,
    } as Env;

    await withTenantDb(
      fakeEnv,
      makeTenantCtx({
        orgId: "org_ent",
        tier: "enterprise",
        dbBinding: "HYPERDRIVE_ENTERPRISE",
      }),
      async (tx) => {
        await tx.query("SELECT 1");
      },
      { createClient: fakeClient },
    );

    expect(calls).toEqual([
      "BEGIN",
      'SELECT set_config(\'app.tenant_id\', $1, true) :: ["org_ent"]',
      "SELECT 1",
      "COMMIT",
    ]);
  });

  it("rolls back a failed transaction and binds the next tenant locally on the same fake client", async () => {
    const events: string[] = [];
    let tenant: string | undefined;
    let transaction = false;
    const physicalClient: PgClientLike = {
      on() { return this; },
      async connect() {},
      query: (async (sql: string, params?: unknown[]) => {
        if (sql === "BEGIN") {
          expect(transaction).toBe(false);
          expect(tenant).toBeUndefined();
          transaction = true;
        } else if (sql.startsWith("SELECT set_config")) {
          expect(transaction).toBe(true);
          expect(sql).toMatch(/set_config\(\x27app\.tenant_id\x27,\s*\$1,\s*true\)/);
          tenant = String(params?.[0]);
          events.push(tenant);
        } else if (sql === "ROLLBACK" || sql === "COMMIT") {
          tenant = undefined;
          transaction = false;
          events.push(sql);
        }
        return { rows: [], rowCount: 0 };
      }) as unknown as PgClientLike["query"],
      async end() {},
    };
    const opts = { createClient: () => physicalClient };
    await expect(withTenantDb(env, makeTenantCtx({ orgId: "org_a" }), async () => {
      expect(tenant).toBe("org_a");
      throw new Error("forced failure");
    }, opts)).rejects.toThrow("forced failure");
    await withTenantDb(env, makeTenantCtx({ orgId: "org_b" }), async () => {
      expect(tenant).toBe("org_b");
    }, opts);
    expect(tenant).toBeUndefined();
    expect(events).toEqual(["org_a", "ROLLBACK", "org_b", "COMMIT"]);
  });
});
