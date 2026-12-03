import { Client, type ClientConfig, types } from "pg";
import type { RuntimeAuthEnv } from "../env";

export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
export const DEFAULT_QUERY_TIMEOUT_MS = 15_000;
const PG_DATE_OID = 1082;
let dateTypeParserRegistered = false;

/** Keeps Postgres `DATE` (OID 1082) values as `YYYY-MM-DD` strings instead of local-timezone `Date` objects. */
export function ensurePgDateTypeParser(): void {
  if (dateTypeParserRegistered) {
    return;
  }
  if (typeof types?.setTypeParser === "function") {
    types.setTypeParser(PG_DATE_OID, (value: string) => value);
    dateTypeParserRegistered = true;
  }
}

export class DbConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DbConfigError";
  }
}

export interface PgClientLike {
  on(event: "error", listener: (err: Error) => void): unknown;
  connect(): Promise<unknown>;
  query: Client["query"];
  end(): Promise<void>;
}

export interface WithPgClientOptions {
  connectionString?: string;
  createClient?: (config: ClientConfig) => PgClientLike;
  onSocketError?: (safeMessage: string) => void;
}

/** Redacts credentials and query tokens from database error messages before logging or returning to callers. */
export function sanitizeDbError(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "Unknown database error.";
  return raw
    .replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, "postgresql://[REDACTED]")
    .replace(/(PGPASSWORD|password)=[^\s&;"']+/gi, "$1=[REDACTED]")
    .replace(/\bnpg_[A-Za-z0-9_-]+/g, "[REDACTED_TOKEN]");
}

function isCloudflareWorkersRuntime(): boolean {
  return (
    typeof navigator !== "undefined" &&
    navigator.userAgent === "Cloudflare-Workers"
  );
}

/**
 * Validates and normalizes a Postgres connection string.
 * - Requires a `postgresql://` or `postgres://` URL.
 * - Normalizes `sslmode=require` to `sslmode=verify-full` to enforce strict TLS verification without `pg@8.23` warnings.
 * - Inside `workerd`, removes `channel_binding=require` because `cloudflare:sockets` (`pg-cloudflare`) cannot compute
 *   SCRAM-PLUS `tls-server-end-point` bindings, while keeping `sslmode=verify-full`.
 */
export function normalizeDatabaseUrl(
  rawUrl: string,
  options: { forWorkersRuntime?: boolean } = {},
): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new DbConfigError(
      "DATABASE_URL is missing. Set it in `.dev.vars` locally or via `wrangler secret put DATABASE_URL`.",
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new DbConfigError("DATABASE_URL must be a valid PostgreSQL URL.");
  }

  if (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:") {
    throw new DbConfigError(
      "DATABASE_URL must use the postgresql:// or postgres:// scheme.",
    );
  }
  if (!parsed.hostname) {
    throw new DbConfigError("DATABASE_URL must include a database hostname.");
  }

  const sslModeRaw = parsed.searchParams.get("sslmode");
  const sslMode = sslModeRaw?.trim().toLowerCase() ?? null;
  if (sslMode !== null && sslMode !== "require" && sslMode !== "verify-full") {
    throw new DbConfigError(
      `DATABASE_URL must use strict TLS (sslmode=verify-full or sslmode=require); "${sslModeRaw}" is not allowed.`,
    );
  }
  parsed.searchParams.set("sslmode", "verify-full");

  const forWorkers = options.forWorkersRuntime ?? isCloudflareWorkersRuntime();
  if (forWorkers && parsed.searchParams.has("channel_binding")) {
    parsed.searchParams.delete("channel_binding");
  }

  return parsed.toString();
}

/** Resolves `DATABASE_URL` from the Worker environment, failing closed if absent or malformed. */
export function requireDatabaseUrl(env: Env): string {
  const raw = (env as RuntimeAuthEnv).DATABASE_URL?.trim();
  if (!raw) {
    throw new DbConfigError(
      "Database configuration DATABASE_URL is missing. Set it in `.dev.vars` locally or via `wrangler secret put DATABASE_URL`.",
    );
  }
  return normalizeDatabaseUrl(raw);
}

/**
 * Runs an operation with a fresh per-request `pg.Client`.
 * Attaches an `error` listener immediately so dropped sockets log safely rather than crashing the Worker isolate,
 * and always awaits `client.end()` in `finally`.
 */
export async function withPgClient<TResult>(
  envOrOptions: Env | WithPgClientOptions,
  action: (client: PgClientLike) => Promise<TResult>,
  options: WithPgClientOptions = {},
): Promise<TResult> {
  ensurePgDateTypeParser();

  const isEnv =
    "AUTH_DB" in envOrOptions ||
    "DATABASE_URL" in envOrOptions ||
    !("connectionString" in envOrOptions || "createClient" in envOrOptions);

  const opts: WithPgClientOptions = isEnv ? options : (envOrOptions as WithPgClientOptions);
  const rawConnectionString =
    opts.connectionString ??
    (isEnv ? requireDatabaseUrl(envOrOptions as Env) : "");
  const connectionString = normalizeDatabaseUrl(rawConnectionString);

  const clientFactory =
    opts.createClient ?? ((config: ClientConfig) => new Client(config));

  const client = clientFactory({
    connectionString,
    connectionTimeoutMillis: DEFAULT_CONNECT_TIMEOUT_MS,
    query_timeout: DEFAULT_QUERY_TIMEOUT_MS,
  });

  const logSocketError =
    opts.onSocketError ??
    ((safeMessage: string) => {
      console.error(`[pg-client] Socket error: ${safeMessage}`);
    });

  let isClosing = false;

  // Attach error listener before connect() so unexpected server/network drops never become unhandled EventEmitter crashes.
  client.on("error", (err: Error) => {
    const safeMessage = sanitizeDbError(err);
    // pg-cloudflare emits "This socket has been closed." from its reader loop when client.end() closes the workerd socket.
    if (isClosing && /socket has been closed/i.test(safeMessage)) {
      return;
    }
    logSocketError(safeMessage);
  });

  try {
    await client.connect();
    return await action(client);
  } finally {
    isClosing = true;
    try {
      await client.end();
    } catch (closeError) {
      const safeCloseMessage = sanitizeDbError(closeError);
      if (!/socket has been closed/i.test(safeCloseMessage)) {
        logSocketError(`close failed: ${safeCloseMessage}`);
      }
    }
  }
}
