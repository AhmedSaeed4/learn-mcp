import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { withHyperdriveClient } from "../src/db/client";
import { assertTestBranchMarker } from "./neon-guard";

if (env.TEST_MIGRATIONS) {
  await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
}

await withHyperdriveClient(
  env,
  (client) => assertTestBranchMarker(client, "shared test database (neondb)"),
  {},
  "HYPERDRIVE",
);

await withHyperdriveClient(
  env,
  (client) =>
    assertTestBranchMarker(
      client,
      "enterprise test database (stockroom_enterprise)",
    ),
  {},
  "HYPERDRIVE_ENTERPRISE",
);
