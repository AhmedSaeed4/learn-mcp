import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { resolve } from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { assertIsolatedTestBranchUrl, parseEnvFile } from "./scripts/env.ts";
import { normalizeDatabaseUrl } from "./src/db/client.ts";

function resolveTestDatabaseUrls(): {
  connectorUrl: string;
  ownerUrl: string;
} {
  const testFileVars = parseEnvFile(resolve(".dev.vars.test"));
  const connectorRaw =
    process.env.TEST_CONNECTOR_DATABASE_URL?.trim() ||
    testFileVars.TEST_CONNECTOR_DATABASE_URL?.trim() ||
    "";
  const ownerRaw =
    process.env.TEST_OWNER_DATABASE_URL?.trim() ||
    testFileVars.TEST_OWNER_DATABASE_URL?.trim() ||
    "";

  if (!connectorRaw || !ownerRaw) {
    throw new Error(
      "TEST_CONNECTOR_DATABASE_URL and TEST_OWNER_DATABASE_URL are required in .dev.vars.test (git-ignored) before running Vitest.",
    );
  }

  const devVars = parseEnvFile(resolve(".dev.vars"));
  const ownerVars = parseEnvFile(resolve(".dev.vars.owner"));
  const devUrls = [
    ownerVars.OWNER_DATABASE_URL,
    devVars.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE,
  ];
  assertIsolatedTestBranchUrl(
    connectorRaw,
    devUrls,
    "TEST_CONNECTOR_DATABASE_URL",
  );
  assertIsolatedTestBranchUrl(ownerRaw, devUrls, "TEST_OWNER_DATABASE_URL");

  return {
    connectorUrl: normalizeDatabaseUrl(connectorRaw, {
      forWorkersRuntime: false,
      requireDirectHost: true,
    }),
    ownerUrl: normalizeDatabaseUrl(ownerRaw, {
      forWorkersRuntime: false,
      requireDirectHost: true,
    }),
  };
}

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  const { connectorUrl, ownerUrl } = resolveTestDatabaseUrls();
  const wranglerConfigJson = readFileSync(resolve("wrangler.jsonc"), "utf8");

  // Required by Wrangler/Vitest pool's applyHyperdriveEnvVars before merging miniflare.hyperdrives.
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE =
    connectorUrl;

  return {
    test: {
      setupFiles: ["./test/apply-migrations.ts"],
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
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          hyperdrives: {
            HYPERDRIVE: connectorUrl,
          },
          bindings: {
            TEST_MIGRATIONS: migrations,
            BETTER_AUTH_SECRET:
              "vitest-only-test-secret-must-be-at-least-32-chars",
            BETTER_AUTH_URL: "",
            TEST_OWNER_DATABASE_URL: ownerUrl,
            TEST_WRANGLER_CONFIG_JSON: wranglerConfigJson,
          },
        },
      }),
    ],
  };
});
