import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type PgClientLike,
  sanitizeDbError,
  withDirectPgClient,
} from "../src/db/client.ts";
import { type MigrationResult, runMigrations } from "../src/db/migrate.ts";
import {
  assertTestBranchMarker,
  hasTestBranchMarker,
} from "../test/neon-guard.ts";
import {
  assertIsolatedTestBranchUrl,
  extractNeonEndpointKey,
  parseEnvFile,
} from "./env.ts";
import {
  assertOnlyAllowedFlags,
  type NeonTargetMode,
  STEP21_NEON_BRANCHES,
  STEP21_NEON_CONNECTOR_ROLE,
  STEP21_NEON_DATABASE,
  STEP21_NEON_OWNER_ROLE,
  validateStep21NeonUrl,
} from "./neon-targets.ts";

export interface MigrationTarget {
  mode: NeonTargetMode;
  branchId: string;
  label: string;
  url: string;
  endpointKey: string;
  database: string;
  source: string;
}

export interface TargetEnvSources {
  processEnv: NodeJS.ProcessEnv;
  devVars: Record<string, string>;
  ownerVars: Record<string, string>;
  testVars: Record<string, string>;
}

function getArgValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx !== -1) {
    const next = args[idx + 1]?.trim();
    return next && !next.startsWith("-") ? next : undefined;
  }
  const prefixed = args.find((a) => a.startsWith(`${flag}=`));
  return prefixed ? prefixed.slice(flag.length + 1).trim() : undefined;
}

/**
 * Resolves and validates the Neon migration target against the trusted Step 21
 * branch-to-endpoint mapping BEFORE opening any Postgres socket:
 * - rejects unknown/misspelled target flags
 * - default (no flag): strictly `development` (`br-small-silence-av9zzgej`) from `.dev.vars.owner`
 * - `--test`: strictly `test` (`br-floral-pond-avbnqimo`), direct `neondb_owner` URL, verified isolated from non-test branches
 * - `--staging` / `--production`: requires `--confirm-endpoint` matching the trusted hosted endpoint AND shell `OWNER_DATABASE_URL`
 */
