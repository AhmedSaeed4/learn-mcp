import { DurableObject } from "cloudflare:workers";
import { sanitizeDbError } from "../db/client";
import { type TenantContext, tenantObjectName } from "../tenant/helpers";
import { deriveDeterministicOrderId } from "../tools/draft-shared";

export const WRITE_RATE_LIMIT_MAX = 20;
/** Step 16: reads are capped separately (and higher) so a looping client cannot run up embedding/scan costs (R5). */
export const READ_RATE_LIMIT_MAX = 120;
export const WRITE_RATE_LIMIT_WINDOW_MS = 60_000;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
export const SUBMIT_LOCK_TIMEOUT_MS = 90_000;
export const MAX_DRAFT_ITEMS = 50;
export const MAX_DRAFT_ITEM_QUANTITY = 10_000;

export type DraftOrderStatus = "pending" | "confirmed";

export interface DraftOrderItem {
  productId: string;
  quantity: number;
}

export interface DraftOrderSnapshot {
  draftId: string;
  customerId: string | null;
  orderDate: string | null;
  status: DraftOrderStatus;
  items: DraftOrderItem[];
  updatedAtMs: number;
  expiresAtMs: number;
}

export interface UpsertDraftInput {
  customerId?: string;
  orderDate?: string;
  status?: DraftOrderStatus;
  items?: DraftOrderItem[];
  nowMs?: number;
}

export interface RateLimitCheckResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
  retryAfterMs: number;
  resetAt: string;
}

export type UpsertDraftResult =
  | { ok: true; draft: DraftOrderSnapshot }
  | { ok: false; error: string };

export type BeginSubmitResult =
  | {
      status: "acquired";
      draft: DraftOrderSnapshot;
      submissionOrderId: string;
    }
  | {
      status: "already_submitted";
      draftId: string;
      orderId: string;
      submittedAtMs: number;
    }
  | { status: "in_flight"; draftId: string; submissionOrderId: string }
  | { status: "empty" }
  | { status: "missing_customer" };

/**
 * Lock-free preview for `submit_draft` (Step 16): mirrors `beginSubmit`'s
 * read-only classifications without taking the submit lock, so the tool can
 * bind a confirmation to the draft contents before locking. `preview` means
 * a real submission is about to happen; the other statuses are read-only
 * outcomes that need no confirmation.
 */
export type PeekSubmitResult =
  | { status: "preview"; draft: DraftOrderSnapshot }
  | {
      status: "already_submitted";
      draftId: string;
      orderId: string;
      submittedAtMs: number;
    }
  | { status: "in_flight"; draftId: string; submissionOrderId: string }
  | { status: "empty" }
  | { status: "missing_customer" };

type DraftOrderRow = {
  draft_id: string;
  customer_id: string | null;
  order_date: string | null;
  status: DraftOrderStatus;
  items_json: string;
  updated_at_ms: number;
  submitting_at_ms: number | null;
  submission_order_id: string | null;
};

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
 * Holds strongly consistent draft order state, submit lock/receipt state, and a sliding
 * 60-second write rate limit, while the `/mcp` handler itself remains stateless.
 */
