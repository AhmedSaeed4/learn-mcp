import { runDurableObjectAlarm } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  READ_RATE_LIMIT_MAX,
  WRITE_RATE_LIMIT_MAX,
  WRITE_RATE_LIMIT_WINDOW_MS,
  getUserStateObjectName,
  getUserStateStub,
} from "../../src/durable-objects/user-state";

describe("UserState Durable Object security & rate-limit tests", () => {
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

    const jti = crypto.randomUUID();
    const t0 = 1_800_000_000_000;
    expect(await stubA.consumeConfirmationJti(jti, t0 + 600_000, t0)).toBe(true);
    // Replay in the same company+user DO fails; Company B with the same userId keeps its own state.
    expect(await stubA.consumeConfirmationJti(jti, t0 + 600_000, t0 + 1)).toBe(false);
    expect(await stubB.consumeConfirmationJti(jti, t0 + 600_000, t0 + 1)).toBe(true);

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

    const justBeforeExpiry = await stub.checkAndConsumeWriteRateLimit(
      t0 + WRITE_RATE_LIMIT_WINDOW_MS - 100,
    );
    expect(justBeforeExpiry.allowed).toBe(false);
    expect(justBeforeExpiry.retryAfterSeconds).toBe(1);

    const afterFirstExpires = await stub.checkAndConsumeWriteRateLimit(
      t0 + WRITE_RATE_LIMIT_WINDOW_MS + 1,
    );
    expect(afterFirstExpires.allowed).toBe(true);
    expect(afterFirstExpires.remaining).toBe(0);

    const nextBlocked = await stub.checkAndConsumeWriteRateLimit(
      t0 + WRITE_RATE_LIMIT_WINDOW_MS + 2,
    );
    expect(nextBlocked.allowed).toBe(false);
    expect(nextBlocked.retryAfterSeconds).toBe(10);
  });

  it("enforces a separate 120/min read bucket that never consumes write budget", async () => {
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

    const write = await stub.checkAndConsumeWriteRateLimit(t0 + READ_RATE_LIMIT_MAX);
    expect(write.allowed).toBe(true);
    expect(write.remaining).toBe(WRITE_RATE_LIMIT_MAX - 1);

    const afterWindow = await stub.checkAndConsumeReadRateLimit(
      t0 + WRITE_RATE_LIMIT_WINDOW_MS + READ_RATE_LIMIT_MAX + 1,
    );
    expect(afterWindow.allowed).toBe(true);
  });

  it("consumes confirmation nonces atomically and prunes expired nonces on alarm", async () => {
    const stub = getUserStateStub(env, {
      orgId: `org_nonce_${crypto.randomUUID()}`,
      userId: `user_nonce_${crypto.randomUUID()}`,
    });
    const jti = crypto.randomUUID();
    const pastNow = Date.now() - 10_000;

    expect(await stub.consumeConfirmationJti("bad", pastNow + 60_000, pastNow)).toBe(false);
    expect(await stub.consumeConfirmationJti(jti, pastNow + 5_000, pastNow)).toBe(true);
    expect(await stub.consumeConfirmationJti(jti, pastNow + 5_000, pastNow + 1_000)).toBe(false);

    await runDurableObjectAlarm(stub);
    // Once pruned after expiry, the nonce table no longer blocks unrelated valid inserts.
    const freshJti = crypto.randomUUID();
    expect(await stub.consumeConfirmationJti(freshJti, Date.now() + 60_000)).toBe(true);
  });
});
