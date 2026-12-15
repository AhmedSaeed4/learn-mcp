import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type PgClientLike,
  sanitizeDbError,
  withDirectPgClient,
} from "../src/db/client.ts";
import {
  seedCompanyAccessDefaults,
  seedTwoCompanyDemoData,
} from "../src/db/seed.ts";
import { assertTestBranchMarker, hasTestBranchMarker } from "../test/neon-guard.ts";
import { assertIsolatedTestBranchUrl, parseEnvFile } from "./env.ts";
import {
  assertOnlyAllowedFlags,
  type NeonTargetMode,
  STEP21_NEON_BRANCHES,
  STEP21_NEON_CONNECTOR_ROLE,
  STEP21_NEON_DATABASE,
  STEP21_NEON_OWNER_ROLE,
  validateStep21NeonUrl,
} from "./neon-targets.ts";

function getArgValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx !== -1) {
    const next = args[idx + 1]?.trim();
    return next && !next.startsWith("-") ? next : undefined;
  }
  const prefixed = args.find((a) => a.startsWith(`${flag}=`));
  return prefixed ? prefixed.slice(flag.length + 1).trim() : undefined;
}

export interface SeedTarget {
  mode: Extract<NeonTargetMode, "development" | "test">;
  branchId: string;
  url: string;
  endpointKey: string;
  database: string;
  orgId: string;
  orgBId?: string;
  demo: boolean;
  source: string;
}

export function resolveSeedTarget(
  args: string[],
  sources: {
    processEnv: NodeJS.ProcessEnv;
    devVars: Record<string, string>;
    ownerVars: Record<string, string>;
    testVars: Record<string, string>;
  },
): SeedTarget {
  assertOnlyAllowedFlags(
    args,
    ["--test", "--demo"],
    ["--org-id", "--org-b-id"],
    "db:seed",
  );

  const demo = args.includes("--demo");
  const orgId =
    getArgValue(args, "--org-id") ??
    sources.processEnv.SEED_ORG_ID?.trim() ??
    (demo ? "org_demo_al_madina" : "");
  const orgBId = demo
    ? getArgValue(args, "--org-b-id") ??
      sources.processEnv.SEED_ORG_B_ID?.trim() ??
      "org_demo_ravi_traders"
    : undefined;
  if (!orgId || /\s/.test(orgId) || /[\u0000-\u001F\u007F]/.test(orgId)) {
    throw new Error(
      "Usage: npm run db:seed -- --org-id <your_organization_id> (or --demo in development/test; whitespace is not allowed).",
    );
  }

  const useTest = args.includes("--test");
  const devOwner = sources.ownerVars.OWNER_DATABASE_URL?.trim();
  const devHyperdrive =
    sources.devVars.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE?.trim();
  const testOwner = sources.testVars.TEST_OWNER_DATABASE_URL?.trim();
  const testConnector = sources.testVars.TEST_CONNECTOR_DATABASE_URL?.trim();

  if (useTest) {
    const rawTestOwner =
      sources.processEnv.TEST_OWNER_DATABASE_URL?.trim() || testOwner || "";
    if (!rawTestOwner) {
      throw new Error(
        "TEST_OWNER_DATABASE_URL is missing from environment or .dev.vars.test.",
      );
    }
    const validated = validateStep21NeonUrl(rawTestOwner, {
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
      validated.normalizedUrl,
      nonTestRefs,
      "TEST_OWNER_DATABASE_URL",
    );
    return {
      mode: "test",
      branchId: STEP21_NEON_BRANCHES.test.branchId,
      url: validated.normalizedUrl,
      endpointKey: validated.endpointKey,
      database: validated.database,
      orgId,
      ...(orgBId ? { orgBId } : {}),
      demo,
      source: sources.processEnv.TEST_OWNER_DATABASE_URL?.trim()
        ? "TEST_OWNER_DATABASE_URL env"
        : ".dev.vars.test (test branch shared owner)",
    };
  }

  if (sources.processEnv.OWNER_DATABASE_URL?.trim()) {
    throw new Error(
      "Default db:seed targets development (.dev.vars.owner) only. Unset OWNER_DATABASE_URL before seeding locally.",
    );
  }
  if (!devOwner) {
    throw new Error("OWNER_DATABASE_URL is not set in .dev.vars.owner.");
  }
  const validated = validateStep21NeonUrl(devOwner, {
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
    validated.normalizedUrl,
    nonDevRefs,
    "development OWNER_DATABASE_URL",
  );

  return {
    mode: "development",
    branchId: STEP21_NEON_BRANCHES.development.branchId,
    url: validated.normalizedUrl,
    endpointKey: validated.endpointKey,
    database: validated.database,
    orgId,
    ...(orgBId ? { orgBId } : {}),
    demo,
    source: ".dev.vars.owner (shared dev branch owner)",
  };
}

export async function executeGuardedSeed(
  client: PgClientLike,
  target: Pick<SeedTarget, "mode" | "database" | "orgId"> & {
    orgBId?: string;
    demo?: boolean;
  },
  seedFn: typeof seedCompanyAccessDefaults = seedCompanyAccessDefaults,
  demoSeedFn: typeof seedTwoCompanyDemoData = seedTwoCompanyDemoData,
) {
  if (target.mode === "test") {
    await assertTestBranchMarker(client, `shared test database (${target.database})`);
  } else if (await hasTestBranchMarker(client)) {
    throw new Error(
      `Safety abort: target database (${target.database}) carries test_guard.branch_marker; pass --test to seed the test branch.`,
    );
  }
  if (target.demo) {
    return demoSeedFn(client, {
      orgAId: target.orgId,
      orgBId: target.orgBId ?? "org_demo_ravi_traders",
    });
  }
  return seedFn(client, target.orgId);
}

async function main() {
  const target = resolveSeedTarget(process.argv.slice(2), {
    processEnv: process.env,
    devVars: parseEnvFile(resolve(".dev.vars")),
    ownerVars: parseEnvFile(resolve(".dev.vars.owner")),
    testVars: parseEnvFile(resolve(".dev.vars.test")),
  });

  console.log(
    `Seeding Step 21 access defaults into org "${target.orgId}" [${target.branchId}] via ${target.source} (${target.endpointKey}/${target.database})...`,
  );
  const result = await withDirectPgClient(
    target.url,
    (client) => executeGuardedSeed(client, target),
    { forWorkersRuntime: false },
  );

  console.log(JSON.stringify(result, null, 2));
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  main().catch((error) => {
    console.error(`db:seed failed: ${sanitizeDbError(error)}`);
    process.exitCode = 1;
  });
}
