import { logDiagnostic } from "../telemetry/diagnostics.ts";
import { inSpan } from "../telemetry/spans.ts";
import { Client, type ClientConfig, types } from "pg";
import type { TenantDbBinding } from "../tenant/helpers.ts";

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

export interface PgConnectionOptions {
  createClient?: (config: ClientConfig) => PgClientLike;
  onSocketError?: (safeMessage: string) => void;
  requestId?: string;
}

export interface TenantDbContext {
  env: Env;
  orgId: string;
  dbBinding?: TenantDbBinding;
}

/**
 * Redacts credentials, tokens, and Postgres tuple `Key (...)=` row details
 * before logging or surfacing safe diagnostics.
 */
export function sanitizeDbError(error: unknown): string {
  const errObj =
    error && typeof error === "object" ? (error as { code?: unknown; message?: unknown }) : null;
  const codePrefix =
    errObj && typeof errObj.code === "string" && /^[0-9A-Z]{5}$/.test(errObj.code)
      ? `[PG ${errObj.code}] `
      : "";
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "Unknown database error.";
  const cleaned = raw
    .replace(/postgres(?:ql)?:\/\/[^\s"'`)]+/gi, "postgresql://[REDACTED]")
    .replace(/(PGPASSWORD|password|sslpassword)=[^\s&;"']+/gi, "$1=[REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
    .replace(/\bnpg_[A-Za-z0-9_-]+/g, "[REDACTED_TOKEN]")
    .replace(/Key\s*\([^)]+\)\s*=\s*\([^)]+\)/gi, "Key ([REDACTED])=([REDACTED])")
    .replace(/Failing row contains\s*\([^)]*\)/gi, "Failing row contains ([REDACTED])")
    .replace(/DETAIL:[\s\S]*/gi, "DETAIL: [REDACTED]")
    .replace(/CONTEXT:[\s\S]*/gi, "CONTEXT: [REDACTED]");
  return `${codePrefix}${cleaned}`;
}

function isCloudflareWorkersRuntime(): boolean {
  return (
    typeof navigator !== "undefined" &&
    navigator.userAgent === "Cloudflare-Workers"
  );
}

/**
 * Validates and normalizes a direct Postgres connection string (used by CLI scripts,
 * local Hyperdrive validation, and test owner setup).
 * - Requires `postgresql://` or `postgres://`.
 * - Enforces `sslmode=verify-full` (normalizing `sslmode=require`).
 * - Optionally rejects `-pooler` Neon endpoints when direct Hyperdrive origin hosts are required.
 */
export function normalizeDatabaseUrl(
  rawUrl: string,
  options: { forWorkersRuntime?: boolean; requireDirectHost?: boolean } = {},
): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new DbConfigError("Postgres connection string is missing.");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new DbConfigError("Postgres connection string must be a valid URL.");
  }

  if (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:") {
    throw new DbConfigError(
      "Postgres connection string must use the postgresql:// or postgres:// scheme.",
    );
  }
  if (!parsed.hostname) {
    throw new DbConfigError("Postgres connection string must include a hostname.");
  }

  if (options.requireDirectHost) {
    const firstLabel = parsed.hostname.toLowerCase().split(".")[0] ?? "";
    if (firstLabel.endsWith("-pooler")) {
      throw new DbConfigError(
        "Hyperdrive should target Neon's direct (non-'-pooler') host so Hyperdrive manages connection pooling cleanly.",
      );
    }
  }

  const sslModeRaw = parsed.searchParams.get("sslmode");
  const sslMode = sslModeRaw?.trim().toLowerCase() ?? null;
  if (sslMode !== null && sslMode !== "require" && sslMode !== "verify-full") {
    throw new DbConfigError(
      `Postgres connection string must use strict TLS (sslmode=verify-full or sslmode=require); "${sslModeRaw}" is not allowed.`,
    );
  }
  parsed.searchParams.set("sslmode", "verify-full");

  const forWorkers = options.forWorkersRuntime ?? isCloudflareWorkersRuntime();
  if (forWorkers && parsed.searchParams.has("channel_binding")) {
    parsed.searchParams.delete("channel_binding");
  }

  return parsed.toString();
}

