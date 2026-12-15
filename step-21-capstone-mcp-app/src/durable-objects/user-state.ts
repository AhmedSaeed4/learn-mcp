import { DurableObject } from "cloudflare:workers";
import { type TenantContext, tenantObjectName } from "../tenant/helpers";

export const WRITE_RATE_LIMIT_MAX = 20;
/** Reads are capped separately (and higher) so a looping client cannot run up DB/tool abuse costs. */
export const READ_RATE_LIMIT_MAX = 120;
export const WRITE_RATE_LIMIT_WINDOW_MS = 60_000;

export interface RateLimitCheckResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
  retryAfterMs: number;
  resetAt: string;
}

/**
 * Returns the canonical tenant-scoped Durable Object name (`org:<orgId>:user:<userId>`).
 * Always derived from the verified `TenantContext`, never from tool input.
 */
export function getUserStateObjectName(
  caller: Pick<TenantContext, "orgId" | "userId">,
): string {
  return tenantObjectName(caller);
}

/** Resolves the caller's `UserState` Durable Object stub scoped by verified company and user IDs. */
export function getUserStateStub(
  env: Env,
  caller: Pick<TenantContext, "orgId" | "userId">,
): DurableObjectStub<UserState> {
  if (!env.USER_STATE) {
    throw new Error("USER_STATE Durable Object binding is not configured.");
  }
  return env.USER_STATE.getByName(getUserStateObjectName(caller));
}

/**
 * Per-user SQLite-backed Durable Object (`org:<orgId>:user:<userId>`).
 * Retains per-user sliding 60-second read/write rate limits and single-use confirmation
 * nonces (`consumed_confirmations`), while the `/mcp` handler itself remains stateless.
 */
export class UserState extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ensureSchema();
  }

  private ensureSchema(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS write_rate_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS read_rate_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_write_rate_events_ts
        ON write_rate_events (ts_ms);

      CREATE INDEX IF NOT EXISTS idx_read_rate_events_ts
        ON read_rate_events (ts_ms);

      -- Single-use confirmation nonces. A jti lands here the moment its
      -- confirmation validates (TTL-bounded rows, pruned on consume and on alarm),
      -- so a sealed token/state cannot be replayed inside its 600s validity window.
      CREATE TABLE IF NOT EXISTS consumed_confirmations (
        jti TEXT PRIMARY KEY,
        expires_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_consumed_confirmations_expires
        ON consumed_confirmations (expires_at_ms);
    `);
  }

  /**
   * Sliding 60-second window limiter over one event table.
   * Uses SQLite inside the single-threaded Durable Object so concurrent calls serialize cleanly.
   * `table` is always one of the two internal constants below — never caller input.
   */
  private consumeRateLimit(
    table: "write_rate_events" | "read_rate_events",
    max: number,
    nowMs: number,
  ): RateLimitCheckResult {
    const cutoffMs = nowMs - WRITE_RATE_LIMIT_WINDOW_MS;
    this.ctx.storage.sql.exec(
      `DELETE FROM ${table} WHERE ts_ms <= ?`,
      cutoffMs,
    );

    const activeRows = this.ctx.storage.sql
      .exec<{ ts_ms: number }>(
        `SELECT ts_ms FROM ${table} ORDER BY ts_ms ASC`,
      )
      .toArray();

    if (activeRows.length >= max) {
      const oldestTs = Number(activeRows[0]?.ts_ms ?? nowMs);
      const resetAtMs = oldestTs + WRITE_RATE_LIMIT_WINDOW_MS;
      const retryAfterMs = Math.max(1, resetAtMs - nowMs);
      return {
        allowed: false,
        limit: max,
        remaining: 0,
        retryAfterMs,
        retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
        resetAt: new Date(resetAtMs).toISOString(),
      };
    }

    this.ctx.storage.sql.exec(
      `INSERT INTO ${table} (ts_ms) VALUES (?)`,
      nowMs,
    );

    const used = activeRows.length + 1;
    const resetAtMs = nowMs + WRITE_RATE_LIMIT_WINDOW_MS;
    return {
      allowed: true,
      limit: max,
      remaining: Math.max(0, max - used),
      retryAfterMs: 0,
      retryAfterSeconds: 0,
      resetAt: new Date(resetAtMs).toISOString(),
    };
  }

  /** Sliding 60-second window rate limiter allowing at most 20 write tool calls per user per minute. */
  async checkAndConsumeWriteRateLimit(
    nowMs: number = Date.now(),
  ): Promise<RateLimitCheckResult> {
    return this.consumeRateLimit("write_rate_events", WRITE_RATE_LIMIT_MAX, nowMs);
  }

  /** Sliding 60-second window limiter allowing at most 120 read tool calls per user per minute. */
  async checkAndConsumeReadRateLimit(
    nowMs: number = Date.now(),
  ): Promise<RateLimitCheckResult> {
    return this.consumeRateLimit("read_rate_events", READ_RATE_LIMIT_MAX, nowMs);
  }

  /**
   * Consumes a confirmation `jti` exactly once. Prunes expired nonces first,
   * then records this one; returns false when the jti was already consumed (replay).
   * The DO serializes calls, so check-and-record is atomic per user.
   */
  async consumeConfirmationJti(
    jti: string,
    expiresAtMs: number,
    nowMs: number = Date.now(),
  ): Promise<boolean> {
    if (!/^[A-Za-z0-9-]{8,128}$/.test(jti)) {
      return false;
    }
    this.ctx.storage.sql.exec(
      `DELETE FROM consumed_confirmations WHERE expires_at_ms <= ?`,
      nowMs,
    );
    const cursor = this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO consumed_confirmations (jti, expires_at_ms) VALUES (?, ?)`,
      jti,
      expiresAtMs,
    );
    return cursor.rowsWritten > 0;
  }

  /** Alarm handler: prunes expired rate-limit timestamps and consumed confirmation nonces. */
  async alarm(): Promise<void> {
    const nowMs = Date.now();
    this.ctx.storage.sql.exec(
      `DELETE FROM write_rate_events WHERE ts_ms <= ?`,
      nowMs - WRITE_RATE_LIMIT_WINDOW_MS,
    );
    this.ctx.storage.sql.exec(
      `DELETE FROM read_rate_events WHERE ts_ms <= ?`,
      nowMs - WRITE_RATE_LIMIT_WINDOW_MS,
    );
    this.ctx.storage.sql.exec(
      `DELETE FROM consumed_confirmations WHERE expires_at_ms <= ?`,
      nowMs,
    );
  }
}
