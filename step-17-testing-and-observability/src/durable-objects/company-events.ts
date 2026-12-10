import { DurableObject } from "cloudflare:workers";
import { tenantCompanyObjectName } from "../tenant/helpers";

/** Step 17 (L4): maximum simultaneous webhook subscriptions per company. */
export const MAX_COMPANY_SUBSCRIPTIONS = 20;

/**
 * One company-scoped Durable Object per tenant (`org:<orgId>:events`) holding
 * that company's webhook event subscriptions. The `EVENTS_QUEUE` consumer
 * reaches every subscriber with a single RPC from the envelope's orgId —
 * unlike per-user UserState objects, which would need a member registry plus
 * one RPC per user to find who subscribed (a deliberate trade-off: one
 * fan-out RPC per company instead of a member registry).
 *
 * Secrets live only here: DO storage is encrypted at rest, secrets are never
 * logged and never returned from any MCP method or tool. Poll subscriptions
 * need no storage (the client owns its registry and cursor, per SEP-3415).
 */

export interface WebhookSubscriptionRecord {
  subscriptionId: string;
  userId: string;
  name: string;
  argumentsJson: string;
  url: string;
  secret: string;
  /** Unix ms grant expiry; null = no expiry (only when the client sent ttlMs: null). */
  refreshBeforeMs: number | null;
  createdAtMs: number;
  updatedAtMs: number;
  active: boolean;
  lastDeliveryAtMs: number | null;
  /** Categorized error only (e.g. "timeout") — never raw bodies or headers. */
  lastError: string | null;
  failedSinceMs: number | null;
}

export interface UpsertSubscriptionInput {
  subscriptionId: string;
  userId: string;
  name: string;
  argumentsJson: string;
  url: string;
  secret: string;
  refreshBeforeMs: number | null;
  nowMs: number;
}

type SubscriptionRow = {
  subscription_id: string;
  user_id: string;
  name: string;
  arguments_json: string;
  url: string;
  secret: string;
  refresh_before_ms: number | null;
  created_at_ms: number;
  updated_at_ms: number;
  active: number;
  last_delivery_at_ms: number | null;
  last_error: string | null;
  failed_since_ms: number | null;
};

/** How long a successful callback verification is cached per (principal, URL). */
export const VERIFIED_URL_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function getCompanyEventsObjectName(orgId: string): string {
  // Same name `tenantObjectName(caller, "events")` produces for request-time callers.
  return tenantCompanyObjectName(orgId, "events");
}

/** Resolves the company's events Durable Object stub. Name derives only from the verified orgId. */
export function getCompanyEventsStub(
  env: Env,
  orgId: string,
): DurableObjectStub<CompanyEvents> {
  if (!env.COMPANY_EVENTS) {
    throw new Error("COMPANY_EVENTS Durable Object binding is not configured.");
  }
  return env.COMPANY_EVENTS.getByName(getCompanyEventsObjectName(orgId));
}

/**
 * Company Events Durable Object (`org:<orgId>:events`). SQLite-backed and
 * single-threaded, so subscription upserts/refreshes are strongly consistent
 * with delivery lookups for that company.
 */
