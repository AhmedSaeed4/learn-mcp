import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { sanitizeDbError } from "../src/db/client.ts";
import { assertIsolatedTestBranchUrl, parseEnvFile } from "./env.ts";
import {
  STEP21_NEON_BRANCHES,
  STEP21_NEON_CONNECTOR_ROLE,
  STEP21_NEON_DATABASE,
  STEP21_NEON_OWNER_ROLE,
  validateStep21NeonUrl,
} from "./neon-targets.ts";

const HYPERDRIVE_SHARED_VAR =
  "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";

export function resolveLocalDevHyperdriveUrl(sources: {
  processEnv: NodeJS.ProcessEnv;
  devVars: Record<string, string>;
  testVars: Record<string, string>;
}): string {
  if (sources.devVars.OWNER_DATABASE_URL || sources.devVars.DATABASE_URL) {
    throw new Error(
      "Safety abort: remove OWNER_DATABASE_URL / DATABASE_URL from .dev.vars so cf dev never binds owner credentials into Worker env. Keep owner URLs in .dev.vars.owner instead.",
    );
  }

  const rawSharedUrl =
    sources.processEnv[HYPERDRIVE_SHARED_VAR]?.trim() ||
    sources.devVars[HYPERDRIVE_SHARED_VAR]?.trim() ||
    "";

  if (!rawSharedUrl) {
    throw new Error(
      `${HYPERDRIVE_SHARED_VAR} is required in .dev.vars pointing to your Neon 'development' branch (${STEP21_NEON_BRANCHES.development.endpoint}) with role '${STEP21_NEON_CONNECTOR_ROLE}' (direct non-pooler host, sslmode=verify-full).`,
    );
  }

  const validatedDev = validateStep21NeonUrl(rawSharedUrl, {
    label: HYPERDRIVE_SHARED_VAR,
    expectedMode: "development",
    expectedRole: STEP21_NEON_CONNECTOR_ROLE,
    requireDirectHost: true,
    expectedDatabase: STEP21_NEON_DATABASE,
  });

  const nonDevRefs = [
    `postgresql://${STEP21_NEON_BRANCHES.test.endpoint}`,
    `postgresql://${STEP21_NEON_BRANCHES.staging.endpoint}`,
    `postgresql://${STEP21_NEON_BRANCHES.production.endpoint}`,
    ...(sources.testVars.TEST_CONNECTOR_DATABASE_URL?.trim()
      ? [
          validateStep21NeonUrl(sources.testVars.TEST_CONNECTOR_DATABASE_URL, {
            label: "TEST_CONNECTOR_DATABASE_URL",
            expectedMode: "test",
            expectedRole: STEP21_NEON_CONNECTOR_ROLE,
            requireDirectHost: false,
            expectedDatabase: STEP21_NEON_DATABASE,
          }).normalizedUrl,
        ]
      : []),
    ...(sources.testVars.TEST_OWNER_DATABASE_URL?.trim()
      ? [
          validateStep21NeonUrl(sources.testVars.TEST_OWNER_DATABASE_URL, {
            label: "TEST_OWNER_DATABASE_URL",
            expectedMode: "test",
            expectedRole: STEP21_NEON_OWNER_ROLE,
            requireDirectHost: true,
            expectedDatabase: STEP21_NEON_DATABASE,
          }).normalizedUrl,
        ]
      : []),
  ];

  assertIsolatedTestBranchUrl(
    validatedDev.normalizedUrl,
    nonDevRefs,
    "dev Hyperdrive URL",
  );

  return validatedDev.normalizedUrl;
}

function main(): void {
  const devVars = parseEnvFile(resolve(".dev.vars"));
  const testVars = parseEnvFile(resolve(".dev.vars.test"));
  const normalizedSharedUrl = resolveLocalDevHyperdriveUrl({
    processEnv: process.env,
    devVars,
    testVars,
  });

  const cfEntrypoint = resolve("node_modules/cf/bin/cf");
  const extraArgs = process.argv.slice(2);
  if (extraArgs.some((arg) => /^(-m|--mode(?:=|$)|--remote(?:=|$))/.test(arg))) {
    throw new Error("Use local development mode only.");
  }
  const child = spawn(
    process.execPath,
    [cfEntrypoint, "dev", "--mode", "development", ...extraArgs],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        BETTER_AUTH_URL: process.env.BETTER_AUTH_URL ?? devVars.BETTER_AUTH_URL,
        [HYPERDRIVE_SHARED_VAR]: normalizedSharedUrl,
      },
    },
  );

  child.on("error", (error) => {
    console.error(`dev failed: ${sanitizeDbError(error)}`);
    process.exitCode = 1;
  });
  child.on("exit", (code) => {
    process.exitCode = code ?? 0;
  });
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  try {
    main();
  } catch (error) {
    console.error(`dev failed: ${sanitizeDbError(error)}`);
    process.exitCode = 1;
  }
}
