/**
 * Runtime variables supplied via `.dev.vars` locally or `wrangler secret put` in production.
 * Hyperdrive is declared in `wrangler.jsonc` and typed in `worker-configuration.d.ts`.
 * No raw Postgres connection string (`DATABASE_URL`) exists in Worker runtime bindings.
 */
export type RuntimeAuthEnv = Env & {
  BETTER_AUTH_SECRET?: string;
  BETTER_AUTH_URL?: string;
  /** Step 16: HMAC key sealing elicitation confirmation state (never commit the real value). */
  REQUEST_STATE_HMAC_SECRET?: string;
  USE_TEST_EMBEDDER?: string;
  POLICY_SIMILARITY_THRESHOLD?: string;
};
