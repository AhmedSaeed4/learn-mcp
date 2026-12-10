import {
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  DRAFT_TTL_MS,
  READ_RATE_LIMIT_MAX,
  SUBMIT_LOCK_TIMEOUT_MS,
  WRITE_RATE_LIMIT_MAX,
  WRITE_RATE_LIMIT_WINDOW_MS,
  getUserStateObjectName,
  getUserStateStub,
} from "../../src/durable-objects/user-state";

describe("UserState Durable Object unit, isolation, concurrency, and alarm tests", () => {
  it("isolates users with the same userId in different companies into distinct Durable Objects", async () => {
    const sharedUserId = `user_same_${crypto.randomUUID()}`;
    const orgAlpha = `org_alpha_${crypto.randomUUID()}`;
    const orgBeta = `org_beta_${crypto.randomUUID()}`;

    const nameA = getUserStateObjectName({
      orgId: orgAlpha,
      userId: sharedUserId,
    });
    const nameB = getUserStateObjectName({
      orgId: orgBeta,
      userId: sharedUserId,
    });
    expect(nameA).toBe(`org:${orgAlpha}:user:${sharedUserId}`);
    expect(nameB).toBe(`org:${orgBeta}:user:${sharedUserId}`);
    expect(nameA).not.toBe(nameB);

    const stubA = getUserStateStub(env, {
      orgId: orgAlpha,
      userId: sharedUserId,
    });
    const stubB = getUserStateStub(env, {
      orgId: orgBeta,
      userId: sharedUserId,
    });
    expect(stubA.id.toString()).not.toBe(stubB.id.toString());

    const upsertA = await stubA.upsertDraft({
      customerId: "CUST-ALPHA",
      items: [{ productId: "PROD-RICE25", quantity: 3 }],
    });
    expect(upsertA.ok).toBe(true);

    // Company B user with the identical userId sees no draft and keeps its full rate limit.
    expect(await stubB.getDraft()).toBeNull();
    const rateB = await stubB.checkAndConsumeWriteRateLimit();
    expect(rateB.allowed).toBe(true);
    expect(rateB.remaining).toBe(WRITE_RATE_LIMIT_MAX - 1);
  });

  it("enforces an exact 20/min sliding 60-second write rate limit under simultaneous calls", async () => {
    const caller = {
      orgId: `org_rl_${crypto.randomUUID()}`,
      userId: `user_rl_${crypto.randomUUID()}`,
    };
    const stub = getUserStateStub(env, caller);
    const t0 = 1_800_000_000_000;

    // 1st call at t0, then 24 simultaneous calls at t0 + 10_000 -> 19 more allowed (20 total), 5 blocked.
    const first = await stub.checkAndConsumeWriteRateLimit(t0);
    expect(first.allowed).toBe(true);
    expect(first.remaining).toBe(WRITE_RATE_LIMIT_MAX - 1);

    const burstResults = await Promise.all(
      Array.from({ length: 24 }, () =>
        stub.checkAndConsumeWriteRateLimit(t0 + 10_000),
      ),
    );

    const allowed = burstResults.filter((r) => r.allowed);
    const blocked = burstResults.filter((r) => !r.allowed);
    expect(allowed).toHaveLength(WRITE_RATE_LIMIT_MAX - 1);
    expect(blocked).toHaveLength(5);
    for (const denied of blocked) {
      expect(denied.limit).toBe(WRITE_RATE_LIMIT_MAX);
      expect(denied.remaining).toBe(0);
      expect(denied.retryAfterSeconds).toBe(50);
      expect(denied.resetAt).toBe(
        new Date(t0 + WRITE_RATE_LIMIT_WINDOW_MS).toISOString(),
      );
    }

    // Still blocked 59.9 seconds after t0.
    const justBeforeExpiry = await stub.checkAndConsumeWriteRateLimit(
      t0 + WRITE_RATE_LIMIT_WINDOW_MS - 100,
    );
    expect(justBeforeExpiry.allowed).toBe(false);
    expect(justBeforeExpiry.retryAfterSeconds).toBe(1);

    // At t0 + 60_001 only the 1st call has aged out; the 19 calls at t0 + 10_000 remain active.
    const afterFirstExpires = await stub.checkAndConsumeWriteRateLimit(
      t0 + WRITE_RATE_LIMIT_WINDOW_MS + 1,
    );
    expect(afterFirstExpires.allowed).toBe(true);
    expect(afterFirstExpires.remaining).toBe(0);

    // Next call is blocked until the t0 + 10_000 batch ages out at t0 + 70_000.
    const nextBlocked = await stub.checkAndConsumeWriteRateLimit(
      t0 + WRITE_RATE_LIMIT_WINDOW_MS + 2,
    );
    expect(nextBlocked.allowed).toBe(false);
    expect(nextBlocked.retryAfterSeconds).toBe(10);
  });

  it("merges draft quantities, survives eviction, reschedules fresh alarms, and clears expired drafts on alarm()", async () => {
    const caller = {
      orgId: `org_draft_${crypto.randomUUID()}`,
      userId: `user_draft_${crypto.randomUUID()}`,
    };
    const stub = getUserStateStub(env, caller);

    const t1 = Date.now();
    const first = await stub.upsertDraft({
      customerId: "CUST-001",
      items: [{ productId: "PROD-RICE25", quantity: 2 }],
      nowMs: t1,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("Expected first upsert to succeed");

    const t2 = t1 + 5_000;
    const second = await stub.upsertDraft({
      items: [
        { productId: "PROD-RICE25", quantity: 4 },
        { productId: "PROD-OIL05", quantity: 1 },
      ],
      nowMs: t2,
    });
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error("Expected second upsert to succeed");

    expect(second.draft.draftId).toBe(first.draft.draftId);
    expect(second.draft.customerId).toBe("CUST-001");
    expect(second.draft.items).toEqual([
      { productId: "PROD-RICE25", quantity: 6 },
      { productId: "PROD-OIL05", quantity: 1 },
    ]);

    const scheduledAlarm = await runInDurableObject(
      stub,
      async (_instance, state) => state.storage.getAlarm(),
    );
    expect(scheduledAlarm).toBe(t2 + DRAFT_TTL_MS);

    // Evict the DO from memory and confirm SQLite storage still holds the draft.
    await evictDurableObject(stub);
    const reloaded = await stub.getDraft();
    expect(reloaded?.draftId).toBe(first.draft.draftId);
    expect(reloaded?.items).toHaveLength(2);

    // If alarm() fires while updated_at_ms + 24h is still in the future, it reschedules instead of deleting.
    const freshAlarmRan = await runDurableObjectAlarm(stub);
    expect(freshAlarmRan).toBe(true);
    expect((await stub.getDraft())?.draftId).toBe(first.draft.draftId);
    const rescheduledAlarm = await runInDurableObject(
      stub,
      async (_instance, state) => state.storage.getAlarm(),
    );
    expect(rescheduledAlarm).toBe(t2 + DRAFT_TTL_MS);

    // Once updated_at_ms + 24h has passed, alarm() deletes the stale draft and prunes old rate events.
    await runInDurableObject(stub, async (_instance, state) => {
      const expiredTs = Date.now() - DRAFT_TTL_MS - 1_000;
      state.storage.sql.exec(
        `UPDATE draft_order SET updated_at_ms = ? WHERE id = 1`,
        expiredTs,
      );
      state.storage.sql.exec(
        `INSERT INTO write_rate_events (ts_ms) VALUES (?)`,
        expiredTs,
      );
    });

    const expiredAlarmRan = await runDurableObjectAlarm(stub);
    expect(expiredAlarmRan).toBe(true);
    expect(await stub.getDraft()).toBeNull();
    expect(await runDurableObjectAlarm(stub)).toBe(false);

    const remainingRateRows = await runInDurableObject(
      stub,
      async (_instance, state) =>
        state.storage.sql.exec(`SELECT ts_ms FROM write_rate_events`).toArray(),
    );
    expect(remainingRateRows).toHaveLength(0);
  });

  it("lazily expires stale drafts in getDraft() once 24 hours have elapsed", async () => {
    const caller = {
      orgId: `org_lazy_${crypto.randomUUID()}`,
      userId: `user_lazy_${crypto.randomUUID()}`,
    };
    const stub = getUserStateStub(env, caller);
    const t0 = Date.now();

    const created = await stub.upsertDraft({
      customerId: "CUST-001",
      items: [{ productId: "PROD-RICE25", quantity: 1 }],
      nowMs: t0,
    });
    expect(created.ok).toBe(true);

    expect(await stub.getDraft(t0 + DRAFT_TTL_MS - 1)).not.toBeNull();
    expect(await stub.getDraft(t0 + DRAFT_TTL_MS)).toBeNull();

    // Row was removed from SQLite and alarm cancelled.
    const rowCount = await runInDurableObject(stub, async (_instance, state) => {
      const rows = state.storage.sql
        .exec(`SELECT draft_id FROM draft_order WHERE id = 1`)
        .toArray();
      const alarm = await state.storage.getAlarm();
      return { rows: rows.length, alarm };
    });
    expect(rowCount).toEqual({ rows: 0, alarm: null });
  });

  it("locks draft edits during beginSubmit(), preserves orderId across abortSubmit(), and records last_submission on finishSubmit()", async () => {
    const caller = {
      orgId: `org_lock_${crypto.randomUUID()}`,
      userId: `user_lock_${crypto.randomUUID()}`,
    };
    const stub = getUserStateStub(env, caller);
    const t0 = Date.now();

    const upsert1 = await stub.upsertDraft({
      customerId: "CUST-001",
      items: [{ productId: "PROD-RICE25", quantity: 2 }],
      nowMs: t0,
    });
    expect(upsert1.ok).toBe(true);
    if (!upsert1.ok) throw new Error("Expected upsert1 to succeed");

    // Acquire submit lock.
    const acquired = await stub.beginSubmit(caller.orgId, t0 + 1_000);
    expect(acquired.status).toBe("acquired");
    if (acquired.status !== "acquired") throw new Error("Expected acquired");

    // Concurrent upsertDraft while lock is active is rejected without losing items.
    const blockedEdit = await stub.upsertDraft({
      items: [{ productId: "PROD-OIL05", quantity: 1 }],
      nowMs: t0 + 2_000,
    });
    expect(blockedEdit.ok).toBe(false);

    // Concurrent beginSubmit reports in_flight.
    const secondBegin = await stub.beginSubmit(caller.orgId, t0 + 2_000);
    expect(secondBegin).toEqual({
      status: "in_flight",
      draftId: upsert1.draft.draftId,
      submissionOrderId: acquired.submissionOrderId,
    });

    // abortSubmit releases the lock while keeping the locked submissionOrderId for retries.
    await stub.abortSubmit(upsert1.draft.draftId);
    const reacquired = await stub.beginSubmit(caller.orgId, t0 + 3_000);
    expect(reacquired.status).toBe("acquired");
    if (reacquired.status !== "acquired") throw new Error("Expected reacquired");
    expect(reacquired.submissionOrderId).toBe(acquired.submissionOrderId);

    // finishSubmit deletes matching draftId, cancels alarm, and enables already_submitted receipt.
    const finished = await stub.finishSubmit(
      upsert1.draft.draftId,
      acquired.submissionOrderId,
      t0 + 4_000,
    );
    expect(finished).toBe(true);
    expect(await stub.getDraft(t0 + 4_000)).toBeNull();

    const retryAfterFinish = await stub.beginSubmit(caller.orgId, t0 + 5_000);
    expect(retryAfterFinish).toEqual({
      status: "already_submitted",
      draftId: upsert1.draft.draftId,
      orderId: acquired.submissionOrderId,
      submittedAtMs: t0 + 4_000,
    });

    // Stale >90s lock recovery rotates draftId when edited.
    const newDraft = await stub.upsertDraft({
      customerId: "CUST-001",
      items: [{ productId: "PROD-RICE25", quantity: 1 }],
      nowMs: t0 + 10_000,
    });
    expect(newDraft.ok).toBe(true);
    if (!newDraft.ok) throw new Error("Expected newDraft");
    await stub.beginSubmit(caller.orgId, t0 + 11_000);
    const recoveredEdit = await stub.upsertDraft({
      items: [{ productId: "PROD-OIL05", quantity: 2 }],
      nowMs: t0 + 11_000 + SUBMIT_LOCK_TIMEOUT_MS + 1,
    });
    expect(recoveredEdit.ok).toBe(true);
    if (!recoveredEdit.ok) throw new Error("Expected stale lock recovery");
    expect(recoveredEdit.draft.draftId).not.toBe(newDraft.draft.draftId);
    expect(recoveredEdit.draft.items).toHaveLength(2);
  });

  it("enforces a separate 120/min read bucket that never consumes write budget (Step 16)", async () => {
    const caller = {
      orgId: `org_readrl_${crypto.randomUUID()}`,
      userId: `user_readrl_${crypto.randomUUID()}`,
    };
    const stub = getUserStateStub(env, caller);
    const t0 = 1_700_000_100_000;

    const first = await stub.checkAndConsumeReadRateLimit(t0);
    expect(first).toMatchObject({
      allowed: true,
      limit: READ_RATE_LIMIT_MAX,
      remaining: READ_RATE_LIMIT_MAX - 1,
    });

    // Fill the rest of the read window deterministically.
    let lastAllowed = first;
    for (let i = 1; i < READ_RATE_LIMIT_MAX; i++) {
      lastAllowed = await stub.checkAndConsumeReadRateLimit(t0 + i);
      expect(lastAllowed.allowed).toBe(true);
    }
    expect(lastAllowed.remaining).toBe(0);

    const refused = await stub.checkAndConsumeReadRateLimit(t0 + READ_RATE_LIMIT_MAX);
    expect(refused.allowed).toBe(false);
    expect(refused.limit).toBe(READ_RATE_LIMIT_MAX);
    expect(refused.remaining).toBe(0);
    expect(refused.retryAfterMs).toBeGreaterThan(0);

    // The write bucket is untouched by all that reading.
    const write = await stub.checkAndConsumeWriteRateLimit(t0 + READ_RATE_LIMIT_MAX);
    expect(write.allowed).toBe(true);
    expect(write.remaining).toBe(WRITE_RATE_LIMIT_MAX - 1);

    // Sliding window: after the window passes, reads are allowed again.
    const afterWindow = await stub.checkAndConsumeReadRateLimit(
      t0 + WRITE_RATE_LIMIT_WINDOW_MS + READ_RATE_LIMIT_MAX + 1,
    );
    expect(afterWindow.allowed).toBe(true);
  });

  it("peekDraftForSubmit classifies without taking the submit lock (Step 16)", async () => {
    const stub = getUserStateStub(env, {
      orgId: `org_peek_${crypto.randomUUID()}`,
      userId: `user_peek_${crypto.randomUUID()}`,
    });
    // Real-clock based: a fixed past epoch would make the draft cleanup
    // alarm (updated + 24h) fire immediately and delete the draft.
    const t0 = Date.now() - 60_000;

    expect((await stub.peekDraftForSubmit(t0)).status).toBe("empty");

    const firstUpsert = await stub.upsertDraft({
      items: [{ productId: "PROD-RICE25", quantity: 1 }],
      nowMs: t0,
    });
    expect(firstUpsert.ok).toBe(true);
    expect((await stub.peekDraftForSubmit(t0 + 1)).status).toBe(
      "missing_customer",
    );

    const secondUpsert = await stub.upsertDraft({
      customerId: "CUST-001",
      nowMs: t0 + 2,
    });
    expect(secondUpsert).toMatchObject({ ok: true });
    const preview = await stub.peekDraftForSubmit(t0 + 3);
    expect(preview.status).toBe("preview");
    if (preview.status !== "preview") throw new Error("expected preview");
    expect(preview.draft.customerId).toBe("CUST-001");

    // No lock was taken: upsert still works immediately, no stale-lock rotation.
    const edited = await stub.upsertDraft({
      items: [{ productId: "PROD-RICE25", quantity: 5 }],
      nowMs: t0 + 4,
    });
    expect(edited.ok).toBe(true);
    if (!edited.ok) throw new Error("expected edit ok");
    expect(edited.draft.draftId).toBe(preview.draft.draftId);
  });
});
