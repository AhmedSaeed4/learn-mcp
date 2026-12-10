/**
 * Runtime variables supplied via `.dev.vars` locally or `cf workers secrets update` in production.
 * Hyperdrive is declared in `cloudflare.config.ts` and typed in `.cloudflare/types`.
 * No raw Postgres connection string (`DATABASE_URL`) exists in Worker runtime bindings.
 */
export type RuntimeAuthEnv = Env & {
  BETTER_AUTH_SECRET?: string;
  BETTER_AUTH_URL?: string;
  /** Step 17: HMAC key sealing elicitation confirmation state (never commit the real value). */
  REQUEST_STATE_HMAC_SECRET?: string;
  USE_TEST_EMBEDDER?: string;
  POLICY_SIMILARITY_THRESHOLD?: string;
};
