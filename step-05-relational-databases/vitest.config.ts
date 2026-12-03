import { builtinModules } from "node:module";
import { resolve } from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { assertIsolatedTestBranchUrl, parseEnvFile } from "./scripts/env.ts";

function resolveIsolatedTestDatabaseUrl(): string {
  const testFileVars = parseEnvFile(resolve(".dev.vars.test"));
  const testUrl =
    process.env.TEST_DATABASE_URL?.trim() ||
    testFileVars.TEST_DATABASE_URL?.trim() ||
    "";

  if (!testUrl) {
    throw new Error(
      "TEST_DATABASE_URL is missing. Put your Neon 'test' branch URL in .dev.vars.test (git-ignored) before running Vitest.",
    );
  }

  const devVars = parseEnvFile(resolve(".dev.vars"));
  assertIsolatedTestBranchUrl(testUrl, devVars.DATABASE_URL);

  return testUrl;
}

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  const testDatabaseUrl = resolveIsolatedTestDatabaseUrl();

  return {
    test: {
      setupFiles: ["./test/apply-migrations.ts"],
      testTimeout: 25_000,
      hookTimeout: 25_000,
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
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Test-only overrides for hermetic Vitest runs (overrides local .dev.vars cleanly).
            BETTER_AUTH_SECRET:
              "vitest-only-test-secret-must-be-at-least-32-chars",
            BETTER_AUTH_URL: "",
            DATABASE_URL: testDatabaseUrl,
          },
        },
      }),
    ],
  };
});
