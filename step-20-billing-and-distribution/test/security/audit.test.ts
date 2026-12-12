import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import {
  BASE_URL,
  callToolRaw,
  fetchWorker,
  resultTextOf,
  sendMcpRequest,
  signUpAndIssueToken,
} from "./helpers";

/**
 * Step 18 audit-log proof (R4): every `/mcp` dispatch emits exactly one
 * structured line `{timestamp,event,orgId,userId,tool,outcome,errorType,httpStatus,
 * durationMs,requestId}` — and nothing else (no tokens, emails, arguments).
 * Runs under both Vitest configs (D1-only paths).
 */

interface CapturedAudit {
  timestamp: string;
  errorType: string | null;
  event: string;
  orgId: string | null;
  userId: string | null;
  tool: string | null;
  outcome: string;
  httpStatus: number;
  durationMs: number;
  requestId: string;
}

/** Manual console.log capture (the workers pool does not route vi.spyOn through). */
let capturedCalls: unknown[][] | null = null;
let originalLog: typeof console.log | null = null;

function startCapture(failAuditLogging = false): void {
  capturedCalls = [];
  originalLog = console.log;
  const calls = capturedCalls;
  console.log = (...args: unknown[]) => {
    calls.push(args);
    if (failAuditLogging && typeof args[0] === "string" && args[0].includes('"event":"mcp_tool_call"')) {
      throw new Error("Audit sink unavailable");
    }
    // Keep the line visible in test output too, like a real tail would.
    originalLog?.(...args);
  };
}

function stopCapture(): void {
  if (originalLog) {
    console.log = originalLog;
  }
  capturedCalls = null;
  originalLog = null;
}

function capturedAuditLines(): CapturedAudit[] {
  const lines: CapturedAudit[] = [];
  for (const call of capturedCalls ?? []) {
    const first = call[0];
    if (typeof first !== "string") {
      continue;
    }
    try {
      const parsed = JSON.parse(first) as CapturedAudit;
      if (parsed && parsed.event === "mcp_tool_call") {
        lines.push(parsed);
      }
    } catch {
      // Not an audit line (other console.log output) — ignore.
    }
  }
  return lines;
}

function rawLogText(): string {
  return (capturedCalls ?? [])
    .map((call) => call.map((arg) => String(arg)).join(" "))
    .join("\n");
}