export class UserState extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ensureSchema();
  }

  private ensureSchema(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS draft_order (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        draft_id TEXT NOT NULL,
        customer_id TEXT,
        order_date TEXT,
        status TEXT NOT NULL,
        items_json TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        submitting_at_ms INTEGER,
        submission_order_id TEXT
      );

      CREATE TABLE IF NOT EXISTS last_submission (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        draft_id TEXT NOT NULL,
        order_id TEXT NOT NULL,
        submitted_at_ms INTEGER NOT NULL
      );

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

      -- Step 16 (M1): single-use confirmation nonces. A jti lands here the
      -- moment its confirmation validates (TTL-bounded rows, pruned on
      -- consume and on alarm), so a sealed token/state cannot be replayed
      -- a second time inside its 600s validity window.
      CREATE TABLE IF NOT EXISTS consumed_confirmations (
        jti TEXT PRIMARY KEY,
        expires_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_consumed_confirmations_expires
        ON consumed_confirmations (expires_at_ms);
    `);

    const cols = this.ctx.storage.sql
      .exec<{ name: string }>(`PRAGMA table_info(draft_order)`)
      .toArray()
      .map((c) => c.name);
    if (!cols.includes("submitting_at_ms")) {
      this.ctx.storage.sql.exec(
        `ALTER TABLE draft_order ADD COLUMN submitting_at_ms INTEGER`,
      );
    }
    if (!cols.includes("submission_order_id")) {
      this.ctx.storage.sql.exec(
        `ALTER TABLE draft_order ADD COLUMN submission_order_id TEXT`,
      );
    }
  }

  private async bestEffortDeleteAlarm(): Promise<void> {
    try {
      await this.ctx.storage.deleteAlarm();
    } catch (error) {
      // Sanitised like every other log line: raw error objects can carry
      // storage internals that do not belong in logs (Step 16, R4/R8).
      console.error(`[UserState] deleteAlarm failed: ${sanitizeDbError(error)}`);
    }
  }

  private async bestEffortSetAlarm(timestampMs: number): Promise<void> {
    try {
      await this.ctx.storage.setAlarm(timestampMs);
    } catch (error) {
      console.error(`[UserState] setAlarm failed: ${sanitizeDbError(error)}`);
    }
  }

  private readRawDraftRow(): DraftOrderRow | null {
    return (
      this.ctx.storage.sql
        .exec<DraftOrderRow>(
          `SELECT draft_id, customer_id, order_date, status, items_json, updated_at_ms, submitting_at_ms, submission_order_id
           FROM draft_order
           WHERE id = 1`,
        )
        .toArray()[0] ?? null
    );
  }

  private toSnapshot(row: DraftOrderRow): DraftOrderSnapshot {
    const updatedAtMs = Number(row.updated_at_ms);
    return {
      draftId: row.draft_id,
      customerId: row.customer_id,
      orderDate: row.order_date,
      status: row.status,
      items: JSON.parse(row.items_json) as DraftOrderItem[],
      updatedAtMs,
      expiresAtMs: updatedAtMs + DRAFT_TTL_MS,
    };
  }

  private isExpired(row: DraftOrderRow, nowMs: number): boolean {
    return nowMs >= Number(row.updated_at_ms) + DRAFT_TTL_MS;
  }

  private isLockActive(row: DraftOrderRow, nowMs: number): boolean {
    if (row.submitting_at_ms === null) {
      return false;
    }
    return nowMs - Number(row.submitting_at_ms) < SUBMIT_LOCK_TIMEOUT_MS;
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

  /** Step 16: sliding 60-second window limiter allowing at most 120 read tool calls per user per minute. */
  async checkAndConsumeReadRateLimit(
    nowMs: number = Date.now(),
  ): Promise<RateLimitCheckResult> {
    return this.consumeRateLimit("read_rate_events", READ_RATE_LIMIT_MAX, nowMs);
  }

  /** Returns the user's active draft order, lazily expiring drafts at or past the 24-hour TTL. */
  async getDraft(nowMs: number = Date.now()): Promise<DraftOrderSnapshot | null> {
    const row = this.readRawDraftRow();
    if (!row) {
      return null;
    }

    if (this.isExpired(row, nowMs)) {
      this.ctx.storage.sql.exec(`DELETE FROM draft_order WHERE id = 1`);
      await this.bestEffortDeleteAlarm();
      return null;
    }

    return this.toSnapshot(row);
  }

  /**
   * Creates or updates the user's draft order, merging quantities for matching `productId`s,
   * rejecting concurrent edits while a submission is in flight, and scheduling a best-effort 24h alarm.
   */
  async upsertDraft(input: UpsertDraftInput): Promise<UpsertDraftResult> {
    const nowMs = input.nowMs ?? Date.now();
    let existing = this.readRawDraftRow();

    if (existing && this.isExpired(existing, nowMs)) {
      this.ctx.storage.sql.exec(`DELETE FROM draft_order WHERE id = 1`);
      existing = null;
    }

    if (existing && this.isLockActive(existing, nowMs)) {
      return {
        ok: false,
        error:
          "Your draft order is currently being submitted. Wait for submission to finish and call view_draft before retrying.",
      };
    }

    // Rotate draftId if recovering from a stale (>90s) submit attempt so edits never collide with a prior order.
    const recoveringStaleLock = existing !== null && existing.submitting_at_ms !== null;
    const draftId =
      !existing || recoveringStaleLock ? crypto.randomUUID() : existing.draft_id;
    const customerId =
      input.customerId !== undefined
        ? input.customerId
        : (existing?.customer_id ?? null);
    const orderDate =
      input.orderDate !== undefined
        ? input.orderDate
        : (existing?.order_date ?? null);
    const status: DraftOrderStatus =
      input.status !== undefined
        ? input.status
        : (existing?.status ?? "pending");

    const existingItems = existing
      ? (JSON.parse(existing.items_json) as DraftOrderItem[])
      : [];

    const mergedMap = new Map<string, number>();
    for (const item of existingItems) {
      mergedMap.set(item.productId, item.quantity);
    }
    for (const item of input.items ?? []) {
      const nextQty = (mergedMap.get(item.productId) ?? 0) + item.quantity;
      if (nextQty > MAX_DRAFT_ITEM_QUANTITY) {
        return {
          ok: false,
          error: `Quantity for product "${item.productId}" would reach ${nextQty}, exceeding the maximum of ${MAX_DRAFT_ITEM_QUANTITY} per line.`,
        };
      }
      mergedMap.set(item.productId, nextQty);
    }

    if (mergedMap.size > MAX_DRAFT_ITEMS) {
      return {
        ok: false,
        error: `Draft order cannot exceed ${MAX_DRAFT_ITEMS} distinct line items.`,
      };
    }

    const items: DraftOrderItem[] = Array.from(mergedMap.entries()).map(
      ([productId, quantity]) => ({ productId, quantity }),
    );

    this.ctx.storage.sql.exec(
      `INSERT INTO draft_order (id, draft_id, customer_id, order_date, status, items_json, updated_at_ms, submitting_at_ms, submission_order_id)
       VALUES (1, ?, ?, ?, ?, ?, ?, NULL, NULL)
       ON CONFLICT(id) DO UPDATE SET
         draft_id = excluded.draft_id,
         customer_id = excluded.customer_id,
         order_date = excluded.order_date,
         status = excluded.status,
         items_json = excluded.items_json,
         updated_at_ms = excluded.updated_at_ms,
         submitting_at_ms = NULL,
         submission_order_id = NULL`,
      draftId,
      customerId,
      orderDate,
      status,
      JSON.stringify(items),
      nowMs,
    );

    // Starting or updating a draft invalidates any previous order's retry receipt.
    this.ctx.storage.sql.exec(`DELETE FROM last_submission WHERE id = 1`);

    const expiresAtMs = nowMs + DRAFT_TTL_MS;
    await this.bestEffortSetAlarm(expiresAtMs);

    return {
      ok: true,
      draft: {
        draftId,
        customerId,
        orderDate,
        status,
        items,
        updatedAtMs: nowMs,
        expiresAtMs,
      },
    };
  }

  /** Receipt lookup shared by `beginSubmit` and `peekDraftForSubmit`. */
  private readSubmissionReceipt(
    nowMs: number,
  ): { draftId: string; orderId: string; submittedAtMs: number } | null {
    const receipt = this.ctx.storage.sql
      .exec<{
        draft_id: string;
        order_id: string;
        submitted_at_ms: number;
      }>(
        `SELECT draft_id, order_id, submitted_at_ms
         FROM last_submission
         WHERE id = 1`,
      )
      .toArray()[0];
    if (receipt && nowMs < Number(receipt.submitted_at_ms) + DRAFT_TTL_MS) {
      return {
        draftId: receipt.draft_id,
        orderId: receipt.order_id,
        submittedAtMs: Number(receipt.submitted_at_ms),
      };
    }
    return null;
  }

  /**
   * Lock-free classification of the draft for confirmation previews.
   * Expired drafts are pruned exactly as in `beginSubmit`; no lock is taken.
   */
  async peekDraftForSubmit(
    nowMs: number = Date.now(),
  ): Promise<PeekSubmitResult> {
    let row = this.readRawDraftRow();
    if (row && this.isExpired(row, nowMs)) {
      this.ctx.storage.sql.exec(`DELETE FROM draft_order WHERE id = 1`);
      await this.bestEffortDeleteAlarm();
      row = null;
    }

    if (!row) {
      const receipt = this.readSubmissionReceipt(nowMs);
      return receipt
        ? { status: "already_submitted", ...receipt }
        : { status: "empty" };
    }

    const snapshot = this.toSnapshot(row);
    if (snapshot.items.length === 0) {
      return { status: "empty" };
    }
    if (!snapshot.customerId) {
      return { status: "missing_customer" };
    }
    if (this.isLockActive(row, nowMs) && row.submission_order_id) {
      return {
        status: "in_flight",
        draftId: row.draft_id,
        submissionOrderId: row.submission_order_id,
      };
    }
    return { status: "preview", draft: snapshot };
  }

  /**
   * Acquires the per-draft submit lock (`submitting_at_ms`) and locks a deterministic `orderId`
   * bound to `(orgId, draftId)`. Returns `already_submitted` when a prior submit completed
   * and cleared the draft (so lost-response retries stay idempotent).
   */
  async beginSubmit(
    orgId: string,
    nowMs: number = Date.now(),
  ): Promise<BeginSubmitResult> {
    let row = this.readRawDraftRow();
    if (row && this.isExpired(row, nowMs)) {
      this.ctx.storage.sql.exec(`DELETE FROM draft_order WHERE id = 1`);
      await this.bestEffortDeleteAlarm();
      row = null;
    }

    if (!row) {
      const receipt = this.ctx.storage.sql
        .exec<{
          draft_id: string;
          order_id: string;
          submitted_at_ms: number;
        }>(
          `SELECT draft_id, order_id, submitted_at_ms
           FROM last_submission
           WHERE id = 1`,
        )
        .toArray()[0];

      if (
        receipt &&
        nowMs < Number(receipt.submitted_at_ms) + DRAFT_TTL_MS
      ) {
        return {
          status: "already_submitted",
          draftId: receipt.draft_id,
          orderId: receipt.order_id,
          submittedAtMs: Number(receipt.submitted_at_ms),
        };
      }
      return { status: "empty" };
    }

    const snapshot = this.toSnapshot(row);
    if (snapshot.items.length === 0) {
      return { status: "empty" };
    }
    if (!snapshot.customerId) {
      return { status: "missing_customer" };
    }

    if (this.isLockActive(row, nowMs) && row.submission_order_id) {
      return {
        status: "in_flight",
        draftId: row.draft_id,
        submissionOrderId: row.submission_order_id,
      };
    }

    const submissionOrderId =
      row.submission_order_id ??
      (await deriveDeterministicOrderId(orgId, row.draft_id));

    this.ctx.storage.sql.exec(
      `UPDATE draft_order
       SET submitting_at_ms = ?, submission_order_id = ?
       WHERE id = 1 AND draft_id = ?`,
      nowMs,
      submissionOrderId,
      row.draft_id,
    );

    return {
      status: "acquired",
      draft: snapshot,
      submissionOrderId,
    };
  }

  /**
   * Completes submission after Neon commit: deletes only the matching `draftId`, records the
   * receipt in `last_submission` for lost-response retries, and cancels the cleanup alarm.
   */
  async finishSubmit(
    draftId: string,
    orderId: string,
    nowMs: number = Date.now(),
  ): Promise<boolean> {
    const existing = this.readRawDraftRow();
    if (!existing || existing.draft_id !== draftId) {
      return false;
    }

    this.ctx.storage.sql.exec(
      `DELETE FROM draft_order WHERE id = 1 AND draft_id = ?`,
      draftId,
    );
    this.ctx.storage.sql.exec(
      `INSERT INTO last_submission (id, draft_id, order_id, submitted_at_ms)
       VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         draft_id = excluded.draft_id,
         order_id = excluded.order_id,
         submitted_at_ms = excluded.submitted_at_ms`,
      draftId,
      orderId,
      nowMs,
    );

    await this.bestEffortDeleteAlarm();
    return true;
  }

  /** Releases the in-flight submit lock on pre-commit failure so the draft remains editable. */
  async abortSubmit(draftId: string): Promise<void> {
    this.ctx.storage.sql.exec(
      `UPDATE draft_order
       SET submitting_at_ms = NULL
       WHERE id = 1 AND draft_id = ?`,
      draftId,
    );
  }

  /** Clears the active draft order and cancels its cleanup alarm only if a draft existed. */
  async clearDraft(): Promise<boolean> {
    const existing = this.readRawDraftRow();
    if (!existing) {
      return false;
    }
    this.ctx.storage.sql.exec(`DELETE FROM draft_order WHERE id = 1`);
    await this.bestEffortDeleteAlarm();
    return true;
  }

  /**
   * Step 16 (L2): compare-and-delete for `clear_draft`. Deletes the draft
   * only if it is still exactly the snapshot the user confirmed (same
   * draftId, customer and items JSON); an edit made while the confirmation
   * prompt was open makes the delete a no-op (returns false) instead of
   * discarding the newer draft.
   */
  async clearDraftIfMatches(
    draftId: string,
    customerId: string | null,
    itemsJson: string,
  ): Promise<boolean> {
    const cursor = this.ctx.storage.sql.exec(
      `DELETE FROM draft_order
       WHERE id = 1 AND draft_id = ? AND customer_id IS ? AND items_json = ?`,
      draftId,
      customerId,
      itemsJson,
    );
    if (cursor.rowsWritten > 0) {
      await this.bestEffortDeleteAlarm();
      return true;
    }
    return false;
  }

  /**
   * Step 16 (M1): consumes a confirmation `jti` exactly once. Prunes expired
   * nonces first, then records this one; returns false when the jti was
   * already consumed (replay). The DO serializes calls, so check-and-record
   * is atomic per user.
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

  /**
   * Alarm handler: prunes expired rate-limit timestamps and deletes expired drafts,
   * rescheduling instead of deleting if `updated_at_ms + 24h` is still in the future.
   */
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

    const row = this.readRawDraftRow();
    if (!row) {
      return;
    }

    const expiresAtMs = Number(row.updated_at_ms) + DRAFT_TTL_MS;
    if (expiresAtMs > nowMs) {
      await this.bestEffortSetAlarm(expiresAtMs);
      return;
    }

    this.ctx.storage.sql.exec(`DELETE FROM draft_order WHERE id = 1`);
  }
}
