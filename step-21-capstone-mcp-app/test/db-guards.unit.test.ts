import { describe, expect, it, vi } from "vitest";
import type { PgClientLike } from "../src/db/client";
import {
  resolveLiveTestDatabaseUrls,
  verifyCiTestEndpoints,
} from "../scripts/ci-test-endpoints";
import { resolveTestMarkerInitTarget } from "../scripts/db-init-test-marker";
import { executeGuardedMigrations, resolveMigrationTarget } from "../scripts/db-migrate";
import { executeGuardedSeed, resolveSeedTarget } from "../scripts/db-seed";
import { resolveConnectorPasswordTarget } from "../scripts/db-set-connector-password";
import { resolveLocalDevHyperdriveUrl } from "../scripts/dev";
import { validateStep21NeonUrl } from "../scripts/neon-targets";

// Independent expected non-secret endpoints & branch IDs for Neon project small-hall-05859873.
const EXPECTED = {
  development: {
    branchId: "br-small-silence-av9zzgej",
    host: "ep-dry-voice-aviqzedh.c-11.us-east-1.aws.neon.tech",
    ownerUrl:
      "postgresql://neondb_owner:dummy@ep-dry-voice-aviqzedh.c-11.us-east-1.aws.neon.tech/neondb?sslmode=verify-full",
    appUrl:
      "postgresql://stockroom_app:dummy@ep-dry-voice-aviqzedh.c-11.us-east-1.aws.neon.tech/neondb?sslmode=verify-full",
  },
  test: {
    branchId: "br-floral-pond-avbnqimo",
    host: "ep-old-river-avfyofuk.c-11.us-east-1.aws.neon.tech",
    pooledHost: "ep-old-river-avfyofuk-pooler.c-11.us-east-1.aws.neon.tech",
    ownerUrl:
      "postgresql://neondb_owner:dummy@ep-old-river-avfyofuk.c-11.us-east-1.aws.neon.tech/neondb?sslmode=verify-full",
    appUrl:
      "postgresql://stockroom_app:dummy@ep-old-river-avfyofuk.c-11.us-east-1.aws.neon.tech/neondb?sslmode=verify-full",
    appPooledUrl:
      "postgresql://stockroom_app:dummy@ep-old-river-avfyofuk-pooler.c-11.us-east-1.aws.neon.tech/neondb?sslmode=verify-full",
  },
  staging: {
    branchId: "br-divine-dream-av27m9wo",
    host: "ep-rapid-lab-avry6l1h.c-11.us-east-1.aws.neon.tech",
    ownerUrl:
      "postgresql://neondb_owner:dummy@ep-rapid-lab-avry6l1h.c-11.us-east-1.aws.neon.tech/neondb?sslmode=verify-full",
    appUrl:
      "postgresql://stockroom_app:dummy@ep-rapid-lab-avry6l1h.c-11.us-east-1.aws.neon.tech/neondb?sslmode=verify-full",
  },
  production: {
    branchId: "br-delicate-dawn-avtrpoo5",
    host: "ep-lucky-smoke-avhchyeg.c-11.us-east-1.aws.neon.tech",
    ownerUrl:
      "postgresql://neondb_owner:dummy@ep-lucky-smoke-avhchyeg.c-11.us-east-1.aws.neon.tech/neondb?sslmode=verify-full",
    appUrl:
      "postgresql://stockroom_app:dummy@ep-lucky-smoke-avhchyeg.c-11.us-east-1.aws.neon.tech/neondb?sslmode=verify-full",
  },
  unrelatedHost: "ep-unrelated-other-proj.c-11.us-east-1.aws.neon.tech",
  unrelatedOwnerUrl:
    "postgresql://neondb_owner:dummy@ep-unrelated-other-proj.c-11.us-east-1.aws.neon.tech/neondb?sslmode=verify-full",
} as const;

function makeSources(overrides: {
  processEnv?: NodeJS.ProcessEnv;
  devVars?: Record<string, string>;
  ownerVars?: Record<string, string>;
  testVars?: Record<string, string>;
} = {}) {
  return {
    processEnv: overrides.processEnv ?? {},
    devVars: overrides.devVars ?? {
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: EXPECTED.development.appUrl,
    },
    ownerVars: overrides.ownerVars ?? { OWNER_DATABASE_URL: EXPECTED.development.ownerUrl },
    testVars: overrides.testVars ?? {
      TEST_OWNER_DATABASE_URL: EXPECTED.test.ownerUrl,
      TEST_CONNECTOR_DATABASE_URL: EXPECTED.test.appUrl,
    },
  };
}

