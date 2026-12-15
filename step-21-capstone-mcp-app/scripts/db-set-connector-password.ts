import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  normalizeDatabaseUrl,
  sanitizeDbError,
  withDirectPgClient,
} from "../src/db/client.ts";
import { assertTestBranchMarker, hasTestBranchMarker } from "../test/neon-guard.ts";
import {
  assertIsolatedTestBranchUrl,
  extractNeonEndpointKey,
  parseEnvFile,
  upsertEnvFileVar,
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

const CONNECTOR_ROLE = STEP21_NEON_CONNECTOR_ROLE;

function getArgValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx !== -1) {
    const next = args[idx + 1]?.trim();
    return next && !next.startsWith("-") ? next : undefined;
  }
  const prefixed = args.find((a) => a.startsWith(`${flag}=`));
  return prefixed ? prefixed.slice(flag.length + 1).trim() : undefined;
}

function escapePgLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function buildConnectorUrl(ownerUrl: string, password: string): string {
  const parsed = new URL(
    normalizeDatabaseUrl(ownerUrl, {
      forWorkersRuntime: false,
      requireDirectHost: true,
    }),
  );
  parsed.username = CONNECTOR_ROLE;
  parsed.password = password;
  parsed.searchParams.delete("channel_binding");
  parsed.searchParams.set("sslmode", "verify-full");
  return parsed.toString();
}

export interface ConnectorPasswordTarget {
  mode: NeonTargetMode;
  branchId: string;
  ownerUrl: string;
  envFilePath: string | null;
  sharedEnvKey: string;
}

export function resolveConnectorPasswordTarget(
  args: string[],
  sources: {
    processEnv: NodeJS.ProcessEnv;
    devVars: Record<string, string>;
    ownerVars: Record<string, string>;
    testVars: Record<string, string>;
  },
): ConnectorPasswordTarget {
  assertOnlyAllowedFlags(
    args,
    ["--test", "--staging", "--production", "--prod"],
    ["--confirm-endpoint"],
    "db:set-connector-password",
  );

  const useTest = args.includes("--test");
  const useProd = args.includes("--prod") || args.includes("--production");
  const useStaging = args.includes("--staging");

  if ([useTest, useProd, useStaging].filter(Boolean).length > 1) {
    throw new Error("Pass at most one of --test, --staging, or --prod.");
  }

  const devOwner = sources.ownerVars.OWNER_DATABASE_URL?.trim();
  const devHyperdrive =
    sources.devVars.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE?.trim();
  const testOwner = sources.testVars.TEST_OWNER_DATABASE_URL?.trim();
  const testConnector = sources.testVars.TEST_CONNECTOR_DATABASE_URL?.trim();

  if (useTest) {
    const rawOwner =
      sources.processEnv.TEST_OWNER_DATABASE_URL?.trim() || testOwner || "";
    if (!rawOwner) {
      throw new Error(
        "TEST_OWNER_DATABASE_URL is missing from env or .dev.vars.test.",
      );
    }
    const validated = validateStep21NeonUrl(rawOwner, {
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
      ownerUrl: validated.normalizedUrl,
      envFilePath: resolve(".dev.vars.test"),
      sharedEnvKey: "TEST_CONNECTOR_DATABASE_URL",
    };
  }

  if (useProd || useStaging) {
    const mode: "staging" | "production" = useStaging ? "staging" : "production";
    const trusted = STEP21_NEON_BRANCHES[mode];
    const confirmEndpoint = getArgValue(args, "--confirm-endpoint")?.trim();
    if (!confirmEndpoint) {
      throw new Error(
        `Hosted ${mode} password rotation requires --confirm-endpoint ${trusted.endpoint}.`,
      );
    }
    const confirmedKey = extractNeonEndpointKey(`postgresql://${confirmEndpoint}`);
    if (confirmEndpoint.toLowerCase() !== trusted.endpoint || confirmedKey !== trusted.endpoint) {
      throw new Error(
        `Safety abort: --confirm-endpoint "${confirmEndpoint}" does not match trusted Step 21 ${mode} endpoint "${trusted.endpoint}" (${trusted.branchId}).`,
      );
    }
    const rawOwner = sources.processEnv.OWNER_DATABASE_URL?.trim() || "";
    if (!rawOwner) {
      throw new Error(
        `Set OWNER_DATABASE_URL in the shell environment for --${mode} (never store hosted URLs in .dev.vars).`,
      );
    }
    const validated = validateStep21NeonUrl(rawOwner, {
      label: `OWNER_DATABASE_URL (${mode})`,
      expectedMode: mode,
      expectedRole: STEP21_NEON_OWNER_ROLE,
      requireDirectHost: true,
      expectedDatabase: STEP21_NEON_DATABASE,
    });
    if (!sources.processEnv.CONNECTOR_PASSWORD?.trim()) {
      throw new Error(
        `Set CONNECTOR_PASSWORD in the shell environment for --${mode} so you retain the exact password configured in Hyperdrive.`,
      );
    }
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
      validated.normalizedUrl,
      otherRefs,
      `OWNER_DATABASE_URL (${mode})`,
    );
    return {
      mode,
      branchId: trusted.branchId,
      ownerUrl: validated.normalizedUrl,
      envFilePath: null,
      sharedEnvKey: "",
    };
  }

  if (sources.processEnv.OWNER_DATABASE_URL?.trim()) {
    throw new Error(
      "Default db:set-connector-password targets development (.dev.vars.owner) only. Unset OWNER_DATABASE_URL or pass --staging/--prod with --confirm-endpoint.",
    );
  }
  if (!devOwner) {
    throw new Error("OWNER_DATABASE_URL is missing from .dev.vars.owner.");
  }
  const validated = validateStep21NeonUrl(devOwner, {
    label: ".dev.vars.owner OWNER_DATABASE_URL",
    expectedMode: "development",
    expectedRole: STEP21_NEON_OWNER_ROLE,
    requireDirectHost: true,
    expectedDatabase: STEP21_NEON_DATABASE,
  });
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
    ownerUrl: validated.normalizedUrl,
    envFilePath: resolve(".dev.vars"),
    sharedEnvKey: "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE",
  };
}

