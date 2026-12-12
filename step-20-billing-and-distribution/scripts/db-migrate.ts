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

interface MigrationTarget {
  label: string;
  url: string;
  source: string;
  useTest: boolean;
}

function resolveTargets(): MigrationTarget[] {
  const args = process.argv.slice(2);
  const useTest = args.includes("--test");
  const useAll = args.includes("--all");
  const useEnterpriseOnly = args.includes("--enterprise");

  if (useAll && useEnterpriseOnly) {
    throw new Error("Pass either --all or --enterprise, not both.");
  }

  const targets: MigrationTarget[] = [];

  if (useTest) {
    const testEnv = parseEnvFile(resolve(".dev.vars.test"));
    const devEnv = parseEnvFile(resolve(".dev.vars"));
    const ownerEnv = parseEnvFile(resolve(".dev.vars.owner"));
    const devGuardUrls = [
      ownerEnv.OWNER_DATABASE_URL,
      ownerEnv.OWNER_ENTERPRISE_DATABASE_URL,
      devEnv.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE,
      devEnv.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE,
    ];

    if (!useEnterpriseOnly) {
      const sharedUrl =
        process.env.TEST_OWNER_DATABASE_URL?.trim() ||
        testEnv.TEST_OWNER_DATABASE_URL?.trim() ||
        "";
      if (!sharedUrl) {
        throw new Error(
          "TEST_OWNER_DATABASE_URL is not set in environment or .dev.vars.test.",
        );
      }
      assertIsolatedTestBranchUrl(
        sharedUrl,
        devGuardUrls,
        "TEST_OWNER_DATABASE_URL",
      );
      targets.push({
        label: "shared (test neondb)",
        url: sharedUrl,
        source: ".dev.vars.test (test branch shared owner)",
        useTest: true,
      });
    }

    if (useAll || useEnterpriseOnly) {
      const entUrl =
        process.env.TEST_ENTERPRISE_OWNER_DATABASE_URL?.trim() ||
        testEnv.TEST_ENTERPRISE_OWNER_DATABASE_URL?.trim() ||
        "";
      if (!entUrl) {
        throw new Error(
          "TEST_ENTERPRISE_OWNER_DATABASE_URL is not set in environment or .dev.vars.test.",
        );
      }
      assertIsolatedTestBranchUrl(
        entUrl,
        devGuardUrls,
        "TEST_ENTERPRISE_OWNER_DATABASE_URL",
      );
      targets.push({
        label: "enterprise (test stockroom_enterprise)",
        url: entUrl,
        source: ".dev.vars.test (test branch enterprise owner)",
        useTest: true,
      });
    }

    return targets;
  }

  const ownerEnv = parseEnvFile(resolve(".dev.vars.owner"));

  if (!useEnterpriseOnly) {
    const sharedFromEnv = process.env.OWNER_DATABASE_URL?.trim();
    const sharedUrl = sharedFromEnv || ownerEnv.OWNER_DATABASE_URL?.trim() || "";
    if (!sharedUrl) {
      throw new Error(
        "OWNER_DATABASE_URL is not set in environment or .dev.vars.owner.",
      );
    }
    targets.push({
      label: "shared (neondb)",
      url: sharedUrl,
      source: sharedFromEnv
        ? "OWNER_DATABASE_URL env"
        : ".dev.vars.owner (dev branch shared owner)",
      useTest: false,
    });
  }

  if (useAll || useEnterpriseOnly) {
    const entFromEnv = process.env.OWNER_ENTERPRISE_DATABASE_URL?.trim();
    const entUrl =
      entFromEnv || ownerEnv.OWNER_ENTERPRISE_DATABASE_URL?.trim() || "";
    if (!entUrl) {
      throw new Error(
        "OWNER_ENTERPRISE_DATABASE_URL is not set in environment or .dev.vars.owner.",
      );
    }
    targets.push({
      label: "enterprise (stockroom_enterprise)",
      url: entUrl,
      source: entFromEnv
        ? "OWNER_ENTERPRISE_DATABASE_URL env"
        : ".dev.vars.owner (dev branch enterprise owner)",
      useTest: false,
    });
  }

  return targets;
}

async function main() {
  const targets = resolveTargets();
  const migrationsDir = resolve("db/migrations");

  for (const target of targets) {
    const normalizedUrl = normalizeDatabaseUrl(target.url, {
      forWorkersRuntime: false,
    });
    const parsed = new URL(normalizedUrl);
    const host = parsed.hostname;
    const dbName = parsed.pathname.replace(/^\//, "") || "unknown";

    console.log(
      `Running Neon migrations for ${target.label} from ${target.source} (${host}/${dbName})...`,
    );
    const result = await withDirectPgClient(
      normalizedUrl,
      async (client) => {
        if (!target.useTest && (await hasTestBranchMarker(client))) {
          throw new Error(
            `Safety abort: target database (${dbName}) carries test_guard.branch_marker; pass --test to migrate the Neon test branch instead of running without --test.`,
          );
        }
        const migrationResult = await runMigrations(client, migrationsDir);
        if (target.useTest) {
          await ensureTestBranchMarker(client);
        }
        return migrationResult;
      },
      { forWorkersRuntime: false },
    );

    console.log(
      `[${target.label}] Migrations complete. Applied: ${result.applied.length} [${result.applied.join(", ") || "none"}], Skipped (already applied): ${result.skipped.length}.${target.useTest ? " Test branch guard marker verified." : ""}`,
    );
  }
}

main().catch((error) => {
  console.error(`db:migrate failed: ${sanitizeDbError(error)}`);
  process.exitCode = 1;
});
