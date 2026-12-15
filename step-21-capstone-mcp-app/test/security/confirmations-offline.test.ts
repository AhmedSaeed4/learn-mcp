import type { ServerContext } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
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

function uniqueEmail(prefix: string): string {
  return `${prefix}.${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}@step21.test`;
}

async function addMemberToOrgInD1(orgId: string, email: string, name = "Target Staff"): Promise<string> {
  const userId = `u_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const memberId = `m_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const now = new Date().toISOString();
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(
      'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?)',
    ).bind(userId, name, email.toLowerCase(), 1, now, now),
    env.AUTH_DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
    ).bind(memberId, orgId, userId, "member", now),
  ]);
  return userId;
}

async function memberExistsInD1(orgId: string, userId: string): Promise<boolean> {
  const row = await env.AUTH_DB.prepare(
    'SELECT "id" FROM "member" WHERE "organizationId" = ? AND "userId" = ? LIMIT 1',
  )
    .bind(orgId, userId)
    .first<{ id: string }>();
  return Boolean(row);
}

describe("Step 21 remove_member confirmation & post-confirmation recheck (offline)", () => {
  it("asks first, refuses wrong typed email, then removes on valid token + typed email", async () => {
    const owner = await signUpAndIssueToken({
      name: "Confirm Manager",
      email: uniqueEmail("mgr"),
    });
    const targetEmail = uniqueEmail("staff");
    const targetUserId = await addMemberToOrgInD1(owner.orgId, targetEmail);

    const first = await callToolRaw(
      owner.accessToken,
      "remove_member",
      { email: targetEmail },
      1,
    );
    expect(first.status).toBe(200);
    const confirmation = confirmationFromPayload(first.payload);
    expect(confirmation).not.toBeNull();
    expect(confirmation!.typedValue).toBe(targetEmail);
    expect(structuredContentOf(first).status).toBe("confirmation_required");
    expect(await memberExistsInD1(owner.orgId, targetUserId)).toBe(true);

    const wrongTyped = await callToolRaw(
      owner.accessToken,
      "remove_member",
      {
        email: targetEmail,
        confirmationToken: confirmation!.token,
        confirmation: "wrong@step21.test",
      },
      2,
    );
    expect(resultTextOf(wrongTyped)).toContain("Confirmation refused");
    expect(await memberExistsInD1(owner.orgId, targetUserId)).toBe(true);

    const confirmed = await callToolRaw(
      owner.accessToken,
      "remove_member",
      {
        email: targetEmail,
        confirmationToken: confirmation!.token,
        confirmation: targetEmail,
      },
      3,
    );
    expect(confirmed.status).toBe(200);
    expect(structuredContentOf(confirmed).removedEmail).toBe(targetEmail);
    expect(await memberExistsInD1(owner.orgId, targetUserId)).toBe(false);
  });

  it("blocks execution when manager role is demoted between confirmation request and confirmation execution", async () => {
    const owner = await signUpAndIssueToken({
      name: "Soon Demoted Manager",
      email: uniqueEmail("demotemgr"),
    });
    const targetEmail = uniqueEmail("protectedstaff");
    const targetUserId = await addMemberToOrgInD1(owner.orgId, targetEmail);

    // Step 1: request confirmation while caller is an active admin.
    const first = await callToolRaw(
      owner.accessToken,
      "remove_member",
      { email: targetEmail },
      10,
    );
    const confirmation = confirmationFromPayload(first.payload);
    expect(confirmation).not.toBeNull();

    // Step 2: demote caller in D1 before they confirm the pending token.
    await env.AUTH_DB.prepare(
      'UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind("member", owner.orgId, owner.userId)
      .run();

    // Step 3: confirming now must be blocked by post-confirmation recheck.
    const confirmedAfterDemotion = await callToolRaw(
      owner.accessToken,
      "remove_member",
      {
        email: targetEmail,
        confirmationToken: confirmation!.token,
        confirmation: targetEmail,
      },
      11,
    );
    expect(resultTextOf(confirmedAfterDemotion)).toMatch(/Only company (admins|managers)/i);
    expect(await memberExistsInD1(owner.orgId, targetUserId)).toBe(true);
  });

  it("rejects an old remove_member confirmation across separate requests when target is removed and rejoins, then allows a fresh one", async () => {
    const owner = await signUpAndIssueToken({
      name: "Lifecycle Manager",
      email: uniqueEmail("lcmgr"),
    });
    const targetEmail = uniqueEmail("rejoinstaff");
    const targetUserId = await addMemberToOrgInD1(owner.orgId, targetEmail);

    // Request 1: obtain confirmation token tied to the original membership generation.
    const req1 = await callToolRaw(
      owner.accessToken,
      "remove_member",
      { email: targetEmail },
      30,
    );
    const oldConfirmation = confirmationFromPayload(req1.payload);
    expect(oldConfirmation).not.toBeNull();

    // Between Request 1 and Request 2, the target leaves and rejoins with the same userId/email
    // under a brand-new D1 membership row ("m_replacement").
    await env.AUTH_DB.prepare(
      'DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind(owner.orgId, targetUserId)
      .run();
    const now = new Date().toISOString();
    await env.AUTH_DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
    )
      .bind(`m_rep_${crypto.randomUUID().slice(0, 12)}`, owner.orgId, targetUserId, "member", now)
      .run();

    // Request 2 using the stale pending token MUST fail and keep the replacement membership intact.
    const staleConfirm = await callToolRaw(
      owner.accessToken,
      "remove_member",
      {
        email: targetEmail,
        confirmationToken: oldConfirmation!.token,
        confirmation: targetEmail,
      },
      31,
    );
    expect(resultTextOf(staleConfirm)).toContain("Confirmation refused");
    expect(await memberExistsInD1(owner.orgId, targetUserId)).toBe(true);

    // Requesting a fresh confirmation for the replacement membership succeeds cleanly.
    const freshReq = await callToolRaw(
      owner.accessToken,
      "remove_member",
      { email: targetEmail },
      32,
    );
    const freshConfirmation = confirmationFromPayload(freshReq.payload);
    expect(freshConfirmation).not.toBeNull();
    const freshConfirmed = await callToolRaw(
      owner.accessToken,
      "remove_member",
      {
        email: targetEmail,
        confirmationToken: freshConfirmation!.token,
        confirmation: targetEmail,
      },
      33,
    );
    expect(structuredContentOf(freshConfirmed).removedEmail).toBe(targetEmail);
    expect(await memberExistsInD1(owner.orgId, targetUserId)).toBe(false);
  });

  it("rejects an old confirmation on a separate request if the caller left and rejoined with a new membershipId", async () => {
    const owner = await signUpAndIssueToken({
      name: "Returning Manager",
      email: uniqueEmail("retmgr"),
    });
    const targetEmail = uniqueEmail("staystaff");
    const targetUserId = await addMemberToOrgInD1(owner.orgId, targetEmail);

    // Request 1: manager requests confirmation under original D1 membership ID.
    const req1 = await callToolRaw(
      owner.accessToken,
      "remove_member",
      { email: targetEmail },
      40,
    );
    const oldConfirmation = confirmationFromPayload(req1.payload);
    expect(oldConfirmation).not.toBeNull();

    // Caller's D1 membership row is replaced (left and rejoined as admin with the same userId).
    await env.AUTH_DB.prepare(
      'DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind(owner.orgId, owner.userId)
      .run();
    await env.AUTH_DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
    )
      .bind(
        `m_caller_rejoined_${crypto.randomUUID().slice(0, 8)}`,
        owner.orgId,
        owner.userId,
        "admin",
        new Date().toISOString(),
      )
      .run();

    // Request 2 using the pre-removal token MUST be rejected even though userId and orgId match.
    const confirmedAfterRejoin = await callToolRaw(
      owner.accessToken,
      "remove_member",
      {
        email: targetEmail,
        confirmationToken: oldConfirmation!.token,
        confirmation: targetEmail,
      },
      41,
    );
    expect(resultTextOf(confirmedAfterRejoin)).toContain("Confirmation refused");
    expect(await memberExistsInD1(owner.orgId, targetUserId)).toBe(true);

    // Fresh confirmation under the caller's current membership completes normally.
    const freshReq = await callToolRaw(
      owner.accessToken,
      "remove_member",
      { email: targetEmail },
      42,
    );
    const freshConf = confirmationFromPayload(freshReq.payload);
    const freshRes = await callToolRaw(
      owner.accessToken,
      "remove_member",
      {
        email: targetEmail,
        confirmationToken: freshConf!.token,
        confirmation: targetEmail,
      },
      43,
    );
    expect(structuredContentOf(freshRes).removedEmail).toBe(targetEmail);
    expect(await memberExistsInD1(owner.orgId, targetUserId)).toBe(false);
  });

  it("refuses tampered tokens, changed args, and cross-user / cross-company replay", async () => {
    const owner = await signUpAndIssueToken({
      name: "Token Owner",
      email: uniqueEmail("tokenowner"),
    });
    const otherUser = await signUpAndIssueToken({
      name: "Other Manager",
      email: uniqueEmail("othermgr"),
    });
    const targetEmail = uniqueEmail("target");
    const otherTargetEmail = uniqueEmail("othertarget");
    const targetUserId = await addMemberToOrgInD1(owner.orgId, targetEmail);
    const otherTargetUserId = await addMemberToOrgInD1(owner.orgId, otherTargetEmail);

    const first = await callToolRaw(
      owner.accessToken,
      "remove_member",
      { email: targetEmail },
      20,
    );
    const confirmation = confirmationFromPayload(first.payload);
    expect(confirmation).not.toBeNull();

    // Tampered token refused.
    const tampered =
      confirmation!.token.slice(0, -4) +
      (confirmation!.token.endsWith("AAAA") ? "BBBB" : "AAAA");
    const tamperedRes = await callToolRaw(
      owner.accessToken,
      "remove_member",
      {
        email: targetEmail,
        confirmationToken: tampered,
        confirmation: targetEmail,
      },
      21,
    );
    expect(resultTextOf(tamperedRes)).toContain("Confirmation refused");

    // Different argument with same token refused.
    const changedArgRes = await callToolRaw(
      owner.accessToken,
      "remove_member",
      {
        email: otherTargetEmail,
        confirmationToken: confirmation!.token,
        confirmation: otherTargetEmail,
      },
      22,
    );
    expect(resultTextOf(changedArgRes)).toContain("Confirmation refused");

    // Cross-company caller without that email is refused by company scoping before confirmation...
    const missingInOtherCompany = await callToolRaw(
      otherUser.accessToken,
      "remove_member",
      {
        email: targetEmail,
        confirmationToken: confirmation!.token,
        confirmation: targetEmail,
      },
      23,
    );
    expect(resultTextOf(missingInOtherCompany)).toContain("was not found");

    // ...and even when the same user is also a member of otherUser's company, replaying
    // owner's confirmation token across user/company fails the HMAC confirmation check.
    const now = new Date().toISOString();
    await env.AUTH_DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
    )
      .bind(`m_other_${crypto.randomUUID().slice(0, 10)}`, otherUser.orgId, targetUserId, "member", now)
      .run();
    const crossUser = await callToolRaw(
      otherUser.accessToken,
      "remove_member",
      {
        email: targetEmail,
        confirmationToken: confirmation!.token,
        confirmation: targetEmail,
      },
      24,
    );
    expect(resultTextOf(crossUser)).toContain("Confirmation refused");
    expect(await memberExistsInD1(owner.orgId, targetUserId)).toBe(true);
    expect(await memberExistsInD1(otherUser.orgId, targetUserId)).toBe(true);
    expect(await memberExistsInD1(owner.orgId, otherTargetUserId)).toBe(true);
  });
});