export function resolveMigrationTarget(
  args: string[],
  sources: TargetEnvSources,
): MigrationTarget {
  assertOnlyAllowedFlags(
    args,
    ["--test", "--staging", "--production", "--prod"],
    ["--confirm-endpoint"],
    "db:migrate",
  );

  const useTest = args.includes("--test");
  const useStaging = args.includes("--staging");
  const useProduction = args.includes("--production") || args.includes("--prod");
  if ([useTest, useStaging, useProduction].filter(Boolean).length > 1) {
    throw new Error(
      "Specify at most one target flag (--test, --staging, or --production).",
    );
  }

  const devHyperdrive =
    sources.devVars.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE?.trim();
  const devOwner = sources.ownerVars.OWNER_DATABASE_URL?.trim();
  const testOwner = sources.testVars.TEST_OWNER_DATABASE_URL?.trim();
  const testConnector = sources.testVars.TEST_CONNECTOR_DATABASE_URL?.trim();

  if (useTest) {
    const rawTestOwner =
      sources.processEnv.TEST_OWNER_DATABASE_URL?.trim() || testOwner || "";
    if (!rawTestOwner) {
      throw new Error(
        "TEST_OWNER_DATABASE_URL is not set in environment or .dev.vars.test.",
      );
    }
    const validatedOwner = validateStep21NeonUrl(rawTestOwner, {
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
      ...(devOwner ? [devOwner] : []),
      ...(devHyperdrive ? [devHyperdrive] : []),
    ];
    assertIsolatedTestBranchUrl(
      validatedOwner.normalizedUrl,
      nonTestRefs,
      "TEST_OWNER_DATABASE_URL",
    );

    const rawTestConnector =
      sources.processEnv.TEST_CONNECTOR_DATABASE_URL?.trim() || testConnector;
    if (sources.processEnv.STOCKROOM_TEST_CI === "1" && !rawTestConnector) {
      throw new Error("CI requires TEST_CONNECTOR_DATABASE_URL before migration.");
    }
    if (rawTestConnector) {
      validateStep21NeonUrl(rawTestConnector, {
        label: "TEST_CONNECTOR_DATABASE_URL",
        expectedMode: "test",
        expectedRole: STEP21_NEON_CONNECTOR_ROLE,
        requireDirectHost: false,
        expectedDatabase: STEP21_NEON_DATABASE,
      });
    }

    const forbiddenHosts = (
      sources.processEnv.TEST_FORBIDDEN_DEV_HOSTS ?? ""
    )
      .split(",")
      .map((h) => h.trim())
      .filter(Boolean)
      .map((h) => `postgresql://${h}`);
    if (forbiddenHosts.length > 0) {
      assertIsolatedTestBranchUrl(
        validatedOwner.normalizedUrl,
        forbiddenHosts,
        "TEST_OWNER_DATABASE_URL",
      );
    }

    return {
      mode: "test",
      branchId: STEP21_NEON_BRANCHES.test.branchId,
      label: "shared (test neondb)",
      url: validatedOwner.normalizedUrl,
      endpointKey: validatedOwner.endpointKey,
      database: validatedOwner.database,
      source: sources.processEnv.TEST_OWNER_DATABASE_URL?.trim()
        ? "TEST_OWNER_DATABASE_URL env"
        : ".dev.vars.test (test branch shared owner)",
    };
  }

  if (useStaging || useProduction) {
    const mode: "staging" | "production" = useStaging ? "staging" : "production";
    const trusted = STEP21_NEON_BRANCHES[mode];
    const confirmEndpoint = getArgValue(args, "--confirm-endpoint")?.trim();
    if (!confirmEndpoint) {
      throw new Error(
        `Hosted ${mode} migration requires --confirm-endpoint ${trusted.endpoint}.`,
      );
    }
    const confirmedKey = extractNeonEndpointKey(`postgresql://${confirmEndpoint}`);
    if (confirmEndpoint.toLowerCase() !== trusted.endpoint || confirmedKey !== trusted.endpoint) {
      throw new Error(
        `Safety abort: --confirm-endpoint "${confirmEndpoint}" does not match trusted Step 21 ${mode} endpoint "${trusted.endpoint}" (${trusted.branchId}).`,
      );
    }

    const rawHostedOwner = sources.processEnv.OWNER_DATABASE_URL?.trim() || "";
    if (!rawHostedOwner) {
      throw new Error(
        `Hosted ${mode} migration requires OWNER_DATABASE_URL in the shell environment (never loaded from .dev.vars.owner).`,
      );
    }
    const validatedHosted = validateStep21NeonUrl(rawHostedOwner, {
      label: `OWNER_DATABASE_URL (${mode})`,
      expectedMode: mode,
      expectedRole: STEP21_NEON_OWNER_ROLE,
      requireDirectHost: true,
      expectedDatabase: STEP21_NEON_DATABASE,
    });

    const otherRefs = [
      `postgresql://${STEP21_NEON_BRANCHES.development.endpoint}`,
      `postgresql://${STEP21_NEON_BRANCHES.test.endpoint}`,
      `postgresql://${STEP21_NEON_BRANCHES[mode === "staging" ? "production" : "staging"].endpoint}`,
      ...(devOwner ? [devOwner] : []),
      ...(devHyperdrive ? [devHyperdrive] : []),
      ...(testOwner ? [testOwner] : []),
      ...(testConnector ? [testConnector] : []),
    ];
    assertIsolatedTestBranchUrl(
      validatedHosted.normalizedUrl,
      otherRefs,
      `OWNER_DATABASE_URL (${mode})`,
    );

    return {
      mode,
      branchId: trusted.branchId,
      label: `shared (${mode} neondb)`,
      url: validatedHosted.normalizedUrl,
      endpointKey: validatedHosted.endpointKey,
      database: validatedHosted.database,
      source: `OWNER_DATABASE_URL env (${mode})`,
    };
  }

  // Default local command: strictly development only.
  if (sources.processEnv.OWNER_DATABASE_URL?.trim()) {
    throw new Error(
      "Default db:migrate targets development (.dev.vars.owner) only. Unset OWNER_DATABASE_URL or pass --staging/--production with --confirm-endpoint.",
    );
  }
  if (!devOwner) {
    throw new Error("OWNER_DATABASE_URL is not set in .dev.vars.owner.");
  }
  const validatedDevOwner = validateStep21NeonUrl(devOwner, {
    label: ".dev.vars.owner OWNER_DATABASE_URL",
    expectedMode: "development",
    expectedRole: STEP21_NEON_OWNER_ROLE,
    requireDirectHost: true,
    expectedDatabase: STEP21_NEON_DATABASE,
  });

  if (devHyperdrive) {
    validateStep21NeonUrl(devHyperdrive, {
      label: ".dev.vars CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE",
      expectedMode: "development",
      expectedRole: STEP21_NEON_CONNECTOR_ROLE,
      requireDirectHost: true,
      expectedDatabase: STEP21_NEON_DATABASE,
    });
  }

  const nonDevRefs = [
    `postgresql://${STEP21_NEON_BRANCHES.test.endpoint}`,
    `postgresql://${STEP21_NEON_BRANCHES.staging.endpoint}`,
    `postgresql://${STEP21_NEON_BRANCHES.production.endpoint}`,
    ...(testOwner ? [testOwner] : []),
    ...(testConnector ? [testConnector] : []),
  ];
  assertIsolatedTestBranchUrl(
    validatedDevOwner.normalizedUrl,
    nonDevRefs,
    "development OWNER_DATABASE_URL",
  );

  return {
    mode: "development",
    branchId: STEP21_NEON_BRANCHES.development.branchId,
    label: "shared (development neondb)",
    url: validatedDevOwner.normalizedUrl,
    endpointKey: validatedDevOwner.endpointKey,
    database: validatedDevOwner.database,
    source: ".dev.vars.owner (dev branch shared owner)",
  };
}

/**
 * Executes migrations inside a pre-verified target branch connection:
 * - For `test`: requires `test_guard.branch_marker` to ALREADY EXIST before `runMigrations` (never creates it automatically).
 * - For `development`, `staging`, and `production`: aborts before `runMigrations` if `test_guard.branch_marker` exists.
 */
export async function executeGuardedMigrations(
  client: PgClientLike,
  target: Pick<MigrationTarget, "mode" | "database" | "label">,
  migrationsDir: string,
  runMigrationsFn: typeof runMigrations = runMigrations,
): Promise<MigrationResult> {
  if (target.mode === "test") {
    await assertTestBranchMarker(client, target.label);
  } else if (await hasTestBranchMarker(client)) {
    throw new Error(
      `Safety abort: target database (${target.database}) carries test_guard.branch_marker; refusing ${target.mode} migration on a test branch.`,
    );
  }

  return runMigrationsFn(client, migrationsDir);
}

async function main() {
  const target = resolveMigrationTarget(process.argv.slice(2), {
    processEnv: process.env,
    devVars: parseEnvFile(resolve(".dev.vars")),
    ownerVars: parseEnvFile(resolve(".dev.vars.owner")),
    testVars: parseEnvFile(resolve(".dev.vars.test")),
  });
  const migrationsDir = resolve("db/migrations");

  console.log(
    `Running Neon migrations for ${target.label} [${target.branchId}] from ${target.source} (${target.endpointKey}/${target.database})...`,
  );
  const result = await withDirectPgClient(
    target.url,
    (client) => executeGuardedMigrations(client, target, migrationsDir),
    { forWorkersRuntime: false },
  );

  console.log(
    `[${target.label}] Migrations complete. Applied: ${result.applied.length} [${result.applied.join(", ") || "none"}], Skipped (already applied): ${result.skipped.length}.${target.mode === "test" ? " Existing test_guard.branch_marker verified prior to migration." : ""}`,
  );
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  main().catch((error) => {
    console.error(`db:migrate failed: ${sanitizeDbError(error)}`);
    process.exitCode = 1;
  });
}
