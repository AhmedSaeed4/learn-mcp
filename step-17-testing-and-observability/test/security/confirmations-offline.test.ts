import type { ServerContext } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  MAX_COMPANY_SUBSCRIPTIONS,
  getCompanyEventsStub,
} from "../../src/durable-objects/company-events";
import { getUserStateStub } from "../../src/durable-objects/user-state";
import {
  argsHashFor,
  getRequestStateCodec,
  requireConfirmation,
} from "../../src/security/confirmations";
import type { TenantContext } from "../../src/tenant/helpers";
import {
  callToolRaw,
  confirmationFromPayload,
  resultTextOf,
  signUpAndIssueToken,
  structuredContentOf,
  type SecurityAuthSession,
} from "./helpers";

/**
 * Offline confirmation-gate proofs (R2) that need only D1 + Durable Objects:
 * `clear_draft` against a draft seeded directly in the caller's `UserState`
 * DO. Runs under the tenancy-unit config here and again in the full suite.
 * The Neon-backed Tier-A matrix (orders, imports, reports, members) lives in
 * `confirmations.test.ts`.
 */

function uniqueEmail(prefix: string): string {
  return `${prefix}.${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}@step16.test`;
}

async function seedDraft(session: SecurityAuthSession): Promise<string> {
  const stub = getUserStateStub(env, {
    orgId: session.orgId,
    userId: session.userId,
  });
  const seeded = await stub.upsertDraft({
    customerId: "CUST-1",
    items: [{ productId: "PROD-1", quantity: 2 }],
  });
  expect(seeded.ok).toBe(true);
  if (!seeded.ok) {
    throw new Error("seed failed");
  }
  return seeded.draft.draftId;
}

async function draftExists(session: SecurityAuthSession): Promise<boolean> {
  const stub = getUserStateStub(env, {
    orgId: session.orgId,
    userId: session.userId,
  });
  return (await stub.getDraft()) !== null;
}

