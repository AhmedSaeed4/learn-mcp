import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { normalizeDatabaseUrl, sanitizeDbError } from "../src/db/client.ts";
import { assertIsolatedTestBranchUrl, parseEnvFile } from "./env.ts";

const HYPERDRIVE_VAR = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";

function main(): void {
  const devVars = parseEnvFile(resolve(".dev.vars"));
  if (devVars.OWNER_DATABASE_URL || devVars.DATABASE_URL) {
    throw new Error(
      "Safety abort: remove OWNER_DATABASE_URL / DATABASE_URL from .dev.vars so wrangler dev never binds owner credentials into Worker env. Keep OWNER_DATABASE_URL in .dev.vars.owner instead.",
    );
  }
  const rawHyperdriveUrl =
    process.env[HYPERDRIVE_VAR]?.trim() || devVars[HYPERDRIVE_VAR]?.trim() || "";

  if (!rawHyperdriveUrl) {
    throw new Error(
      `${HYPERDRIVE_VAR} is missing. Set it in .dev.vars pointing to your Neon 'dev' branch with the stockroom_app role (direct non-pooler host, sslmode=verify-full).`,
    );
  }

  const normalizedHyperdriveUrl = normalizeDatabaseUrl(rawHyperdriveUrl, {
    forWorkersRuntime: false,
    requireDirectHost: true,
  });

  const testVars = parseEnvFile(resolve(".dev.vars.test"));
  if (testVars.TEST_CONNECTOR_DATABASE_URL || testVars.TEST_OWNER_DATABASE_URL) {
    const testCandidate =
      testVars.TEST_CONNECTOR_DATABASE_URL?.trim() ||
      testVars.TEST_OWNER_DATABASE_URL?.trim() ||
      "";
    if (testCandidate) {
      assertIsolatedTestBranchUrl(
        testCandidate,
        [normalizedHyperdriveUrl],
        "dev Hyperdrive URL",
      );
    }
  }

  const wranglerEntrypoint = resolve("node_modules/wrangler/bin/wrangler.js");
  const extraArgs = process.argv.slice(2);
  const child = spawn(process.execPath, [wranglerEntrypoint, "dev", ...extraArgs], {
    stdio: "inherit",
    env: {
      ...process.env,
      [HYPERDRIVE_VAR]: normalizedHyperdriveUrl,
    },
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
