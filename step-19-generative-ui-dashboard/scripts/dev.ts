import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { normalizeDatabaseUrl, sanitizeDbError } from "../src/db/client.ts";
import { assertIsolatedTestBranchUrl, parseEnvFile } from "./env.ts";

const HYPERDRIVE_SHARED_VAR =
  "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";
const HYPERDRIVE_ENT_VAR =
  "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE";

function main(): void {
  const devVars = parseEnvFile(resolve(".dev.vars"));
  if (
    devVars.OWNER_DATABASE_URL ||
    devVars.OWNER_ENTERPRISE_DATABASE_URL ||
    devVars.DATABASE_URL
  ) {
    throw new Error(
      "Safety abort: remove OWNER_DATABASE_URL / OWNER_ENTERPRISE_DATABASE_URL / DATABASE_URL from .dev.vars so cf dev never binds owner credentials into Worker env. Keep owner URLs in .dev.vars.owner instead.",
    );
  }

  const rawSharedUrl =
    process.env[HYPERDRIVE_SHARED_VAR]?.trim() ||
    devVars[HYPERDRIVE_SHARED_VAR]?.trim() ||
    "";
  const rawEnterpriseUrl =
    process.env[HYPERDRIVE_ENT_VAR]?.trim() ||
    devVars[HYPERDRIVE_ENT_VAR]?.trim() ||
    "";

  if (!rawSharedUrl || !rawEnterpriseUrl) {
    throw new Error(
      `Both ${HYPERDRIVE_SHARED_VAR} and ${HYPERDRIVE_ENT_VAR} are required in .dev.vars pointing to your Neon 'dev' branch (neondb and stockroom_enterprise) with the stockroom_app role (direct non-pooler host, sslmode=verify-full).`,
    );
  }

  const normalizedSharedUrl = normalizeDatabaseUrl(rawSharedUrl, {
    forWorkersRuntime: false,
    requireDirectHost: true,
  });
  const normalizedEnterpriseUrl = normalizeDatabaseUrl(rawEnterpriseUrl, {
    forWorkersRuntime: false,
    requireDirectHost: true,
  });

  const testVars = parseEnvFile(resolve(".dev.vars.test"));
  const testCandidates = [
    testVars.TEST_CONNECTOR_DATABASE_URL?.trim(),
    testVars.TEST_OWNER_DATABASE_URL?.trim(),
    testVars.TEST_ENTERPRISE_CONNECTOR_DATABASE_URL?.trim(),
    testVars.TEST_ENTERPRISE_OWNER_DATABASE_URL?.trim(),
  ].filter((v): v is string => Boolean(v));

  for (const testCandidate of testCandidates) {
    assertIsolatedTestBranchUrl(
      testCandidate,
      [normalizedSharedUrl, normalizedEnterpriseUrl],
      "dev Hyperdrive URL",
    );
  }

  const cfEntrypoint = resolve("node_modules/cf/bin/cf");
  const extraArgs = process.argv.slice(2);
  if (extraArgs.some(arg => /^(-m|--mode(?:=|$)|--remote(?:=|$))/.test(arg))) {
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
        POLICY_SIMILARITY_THRESHOLD:
          process.env.POLICY_SIMILARITY_THRESHOLD ?? devVars.POLICY_SIMILARITY_THRESHOLD,
        [HYPERDRIVE_SHARED_VAR]: normalizedSharedUrl,
        [HYPERDRIVE_ENT_VAR]: normalizedEnterpriseUrl,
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

try {
  main();
} catch (error) {
  console.error(`dev failed: ${sanitizeDbError(error)}`);
  process.exitCode = 1;
}