describe("Step 17 clear_draft confirmation (offline)", () => {
  it("asks first, refuses wrong words, then clears with token + typed word", async () => {
    const session = await signUpAndIssueToken({
      name: "Draft Owner",
      email: uniqueEmail("draftowner"),
    });
    await seedDraft(session);

    // First call: summary + sealed token, nothing destroyed yet.
    const first = await callToolRaw(session.accessToken, "clear_draft", {}, 1);
    expect(first.status).toBe(200);
    const confirmation = confirmationFromPayload(first.payload);
    expect(confirmation).not.toBeNull();
    expect(confirmation!.typedValue).toBe("CLEAR");
    expect(structuredContentOf(first).status).toBe("confirmation_required");
    expect(resultTextOf(first)).toContain(confirmation!.token);
    expect(await draftExists(session)).toBe(true);

    // Wrong typed word: refused, draft intact.
    const wrongWord = await callToolRaw(
      session.accessToken,
      "clear_draft",
      { confirmationToken: confirmation!.token, confirmation: "DELETE" },
      2,
    );
    expect(resultTextOf(wrongWord)).toContain("Confirmation refused");
    expect(await draftExists(session)).toBe(true);

    // Correct token + word: cleared.
    const cleared = await callToolRaw(
      session.accessToken,
      "clear_draft",
      { confirmationToken: confirmation!.token, confirmation: "CLEAR" },
      3,
    );
    expect(structuredContentOf(cleared).cleared).toBe(true);
    expect(await draftExists(session)).toBe(false);
  });

  it("refuses a token replayed after the draft changed (arguments binding)", async () => {
    const session = await signUpAndIssueToken({
      name: "Draft Changer",
      email: uniqueEmail("draftchanger"),
    });
    const firstDraftId = await seedDraft(session);
    const first = await callToolRaw(session.accessToken, "clear_draft", {}, 10);
    const confirmation = confirmationFromPayload(first.payload);
    expect(confirmation).not.toBeNull();

    // Clear correctly, then start a NEW draft (different draftId): the old
    // token must not confirm the new draft's destruction.
    const cleared = await callToolRaw(
      session.accessToken,
      "clear_draft",
      { confirmationToken: confirmation!.token, confirmation: "CLEAR" },
      11,
    );
    expect(structuredContentOf(cleared).cleared).toBe(true);
    const secondDraftId = await seedDraft(session);
    expect(secondDraftId).not.toBe(firstDraftId);

    const replay = await callToolRaw(
      session.accessToken,
      "clear_draft",
      { confirmationToken: confirmation!.token, confirmation: "CLEAR" },
      12,
    );
    expect(resultTextOf(replay)).toContain("Confirmation refused");
    expect(await draftExists(session)).toBe(true);
  });

  it("refuses tampered tokens and cross-user / cross-company replay", async () => {
    const owner = await signUpAndIssueToken({
      name: "Token Owner",
      email: uniqueEmail("tokenowner"),
    });
    const otherUser = await signUpAndIssueToken({
      name: "Other User",
      email: uniqueEmail("otheruser"),
    });
    await seedDraft(owner);
    await seedDraft(otherUser);

    const first = await callToolRaw(owner.accessToken, "clear_draft", {}, 20);
    const confirmation = confirmationFromPayload(first.payload);
    expect(confirmation).not.toBeNull();

    const tampered =
      confirmation!.token.slice(0, -4) +
      (confirmation!.token.endsWith("AAAA") ? "BBBB" : "AAAA");
    const tamperedRes = await callToolRaw(
      owner.accessToken,
      "clear_draft",
      { confirmationToken: tampered, confirmation: "CLEAR" },
      21,
    );
    expect(resultTextOf(tamperedRes)).toContain("Confirmation refused");
    expect(await draftExists(owner)).toBe(true);

    const crossUser = await callToolRaw(
      otherUser.accessToken,
      "clear_draft",
      { confirmationToken: confirmation!.token, confirmation: "CLEAR" },
      22,
    );
    expect(resultTextOf(crossUser)).toContain("Confirmation refused");
    expect(await draftExists(owner)).toBe(true);
    expect(await draftExists(otherUser)).toBe(true);
  });
});

