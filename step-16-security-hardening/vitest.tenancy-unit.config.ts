import { builtinModules } from "node:module";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const PLACEHOLDER_HYPERDRIVE_URL =
  "postgresql://stockroom_app:placeholder@127.0.0.1:5432";

/**
 * Offline Workers-runtime + D1 unit test config for GitHub Actions CI (`npm run test:tenancy-unit`).
 * Runs `test/tenancy/unit.test.ts` without requiring `.dev.vars.test` or a live Neon database.
 */
export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE =
    `${PLACEHOLDER_HYPERDRIVE_URL}/neondb`;
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE =
    `${PLACEHOLDER_HYPERDRIVE_URL}/stockroom_enterprise`;

  return {
    test: {
      include: [
        "test/tenancy/unit.test.ts",
        "test/durable-objects/**/*.test.ts",
        // Step 16 offline security proofs (D1 + Durable Objects only, no Neon):
        // token audiences/scopes, audit lines, clear_draft confirmations.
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
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          hyperdrives: {
            HYPERDRIVE: `${PLACEHOLDER_HYPERDRIVE_URL}/neondb`,
            HYPERDRIVE_ENTERPRISE: `${PLACEHOLDER_HYPERDRIVE_URL}/stockroom_enterprise`,
          },
          bindings: {
            TEST_MIGRATIONS: migrations,
            BETTER_AUTH_SECRET:
              "vitest-only-test-secret-must-be-at-least-32-chars",
            // Step 16 test-only HMAC key for confirmation state (never a real secret).
            REQUEST_STATE_HMAC_SECRET:
              "vitest-only-request-state-secret-at-least-32-chars",
            BETTER_AUTH_URL: "",
          },
        },
      }),
    ],
  };
});
