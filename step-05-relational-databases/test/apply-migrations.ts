import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { withPgClient } from "../src/db/client";
import { assertTestBranchMarker } from "./neon-guard";

if (env.TEST_MIGRATIONS) {
  await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
}

await withPgClient(env, (client) => assertTestBranchMarker(client));
