import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

if (env.TEST_MIGRATIONS) {
  await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
}
