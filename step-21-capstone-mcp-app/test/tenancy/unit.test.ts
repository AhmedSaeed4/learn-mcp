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
    membershipId: "m_alpha_1",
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

describe("src/tenant unit tests: shared-only helpers, D1 context resolution, and router", () => {
  beforeEach(async () => {
    await clearD1AuthTables();
  });

  it("builds tenant-scoped names, envelopes, and log prefixes, rejecting unsafe segments", () => {
    const ctx = makeTenantCtx();
    expect(tenantKey(ctx, "settings")).toBe("org:org_alpha:settings");
    expect(tenantObjectName(ctx)).toBe("org:org_alpha:user:user_1");
    expect(tenantObjectName(ctx, "rate-limit")).toBe("org:org_alpha:rate-limit");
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
        BETTER_AUTH_URL: "  https://learn-mcp-step-21.example/\r\n",
      } as Env),
    ).toBe("https://learn-mcp-step-21.example");
  });

  it("allows only shared tier -> HYPERDRIVE and rejects unapproved bindings", () => {
    expect(expectedBindingForTier("shared")).toBe("HYPERDRIVE");
    expect(isValidTierBindingPair("shared", "HYPERDRIVE")).toBe(true);
    expect(
      getHyperdriveBindingForTenant({
        orgId: "org_a",
        tier: "shared",
        dbBinding: "HYPERDRIVE",
      }),
    ).toBe("HYPERDRIVE");

    expect(() =>
      getHyperdriveBindingForTenant({
        orgId: "org_bad",
        tier: "shared",
        dbBinding: "HYPERDRIVE_ENTERPRISE" as unknown as "HYPERDRIVE",
      }),
    ).toThrow(DbConfigError);
  });

  it("resolves TenantContext from D1 and fails closed when membership or tenant routing is invalid", async () => {
    const now = new Date().toISOString();
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare(
        'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?)',
      ).bind("u1", "Tariq", "tariq@lahore.test", 1, now, now),
      env.AUTH_DB.prepare(
        'INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)',
      ).bind("org_lahore", "Lahore Wholesale", "lahore-wholesale", now),
      env.AUTH_DB.prepare(
        'INSERT INTO "tenants" ("org_id", "tier", "db_binding", "created_at", "updated_at") VALUES (?, ?, ?, ?, ?)',
      ).bind("org_lahore", "shared", "HYPERDRIVE", now, now),
      env.AUTH_DB.prepare(
        'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
      ).bind("m1", "org_lahore", "u1", "admin", now),
    ]);

    const resolved = await resolveTenantContext(
      env.AUTH_DB,
      "u1",
      "org_lahore",
      "req_abc",
    );
    expect(resolved).toEqual({
      orgId: "org_lahore",
      userId: "u1",
      membershipId: "m1",
      name: "Tariq",
      email: "tariq@lahore.test",
      emailVerified: true,
      orgName: "Lahore Wholesale",
      role: "admin",
      tier: "shared",
      dbBinding: "HYPERDRIVE",
      requestId: "req_abc",
    });

    // Empty identifiers fail closed.
    expect(await resolveTenantContext(env.AUTH_DB, "", "org_lahore")).toBeNull();
    expect(await resolveTenantContext(env.AUTH_DB, "u1", "  ")).toBeNull();

    // Demoted admin reflects updated role immediately on next resolution.
    await env.AUTH_DB.prepare('UPDATE "member" SET "role" = ? WHERE "id" = ?')
      .bind("member", "m1")
      .run();
    const demoted = await resolveTenantContext(env.AUTH_DB, "u1", "org_lahore");
    expect(demoted?.role).toBe("member");

    // Removed member immediately returns null.
    await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "id" = ?')
      .bind("m1")
      .run();
    expect(await resolveTenantContext(env.AUTH_DB, "u1", "org_lahore")).toBeNull();

    // Re-insert member (new membership generation m2), assert D1 CHECK constraint
    // blocks non-shared routing, and verify deleting the `tenants` row fails closed.
    await env.AUTH_DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
    )
      .bind("m2", "org_lahore", "u1", "admin", now)
      .run();
    expect((await resolveTenantContext(env.AUTH_DB, "u1", "org_lahore"))?.membershipId).toBe("m2");
    await expect(
      env.AUTH_DB.prepare('UPDATE "tenants" SET "tier" = ?, "db_binding" = ? WHERE "org_id" = ?')
        .bind("enterprise", "HYPERDRIVE_ENTERPRISE", "org_lahore")
        .run(),
    ).rejects.toThrow(/CHECK constraint failed/i);

    await env.AUTH_DB.prepare('DELETE FROM "tenants" WHERE "org_id" = ?')
      .bind("org_lahore")
      .run();
    expect(await resolveTenantContext(env.AUTH_DB, "u1", "org_lahore")).toBeNull();
  });

  it("routes withTenantDb to shared HYPERDRIVE and binds app.tenant_id per transaction", async () => {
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
    } as Env;

    await withTenantDb(
      fakeEnv,
      makeTenantCtx({
        orgId: "org_lahore",
        tier: "shared",
        dbBinding: "HYPERDRIVE",
      }),
      async (tx) => {
        await tx.query("SELECT 1");
      },
      { createClient: fakeClient },
    );

    expect(calls).toEqual([
      "BEGIN",
      'SELECT set_config(\'app.tenant_id\', $1, true) :: ["org_lahore"]',
      "SELECT 1",
      "COMMIT",
    ]);
  });
});
