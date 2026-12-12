import { builtinModules } from "node:module";
import { resolve } from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { configDefaults, defineConfig } from "vitest/config";
import { assertIsolatedTestBranchUrl, parseEnvFile } from "./scripts/env.ts";
import { normalizeDatabaseUrl, withDirectPgClient } from "./src/db/client.ts";
import { verifyCiTestEndpoints } from "./scripts/ci-test-endpoints.ts";
import { assertTestBranchMarker } from "./test/neon-guard.ts";
import { loadWorkerConfigProjection } from "./test/worker-config.ts";

function resolveTestDatabaseUrls(): {
  connectorUrl: string;
  ownerUrl: string;
  enterpriseConnectorUrl: string;
  enterpriseOwnerUrl: string;
} {
  const ci = process.env.STOCKROOM_TEST_CI === "1";
  const testFileVars = ci ? {} : parseEnvFile(resolve(".dev.vars.test"));
  const connectorRaw =
    process.env.TEST_CONNECTOR_DATABASE_URL?.trim() ||
    testFileVars.TEST_CONNECTOR_DATABASE_URL?.trim() ||
    "";
  const ownerRaw =
    process.env.TEST_OWNER_DATABASE_URL?.trim() ||
    testFileVars.TEST_OWNER_DATABASE_URL?.trim() ||
    "";
  const entConnectorRaw =
    process.env.TEST_ENTERPRISE_CONNECTOR_DATABASE_URL?.trim() ||
    testFileVars.TEST_ENTERPRISE_CONNECTOR_DATABASE_URL?.trim() ||
    "";
  const entOwnerRaw =
    process.env.TEST_ENTERPRISE_OWNER_DATABASE_URL?.trim() ||
    testFileVars.TEST_ENTERPRISE_OWNER_DATABASE_URL?.trim() ||
    "";

  if (!connectorRaw || !ownerRaw || !entConnectorRaw || !entOwnerRaw) {
    throw new Error(
      "TEST_CONNECTOR_DATABASE_URL, TEST_OWNER_DATABASE_URL, TEST_ENTERPRISE_CONNECTOR_DATABASE_URL, and TEST_ENTERPRISE_OWNER_DATABASE_URL are required in .dev.vars.test (git-ignored) before running Vitest.",
    );
  }

  const candidates = {
    TEST_CONNECTOR_DATABASE_URL: connectorRaw,
    TEST_OWNER_DATABASE_URL: ownerRaw,
    TEST_ENTERPRISE_CONNECTOR_DATABASE_URL: entConnectorRaw,
    TEST_ENTERPRISE_OWNER_DATABASE_URL: entOwnerRaw,
  };
  if (ci) {
    verifyCiTestEndpoints(candidates, process.env.TEST_FORBIDDEN_DEV_HOSTS);
  } else {
    const devVars = parseEnvFile(resolve(".dev.vars"));
    const ownerVars = parseEnvFile(resolve(".dev.vars.owner"));
    const devUrls = [
      ownerVars.OWNER_DATABASE_URL,
      ownerVars.OWNER_ENTERPRISE_DATABASE_URL,
      devVars.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE,
      devVars.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE,
    ];
    for (const [name, url] of Object.entries(candidates)) assertIsolatedTestBranchUrl(url, devUrls, name);
  }

  return {
    connectorUrl: normalizeDatabaseUrl(connectorRaw, {
      forWorkersRuntime: false,
      requireDirectHost: true,
    }),
    ownerUrl: normalizeDatabaseUrl(ownerRaw, {
      forWorkersRuntime: false,
      requireDirectHost: true,
    }),
    enterpriseConnectorUrl: normalizeDatabaseUrl(entConnectorRaw, {
      forWorkersRuntime: false,
      requireDirectHost: true,
    }),
    enterpriseOwnerUrl: normalizeDatabaseUrl(entOwnerRaw, {
      forWorkersRuntime: false,
      requireDirectHost: true,
    }),
  };
}

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  const {
    connectorUrl,
    ownerUrl,
    enterpriseConnectorUrl,
    enterpriseOwnerUrl,
  } = resolveTestDatabaseUrls();
  if (process.env.STOCKROOM_TEST_CI === "1") {
    for (const [label, url] of Object.entries({ connectorUrl, ownerUrl, enterpriseConnectorUrl, enterpriseOwnerUrl })) {
      await withDirectPgClient(url, (client) => assertTestBranchMarker(client, label), { forWorkersRuntime: false });
    }
  }
  const workerConfigJson = JSON.stringify(await loadWorkerConfigProjection("test"));

  return {
    // This config supplies test-only bindings explicitly after checking branch isolation.
    mode: "test",
    envDir: false as const,
    test: {
      exclude: [...configDefaults.exclude, "test/worker-config.test.ts", "test/dashboard/**"],
      setupFiles: ["./test/apply-migrations.ts"],
      fileParallelism: false,
      testTimeout: 30_000,
      hookTimeout: 30_000,
      deps: {
        optimizer: {
          ssr: {
            enabled: true,
            include: ["pg", "pg-cloudflare"],
            rolldownOptions: {
              external: [
                ...builtinModules,
                /^node:/,
                /^cloudflare:/,
                "pg-native",
              ],
            },
          },
        },
      },
    },
    plugins: [
      cloudflareTest({
        remoteBindings: false,
        config: true,
        miniflare: {
          hyperdrives: {
            HYPERDRIVE: connectorUrl,
            HYPERDRIVE_ENTERPRISE: enterpriseConnectorUrl,
          },
          bindings: {
            TEST_MIGRATIONS: migrations,
            BETTER_AUTH_SECRET:
              "vitest-only-test-secret-must-be-at-least-32-chars",
            // Step 16 test-only HMAC key for confirmation state (never a real secret).
            REQUEST_STATE_HMAC_SECRET:
              "vitest-only-request-state-secret-at-least-32-chars",
            BETTER_AUTH_URL: "",
            USE_TEST_EMBEDDER: "true",
            TEST_OWNER_DATABASE_URL: ownerUrl,
            TEST_ENTERPRISE_OWNER_DATABASE_URL: enterpriseOwnerUrl,
            // Real connector URLs (no local Hyperdrive proxy), for tests that must
            // exercise row-level security as the least-privilege role itself.
            TEST_CONNECTOR_DATABASE_URL: connectorUrl,
            TEST_ENTERPRISE_CONNECTOR_DATABASE_URL: enterpriseConnectorUrl,
            TEST_WORKER_CONFIG_JSON: workerConfigJson,
          },
        },
      }),
    ],
  };
});
