import { assertIsolatedTestBranchUrl } from "./env.ts";
import {
  NEON_HOST_RE,
  STEP21_NEON_BRANCHES,
  STEP21_NEON_CONNECTOR_ROLE,
  STEP21_NEON_DATABASE,
  STEP21_NEON_OWNER_ROLE,
  validateStep21NeonUrl,
} from "./neon-targets.ts";

export function verifyCiTestEndpoints(
  candidates: Record<string, string>,
  forbiddenHosts: string | undefined,
): { connectorUrl: string; ownerUrl: string } {
  const hosts = (forbiddenHosts ?? "")
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
  if (!hosts.length || hosts.some((host) => !NEON_HOST_RE.test(host))) {
    throw new Error(
      "Set TEST_FORBIDDEN_DEV_HOSTS to the comma-separated Neon dev/staging/production endpoint hostnames.",
    );
  }
  const forbidden = [
    ...hosts.map((host) => "postgresql://" + host),
    `postgresql://${STEP21_NEON_BRANCHES.development.endpoint}`,
    `postgresql://${STEP21_NEON_BRANCHES.staging.endpoint}`,
    `postgresql://${STEP21_NEON_BRANCHES.production.endpoint}`,
  ];

  const connector = validateStep21NeonUrl(
    candidates.TEST_CONNECTOR_DATABASE_URL ?? "",
    {
      label: "TEST_CONNECTOR_DATABASE_URL",
      expectedMode: "test",
      expectedRole: STEP21_NEON_CONNECTOR_ROLE,
      requireDirectHost: false,
      expectedDatabase: STEP21_NEON_DATABASE,
    },
  );
  const owner = validateStep21NeonUrl(
    candidates.TEST_OWNER_DATABASE_URL ?? "",
    {
      label: "TEST_OWNER_DATABASE_URL",
      expectedMode: "test",
      expectedRole: STEP21_NEON_OWNER_ROLE,
      requireDirectHost: true,
      expectedDatabase: STEP21_NEON_DATABASE,
    },
  );

  assertIsolatedTestBranchUrl(
    connector.normalizedUrl,
    forbidden,
    "TEST_CONNECTOR_DATABASE_URL",
  );
  assertIsolatedTestBranchUrl(
    owner.normalizedUrl,
    forbidden,
    "TEST_OWNER_DATABASE_URL",
  );

  if (connector.endpointKey !== owner.endpointKey || connector.database !== owner.database) {
    throw new Error(
      "Connector and owner URLs must identify the same isolated Neon endpoint and database.",
    );
  }

  return {
    connectorUrl: connector.normalizedUrl,
    ownerUrl: owner.normalizedUrl,
  };
}

/**
 * Resolves and validates live Vitest database URLs (both local and `STOCKROOM_TEST_CI=1`)
 * against Step 21's trusted `test` branch endpoint, roles (`stockroom_app` vs `neondb_owner`),
 * direct connection requirement, and isolation from dev/staging/production.
 */
export function resolveLiveTestDatabaseUrls(sources: {
  processEnv: NodeJS.ProcessEnv;
  testVars: Record<string, string>;
  devVars: Record<string, string>;
  ownerVars: Record<string, string>;
}): { connectorUrl: string; ownerUrl: string } {
  const ci = sources.processEnv.STOCKROOM_TEST_CI === "1";
  const testFileVars = ci ? {} : sources.testVars;
  const connectorRaw =
    sources.processEnv.TEST_CONNECTOR_DATABASE_URL?.trim() ||
    testFileVars.TEST_CONNECTOR_DATABASE_URL?.trim() ||
    "";
  const ownerRaw =
    sources.processEnv.TEST_OWNER_DATABASE_URL?.trim() ||
    testFileVars.TEST_OWNER_DATABASE_URL?.trim() ||
    "";

  if (!connectorRaw || !ownerRaw) {
    throw new Error(
      "TEST_CONNECTOR_DATABASE_URL and TEST_OWNER_DATABASE_URL are required in .dev.vars.test (git-ignored) before running Vitest.",
    );
  }

  if (ci) {
    const verified = verifyCiTestEndpoints(
      {
        TEST_CONNECTOR_DATABASE_URL: connectorRaw,
        TEST_OWNER_DATABASE_URL: ownerRaw,
      },
      sources.processEnv.TEST_FORBIDDEN_DEV_HOSTS,
    );
    // Live Vitest runtime connects via direct Hyperdrive local URLs as well.
    validateStep21NeonUrl(verified.connectorUrl, {
      label: "TEST_CONNECTOR_DATABASE_URL",
      expectedMode: "test",
      expectedRole: STEP21_NEON_CONNECTOR_ROLE,
      requireDirectHost: true,
      expectedDatabase: STEP21_NEON_DATABASE,
    });
    return verified;
  }

  const connector = validateStep21NeonUrl(connectorRaw, {
    label: "TEST_CONNECTOR_DATABASE_URL",
    expectedMode: "test",
    expectedRole: STEP21_NEON_CONNECTOR_ROLE,
    requireDirectHost: true,
    expectedDatabase: STEP21_NEON_DATABASE,
  });
  const owner = validateStep21NeonUrl(ownerRaw, {
    label: "TEST_OWNER_DATABASE_URL",
    expectedMode: "test",
    expectedRole: STEP21_NEON_OWNER_ROLE,
    requireDirectHost: true,
    expectedDatabase: STEP21_NEON_DATABASE,
  });

  const nonTestRefs = [
    `postgresql://${STEP21_NEON_BRANCHES.development.endpoint}`,
    `postgresql://${STEP21_NEON_BRANCHES.staging.endpoint}`,
    `postgresql://${STEP21_NEON_BRANCHES.production.endpoint}`,
    ...(sources.ownerVars.OWNER_DATABASE_URL?.trim()
      ? [sources.ownerVars.OWNER_DATABASE_URL.trim()]
      : []),
    ...(sources.devVars.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE?.trim()
      ? [sources.devVars.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE.trim()]
      : []),
  ];

  assertIsolatedTestBranchUrl(
    connector.normalizedUrl,
    nonTestRefs,
    "TEST_CONNECTOR_DATABASE_URL",
  );
  assertIsolatedTestBranchUrl(
    owner.normalizedUrl,
    nonTestRefs,
    "TEST_OWNER_DATABASE_URL",
  );

  return {
    connectorUrl: connector.normalizedUrl,
    ownerUrl: owner.normalizedUrl,
  };
}