export class CompanyEvents extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS subscriptions (
        subscription_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        arguments_json TEXT NOT NULL,
        url TEXT NOT NULL,
        secret TEXT NOT NULL,
        refresh_before_ms INTEGER,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        last_delivery_at_ms INTEGER,
        last_error TEXT,
        failed_since_ms INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_subscriptions_user_url_name
        ON subscriptions (user_id, url, name);

      CREATE TABLE IF NOT EXISTS verified_urls (
        user_id TEXT NOT NULL,
        url TEXT NOT NULL,
        verified_at_ms INTEGER NOT NULL,
        PRIMARY KEY (user_id, url)
      );
    `);
  }

  private toRecord(row: SubscriptionRow): WebhookSubscriptionRecord {
    return {
      subscriptionId: row.subscription_id,
      userId: row.user_id,
      name: row.name,
      argumentsJson: row.arguments_json,
      url: row.url,
      secret: row.secret,
      refreshBeforeMs:
        row.refresh_before_ms === null ? null : Number(row.refresh_before_ms),
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
      active: Number(row.active) === 1,
      lastDeliveryAtMs:
        row.last_delivery_at_ms === null
          ? null
          : Number(row.last_delivery_at_ms),
      lastError: row.last_error,
      failedSinceMs:
        row.failed_since_ms === null ? null : Number(row.failed_since_ms),
    };
  }

  private readRow(subscriptionId: string): SubscriptionRow | null {
    return (
      this.ctx.storage.sql
        .exec<SubscriptionRow>(
          `SELECT subscription_id, user_id, name, arguments_json, url, secret,
                  refresh_before_ms, created_at_ms, updated_at_ms, active,
                  last_delivery_at_ms, last_error, failed_since_ms
           FROM subscriptions WHERE subscription_id = ?`,
          subscriptionId,
        )
        .toArray()[0] ?? null
    );
  }

  /** True when this principal's callback URL passed verification within the cache window. */
  async isUrlVerified(
    userId: string,
    url: string,
    nowMs: number = Date.now(),
  ): Promise<boolean> {
    const row = this.ctx.storage.sql
      .exec<{ verified_at_ms: number }>(
        `SELECT verified_at_ms FROM verified_urls WHERE user_id = ? AND url = ?`,
        userId,
        url,
      )
      .toArray()[0];
    if (!row) {
      return false;
    }
    return nowMs - Number(row.verified_at_ms) < VERIFIED_URL_TTL_MS;
  }

  /** Records a successful verification handshake for (principal, URL). Never waived across principals. */
  async recordUrlVerified(
    userId: string,
    url: string,
    nowMs: number = Date.now(),
  ): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT INTO verified_urls (user_id, url, verified_at_ms) VALUES (?, ?, ?)
       ON CONFLICT (user_id, url) DO UPDATE SET verified_at_ms = EXCLUDED.verified_at_ms`,
      userId,
      url,
      nowMs,
    );
  }

  /** Counts active, unexpired subscriptions (Step 17 L4 cap pre-check). */
  async countActiveSubscriptions(nowMs: number = Date.now()): Promise<number> {
    const row = this.ctx.storage.sql
      .exec<{ n: number }>(
        `SELECT COUNT(*) AS n FROM subscriptions
         WHERE active = 1
           AND (refresh_before_ms IS NULL OR refresh_before_ms > ?)`,
        nowMs,
      )
      .toArray()[0];
    return row?.n ?? 0;
  }

  /**
   * Idempotent subscribe/refresh upsert by deterministic subscription id:
   * replaces the secret, re-grants the TTL, and reactivates suspended delivery.
   * Returns null when the per-company cap is reached for a NEW subscription
   * (Step 17 L4) — a return value, not a thrown RPC error, so the service
   * layer maps it to a clean protocol error. Refreshes never hit the cap.
   */
  async upsertSubscription(
    input: UpsertSubscriptionInput,
  ): Promise<WebhookSubscriptionRecord | null> {
    const existing = this.readRow(input.subscriptionId);
    if (!existing) {
      const activeCount = await this.countActiveSubscriptions(input.nowMs);
      if (activeCount >= MAX_COMPANY_SUBSCRIPTIONS) {
        return null;
      }
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO subscriptions (
         subscription_id, user_id, name, arguments_json, url, secret,
         refresh_before_ms, created_at_ms, updated_at_ms, active
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
       ON CONFLICT (subscription_id) DO UPDATE SET
         user_id = EXCLUDED.user_id,
         name = EXCLUDED.name,
         arguments_json = EXCLUDED.arguments_json,
         url = EXCLUDED.url,
         secret = EXCLUDED.secret,
         refresh_before_ms = EXCLUDED.refresh_before_ms,
         updated_at_ms = EXCLUDED.updated_at_ms,
         active = 1`,
      input.subscriptionId,
      input.userId,
      input.name,
      input.argumentsJson,
      input.url,
      input.secret,
      input.refreshBeforeMs,
      existing?.created_at_ms ?? input.nowMs,
      input.nowMs,
    );
    const row = this.readRow(input.subscriptionId);
    if (!row) {
      throw new Error("Subscription upsert did not persist.");
    }
    return this.toRecord(row);
  }

  /** Finds a subscription by its spec key (principal, URL, name, canonical arguments). */
  async findSubscriptionByKey(input: {
    userId: string;
    url: string;
    name: string;
    argumentsJson: string;
  }): Promise<WebhookSubscriptionRecord | null> {
    const row = this.ctx.storage.sql
      .exec<SubscriptionRow>(
        `SELECT subscription_id, user_id, name, arguments_json, url, secret,
                refresh_before_ms, created_at_ms, updated_at_ms, active,
                last_delivery_at_ms, last_error, failed_since_ms
         FROM subscriptions
         WHERE user_id = ? AND url = ? AND name = ? AND arguments_json = ?`,
        input.userId,
        input.url,
        input.name,
        input.argumentsJson,
      )
      .toArray()[0];
    return row ? this.toRecord(row) : null;
  }

  /** Lists active, unexpired subscriptions for one event type (consumer fan-out). */
  async listSubscriptionsForEvent(
    name: string,
    nowMs: number = Date.now(),
  ): Promise<WebhookSubscriptionRecord[]> {
    const rows = this.ctx.storage.sql
      .exec<SubscriptionRow>(
        `SELECT subscription_id, user_id, name, arguments_json, url, secret,
                refresh_before_ms, created_at_ms, updated_at_ms, active,
                last_delivery_at_ms, last_error, failed_since_ms
         FROM subscriptions
         WHERE name = ? AND active = 1
           AND (refresh_before_ms IS NULL OR refresh_before_ms > ?)`,
        name,
        nowMs,
      )
      .toArray();
    return rows.map((row) => this.toRecord(row));
  }

  /** Removes one subscription owned by `userId`. Returns false when nothing matched. */
  async unsubscribe(
    subscriptionId: string,
    userId: string,
  ): Promise<boolean> {
    const cursor = this.ctx.storage.sql.exec(
      `DELETE FROM subscriptions WHERE subscription_id = ? AND user_id = ?`,
      subscriptionId,
      userId,
    );
    return cursor.rowsWritten > 0;
  }

  /** Drops a subscription outright (e.g. its owner left the company). */
  async dropSubscription(subscriptionId: string): Promise<boolean> {
    const cursor = this.ctx.storage.sql.exec(
      `DELETE FROM subscriptions WHERE subscription_id = ?`,
      subscriptionId,
    );
    return cursor.rowsWritten > 0;
  }

  /**
   * Records a delivery outcome. Success clears the failure state; failure keeps
   * the first `failedSince` timestamp until a later success clears it.
   */
  async recordDeliveryOutcome(
    subscriptionId: string,
    outcome: { ok: boolean; errorCategory?: string; nowMs: number },
  ): Promise<void> {
    if (outcome.ok) {
      this.ctx.storage.sql.exec(
        `UPDATE subscriptions
         SET last_delivery_at_ms = ?, last_error = NULL, failed_since_ms = NULL,
             updated_at_ms = ?
         WHERE subscription_id = ?`,
        outcome.nowMs,
        outcome.nowMs,
        subscriptionId,
      );
      return;
    }
    this.ctx.storage.sql.exec(
      `UPDATE subscriptions
       SET last_error = ?, failed_since_ms = COALESCE(failed_since_ms, ?),
           updated_at_ms = ?
       WHERE subscription_id = ?`,
      outcome.errorCategory ?? "connection_refused",
      outcome.nowMs,
      outcome.nowMs,
      subscriptionId,
    );
  }
}
