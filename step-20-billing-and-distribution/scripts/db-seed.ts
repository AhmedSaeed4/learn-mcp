import { resolve } from "node:path";
import {
  normalizeDatabaseUrl,
  sanitizeDbError,
  withDirectPgClient,
} from "../src/db/client.ts";
import { seedCompanySalesData } from "../src/db/seed.ts";
import { parseEnvFile } from "./env.ts";

function getArgValue(flag: string): string | undefined {
  const args = process.argv.slice(2);
  const idx = args.indexOf(flag);
  if (idx !== -1) {
    const next = args[idx + 1]?.trim();
    return next && !next.startsWith("--") ? next : undefined;
  }
  const prefixed = args.find((a) => a.startsWith(`${flag}=`));
  return prefixed ? prefixed.slice(flag.length + 1).trim() : undefined;
}

async function main() {
  const useEnterprise = process.argv.slice(2).includes("--enterprise");
  const orgId =
    getArgValue("--org-id") ?? process.env.SEED_ORG_ID?.trim() ?? "";
  if (!orgId || /\s/.test(orgId) || /[\u0000-\u001F\u007F]/.test(orgId)) {
    throw new Error(
      "Usage: npm run db:seed -- --org-id <your_organization_id> [--enterprise] (call who_am_i to inspect your organizationId; whitespace is not allowed; uses .dev.vars.owner dev branch).",
    );
  }

  const ownerEnv = parseEnvFile(resolve(".dev.vars.owner"));
  const envKey = useEnterprise
    ? "OWNER_ENTERPRISE_DATABASE_URL"
    : "OWNER_DATABASE_URL";
  const fromEnv = process.env[envKey]?.trim();
  const url = fromEnv || ownerEnv[envKey]?.trim() || "";
  const source = fromEnv
    ? `${envKey} env`
    : `.dev.vars.owner (${useEnterprise ? "enterprise" : "shared"} dev branch owner)`;
  if (!url) {
    throw new Error(`${envKey} is not set in environment or .dev.vars.owner.`);
  }

  const normalizedUrl = normalizeDatabaseUrl(url, { forWorkersRuntime: false });
  const parsed = new URL(normalizedUrl);
  const dbName = parsed.pathname.replace(/^\//, "");
  console.log(
    `Seeding sample sales data into org "${orgId}" via ${source} (${parsed.hostname}/${dbName})...`,
  );
  const result = await withDirectPgClient(
    normalizedUrl,
    (client) => seedCompanySalesData(client, orgId),
    { forWorkersRuntime: false },
  );

  console.log(JSON.stringify(result, null, 2));
}

main().catch((error) => {
  console.error(`db:seed failed: ${sanitizeDbError(error)}`);
  process.exitCode = 1;
});