describe("Single-use confirmation nonces (offline)", () => {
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
            props: {
              tenant: {
                orgId: caller.orgId,
                userId: caller.userId,
                membershipId: caller.membershipId,
              },
            },
          },
        },
      },
    } as unknown as ServerContext;
    const codec = getRequestStateCodec();
    const token = await codec.mint(
      {
        v: 1,
        tool: "remove_member",
        orgId: caller.orgId,
        userId: caller.userId,
        callerMembershipId: caller.membershipId,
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
      membershipId: "m_gate_1",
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
    const boundArgs = { email: "staff@step21.test" };
    const { token, ctx } = await mintGateToken(caller, boundArgs);
    const base = {
      caller,
      ctx,
      tool: "remove_member",
      boundArgs,
      summary: "Remove staff@step21.test?",
      typedValue: "staff@step21.test",
      typedNoun: "the email",
    };

    const first = await requireConfirmation({
      ...base,
      confirmationToken: token,
      confirmation: "staff@step21.test",
    });
    expect(first.confirmed).toBe(true);

    const replay = await requireConfirmation({
      ...base,
      confirmationToken: token,
      confirmation: "staff@step21.test",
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
    const boundArgs = { email: "retry@step21.test" };
    const { token, ctx } = await mintGateToken(caller, boundArgs);
    const base = {
      caller,
      ctx,
      tool: "remove_member",
      boundArgs,
      summary: "Remove retry@step21.test?",
      typedValue: "retry@step21.test",
      typedNoun: "the email",
    };

    const wrong = await requireConfirmation({
      ...base,
      confirmationToken: token,
      confirmation: "nope@step21.test",
    });
    expect(wrong.confirmed).toBe(false);

    const right = await requireConfirmation({
      ...base,
      confirmationToken: token,
      confirmation: "retry@step21.test",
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
    expect(await stub.consumeConfirmationJti(jti, now + 600_000, now + 600_001)).toBe(
      true,
    );
    expect(await stub.consumeConfirmationJti("bad jti!", now + 600_000, now)).toBe(
      false,
    );
  });

  it("gate level rejects role/grant/revoke confirmations if targetMembershipId or callerMembershipId changed across calls", async () => {
    const session = await signUpAndIssueToken({
      name: "Gate Bind Manager",
      email: uniqueEmail("gatebind"),
    });
    const callerOld = gateCaller(session);
    const makeCtx = (caller: TenantContext) =>
      ({
        mcpReq: { method: "tools/call", requestState: () => undefined },
        http: {
          authInfo: {
            clientId: "gate-client",
            extra: {
              props: {
                tenant: {
                  orgId: caller.orgId,
                  userId: caller.userId,
                  membershipId: caller.membershipId,
                },
              },
            },
          },
        },
      }) as unknown as ServerContext;

    for (const [tool, oldArgs, newArgs, typedValue] of [
      [
        "set_member_inventory_role",
        { memberEmail: "sana@step21.test", targetMembershipId: "m_target_old", role: "supervisor" },
        { memberEmail: "sana@step21.test", targetMembershipId: "m_target_new", role: "supervisor" },
        "sana@step21.test",
      ],
      [
        "grant_warehouse_access",
        {
          memberEmail: "sana@step21.test",
          targetMembershipId: "m_target_old",
          warehouseCode: "WH-LHR-1",
          accessKind: "temporary",
          durationHours: 24,
          canWrite: true,
        },
        {
          memberEmail: "sana@step21.test",
          targetMembershipId: "m_target_new",
          warehouseCode: "WH-LHR-1",
          accessKind: "temporary",
          durationHours: 24,
          canWrite: true,
        },
        "WH-LHR-1",
      ],
      [
        "revoke_warehouse_access",
        { memberEmail: "sana@step21.test", targetMembershipId: "m_target_old", warehouseCode: "WH-LHR-1" },
        { memberEmail: "sana@step21.test", targetMembershipId: "m_target_new", warehouseCode: "WH-LHR-1" },
        "WH-LHR-1",
      ],
    ] as const) {
      const ctxOld = makeCtx(callerOld);
      const codec = getRequestStateCodec();
      const token = await codec.mint(
        {
          v: 1,
          tool,
          orgId: callerOld.orgId,
          userId: callerOld.userId,
          callerMembershipId: callerOld.membershipId,
          argsHash: await argsHashFor(oldArgs),
          jti: crypto.randomUUID(),
        },
        ctxOld,
      );

      // Target membership changed between Request 1 and Request 2 -> refused!
      const targetChanged = await requireConfirmation({
        caller: callerOld,
        ctx: ctxOld,
        tool,
        boundArgs: newArgs,
        summary: `Run ${tool}`,
        typedValue,
        typedNoun: "value",
        confirmationToken: token,
        confirmation: typedValue,
      });
      expect(targetChanged.confirmed).toBe(false);

      // Caller membership changed between Request 1 and Request 2 -> refused!
      const callerRejoined = { ...callerOld, membershipId: "m_caller_rejoined" };
      const callerChanged = await requireConfirmation({
        caller: callerRejoined,
        ctx: makeCtx(callerRejoined),
        tool,
        boundArgs: oldArgs,
        summary: `Run ${tool}`,
        typedValue,
        typedNoun: "value",
        confirmationToken: token,
        confirmation: typedValue,
      });
      expect(callerChanged.confirmed).toBe(false);
    }
  });
});
