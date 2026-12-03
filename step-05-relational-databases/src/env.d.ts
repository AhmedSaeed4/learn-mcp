/**
 * Runtime variables supplied via `.dev.vars` locally or `wrangler secret put` in production.
 * Defined as a type alias rather than augmenting global `Env` so `wrangler types` never hits TS2687
 * modifier conflicts when `.dev.vars` defines `BETTER_AUTH_SECRET` / `BETTER_AUTH_URL` / `DATABASE_URL`.
 */
export type RuntimeAuthEnv = Env & {
  BETTER_AUTH_SECRET?: string;
  BETTER_AUTH_URL?: string;
  DATABASE_URL?: string;
};
