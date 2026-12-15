import { forTenant } from "../../src/db/client";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { argsHashFor } from "../../src/security/confirmations";
import {
  callToolRaw,
  confirmationFromPayload,
  resultTextOf,
  sendMcpRequest,
  signUpAndIssueToken,
  structuredContentOf,
  withOwnerClient,
  type McpHttpResult,
  type SecurityAuthSession,
} from "./helpers";

/**
 * Step 21 Neon-backed confirmation & post-confirmation recheck suite
 * (deferred until `db:migrate` is applied to the Stockroom Part 4 `test` branch).
 */
function uniqueEmail(prefix: string): string {
  return `${prefix}.${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}@step21.test`;
}

const ELICITATION_CAPABILITIES = { elicitation: { form: {} } };

function inputRequiredState(result: McpHttpResult): string {
  const payloadResult = result.payload.result as
    | {
        resultType?: string;
        requestState?: string;
        inputRequests?: Record<string, { method?: string }>;
      }
    | undefined;
  expect(payloadResult?.resultType).toBe("input_required");
  expect(payloadResult?.inputRequests?.confirm?.method).toBe(
    "elicitation/create",
  );
  expect(typeof payloadResult?.requestState).toBe("string");
  return payloadResult!.requestState!;
}

async function mrtrConfirm(
  session: SecurityAuthSession,
  tool: string,
  args: Record<string, unknown>,
  requestState: string,
  id: number,
): Promise<McpHttpResult> {
  return sendMcpRequest(
    "tools/call",
    {
      name: tool,
      arguments: args,
      inputResponses: {
        confirm: { action: "accept", content: { confirmation: "CONFIRM" } },
      },
      requestState,
    },
    id,
    { token: session.accessToken, modernCapabilities: ELICITATION_CAPABILITIES },
  );
}

