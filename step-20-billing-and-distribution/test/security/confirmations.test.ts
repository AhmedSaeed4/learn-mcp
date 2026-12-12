import { createRequestStateCodec } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  argsHashFor,
  confirmationBind,
  type ConfirmationPayload,
} from "../../src/security/confirmations";
import {
  BASE_URL,
  callTool,
  callToolRaw,
  confirmationFromPayload,
  countOrgOrders,
  fetchWorker,
  getSeededYear,
  issueTokenForExistingUser,
  resultTextOf,
  seedTestOrg,
  sendMcpRequest,
  signUpAndIssueToken,
  structuredContentOf,
  withOwnerClient,
  type McpHttpResult,
  type SecurityAuthSession,
} from "./helpers";

/**
 * Step 18 confirmation proofs against the Neon test branch (main Vitest
 * config; run with `npm test` on a machine where port 5432 is reachable).
 * Covers the elicitation/MRTR path, the two-call fallback, and the refusal
 * matrix (changed arguments, tampered/expired state, cross-user and
 * cross-company replay) for the Tier-A tools. The D1/DO-only subset lives
 * in `confirmations-offline.test.ts`.
 */

function uniqueEmail(prefix: string): string {
  return `${prefix}.${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}@step16.test`;
}

const ELICITATION_CAPABILITIES = { elicitation: { form: {} } };

async function signUpSeededAdmin(
  prefix: string,
): Promise<SecurityAuthSession> {
  const session = await signUpAndIssueToken({
    name: "Confirm Admin",
    email: uniqueEmail(prefix),
  });
  await seedTestOrg(session.orgId);
  return session;
}

function inputRequiredState(result: McpHttpResult): string {
  const payloadResult = result.payload.result as
    | { resultType?: string; requestState?: string; inputRequests?: Record<string, { method?: string }> }
    | undefined;
  expect(payloadResult?.resultType).toBe("input_required");
  expect(payloadResult?.inputRequests?.confirm?.method).toBe(
    "elicitation/create",
  );
  expect(typeof payloadResult?.requestState).toBe("string");
  return payloadResult!.requestState!;
}

async function mrtrRetry(
  session: SecurityAuthSession,
  tool: string,
  args: Record<string, unknown>,
  requestState: string,
  word: string,
  id: number,
): Promise<McpHttpResult> {
  return sendMcpRequest(
    "tools/call",
    {
      name: tool,
      arguments: args,
      inputResponses: {
        confirm: { action: "accept", content: { confirmation: word } },
      },
      requestState,
    },
    id,
    { token: session.accessToken, modernCapabilities: ELICITATION_CAPABILITIES },
  );
}