async function main() {
  const target = resolveConnectorPasswordTarget(process.argv.slice(2), {
    processEnv: process.env,
    devVars: parseEnvFile(resolve(".dev.vars")),
    ownerVars: parseEnvFile(resolve(".dev.vars.owner")),
    testVars: parseEnvFile(resolve(".dev.vars.test")),
  });

  const password =
    process.env.CONNECTOR_PASSWORD?.trim() || randomBytes(24).toString("base64url");
  if (!password || /[\u0000-\u001F\u007F]/.test(password)) {
    throw new Error(
      "Connector password cannot be empty or contain control characters.",
    );
  }
  const connectorUrl = buildConnectorUrl(target.ownerUrl, password);

  await withDirectPgClient(
    target.ownerUrl,
    async (client) => {
      if (target.mode === "test") {
        await assertTestBranchMarker(client, "shared test database (neondb)");
      } else if (await hasTestBranchMarker(client)) {
        throw new Error(
          `Safety abort: target database carries test_guard.branch_marker; refusing ${target.mode} password rotation on test branch.`,
        );
      }

      const roleRes = await client.query<{ rolbypassrls: boolean; rolsuper: boolean }>(
        "SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = $1",
        [CONNECTOR_ROLE],
      );
      if (roleRes.rows.length === 0) {
        throw new Error(
          `Role "${CONNECTOR_ROLE}" does not exist yet. Run migrations (0002+) first.`,
        );
      }
      if (roleRes.rows[0].rolbypassrls || roleRes.rows[0].rolsuper) {
        throw new Error(
          `Refusing to provision "${CONNECTOR_ROLE}": role unexpectedly has BYPASSRLS or SUPERUSER.`,
        );
      }
      // ALTER ROLE does not support bind parameters for passwords in PostgreSQL wire protocol.
      await client.query(
        `ALTER ROLE ${CONNECTOR_ROLE} WITH LOGIN PASSWORD ${escapePgLiteral(password)}`,
      );
    },
    { forWorkersRuntime: false },
  );

  // Verify the newly provisioned connector credentials on the single shared database (never printing secrets).
  await withDirectPgClient(
    connectorUrl,
    async (client) => {
      const checkRes = await client.query<{
        current_user: string;
        rolbypassrls: boolean;
      }>(
        "SELECT current_user::text, rolbypassrls FROM pg_roles WHERE rolname = current_user",
      );
      if (
        checkRes.rows[0]?.current_user !== CONNECTOR_ROLE ||
        checkRes.rows[0]?.rolbypassrls !== false
      ) {
        throw new Error(
          "Connector role verification failed after password update.",
        );
      }
    },
    { forWorkersRuntime: false },
  );

  if (target.envFilePath && target.sharedEnvKey) {
    upsertEnvFileVar(target.envFilePath, target.sharedEnvKey, connectorUrl);
    console.log(
      `Connector role "${CONNECTOR_ROLE}" password rotated and verified on ${new URL(target.ownerUrl).hostname}; updated ${target.sharedEnvKey} in ${target.envFilePath} (secret not printed).`,
    );
  } else {
    console.log(
      `Connector role "${CONNECTOR_ROLE}" password rotated and verified on ${new URL(target.ownerUrl).hostname}.`,
    );
  }
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  main().catch((error) => {
    console.error(`db:set-connector-password failed: ${sanitizeDbError(error)}`);
    process.exitCode = 1;
  });
}
