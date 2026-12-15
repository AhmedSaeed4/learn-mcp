import { builtinModules } from "node:module";
import { resolve } from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { parseEnvFile } from "./scripts/env.ts";
import { withDirectPgClient } from "./src/db/client.ts";
import { resolveLiveTestDatabaseUrls } from "./scripts/ci-test-endpoints.ts";
import { assertTestBranchMarker } from "./test/neon-guard.ts";
import { loadWorkerConfigProjection } from "./test/worker-config.ts";

// Live connector only. The longest observed remote case took 368 seconds.
const LIVE_INTEGRATION_TIMEOUT_MS = 600_000;
const LIVE_HOOK_TIMEOUT_MS = 180_000;

function resolveTestDatabaseUrls(): {
  connectorUrl: string;
  ownerUrl: string;
} {
  return resolveLiveTestDatabaseUrls({
    processEnv: process.env,
    testVars: parseEnvFile(resolve(".dev.vars.test")),
    devVars: parseEnvFile(resolve(".dev.vars")),
    ownerVars: parseEnvFile(resolve(".dev.vars.owner")),
  });
}

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  const { connectorUrl, ownerUrl } = resolveTestDatabaseUrls();
  if (process.env.STOCKROOM_TEST_CI === "1") {
    for (const [label, url] of Object.entries({ connectorUrl, ownerUrl })) {
      await withDirectPgClient(url, (client) => assertTestBranchMarker(client, label), {
        forWorkersRuntime: false,
      });
    }
  }
  const workerConfigJson = JSON.stringify(await loadWorkerConfigProjection("test"));

  return {
    // This config supplies test-only bindings explicitly after checking branch isolation.
    mode: "test",
    envDir: false as const,
    test: {
      // Node/jsdom and isolated Workers suites run as independent prerequisite jobs.
      include: [
        "test/index.test.ts", "test/inventory/inventory-neon.test.ts",
        "test/tenancy/cross-tenant.test.ts", "test/security/confirmations.test.ts",
        "test/security/injection.test.ts",
      ],
      setupFiles: ["./test/apply-migrations.ts"],
      fileParallelism: false,
      testTimeout: LIVE_INTEGRATION_TIMEOUT_MS,
      hookTimeout: LIVE_HOOK_TIMEOUT_MS,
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
          },
          bindings: {
            TEST_MIGRATIONS: migrations,
            BETTER_AUTH_SECRET:
              "vitest-only-test-secret-must-be-at-least-32-chars",
            REQUEST_STATE_HMAC_SECRET:
              "vitest-only-request-state-secret-at-least-32-chars",
            BETTER_AUTH_URL: "",
            TEST_OWNER_DATABASE_URL: ownerUrl,
            TEST_CONNECTOR_DATABASE_URL: connectorUrl,
            TEST_WORKER_CONFIG_JSON: workerConfigJson,
          },
        },
      }),
    ],
  };
});
