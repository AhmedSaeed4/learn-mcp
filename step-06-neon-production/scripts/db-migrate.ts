import { resolve } from "node:path";
import {
  normalizeDatabaseUrl,
  sanitizeDbError,
  withDirectPgClient,
} from "../src/db/client.ts";
import { runMigrations } from "../src/db/migrate.ts";
import {
  ensureTestBranchMarker,
  hasTestBranchMarker,
} from "../test/neon-guard.ts";
import { assertIsolatedTestBranchUrl, parseEnvFile } from "./env.ts";

function resolveTargetDatabaseUrl(): {
  url: string;
  source: string;
  useTest: boolean;
} {
  const args = process.argv.slice(2);
  const useTest = args.includes("--test");

  if (useTest) {
    const testEnv = parseEnvFile(resolve(".dev.vars.test"));
    const testUrl =
      process.env.TEST_OWNER_DATABASE_URL?.trim() ||
      testEnv.TEST_OWNER_DATABASE_URL?.trim() ||
      "";
    if (!testUrl) {
      throw new Error(
        "TEST_OWNER_DATABASE_URL is not set in environment or .dev.vars.test.",
      );
    }
    const devEnv = parseEnvFile(resolve(".dev.vars"));
    const ownerEnv = parseEnvFile(resolve(".dev.vars.owner"));
    assertIsolatedTestBranchUrl(
      testUrl,
      [
        ownerEnv.OWNER_DATABASE_URL,
        devEnv.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE,
      ],
      "TEST_OWNER_DATABASE_URL",
    );
    return {
      url: testUrl,
      source: ".dev.vars.test (test branch owner)",
      useTest: true,
    };
  }

  const fromEnv = process.env.OWNER_DATABASE_URL?.trim();
  if (fromEnv) {
    return { url: fromEnv, source: "OWNER_DATABASE_URL env", useTest: false };
  }

  const ownerEnv = parseEnvFile(resolve(".dev.vars.owner"));
  const devUrl = ownerEnv.OWNER_DATABASE_URL?.trim() ?? "";
  if (!devUrl) {
    throw new Error(
      "OWNER_DATABASE_URL is not set in environment or .dev.vars.owner.",
    );
  }
  return {
    url: devUrl,
    source: ".dev.vars.owner (dev branch owner)",
    useTest: false,
  };
}

async function main() {
  const { url, source, useTest } = resolveTargetDatabaseUrl();
  const normalizedUrl = normalizeDatabaseUrl(url, { forWorkersRuntime: false });
  const host = new URL(normalizedUrl).hostname;
  const migrationsDir = resolve("db/migrations");

  console.log(`Running Neon migrations from ${source} (${host})...`);
  const result = await withDirectPgClient(
    normalizedUrl,
    async (client) => {
      if (!useTest && (await hasTestBranchMarker(client))) {
        throw new Error(
          "Safety abort: target database carries test_guard.branch_marker; pass --test to migrate the Neon test branch instead of running without --test.",
        );
      }
      const migrationResult = await runMigrations(client, migrationsDir);
      if (useTest) {
        await ensureTestBranchMarker(client);
      }
      return migrationResult;
    },
    { forWorkersRuntime: false },
  );

  console.log(
    `Migrations complete. Applied: ${result.applied.length} [${result.applied.join(", ") || "none"}], Skipped (already applied): ${result.skipped.length}.${useTest ? " Test branch guard marker verified." : ""}`,
  );
}

main().catch((error) => {
  console.error(`db:migrate failed: ${sanitizeDbError(error)}`);
  process.exitCode = 1;
});
