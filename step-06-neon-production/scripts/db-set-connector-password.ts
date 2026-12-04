import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import {
  normalizeDatabaseUrl,
  sanitizeDbError,
  withDirectPgClient,
} from "../src/db/client.ts";
import {
  assertIsolatedTestBranchUrl,
  parseEnvFile,
  upsertEnvFileVar,
} from "./env.ts";

const CONNECTOR_ROLE = "stockroom_app";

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

async function main() {
  const args = process.argv.slice(2);
  const useTest = args.includes("--test");
  const useProd = args.includes("--prod");

  if (useTest && useProd) {
    throw new Error("Pass at most one of --test or --prod.");
  }

  let ownerUrl = "";
  let envFilePath: string | null = null;
  let envKey = "";

  if (useTest) {
    const testEnv = parseEnvFile(resolve(".dev.vars.test"));
    ownerUrl =
      process.env.TEST_OWNER_DATABASE_URL?.trim() ||
      testEnv.TEST_OWNER_DATABASE_URL?.trim() ||
      "";
    if (!ownerUrl) {
      throw new Error(
        "TEST_OWNER_DATABASE_URL is missing from env or .dev.vars.test.",
      );
    }
    const devEnv = parseEnvFile(resolve(".dev.vars"));
    const ownerEnv = parseEnvFile(resolve(".dev.vars.owner"));
    assertIsolatedTestBranchUrl(
      ownerUrl,
      [
        ownerEnv.OWNER_DATABASE_URL,
        devEnv.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE,
      ],
      "TEST_OWNER_DATABASE_URL",
    );
    envFilePath = resolve(".dev.vars.test");
    envKey = "TEST_CONNECTOR_DATABASE_URL";
  } else if (useProd) {
    ownerUrl = process.env.OWNER_DATABASE_URL?.trim() || "";
    if (!ownerUrl) {
      throw new Error(
        "Set OWNER_DATABASE_URL in the shell environment when running --prod (never store production URLs in .dev.vars).",
      );
    }
    if (!process.env.CONNECTOR_PASSWORD?.trim()) {
      throw new Error(
        "Set CONNECTOR_PASSWORD in the shell environment when running --prod so you retain the exact password to pass to `wrangler hyperdrive create --caching-disabled`.",
      );
    }
  } else {
    const ownerEnv = parseEnvFile(resolve(".dev.vars.owner"));
    ownerUrl =
      process.env.OWNER_DATABASE_URL?.trim() ||
      ownerEnv.OWNER_DATABASE_URL?.trim() ||
      "";
    if (!ownerUrl) {
      throw new Error(
        "OWNER_DATABASE_URL is missing from env or .dev.vars.owner.",
      );
    }
    envFilePath = resolve(".dev.vars");
    envKey = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";
  }

  const normalizedOwner = normalizeDatabaseUrl(ownerUrl, {
    forWorkersRuntime: false,
    requireDirectHost: true,
  });
  const password =
    process.env.CONNECTOR_PASSWORD?.trim() || randomBytes(24).toString("base64url");
  if (!password || /[\u0000-\u001F\u007F]/.test(password)) {
    throw new Error(
      "Connector password cannot be empty or contain control characters.",
    );
  }
  const connectorUrl = buildConnectorUrl(normalizedOwner, password);

  await withDirectPgClient(
    normalizedOwner,
    async (client) => {
      const roleRes = await client.query<{ rolbypassrls: boolean; rolsuper: boolean }>(
        "SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = $1",
        [CONNECTOR_ROLE],
      );
      if (roleRes.rows.length === 0) {
        throw new Error(
          `Role "${CONNECTOR_ROLE}" does not exist yet. Run migrations (0005+) first.`,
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

  // Verify the newly provisioned connector credentials immediately via direct connect (never printing secrets).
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
        throw new Error("Connector role verification failed after password update.");
      }
    },
    { forWorkersRuntime: false },
  );

  if (envFilePath && envKey) {
    upsertEnvFileVar(envFilePath, envKey, connectorUrl);
    console.log(
      `Connector role "${CONNECTOR_ROLE}" password rotated and verified on ${new URL(normalizedOwner).hostname}; updated ${envKey} in ${envFilePath} (secret not printed).`,
    );
  } else {
    console.log(
      `Connector role "${CONNECTOR_ROLE}" password rotated and verified on ${new URL(normalizedOwner).hostname}.`,
    );
  }
}

main().catch((error) => {
  console.error(`db:set-connector-password failed: ${sanitizeDbError(error)}`);
  process.exitCode = 1;
});
