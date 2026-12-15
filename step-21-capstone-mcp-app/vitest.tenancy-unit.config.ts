import { builtinModules } from "node:module";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const PLACEHOLDER_HYPERDRIVE_URL =
  "postgresql://stockroom_app:placeholder@127.0.0.1:5432";

/**
 * Offline Workers-runtime + D1 unit test config (`npm run test:tenancy-unit`).
 * Runs without requiring `.dev.vars.test` or a live Neon database.
 */
export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    mode: "test",
    envDir: false as const,
    test: {
      include: [
        "test/tenancy/unit.test.ts",
        "test/security/staging-mail-offline.test.ts",
        "test/tenancy/authenticated-offline.test.ts",
        "test/inventory/inventory-tools-offline.test.ts",
        "test/inventory/csv-queues-offline.test.ts",
        "test/inventory/workflows-offline.test.ts",
        "test/telemetry/queues.test.ts",
        "test/durable-objects/user-state.test.ts",
        "test/security/codec-workers.test.ts",
        "test/security/tokens-scopes.test.ts",
        "test/security/audit.test.ts",
        "test/security/confirmations-offline.test.ts",
      ],
      setupFiles: ["./test/apply-d1-migrations-only.ts"],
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
            HYPERDRIVE: `${PLACEHOLDER_HYPERDRIVE_URL}/neondb`,
          },
          bindings: {
            TEST_MIGRATIONS: migrations,
            BETTER_AUTH_SECRET:
              "vitest-only-test-secret-must-be-at-least-32-chars",
            REQUEST_STATE_HMAC_SECRET:
              "vitest-only-request-state-secret-at-least-32-chars",
            BETTER_AUTH_URL: "",
          },
        },
      }),
    ],
  };
});