function makeFakePgClient(options: {
  markerTableExists: boolean;
  markerRole?: string | null;
}) {
  const executedSql: string[] = [];
  const writeSql: string[] = [];

  const client: PgClientLike = {
    on() {
      return this;
    },
    async connect() {},
    async end() {},
    query: (async (sql: string) => {
      const normalized = sql.trim().replace(/\s+/g, " ");
      executedSql.push(normalized);

      if (/information_schema\.tables/i.test(normalized)) {
        return { rows: [{ exists: options.markerTableExists }], rowCount: 1 };
      }
      if (/FROM test_guard\.branch_marker/i.test(normalized)) {
        return {
          rows: options.markerRole ? [{ branch_role: options.markerRole }] : [],
          rowCount: options.markerRole ? 1 : 0,
        };
      }
      writeSql.push(normalized);
      return { rows: [], rowCount: 0 };
    }) as unknown as PgClientLike["query"],
  };

  return { client, executedSql, writeSql };
}

describe("Neon branch-to-endpoint mapping & marker safeguards (offline, synthetic credentials)", () => {
  it("resolves exact trusted pairings for development, test, staging, and production without network calls", () => {
    const devTarget = resolveMigrationTarget([], makeSources());
    expect(devTarget).toMatchObject({
      mode: "development",
      branchId: EXPECTED.development.branchId,
      endpointKey: EXPECTED.development.host,
      database: "neondb",
    });

    const testTarget = resolveMigrationTarget(["--test"], makeSources());
    expect(testTarget).toMatchObject({
      mode: "test",
      branchId: EXPECTED.test.branchId,
      endpointKey: EXPECTED.test.host,
      database: "neondb",
    });

    const stagingTarget = resolveMigrationTarget(
      ["--staging", "--confirm-endpoint", EXPECTED.staging.host],
      makeSources({ processEnv: { OWNER_DATABASE_URL: EXPECTED.staging.ownerUrl } }),
    );
    expect(stagingTarget).toMatchObject({
      mode: "staging",
      branchId: EXPECTED.staging.branchId,
      endpointKey: EXPECTED.staging.host,
      database: "neondb",
    });

    const prodTarget = resolveMigrationTarget(
      ["--production", "--confirm-endpoint", EXPECTED.production.host],
      makeSources({ processEnv: { OWNER_DATABASE_URL: EXPECTED.production.ownerUrl } }),
    );
    expect(prodTarget).toMatchObject({
      mode: "production",
      branchId: EXPECTED.production.branchId,
      endpointKey: EXPECTED.production.host,
      database: "neondb",
    });

    const markerTarget = resolveTestMarkerInitTarget(
      [
        `--confirm-test-branch=${EXPECTED.test.branchId}`,
        "--confirm-endpoint",
        EXPECTED.test.host,
      ],
      makeSources(),
    );
    expect(markerTarget.endpointKey).toBe(EXPECTED.test.host);
    expect(markerTarget.role).toBe("neondb_owner");

    const seedDev = resolveSeedTarget(["--org-id", "org_a"], makeSources());
    expect(seedDev).toMatchObject({
      mode: "development",
      branchId: EXPECTED.development.branchId,
      endpointKey: EXPECTED.development.host,
    });

    const pwdProd = resolveConnectorPasswordTarget(
      ["--prod", "--confirm-endpoint", EXPECTED.production.host],
      makeSources({
        processEnv: {
          OWNER_DATABASE_URL: EXPECTED.production.ownerUrl,
          CONNECTOR_PASSWORD: "synthetic-runtime-password",
        },
      }),
    );
    expect(pwdProd).toMatchObject({
      mode: "production",
      branchId: EXPECTED.production.branchId,
    });
  });

  it("rejects swapped staging and production endpoints before any DB operation", () => {
    expect(() =>
      resolveMigrationTarget(
        ["--staging", "--confirm-endpoint", EXPECTED.production.host],
        makeSources({ processEnv: { OWNER_DATABASE_URL: EXPECTED.production.ownerUrl } }),
      ),
    ).toThrow(EXPECTED.staging.host);

    expect(() =>
      resolveMigrationTarget(
        ["--production", "--confirm-endpoint", EXPECTED.staging.host],
        makeSources({ processEnv: { OWNER_DATABASE_URL: EXPECTED.staging.ownerUrl } }),
      ),
    ).toThrow(EXPECTED.production.host);

    expect(() =>
      resolveMigrationTarget(
        ["--staging", "--confirm-endpoint", EXPECTED.staging.host],
        makeSources({ processEnv: { OWNER_DATABASE_URL: EXPECTED.production.ownerUrl } }),
      ),
    ).toThrow(EXPECTED.staging.host);

    expect(() =>
      resolveConnectorPasswordTarget(
        ["--staging", "--confirm-endpoint", EXPECTED.production.host],
        makeSources({
          processEnv: {
            OWNER_DATABASE_URL: EXPECTED.production.ownerUrl,
            CONNECTOR_PASSWORD: "synthetic-runtime-password",
          },
        }),
      ),
    ).toThrow(EXPECTED.staging.host);
  });

  it("rejects an unrelated Neon hostname even when confirmed twice in URL and --confirm-endpoint", () => {
    expect(() =>
      resolveMigrationTarget(
        ["--staging", "--confirm-endpoint", EXPECTED.unrelatedHost],
        makeSources({ processEnv: { OWNER_DATABASE_URL: EXPECTED.unrelatedOwnerUrl } }),
      ),
    ).toThrow(EXPECTED.staging.host);

    expect(() =>
      resolveMigrationTarget(
        ["--production", "--confirm-endpoint", EXPECTED.unrelatedHost],
        makeSources({ processEnv: { OWNER_DATABASE_URL: EXPECTED.unrelatedOwnerUrl } }),
      ),
    ).toThrow(EXPECTED.production.host);

    expect(() =>
      resolveConnectorPasswordTarget(
        ["--prod", "--confirm-endpoint", EXPECTED.unrelatedHost],
        makeSources({
          processEnv: {
            OWNER_DATABASE_URL: EXPECTED.unrelatedOwnerUrl,
            CONNECTOR_PASSWORD: "synthetic-runtime-password",
          },
        }),
      ),
    ).toThrow(EXPECTED.production.host);
  });

  it("rejects correct test branch ID when paired with a wrong host, and blocks dev/test from using hosted branches", () => {
    expect(() =>
      resolveTestMarkerInitTarget(
        [
          `--confirm-test-branch=${EXPECTED.test.branchId}`,
          "--confirm-endpoint",
          EXPECTED.unrelatedHost,
        ],
        makeSources({
          testVars: { TEST_OWNER_DATABASE_URL: EXPECTED.unrelatedOwnerUrl },
        }),
      ),
    ).toThrow(EXPECTED.test.host);

    // Local dev cannot target staging or production endpoints.
    expect(() =>
      resolveMigrationTarget(
        [],
        makeSources({ ownerVars: { OWNER_DATABASE_URL: EXPECTED.staging.ownerUrl } }),
      ),
    ).toThrow(EXPECTED.development.host);

    expect(() =>
      resolveLocalDevHyperdriveUrl({
        processEnv: {},
        devVars: {
          CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: EXPECTED.production.appUrl,
        },
        testVars: makeSources().testVars,
      }),
    ).toThrow(EXPECTED.development.host);

    // Local test cannot target staging or production endpoints.
    expect(() =>
      resolveMigrationTarget(
        ["--test"],
        makeSources({ testVars: { TEST_OWNER_DATABASE_URL: EXPECTED.production.ownerUrl } }),
      ),
    ).toThrow(EXPECTED.test.host);
  });

  it("rejects misspelled target flags (never falls back to development) and enforces direct vs pooled & SQL roles", () => {
    for (const typo of ["--staigng", "--prodduction", "--tst", "--enterprise"]) {
      expect(() => resolveMigrationTarget([typo], makeSources())).toThrow(/unknown or misspelled/i);
      expect(() => resolveSeedTarget([typo, "--org-id", "org_a"], makeSources())).toThrow(
        /unknown or misspelled/i,
      );
      expect(() => resolveConnectorPasswordTarget([typo], makeSources())).toThrow(
        /unknown or misspelled/i,
      );
    }

    // Owner URL cannot use -pooler or stockroom_app; runtime URL cannot use neondb_owner.
    expect(() =>
      validateStep21NeonUrl(
        `postgresql://neondb_owner:dummy@${EXPECTED.test.pooledHost}/neondb?sslmode=verify-full`,
        { label: "TEST_OWNER", expectedMode: "test", expectedRole: "neondb_owner", requireDirectHost: true },
      ),
    ).toThrow(/direct/i);

    expect(() =>
      validateStep21NeonUrl(EXPECTED.test.appUrl, {
        label: "TEST_OWNER",
        expectedMode: "test",
        expectedRole: "neondb_owner",
        requireDirectHost: true,
      }),
    ).toThrow('role "neondb_owner"');

    expect(() =>
      validateStep21NeonUrl(EXPECTED.development.ownerUrl, {
        label: "DEV_APP",
        expectedMode: "development",
        expectedRole: "stockroom_app",
        requireDirectHost: true,
      }),
    ).toThrow('role "stockroom_app"');

    expect(() =>
      validateStep21NeonUrl(
        `postgresql://neondb_owner:dummy@${EXPECTED.test.host}/other_db?sslmode=verify-full`,
        { label: "TEST_OWNER", expectedMode: "test", expectedRole: "neondb_owner" },
      ),
    ).toThrow('database "other_db" instead of "neondb"');
  });

  it("validates normal Vitest and CI test endpoint paths with synthetic inputs", () => {
    const localResolved = resolveLiveTestDatabaseUrls(makeSources());
    expect(localResolved.ownerUrl).toContain(EXPECTED.test.host);
    expect(localResolved.connectorUrl).toContain(EXPECTED.test.host);

    // Local Vitest refuses if TEST_OWNER_DATABASE_URL uses staging or dev endpoint.
    expect(() =>
      resolveLiveTestDatabaseUrls(
        makeSources({
          testVars: {
            TEST_OWNER_DATABASE_URL: EXPECTED.staging.ownerUrl,
            TEST_CONNECTOR_DATABASE_URL: EXPECTED.test.appUrl,
          },
        }),
      ),
    ).toThrow(EXPECTED.test.host);

    // CI verification allows -pooler on TEST_CONNECTOR_DATABASE_URL when endpoint matches trusted test host.
    const ciEndpoints = verifyCiTestEndpoints(
      {
        TEST_CONNECTOR_DATABASE_URL: EXPECTED.test.appPooledUrl,
        TEST_OWNER_DATABASE_URL: EXPECTED.test.ownerUrl,
      },
      `${EXPECTED.development.host},${EXPECTED.staging.host},${EXPECTED.production.host}`,
    );
    expect(ciEndpoints.ownerUrl).toContain(EXPECTED.test.host);

    const ciRuntimeResolved = resolveLiveTestDatabaseUrls({
      processEnv: {
        STOCKROOM_TEST_CI: "1",
        TEST_CONNECTOR_DATABASE_URL: EXPECTED.test.appUrl,
        TEST_OWNER_DATABASE_URL: EXPECTED.test.ownerUrl,
        TEST_FORBIDDEN_DEV_HOSTS: `${EXPECTED.development.host},${EXPECTED.staging.host}`,
      },
      devVars: {},
      ownerVars: {},
      testVars: {},
    });
    expect(ciRuntimeResolved.connectorUrl).toContain(EXPECTED.test.host);
  });

  it("refuses --test migrations and seeds with zero writes when test_guard.branch_marker is missing or wrong", async () => {
    const missing = makeFakePgClient({ markerTableExists: false });
    const runSpy = vi.fn();
    await expect(
      executeGuardedMigrations(
        missing.client,
        { mode: "test", database: "neondb", label: "shared (test neondb)" },
        "db/migrations",
        runSpy,
      ),
    ).rejects.toThrow("missing test_guard.branch_marker");
    expect(runSpy).not.toHaveBeenCalled();
    expect(missing.writeSql).toEqual([]);
    expect(missing.executedSql).toHaveLength(1);

    const wrong = makeFakePgClient({
      markerTableExists: true,
      markerRole: "wrong_marker",
    });
    await expect(
      executeGuardedMigrations(
        wrong.client,
        { mode: "test", database: "neondb", label: "shared (test neondb)" },
        "db/migrations",
        runSpy,
      ),
    ).rejects.toThrow("missing test_guard.branch_marker");
    expect(runSpy).not.toHaveBeenCalled();
    expect(wrong.writeSql).toEqual([]);

    const valid = makeFakePgClient({
      markerTableExists: true,
      markerRole: "vitest_test_branch",
    });
    runSpy.mockResolvedValueOnce({ applied: ["0001.sql"], skipped: [] });
    const ok = await executeGuardedMigrations(
      valid.client,
      { mode: "test", database: "neondb", label: "shared (test neondb)" },
      "db/migrations",
      runSpy,
    );
    expect(ok.applied).toEqual(["0001.sql"]);
    expect(runSpy).toHaveBeenCalledTimes(1);

    const seedMissing = makeFakePgClient({ markerTableExists: false });
    const seedSpy = vi.fn();
    await expect(
      executeGuardedSeed(
        seedMissing.client,
        { mode: "test", database: "neondb", orgId: "org_a" },
        seedSpy,
      ),
    ).rejects.toThrow("missing test_guard.branch_marker");
    expect(seedSpy).not.toHaveBeenCalled();
    expect(seedMissing.writeSql).toEqual([]);
  });
});