describe("Step 18 audit log", () => {
  afterEach(() => {
    stopCapture();
  });

  it("records an allowed call with ids/tool/outcome and no secrets or PII", async () => {
    const session = await signUpAndIssueToken({
      name: "Audit Admin",
      email: `auditadmin.${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}@step16.test`,
    });

    startCapture();
    const res = await callToolRaw(session.accessToken, "who_am_i", {}, 1);
    expect(res.status).toBe(200);

    const lines = capturedAuditLines().filter((l) => l.tool === "who_am_i");
    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    expect(line.orgId).toBe(session.orgId);
    expect(line.userId).toBe(session.userId);
    expect(line.outcome).toBe("ok");
    expect(line.errorType).toBeNull();
    expect(line.httpStatus).toBe(200);
    expect(typeof line.durationMs).toBe("number");
    expect(line.requestId).toBeTruthy();
    expect(Number.isNaN(Date.parse(line.timestamp))).toBe(false);

    const raw = rawLogText();
    expect(raw).not.toContain(session.accessToken);
    expect(raw).not.toContain(session.email);
    expect(raw).not.toContain("Bearer");
  });

  it("records a role refusal as tool_error without the call arguments", async () => {
    const session = await signUpAndIssueToken({
      name: "Audit Member",
      email: `auditmember.${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}@step16.test`,
    });
    await env.AUTH_DB.prepare(
      'UPDATE "member" SET role = ? WHERE "userId" = ? AND "organizationId" = ?',
    )
      .bind("member", session.userId, session.orgId)
      .run();

    startCapture();
    const res = await callToolRaw(
      session.accessToken,
      "remove_member",
      { email: "victim@step16.test" },
      2,
    );
    expect(resultTextOf(res)).toContain("Only company admins");

    const lines = capturedAuditLines().filter((l) => l.tool === "remove_member");
    expect(lines).toHaveLength(1);
    expect(lines[0]!.outcome).toBe("tool_error");
    expect(lines[0]!.errorType).toBe("role_refused");
    expect(lines[0]!.httpStatus).toBe(200);
    expect(rawLogText()).not.toContain("victim@step16.test");
    expect(rawLogText()).not.toContain(session.accessToken);
  });

  it.each([42, 41])("audits each JSON-RPC batch entry even if the second ID (%i) repeats", async (secondId) => {
    const session = await signUpAndIssueToken({
      name: "Audit Batch",
      email: `auditbatch.${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}@step16.test`,
    });
    await env.AUTH_DB.prepare(
      'UPDATE "member" SET role = ? WHERE "userId" = ? AND "organizationId" = ?',
    )
      .bind("member", session.userId, session.orgId)
      .run();

    startCapture();
    // Raw batch body (legacy lane shape): who_am_i succeeds, remove_member
    // is role-refused — each entry must get its own correctly-attributed line.
    const batchRes = await fetchWorker(
      new Request(`${BASE_URL}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${session.accessToken}`,
        },
        body: JSON.stringify([
          {
            jsonrpc: "2.0",
            id: 41,
            method: "tools/call",
            params: { name: "who_am_i", arguments: {} },
          },
          {
            jsonrpc: "2.0",
            id: secondId,
            method: "tools/call",
            params: {
              name: "remove_member",
              arguments: { email: "victim@step16.test" },
            },
          },
        ]),
      }),
    );
    // The transport may answer the batch as a whole (200 array, per-entry
    // results) — what matters for audit is per-entry attribution below.
    expect([200, 400]).toContain(batchRes.status);
    await batchRes.text().catch(() => "");
    await expect.poll(() => capturedAuditLines().length).toBe(2);

    const lines = capturedAuditLines();
    const whoLine = lines.find((l) => l.tool === "who_am_i");
    const removeLine = lines.find((l) => l.tool === "remove_member");
    expect(whoLine, JSON.stringify(lines)).toBeTruthy();
    expect(removeLine, JSON.stringify(lines)).toBeTruthy();
    expect(lines.filter((l) => l.tool === "unknown")).toHaveLength(0);
    expect(rawLogText()).not.toContain("victim@step16.test");
    expect(rawLogText()).not.toContain(session.accessToken);
  });

  it("keeps successful HTTP responses intact when the audit logger throws", async () => {
    const session = await signUpAndIssueToken({
      name: "Audit Logger Failure",
      email: crypto.randomUUID() + "@stockroom.test",
    });
    startCapture(true);
    const result = await callToolRaw(session.accessToken, "who_am_i", {}, 1);
    expect(result.status).toBe(200);
    expect(resultTextOf(result)).toContain("Audit Logger Failure");
    expect(capturedAuditLines().map(({ outcome }) => outcome)).toEqual(["ok"]);
  });

  it("records verified identity when a live session no longer has membership", async () => {
    const session = await signUpAndIssueToken({
      name: "Audit Removed Member",
      email: crypto.randomUUID() + "@stockroom.test",
    });
    await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?')
      .bind(session.userId, session.orgId).run();

    startCapture();
    const result = await callToolRaw(session.accessToken, "who_am_i", {}, 1);
    expect(result.status).toBe(403);
    expect(capturedAuditLines()).toMatchObject([{
      tool: "who_am_i", outcome: "refused", orgId: session.orgId, userId: session.userId,
    }]);
    expect(rawLogText()).not.toContain(session.accessToken);
  });

  it("records unauthenticated refusals as refused with no tenant identity", async () => {
    startCapture();
    const res = await callToolRaw("not-a-real-token", "who_am_i", {}, 3);
    expect(res.status).toBe(401);

    const lines = capturedAuditLines().filter((l) => l.tool === "who_am_i");
    expect(lines).toHaveLength(1);
    expect(lines[0]!.outcome).toBe("refused");
    expect(lines[0]!.errorType).toBe("auth_required");
    expect(lines[0]!.httpStatus).toBe(401);
    expect(lines[0]!.orgId).toBeNull();
    expect(lines[0]!.userId).toBeNull();
    expect(rawLogText()).not.toContain("not-a-real-token");
  });

  it("audits Skills, Tasks and Events dispatches once with scope and input categories", async () => {
    const session = await signUpAndIssueToken({
      name: "Audit Reader",
      email: crypto.randomUUID() + "@stockroom.test",
      scopes: "openid profile email stockroom:read",
    });
    startCapture();
    const options = { token: session.accessToken, modernCapabilities: { extensions: { "io.modelcontextprotocol/tasks": {} } } };
    const taskId = crypto.randomUUID();
    await sendMcpRequest("skills/get", { uri: "skill://monthly-sales-review/SKILL.md" }, 1, options);
    await sendMcpRequest("events/list", {}, 2, options);
    await sendMcpRequest("tasks/update", { taskId }, 3, options);
    await sendMcpRequest("tasks/cancel", { taskId }, 4, options);
    await sendMcpRequest("events/poll", { name: "order.created", maxEvents: -1 }, 5, options);

    expect(capturedAuditLines().map(({ tool, errorType, outcome }) => ({ tool, errorType, outcome }))).toEqual([
      { tool: "skills/get", errorType: null, outcome: "ok" },
      { tool: "events/list", errorType: null, outcome: "ok" },
      { tool: "tasks/update", errorType: "insufficient_scope", outcome: "refused" },
      { tool: "tasks/cancel", errorType: "insufficient_scope", outcome: "refused" },
      { tool: "events/poll", errorType: "invalid_input", outcome: "error" },
    ]);
    expect(rawLogText()).not.toContain(session.accessToken);
    expect(rawLogText()).not.toContain(taskId);
  });
});