describe("Step 17 single-use confirmation nonces (M1, offline)", () => {
  async function mintGateToken(
    caller: TenantContext,
    boundArgs: unknown,
  ): Promise<{ token: string; ctx: ServerContext }> {
    const ctx = {
      mcpReq: {
        method: "tools/call",
        requestState: () => undefined,
      },
      http: {
        authInfo: {
          clientId: "gate-client",
          extra: {
            props: { tenant: { orgId: caller.orgId, userId: caller.userId } },
          },
        },
      },
    } as unknown as ServerContext;
    const codec = getRequestStateCodec();
    const token = await codec.mint(
      {
        v: 1,
        tool: "clear_draft",
        orgId: caller.orgId,
        userId: caller.userId,
        argsHash: await argsHashFor(boundArgs),
        jti: crypto.randomUUID(),
      },
      ctx,
    );
    return { token, ctx };
  }

  function gateCaller(session: SecurityAuthSession): TenantContext {
    return {
      orgId: session.orgId,
      userId: session.userId,
      name: session.name,
      email: session.email,
      emailVerified: true,
      orgName: "Gate Test Co",
      role: "admin",
      tier: "shared",
      dbBinding: "HYPERDRIVE",
      requestId: "gate-req-1",
    };
  }

  it("a validated confirmation cannot be executed a second time (gate level)", async () => {
    const session = await signUpAndIssueToken({
      name: "Jti Owner",
      email: uniqueEmail("jtiowner"),
    });
    const caller = gateCaller(session);
    const boundArgs = { draftId: "draft-jti-1" };
    const { token, ctx } = await mintGateToken(caller, boundArgs);
    const base = {
      caller,
      ctx,
      tool: "clear_draft",
      boundArgs,
      summary: "Discard the draft?",
      typedValue: "CLEAR",
      typedNoun: "the word CLEAR",
    };

    const first = await requireConfirmation({
      ...base,
      confirmationToken: token,
      confirmation: "CLEAR",
    });
    expect(first.confirmed).toBe(true);

    const replay = await requireConfirmation({
      ...base,
      confirmationToken: token,
      confirmation: "CLEAR",
    });
    expect(replay.confirmed).toBe(false);
    if (!replay.confirmed) {
      expect(JSON.stringify(replay.response)).toContain("already been used");
    }
  });

  it("a wrong typed word does not burn the nonce (correct retry still works)", async () => {
    const session = await signUpAndIssueToken({
      name: "Jti Retry",
      email: uniqueEmail("jtiretry"),
    });
    const caller = gateCaller(session);
    const boundArgs = { draftId: "draft-jti-2" };
    const { token, ctx } = await mintGateToken(caller, boundArgs);
    const base = {
      caller,
      ctx,
      tool: "clear_draft",
      boundArgs,
      summary: "Discard the draft?",
      typedValue: "CLEAR",
      typedNoun: "the word CLEAR",
    };

    const wrong = await requireConfirmation({
      ...base,
      confirmationToken: token,
      confirmation: "DELETE",
    });
    expect(wrong.confirmed).toBe(false);

    const right = await requireConfirmation({
      ...base,
      confirmationToken: token,
      confirmation: "CLEAR",
    });
    expect(right.confirmed).toBe(true);
  });

  it("UserState consumes each jti once and prunes expired nonces", async () => {
    const stub = getUserStateStub(env, {
      orgId: `org-jti-${crypto.randomUUID()}`,
      userId: `user-jti-${crypto.randomUUID()}`,
    });
    const now = Date.now();
    const jti = crypto.randomUUID();
    expect(await stub.consumeConfirmationJti(jti, now + 600_000, now)).toBe(true);
    expect(await stub.consumeConfirmationJti(jti, now + 600_000, now)).toBe(false);
    expect(
      await stub.consumeConfirmationJti(crypto.randomUUID(), now + 600_000, now),
    ).toBe(true);
    // After expiry the same jti is pruned and may be recorded again.
    expect(await stub.consumeConfirmationJti(jti, now + 600_000, now + 600_001)).toBe(
      true,
    );
    expect(await stub.consumeConfirmationJti("bad jti!", now + 600_000, now)).toBe(
      false,
    );
  });
});

describe("CompanyEvents subscription cap (L4, offline)", () => {
  it("caps webhook subscriptions per company at 20, refreshes exempt", async () => {
    const orgId = `org-cap-${crypto.randomUUID()}`;
    const stub = getCompanyEventsStub(env, orgId);
    const nowMs = Date.now();
    const base = {
      userId: "user-cap",
      name: "order.created",
      argumentsJson: "{}",
      url: "https://example.com/hook",
      secret: "whsec_0123456789abcdef0123456789abcdef",
      refreshBeforeMs: null,
      nowMs,
    };
    for (let i = 0; i < MAX_COMPANY_SUBSCRIPTIONS; i++) {
      const stored = await stub.upsertSubscription({
        ...base,
        subscriptionId: `sub-${i}`,
      });
      expect(stored?.subscriptionId).toBe(`sub-${i}`);
    }
    expect(await stub.countActiveSubscriptions(nowMs)).toBe(
      MAX_COMPANY_SUBSCRIPTIONS,
    );
    // The 21st NEW subscription is refused by the DO backstop (null, not a
    // thrown RPC error — the service maps it to a clean protocol error).
    const capped = await stub.upsertSubscription({
      ...base,
      subscriptionId: `sub-${MAX_COMPANY_SUBSCRIPTIONS}`,
    });
    expect(capped).toBeNull();
    // Refreshing an existing subscription still works at the cap.
    const refreshed = await stub.upsertSubscription({
      ...base,
      subscriptionId: "sub-0",
      nowMs: nowMs + 1,
    });
    expect(refreshed?.subscriptionId).toBe("sub-0");
  });
});