async function runWithOpenedPgClient<TResult>(
  connectionString: string,
  action: (client: PgClientLike) => Promise<TResult>,
  options: PgConnectionOptions = {},
): Promise<TResult> {
  ensurePgDateTypeParser();

  const clientFactory =
    options.createClient ?? ((config: ClientConfig) => new Client(config));

  const client = clientFactory({
    connectionString,
    connectionTimeoutMillis: DEFAULT_CONNECT_TIMEOUT_MS,
    query_timeout: DEFAULT_QUERY_TIMEOUT_MS,
  });

  function logSocketError(error: unknown, safeMessage: string): void {
    if (options.onSocketError) options.onSocketError(safeMessage);
    else logDiagnostic("error", "neon.socket_error", error, options.requestId);
  }

  let isClosing = false;

  // Attach error listener before connect() so unexpected server/network drops never crash the isolate.
  client.on("error", (err: Error) => {
    const safeMessage = sanitizeDbError(err);
    if (isClosing && /socket has been closed/i.test(safeMessage)) {
      return;
    }
    logSocketError(err, safeMessage);
  });

  try {
    await inSpan("stockroom.neon.connect", {}, () => client.connect());
    return await action(client);
  } finally {
    isClosing = true;
    try {
      await client.end();
    } catch (closeError) {
      const safeCloseMessage = sanitizeDbError(closeError);
      if (!/socket has been closed/i.test(safeCloseMessage)) {
        logSocketError(closeError, `close failed: ${safeCloseMessage}`);
      }
    }
  }
}

/**
 * Connects directly to Neon using an explicit Postgres connection string.
 * Reserved for CLI migration/seed scripts and test-branch setup/verification (never Worker tools).
 */
export async function withDirectPgClient<TResult>(
  rawConnectionString: string,
  action: (client: PgClientLike) => Promise<TResult>,
  options: PgConnectionOptions & { forWorkersRuntime?: boolean } = {},
): Promise<TResult> {
  const connectionString = normalizeDatabaseUrl(rawConnectionString, {
    forWorkersRuntime: options.forWorkersRuntime,
  });
  return runWithOpenedPgClient(connectionString, action, options);
}

/**
 * Connects through Cloudflare Hyperdrive (`env.HYPERDRIVE` or `env.HYPERDRIVE_ENTERPRISE`).
 * Hyperdrive terminates upstream TLS to Neon, so its internal `*.hyperdrive.local`
 * connection string is passed verbatim to `pg.Client`.
 */
export async function withHyperdriveClient<TResult>(
  env: Env,
  action: (client: PgClientLike) => Promise<TResult>,
  options: PgConnectionOptions = {},
  bindingName: TenantDbBinding = "HYPERDRIVE",
): Promise<TResult> {
  const hyperdrive = (env as unknown as Record<string, Hyperdrive | undefined>)[
    bindingName
  ];
  const connectionString = hyperdrive?.connectionString?.trim();
  if (!connectionString) {
    throw new DbConfigError(
      `Hyperdrive binding ${bindingName} is missing. Configure it in cloudflare.config.ts and set CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${bindingName} in .dev.vars for local development.`,
    );
  }
  return runWithOpenedPgClient(connectionString, action, options);
}

/**
 * Runs a database operation inside a single PostgreSQL transaction scoped to one verified company.
 * Sets `app.tenant_id` transaction-locally (`set_config(..., $1, true)`) so pooled Hyperdrive
 * connections never retain a previous caller's tenant state after COMMIT or ROLLBACK.
 */
export async function forTenant<TResult>(
  ctx: TenantDbContext,
  fn: (tx: PgClientLike) => Promise<TResult>,
  options: PgConnectionOptions = {},
): Promise<TResult> {
  const orgId = ctx.orgId.trim();
  if (!orgId || /\s/.test(orgId) || /[\u0000-\u001F\u007F]/.test(orgId)) {
    throw new DbConfigError(
      "Verified tenant organization ID is missing or invalid.",
    );
  }

  return withHyperdriveClient(
    ctx.env,
    async (client) => {
      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [
          orgId,
        ]);
        const result = await fn(client);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      }
    },
    options,
    ctx.dbBinding ?? "HYPERDRIVE",
  );
}

export async function verifiedBillingOwner(env:Env,binding:TenantDbBinding,ref:string){
 return withHyperdriveClient(env, async client=>{
   const r=await client.query<{org:string|null}>("SELECT billing_private.billing_lookup($1,$2) org",[env.QUEUE_NAME_PREFIX,ref]);
   return r.rows[0]?.org;
 },{},binding);
}
