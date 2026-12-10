import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import {
  BASE_URL,
  callToolRaw,
  fetchWorker,
  resultTextOf,
  signUpAndIssueToken,
} from "./helpers";

/**
 * Step 16 audit-log proof (R4): every `/mcp` dispatch emits exactly one
 * structured line `{ts,event,orgId,userId,tool,outcome,httpStatus,
 * durationMs,requestId}` — and nothing else (no tokens, emails, arguments).
 * Runs under both Vitest configs (D1-only paths).
 */

interface CapturedAudit {
  ts: string;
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

function startCapture(): void {
  capturedCalls = [];
  originalLog = console.log;
  const calls = capturedCalls;
  console.log = (...args: unknown[]) => {
    calls.push(args);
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

describe("Step 16 audit log", () => {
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
    expect(line.httpStatus).toBe(200);
    expect(typeof line.durationMs).toBe("number");
    expect(line.requestId).toBeTruthy();
    expect(Number.isNaN(Date.parse(line.ts))).toBe(false);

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
    expect(lines[0]!.httpStatus).toBe(200);
    expect(rawLogText()).not.toContain("victim@step16.test");
    expect(rawLogText()).not.toContain(session.accessToken);
  });

  it("audits JSON-RPC batch entries individually (never flattened to unknown)", async () => {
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
            id: 42,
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

    const lines = capturedAuditLines();
    const whoLine = lines.find((l) => l.tool === "who_am_i");
    const removeLine = lines.find((l) => l.tool === "remove_member");
    expect(whoLine, JSON.stringify(lines)).toBeTruthy();
    expect(removeLine, JSON.stringify(lines)).toBeTruthy();
    expect(lines.filter((l) => l.tool === "unknown")).toHaveLength(0);
    expect(rawLogText()).not.toContain("victim@step16.test");
    expect(rawLogText()).not.toContain(session.accessToken);
  });

  it("records unauthenticated refusals as refused with no tenant identity", async () => {
    startCapture();
    const res = await callToolRaw("not-a-real-token", "who_am_i", {}, 3);
    expect(res.status).toBe(401);

    const lines = capturedAuditLines().filter((l) => l.tool === "who_am_i");
    expect(lines).toHaveLength(1);
    expect(lines[0]!.outcome).toBe("refused");
    expect(lines[0]!.httpStatus).toBe(401);
    expect(lines[0]!.orgId).toBeNull();
    expect(lines[0]!.userId).toBeNull();
    expect(rawLogText()).not.toContain("not-a-real-token");
  });
});
