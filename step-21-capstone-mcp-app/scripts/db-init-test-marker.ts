import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { sanitizeDbError, withDirectPgClient } from "../src/db/client.ts";
import { ensureTestBranchMarker } from "../test/neon-guard.ts";
import { assertIsolatedTestBranchUrl, extractNeonEndpointKey, parseEnvFile } from "./env.ts";
import {
  assertOnlyAllowedFlags,
  STEP21_NEON_BRANCHES,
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

/**
 * Explicit standalone initializer for a brand-new Neon test branch ONLY.
 * `db:migrate -- --test` NEVER creates `test_guard.branch_marker` automatically; it requires the
 * marker to already exist. Requires both the exact Step 21 test branch ID AND its trusted direct endpoint.
 */
export function resolveTestMarkerInitTarget(
  args: string[],
  sources: {
    processEnv: NodeJS.ProcessEnv;
    devVars: Record<string, string>;
    ownerVars: Record<string, string>;
    testVars: Record<string, string>;
  },
) {
  assertOnlyAllowedFlags(
    args,
    [],
    ["--confirm-test-branch", "--confirm-endpoint"],
    "db:init-test-marker",
  );

  const trustedTest = STEP21_NEON_BRANCHES.test;
  const branchConfirm = getArgValue(args, "--confirm-test-branch")?.trim();
  const endpointConfirm = getArgValue(args, "--confirm-endpoint")?.trim();
  if (branchConfirm !== trustedTest.branchId || !endpointConfirm) {
    throw new Error(
      `Usage: npm run db:init-test-marker -- --confirm-test-branch=${trustedTest.branchId} --confirm-endpoint=${trustedTest.endpoint}`,
    );
  }
  const confirmedKey = extractNeonEndpointKey(`postgresql://${endpointConfirm}`);
  if (endpointConfirm.toLowerCase() !== trustedTest.endpoint || confirmedKey !== trustedTest.endpoint) {
    throw new Error(
      `Safety abort: --confirm-endpoint "${endpointConfirm}" does not match trusted Step 21 test endpoint "${trustedTest.endpoint}" (${trustedTest.branchId}).`,
    );
  }

  const rawTestOwner =
    sources.processEnv.TEST_OWNER_DATABASE_URL?.trim() ||
    sources.testVars.TEST_OWNER_DATABASE_URL?.trim() ||
    "";
  if (!rawTestOwner) {
    throw new Error("TEST_OWNER_DATABASE_URL is not set.");
  }
  const validated = validateStep21NeonUrl(rawTestOwner, {
    label: "TEST_OWNER_DATABASE_URL",
    expectedMode: "test",
    expectedRole: STEP21_NEON_OWNER_ROLE,
    requireDirectHost: true,
    expectedDatabase: STEP21_NEON_DATABASE,
  });

  const devUrls = [
    `postgresql://${STEP21_NEON_BRANCHES.development.endpoint}`,
    `postgresql://${STEP21_NEON_BRANCHES.staging.endpoint}`,
    `postgresql://${STEP21_NEON_BRANCHES.production.endpoint}`,
    sources.ownerVars.OWNER_DATABASE_URL,
    sources.devVars.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE,
  ].filter((v): v is string => Boolean(v?.trim()));
  assertIsolatedTestBranchUrl(validated.normalizedUrl, devUrls, "TEST_OWNER_DATABASE_URL");

  return validated;
}

async function main() {
  const target = resolveTestMarkerInitTarget(process.argv.slice(2), {
    processEnv: process.env,
    devVars: parseEnvFile(resolve(".dev.vars")),
    ownerVars: parseEnvFile(resolve(".dev.vars.owner")),
    testVars: parseEnvFile(resolve(".dev.vars.test")),
  });

  await withDirectPgClient(
    target.normalizedUrl,
    (client) => ensureTestBranchMarker(client),
    { forWorkersRuntime: false },
  );
  console.log(
    `Initialized test_guard.branch_marker on verified test branch ${STEP21_NEON_BRANCHES.test.branchId} (${target.hostname}/${target.database}).`,
  );
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  main().catch((error) => {
    console.error(`db:init-test-marker failed: ${sanitizeDbError(error)}`);
    process.exitCode = 1;
  });
}