async function waitForReportStatus(
  token: string,
  reportId: string,
  wanted: string,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const res = await callToolRaw(token, "get_report_status", { reportId }, 900);
    if (res.status === 200) {
      const structured = res.payload.result?.structuredContent as
        | Record<string, unknown>
        | undefined;
      if (structured?.status === wanted) {
        return structured;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Report ${reportId} never reached ${wanted}`);
}

describe("Step 18 confirmations (Neon test branch)", () => {
  it("create_order two-call: asks first, changed args refused, correct retry creates exactly one order", async () => {
    const admin = await signUpSeededAdmin("confcreate");
    const before = await countOrgOrders(admin.orgId);
    const args = {
      customerId: "CUST-001",
      orderDate: "2026-01-15",
      status: "pending",
      items: [{ productId: "PROD-RICE25", quantity: 2 }],
    };

    const first = await callToolRaw(admin.accessToken, "create_order", args, 1);
    const confirmation = confirmationFromPayload(first.payload);
    expect(confirmation).not.toBeNull();
    expect(confirmation!.typedValue).toBe("CUST-001");
    expect(await countOrgOrders(admin.orgId)).toBe(before);

    const changed = await callToolRaw(
      admin.accessToken,
      "create_order",
      {
        ...args,
        items: [{ productId: "PROD-RICE25", quantity: 99 }],
        confirmationToken: confirmation!.token,
        confirmation: "CUST-001",
      },
      2,
    );
    expect(resultTextOf(changed)).toContain("Confirmation refused");
    expect(await countOrgOrders(admin.orgId)).toBe(before);

    const created = await callToolRaw(
      admin.accessToken,
      "create_order",
      {
        ...args,
        confirmationToken: confirmation!.token,
        confirmation: "CUST-001",
      },
      3,
    );
    const order = structuredContentOf(created).order as
      | Record<string, unknown>
      | undefined;
    expect(order?.customerId).toBe("CUST-001");
    expect(await countOrgOrders(admin.orgId)).toBe(before + 1);
  }, 90_000);

  it("create_order MRTR: elicitation round-trip, tampered/expired/cross-company state refused", async () => {
    const admin = await signUpSeededAdmin("confmrtr");
    const other = await signUpSeededAdmin("confmrtr-other");
    const before = await countOrgOrders(admin.orgId);
    const args = {
      customerId: "CUST-001",
      orderDate: "2026-01-16",
      status: "pending",
      items: [{ productId: "PROD-RICE25", quantity: 1 }],
    };
    const modern = {
      token: admin.accessToken,
      modernCapabilities: ELICITATION_CAPABILITIES,
    };

    const first = await sendMcpRequest(
      "tools/call",
      { name: "create_order", arguments: args },
      10,
      modern,
    );
    const state = inputRequiredState(first);
    expect(await countOrgOrders(admin.orgId)).toBe(before);

    // Tampered state: the seam answers the frozen -32602 before the handler.
    const tampered =
      state.slice(0, -3) + (state.endsWith("AAA") ? "BBB" : "AAA");
    const tamperedRes = await mrtrRetry(admin, "create_order", args, tampered, "CUST-001", 11);
    expect(tamperedRes.payload.error?.code).toBe(-32602);
    expect(tamperedRes.payload.error?.message).toContain(
      "Invalid or expired requestState",
    );
    expect(await countOrgOrders(admin.orgId)).toBe(before);

    // Cross-company replay: another company's token echoes the same state.
    const crossRes = await sendMcpRequest(
      "tools/call",
      {
        name: "create_order",
        arguments: args,
        inputResponses: {
          confirm: { action: "accept", content: { confirmation: "CUST-001" } },
        },
        requestState: state,
      },
      12,
      {
        token: other.accessToken,
        modernCapabilities: ELICITATION_CAPABILITIES,
      },
    );
    expect(crossRes.payload.error?.code).toBe(-32602);
    expect(await countOrgOrders(admin.orgId)).toBe(before);

    // Expired state: minted with a negative TTL under the same bind/key.
    const secret = (
      env as unknown as Record<string, unknown>
    ).REQUEST_STATE_HMAC_SECRET;
    expect(typeof secret).toBe("string");
    const expiredCodec = createRequestStateCodec<ConfirmationPayload>({
      key: secret as string,
      ttlSeconds: -1,
      bind: confirmationBind,
    });
    const expiredState = await expiredCodec.mint(
      {
        v: 1,
        tool: "create_order",
        orgId: admin.orgId,
        userId: admin.userId,
        argsHash: await argsHashFor(args),
        jti: crypto.randomUUID(),
      },
      {
        mcpReq: { method: "tools/call" },
        http: {
          authInfo: {
            clientId: admin.clientId,
            extra: {
              props: { tenant: { orgId: admin.orgId, userId: admin.userId } },
            },
          },
        },
      } as unknown as Parameters<typeof expiredCodec.mint>[1],
    );
    const expiredRes = await mrtrRetry(
      admin,
      "create_order",
      args,
      expiredState,
      "CUST-001",
      13,
    );
    expect(expiredRes.payload.error?.code).toBe(-32602);
    expect(await countOrgOrders(admin.orgId)).toBe(before);

    // The genuine round-trip creates the order exactly once.
    const created = await mrtrRetry(admin, "create_order", args, state, "CUST-001", 14);
    const order = structuredContentOf(created).order as
      | Record<string, unknown>
      | undefined;
    expect(order?.customerId).toBe("CUST-001");
    expect(await countOrgOrders(admin.orgId)).toBe(before + 1);
  }, 90_000);

  it("submit_draft confirms the exact draft contents before creating the order", async () => {
    const admin = await signUpSeededAdmin("confsubmit");
    const before = await countOrgOrders(admin.orgId);

    const added = await callTool(
      admin.accessToken,
      "add_to_draft",
      {
        customerId: "CUST-001",
        items: [{ productId: "PROD-RICE25", quantity: 1 }],
      },
      20,
    );
    expect(structuredContentOf(added).summary).toBeTruthy();

    const first = await callToolRaw(admin.accessToken, "submit_draft", {}, 21);
    const confirmation = confirmationFromPayload(first.payload);
    expect(confirmation).not.toBeNull();
    expect(confirmation!.typedValue).toBe("SUBMIT");
    expect(await countOrgOrders(admin.orgId)).toBe(before);

    const submitted = await callToolRaw(
      admin.accessToken,
      "submit_draft",
      {
        confirmationToken: confirmation!.token,
        confirmation: "SUBMIT",
      },
      22,
    );
    const order = structuredContentOf(submitted).order as
      | Record<string, unknown>
      | undefined;
    expect(order?.customerId).toBe("CUST-001");
    expect(await countOrgOrders(admin.orgId)).toBe(before + 1);
  }, 90_000);

  it("bulk_import_orders confirms the exact CSV before queueing any rows", async () => {
    const admin = await signUpSeededAdmin("confimport");
    const before = await countOrgOrders(admin.orgId);
    const csv = [
      "customer_id,order_date,product_id,quantity",
      "CUST-001,2026-01-15,PROD-RICE25,1",
    ].join("\n");

    const first = await callToolRaw(
      admin.accessToken,
      "bulk_import_orders",
      { csv },
      30,
    );
    const confirmation = confirmationFromPayload(first.payload);
    expect(confirmation).not.toBeNull();
    expect(confirmation!.typedValue).toBe("IMPORT");
    expect(await countOrgOrders(admin.orgId)).toBe(before);

    const queued = await callToolRaw(
      admin.accessToken,
      "bulk_import_orders",
      {
        csv,
        confirmationToken: confirmation!.token,
        confirmation: "IMPORT",
      },
      31,
    );
    const importId = String(structuredContentOf(queued).importId);
    expect(importId).toMatch(/^IMP-/);

    const deadline = Date.now() + 90_000;
    let status = "";
    while (Date.now() < deadline) {
      const poll = await callToolRaw(
        admin.accessToken,
        "get_import_status",
        { importId },
        32,
      );
      status = String(structuredContentOf(poll).status ?? "");
      if (status === "completed" || status === "completed_with_errors") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    expect(status).toBe("completed");
    expect(await countOrgOrders(admin.orgId)).toBe(before + 1);
  }, 90_000);

  it("approve_report confirms the report ID before sending the approval", async () => {
    const admin = await signUpSeededAdmin("confapprove");
    const year = await getSeededYear(admin.orgId);

    const started = await callTool(
      admin.accessToken,
      "start_sales_report",
      { year },
      40,
    );
    const reportId = String(structuredContentOf(started).reportId);
    expect(reportId).toBeTruthy();
    await waitForReportStatus(admin.accessToken, reportId, "awaiting_approval");

    const first = await callToolRaw(
      admin.accessToken,
      "approve_report",
      { reportId },
      41,
    );
    const confirmation = confirmationFromPayload(first.payload);
    expect(confirmation).not.toBeNull();
    expect(confirmation!.typedValue).toBe(reportId);

    const approved = await callToolRaw(
      admin.accessToken,
      "approve_report",
      { reportId, confirmationToken: confirmation!.token, confirmation: reportId },
      42,
    );
    expect(structuredContentOf(approved).status).toBe("approval_sent");
    await waitForReportStatus(admin.accessToken, reportId, "published");
  }, 90_000);

  it("remove_member confirms the email, then revokes access on the next call", async () => {
    const admin = await signUpSeededAdmin("confremove");
    const inviteeEmail = uniqueEmail("removee");
    const invitee = await signUpAndIssueToken({
      name: "Remove Me",
      email: inviteeEmail,
    });
    await env.AUTH_DB.prepare(
      'UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?',
    )
      .bind(invitee.userId)
      .run();

    const invite = await callToolRaw(
      admin.accessToken,
      "invite_member",
      { email: inviteeEmail, role: "member" },
      50,
    );
    const invitationId = String(
      structuredContentOf(invite).invitationId ?? "",
    );
    expect(invitationId).toBeTruthy();

    const acceptRes = await fetchWorker(
      new Request(`${BASE_URL}/invitations/accept`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Origin: BASE_URL,
          Cookie: invitee.cookieHeader,
        },
        body: JSON.stringify({ invitationId }),
      }),
    );
    expect(acceptRes.status, await acceptRes.clone().text()).toBe(200);

    // Leave only the admin's company on the invitee's membership list, then
    // re-authorize: the new token must speak for the admin's company.
    await env.AUTH_DB.prepare(
      'DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?',
    )
      .bind(invitee.userId, invitee.orgId)
      .run();
    const inviteeAdminToken = await issueTokenForExistingUser({
      email: inviteeEmail,
      password: "StrongPass123!",
    });
    expect(inviteeAdminToken.orgId).toBe(admin.orgId);

    const beforeCall = await callToolRaw(
      inviteeAdminToken.accessToken,
      "who_am_i",
      {},
      51,
    );
    expect(structuredContentOf(beforeCall).organizationId).toBe(admin.orgId);

    const first = await callToolRaw(
      admin.accessToken,
      "remove_member",
      { email: inviteeEmail },
      52,
    );
    const confirmation = confirmationFromPayload(first.payload);
    expect(confirmation).not.toBeNull();
    expect(confirmation!.typedValue).toBe(inviteeEmail.toLowerCase());

    const removed = await callToolRaw(
      admin.accessToken,
      "remove_member",
      {
        email: inviteeEmail,
        confirmationToken: confirmation!.token,
        confirmation: inviteeEmail,
      },
      53,
    );
    expect(structuredContentOf(removed).removedEmail).toBe(
      inviteeEmail.toLowerCase(),
    );

    const afterCall = await callToolRaw(
      inviteeAdminToken.accessToken,
      "who_am_i",
      {},
      54,
    );
    expect(afterCall.status).toBe(403);
  }, 90_000);

  it("rejects oversized and out-of-range input at the schema boundary", async () => {
    const admin = await signUpSeededAdmin("confbounds");
    const before = await countOrgOrders(admin.orgId);

    const hugeLimit = await callToolRaw(
      admin.accessToken,
      "list_orders",
      { limit: 10_000_000 },
      60,
    );
    const hugeText =
      hugeLimit.payload.error?.message ?? resultTextOf(hugeLimit);
    expect(hugeText).toContain("50 or fewer");

    const zeroQty = await callTool(
      admin.accessToken,
      "create_order",
      {
        customerId: "CUST-001",
        items: [{ productId: "PROD-RICE25", quantity: 0 }],
      },
      61,
    );
    const zeroText = zeroQty.payload.error?.message ?? resultTextOf(zeroQty);
    expect(zeroText).toContain("at least 1");
    expect(await countOrgOrders(admin.orgId)).toBe(before);

    const badYear = await callTool(
      admin.accessToken,
      "start_sales_report",
      { year: 1800 },
      62,
    );
    const yearText = badYear.payload.error?.message ?? resultTextOf(badYear);
    expect(yearText).toContain("2000");
  }, 90_000);

  it("events/poll and tasks/get succeed for read-scoped tokens (Neon happy paths)", async () => {
    const admin = await signUpSeededAdmin("confhappy");

    const poll = await sendMcpRequest(
      "events/poll",
      { name: "order.created" },
      70,
      { token: admin.accessToken, modernCapabilities: {} },
    );
    expect(poll.payload.error).toBeUndefined();
    expect(poll.payload.result?.resultType).toBe("complete");

    const task = await sendMcpRequest(
      "tasks/get",
      { taskId: "tsk_missing_123" },
      71,
      {
        token: admin.accessToken,
        modernCapabilities: {
          extensions: { "io.modelcontextprotocol/tasks": {} },
        },
      },
    );
    expect(task.payload.error?.message ?? "").not.toContain(
      "insufficient_scope",
    );
    expect(task.payload.error?.code).toBe(-32602);
  }, 90_000);

  it("MRTR decline/cancel ends the flow with a refusal, never a re-prompt (M4)", async () => {
    const admin = await signUpSeededAdmin("confdecline");
    const before = await countOrgOrders(admin.orgId);
    const modern = {
      token: admin.accessToken,
      modernCapabilities: ELICITATION_CAPABILITIES,
    };

    for (const [action, orderDate] of [
      ["decline", "2026-02-01"],
      ["cancel", "2026-02-02"],
    ] as const) {
      const args = {
        customerId: "CUST-001",
        orderDate,
        status: "pending",
        items: [{ productId: "PROD-RICE25", quantity: 1 }],
      };
      const first = await sendMcpRequest(
        "tools/call",
        { name: "create_order", arguments: args },
        201,
        modern,
      );
      const state = inputRequiredState(first);

      const refused = await sendMcpRequest(
        "tools/call",
        {
          name: "create_order",
          arguments: args,
          inputResponses: { confirm: { action } },
          requestState: state,
        },
        202,
        modern,
      );
      const payloadResult = refused.payload.result as
        | { resultType?: string; isError?: boolean; content?: Array<{ text?: string }> }
        | undefined;
      expect(payloadResult?.resultType).not.toBe("input_required");
      expect(payloadResult?.isError).toBe(true);
      expect(payloadResult?.content?.[0]?.text ?? "").toContain(
        "Confirmation declined — no changes were made",
      );
      expect(resultTextOf(await mrtrRetry(admin,"create_order",args,state,"CUST-001",203))).toContain("already been used");
      expect(await countOrgOrders(admin.orgId)).toBe(before);
    }
  }, 90_000);

  it("retires declined billing, report and import approval states",async()=>{
    const admin=await signUpSeededAdmin("declinecost");
    const modern={token:admin.accessToken,modernCapabilities:ELICITATION_CAPABILITIES};
    for(const [name,args,word] of [["manage_subscription",{plan:"Pro"},"PRO"],["start_sales_report",{year:2025},"REPORT"],["bulk_import_orders",{csv:"customer_id,order_date,product_id,quantity\nCUST-001,2026-04-01,PROD-RICE25,2"},"IMPORT"]] as const){
      const state=inputRequiredState(await sendMcpRequest("tools/call",{name,arguments:args},940,modern));
      const declined=await sendMcpRequest("tools/call",{name,arguments:args,requestState:state,inputResponses:{confirm:{action:"decline"}}},941,modern);
      expect(resultTextOf(declined)).toContain("declined");
      expect(resultTextOf(await mrtrRetry(admin,name,args,state,word,942))).toContain("already been used");
    }
  },90000);
  it("confirmed tokens/states are single-use: replay executes nothing twice (M1)", async () => {
    const admin = await signUpSeededAdmin("confreplay");
    const before = await countOrgOrders(admin.orgId);
    const args = {
      customerId: "CUST-001",
      orderDate: "2026-02-03",
      status: "pending",
      items: [{ productId: "PROD-RICE25", quantity: 1 }],
    };

    // Two-call replay.
    const first = await callToolRaw(admin.accessToken, "create_order", args, 210);
    const confirmation = confirmationFromPayload(first.payload);
    expect(confirmation).not.toBeNull();
    const created = await callToolRaw(
      admin.accessToken,
      "create_order",
      {
        ...args,
        confirmationToken: confirmation!.token,
        confirmation: "CUST-001",
      },
      211,
    );
    expect(structuredContentOf(created).order).toBeTruthy();
    expect(await countOrgOrders(admin.orgId)).toBe(before + 1);

    const replay = await callToolRaw(
      admin.accessToken,
      "create_order",
      {
        ...args,
        confirmationToken: confirmation!.token,
        confirmation: "CUST-001",
      },
      212,
    );
    expect(resultTextOf(replay)).toContain("already been used");
    expect(await countOrgOrders(admin.orgId)).toBe(before + 1);

    // MRTR replay: the seam still verifies the signature, the gate burns
    // the nonce check — second execution is refused.
    const modern = {
      token: admin.accessToken,
      modernCapabilities: ELICITATION_CAPABILITIES,
    };
    const mrtrArgs = { ...args, orderDate: "2026-02-04" };
    const mrtrFirst = await sendMcpRequest(
      "tools/call",
      { name: "create_order", arguments: mrtrArgs },
      213,
      modern,
    );
    const mrtrState = inputRequiredState(mrtrFirst);
    const mrtrCreated = await mrtrRetry(
      admin,
      "create_order",
      mrtrArgs,
      mrtrState,
      "CUST-001",
      214,
    );
    expect(structuredContentOf(mrtrCreated).order).toBeTruthy();
    expect(await countOrgOrders(admin.orgId)).toBe(before + 2);

    const mrtrReplay = await mrtrRetry(
      admin,
      "create_order",
      mrtrArgs,
      mrtrState,
      "CUST-001",
      215,
    );
    expect(resultTextOf(mrtrReplay)).toContain("already been used");
    expect(await countOrgOrders(admin.orgId)).toBe(before + 2);
  }, 90_000);

  it("add_policy_document is destructive-gated: confirms documentId before replacing passages (M2)", async () => {
    const admin = await signUpSeededAdmin("confpolicy");
    await callTool(
      admin.accessToken,
      "add_policy_document",
      {
        documentId: "discounts.md",
        title: "Original Discounts",
        content: "# Original Discounts\n\n1. Maximum bulk discount is 10%.",
      },
      219,
    );

    const readTitle = async (): Promise<string> =>
      withOwnerClient(async (client) => {
        const res = await client.query<{ title: string }>(
          "SELECT title FROM public.policy_documents WHERE org_id = $1 AND document_id = $2",
          [admin.orgId, "discounts.md"],
        );
        return res.rows[0]?.title ?? "";
      });
    const titleBefore = await readTitle();
    expect(titleBefore).toBeTruthy();

    // tools/list advertises the destructive hint now.
    const toolsList = await sendMcpRequest(
      "tools/list",
      {},
      220,
      { token: admin.accessToken },
    );
    const tools = (toolsList.payload.result?.tools ?? []) as Array<{
      name: string;
      annotations?: { destructiveHint?: boolean };
    }>;
    expect(
      tools.find((t) => t.name === "add_policy_document")?.annotations
        ?.destructiveHint,
    ).toBe(true);

    const content = "# Replacement Discounts\n\n1. Absolutely no discounts are given.";
    const first = await callToolRaw(
      admin.accessToken,
      "add_policy_document",
      { documentId: "discounts.md", content },
      221,
    );
    const confirmation = confirmationFromPayload(first.payload);
    expect(confirmation).not.toBeNull();
    expect(confirmation!.typedValue).toBe("discounts.md");
    expect(await readTitle()).toBe(titleBefore);

    const wrongWord = await callToolRaw(
      admin.accessToken,
      "add_policy_document",
      {
        documentId: "discounts.md",
        content,
        confirmationToken: confirmation!.token,
        confirmation: "discounts",
      },
      222,
    );
    expect(resultTextOf(wrongWord)).toContain("Confirmation refused");
    expect(await readTitle()).toBe(titleBefore);

    const replaced = await callToolRaw(
      admin.accessToken,
      "add_policy_document",
      {
        documentId: "discounts.md",
        content,
        confirmationToken: confirmation!.token,
        confirmation: "discounts.md",
      },
      223,
    );
    expect(structuredContentOf(replaced).documentId).toBe("discounts.md");
    expect(await readTitle()).toBe("Replacement Discounts");

    // Replay of the consumed token executes nothing.
    const replay = await callToolRaw(
      admin.accessToken,
      "add_policy_document",
      {
        documentId: "discounts.md",
        content,
        confirmationToken: confirmation!.token,
        confirmation: "discounts.md",
      },
      224,
    );
    expect(resultTextOf(replay)).toContain("already been used");
    expect(await readTitle()).toBe("Replacement Discounts");
  }, 90_000);

  it("owner-count readback uses the test branch guard (sanity)", async () => {
    const admin = await signUpSeededAdmin("confcount");
    const rows = await withOwnerClient(async (client) => {
      const res = await client.query<{ count: number }>(
        "SELECT COUNT(*)::INTEGER AS count FROM public.customers WHERE org_id = $1",
        [admin.orgId],
      );
      return res.rows[0]?.count ?? 0;
    });
    expect(rows).toBeGreaterThan(0);
  }, 90_000);
});