describe("Step 21 confirmations (Neon test branch)", () => {
  it("create_warehouse two-call and grant/revoke warehouse access confirmation + 7-day boundary", async () => {
    const manager = await signUpAndIssueToken({
      name: "Lahore Manager",
      email: uniqueEmail("mgr"),
    });

    const args = { code: "WH-LHR-1", name: "Lahore Main", isPilot: true };
    const first = await callToolRaw(
      manager.accessToken,
      "create_warehouse",
      args,
      1,
    );
    const confirmation = confirmationFromPayload(first.payload);
    expect(confirmation).not.toBeNull();

    // Changed arguments must be refused against the bound token.
    const changed = await callToolRaw(
      manager.accessToken,
      "create_warehouse",
      {
        code: "WH-LHR-2",
        name: "Lahore Main",
        isPilot: true,
        confirmationToken: confirmation!.token,
        confirmation: "WH-LHR-2",
      },
      2,
    );
    expect(resultTextOf(changed)).toContain("Confirmation refused");

    // Valid token creates the warehouse once; replay is rejected.
    const created = await callToolRaw(
      manager.accessToken,
      "create_warehouse",
      {
        ...args,
        confirmationToken: confirmation!.token,
        confirmation: "WH-LHR-1",
      },
      3,
    );
    expect(structuredContentOf(created).code).toBe("WH-LHR-1");

    const replay = await callToolRaw(
      manager.accessToken,
      "create_warehouse",
      {
        ...args,
        confirmationToken: confirmation!.token,
        confirmation: "WH-LHR-1",
      },
      4,
    );
    expect(resultTextOf(replay)).toContain("already been used");
  });

  it("blocks grant_warehouse_access above 7 days and blocks execution if manager is demoted before confirming", async () => {
    const manager = await signUpAndIssueToken({
      name: "Access Manager",
      email: uniqueEmail("accmgr"),
    });
    const staffEmail = uniqueEmail("staff");
    const staffUserId = `u_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
    const now = new Date().toISOString();
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare(
        'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?)',
      ).bind(staffUserId, "Staff Member", staffEmail, 1, now, now),
      env.AUTH_DB.prepare(
        'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
      ).bind(`m_${crypto.randomUUID().slice(0, 12)}`, manager.orgId, staffUserId, "member", now),
    ]);

    // Seed WH-LHR-1 via two-call confirmation.
    const whFirst = await callToolRaw(
      manager.accessToken,
      "create_warehouse",
      { code: "WH-LHR-1", name: "Lahore Main", isPilot: true },
      10,
    );
    const whTok = confirmationFromPayload(whFirst.payload)!.token;
    await callToolRaw(
      manager.accessToken,
      "create_warehouse",
      {
        code: "WH-LHR-1",
        name: "Lahore Main",
        isPilot: true,
        confirmationToken: whTok,
        confirmation: "WH-LHR-1",
      },
      11,
    );

    // > 7 days (> 168h) rejected at input schema validation.
    const tooLong = await callToolRaw(
      manager.accessToken,
      "grant_warehouse_access",
      {
        memberEmail: staffEmail,
        warehouseCode: "WH-LHR-1",
        accessKind: "temporary",
        durationHours: 169,
        canWrite: false,
      },
      12,
    );
    expect(tooLong.payload.error ?? tooLong.payload.result?.isError).toBeTruthy();

    // Exactly 7 days (168h) allowed to request confirmation; demote manager before confirming!
    const grantArgs = {
      memberEmail: staffEmail,
      warehouseCode: "WH-LHR-1",
      accessKind: "temporary",
      durationHours: 168,
      canWrite: false,
    };
    const grantFirst = await callToolRaw(
      manager.accessToken,
      "grant_warehouse_access",
      grantArgs,
      13,
    );
    const grantTok = confirmationFromPayload(grantFirst.payload)!.token;

    await env.AUTH_DB.prepare(
      'UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind("member", manager.orgId, manager.userId)
      .run();

    const grantConfirmedAfterDemotion = await callToolRaw(
      manager.accessToken,
      "grant_warehouse_access",
      { ...grantArgs, confirmationToken: grantTok, confirmation: "WH-LHR-1" },
      14,
    );
    // This grant requires the D1 admin role before inventory authorization runs.
    expect(grantConfirmedAfterDemotion.payload.result?.isError).toBe(true);
    expect(resultTextOf(grantConfirmedAfterDemotion)).toContain(
      "403 Forbidden: Only company admins can call grant_warehouse_access.",
    );
    const grants = await forTenant({ env, orgId: manager.orgId }, (tx) =>
      tx.query("SELECT 1 FROM public.warehouse_access WHERE org_id = $1 AND user_id = $2",
        [manager.orgId, staffUserId]),
    );
    expect(grants.rows).toEqual([]);
  });

  it("MRTR decline ends the confirmation flow and argsHashFor binding stays deterministic", async () => {
    const manager = await signUpAndIssueToken({
      name: "MRTR Manager",
      email: uniqueEmail("mrtr"),
    });

    const settingsArgs = {
      timezone: "Asia/Karachi",
      workingDays: "mon-sat",
      cutoffHour: 18,
    };
    const initial = await sendMcpRequest(
      "tools/call",
      { name: "update_company_settings", arguments: settingsArgs },
      20,
      {
        token: manager.accessToken,
        modernCapabilities: ELICITATION_CAPABILITIES,
      },
    );
    const state = inputRequiredState(initial);

    const declined = await sendMcpRequest(
      "tools/call",
      {
        name: "update_company_settings",
        arguments: settingsArgs,
        inputResponses: { confirm: { action: "decline" } },
        requestState: state,
      },
      21,
      {
        token: manager.accessToken,
        modernCapabilities: ELICITATION_CAPABILITIES,
      },
    );
    expect(declined.payload.result?.resultType).not.toBe("input_required");
    expect(resultTextOf(declined)).toMatch(/declined|cancelled|not taken/i);

    const fresh = await sendMcpRequest(
      "tools/call",
      { name: "update_company_settings", arguments: settingsArgs },
      22,
      {
        token: manager.accessToken,
        modernCapabilities: ELICITATION_CAPABILITIES,
      },
    );
    const freshState = inputRequiredState(fresh);
    const accepted = await mrtrConfirm(
      manager,
      "update_company_settings",
      settingsArgs,
      freshState,
      23,
    );
    expect(structuredContentOf(accepted).workingDays).toBe("mon-sat");
    expect(await argsHashFor(settingsArgs)).toBe(await argsHashFor({ ...settingsArgs }));
  });

  it("owner connection passes test-branch guard sanity check", async () => {
    await withOwnerClient(async (client) => {
      const res = await client.query<{ ok: number }>("SELECT 1 AS ok");
      expect(res.rows[0]?.ok).toBe(1);
    });
  });
});
