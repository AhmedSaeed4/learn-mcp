import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

const MODERN_PROTOCOL_VERSION = "2026-07-28";

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

interface ToolCallResult {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}

interface ListedTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

interface NoteSummary {
  id: string;
  account: string;
  title: string;
  tag: string;
  preview: string;
  createdAt: string;
}

interface NoteRecord {
  id: string;
  account: string;
  title: string;
  body: string;
  tag: string;
  createdAt: string;
}

async function parseMcpResponse(response: Response): Promise<JsonRpcResponse> {
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    const body = await response.text();
    const dataLines = body
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter((line) => line.length > 0 && line !== "[DONE]");
    const lastPayload = dataLines.at(-1);
    if (!lastPayload) {
      throw new Error(`Empty SSE stream from /mcp: ${body}`);
    }
    return JSON.parse(lastPayload) as JsonRpcResponse;
  }

  return (await response.json()) as JsonRpcResponse;
}

async function sendMcpRequest(
  method: string,
  params: Record<string, unknown> | undefined,
  id: number,
  options?: { modernEnvelope?: boolean },
): Promise<{ status: number; payload: JsonRpcResponse; headers: Headers }> {
  const isModern = options?.modernEnvelope === true;
  const requestParams = isModern
    ? {
        ...(params ?? {}),
        _meta: {
          [PROTOCOL_VERSION_META_KEY]: MODERN_PROTOCOL_VERSION,
          [CLIENT_INFO_META_KEY]: { name: "vitest-client", version: "1.0.0" },
          [CLIENT_CAPABILITIES_META_KEY]: {},
        },
      }
    : params;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (isModern) {
    headers["MCP-Protocol-Version"] = MODERN_PROTOCOL_VERSION;
    headers["Mcp-Method"] = method;
    if (typeof params?.name === "string") {
      headers["Mcp-Name"] = params.name;
    }
  }

  const response = await exports.default.fetch("https://example.com/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(requestParams !== undefined ? { params: requestParams } : {}),
    }),
  });

  const payload = await parseMcpResponse(response);
  return { status: response.status, payload, headers: response.headers };
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  id: number,
  options?: { modernEnvelope?: boolean },
): Promise<{ status: number; payload: JsonRpcResponse; headers: Headers }> {
  return sendMcpRequest("tools/call", { name, arguments: args }, id, options);
}

function assertRecoverableValidationError(
  payload: JsonRpcResponse,
  expectedText: string,
): void {
  if (payload.error) {
    expect(payload.error.code).toBe(-32602);
    expect(payload.error.message).toContain(expectedText);
    return;
  }

  const result = payload.result as unknown as ToolCallResult;
  expect(result.isError).toBe(true);
  expect(result.content[0]?.text).toContain(expectedText);
}

async function clearNotesKv(): Promise<void> {
  let cursor: string | undefined;
  do {
    const listed = await env.NOTES.list({
      prefix: "note:",
      ...(cursor ? { cursor } : {}),
    });
    await Promise.all(listed.keys.map((key) => env.NOTES.delete(key.name)));
    cursor = listed.list_complete ? undefined : listed.cursor;
  } while (cursor);
}

describe("learn-mcp-step-02 Stockroom notes MCP server", () => {
  beforeEach(async () => {
    await clearNotesKv();
  });

  it("responds to GET /health and returns 404 on unknown routes", async () => {
    const healthResponse = await exports.default.fetch(
      "https://example.com/health",
    );
    expect(healthResponse.status).toBe(200);
    expect(await healthResponse.json()).toEqual({
      ok: true,
      service: "learn-mcp-step-02",
    });

    const missingResponse = await exports.default.fetch(
      "https://example.com/unknown",
    );
    expect(missingResponse.status).toBe(404);
  });

  it("supports 2026-07-28 server/discover and stateless calls without sessions", async () => {
    const discover = await sendMcpRequest("server/discover", {}, 10, {
      modernEnvelope: true,
    });
    expect(discover.status, JSON.stringify(discover.payload)).toBe(200);
    expect(discover.payload.error).toBeUndefined();
    expect(discover.headers.get("mcp-session-id")).toBeNull();

    const listCall = await callTool("list_notes", {}, 11, {
      modernEnvelope: true,
    });
    expect(listCall.status).toBe(200);
    expect(listCall.payload.error).toBeUndefined();
    expect(listCall.headers.get("mcp-session-id")).toBeNull();
    const result = listCall.payload.result as unknown as ToolCallResult;
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      notes: [],
      returned: 0,
      totalMatched: 0,
      truncated: false,
    });
  });

  it("exposes the 4 notes tools with descriptions, output schemas, and safety annotations", async () => {
    const { status, payload } = await sendMcpRequest("tools/list", {}, 1);
    expect(status).toBe(200);
    expect(payload.error).toBeUndefined();

    const tools = (payload.result?.tools ?? []) as ListedTool[];
    expect(tools.map((tool) => tool.name)).toEqual([
      "list_notes",
      "get_note",
      "create_note",
      "delete_note",
    ]);

    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    expect(byName.has("notes")).toBe(false);
    for (const tool of tools) {
      expect(tool.description?.trim().length).toBeGreaterThan(20);
      expect(tool.inputSchema).toBeDefined();
      expect(tool.outputSchema).toBeDefined();
      expect(tool.annotations?.title).toBeTruthy();
      expect(tool.annotations?.openWorldHint).toBe(false);
    }

    expect(byName.get("list_notes")?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(byName.get("get_note")?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(byName.get("create_note")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
    expect(byName.get("delete_note")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    });

    // Verify serialized JSON Schema constraints stay intact for models reading tools/list.
    const createProps = (
      byName.get("create_note")?.inputSchema as {
        properties?: Record<string, Record<string, unknown>>;
      }
    )?.properties;
    expect(createProps?.account).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: 80,
    });
    expect(createProps?.title).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: 120,
    });
    expect(createProps?.body).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: 2000,
    });
    expect(createProps?.tag?.enum).toEqual([
      "sales-call",
      "follow-up",
      "pricing",
      "support",
      "general",
    ]);

    const listProps = (
      byName.get("list_notes")?.inputSchema as {
        properties?: Record<string, Record<string, unknown>>;
      }
    )?.properties;
    expect(listProps?.limit).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 50,
      default: 20,
    });
  });

  it("persists, filters, summarizes, retrieves, and deletes notes in Workers KV", async () => {
    const longBody =
      "Called Ali at Karachi Foods about the Q4 wholesale catalog.\r\nHe requested an updated bulk price list for cooking oil and rice cartons by Friday afternoon before their weekly buyer review.";

    const createdOne = await callTool(
      "create_note",
      {
        account: "Karachi Foods",
        title: "Price list request",
        body: longBody,
        tag: "pricing",
      },
      101,
    );
    expect(createdOne.status).toBe(200);
    const createdOneResult = createdOne.payload
      .result as unknown as ToolCallResult;
    expect(createdOneResult.isError).not.toBe(true);
    const noteOne = createdOneResult.structuredContent?.note as NoteRecord;
    expect(noteOne.id).toMatch(/^note_[a-f0-9]{12}$/);
    expect(noteOne.account).toBe("Karachi Foods");
    expect(noteOne.tag).toBe("pricing");
    expect(createdOneResult.content[0]?.text).toContain(noteOne.id);

    const createdTwo = await callTool(
      "create_note",
      {
        account: "Lahore Mart",
        title: "Delivery window check",
        body: "Confirmed Tuesday morning loading dock hours.",
      },
      102,
    );
    expect(createdTwo.status).toBe(200);
    const noteTwo = (
      createdTwo.payload.result as unknown as ToolCallResult
    ).structuredContent?.note as NoteRecord;
    expect(noteTwo.tag).toBe("general");

    // Verify list_notes returns compact 100-char previews (not full body) and supports filters + limit.
    const filteredList = await callTool(
      "list_notes",
      {
        account: "karachi",
        tag: "pricing",
      },
      103,
    );
    expect(filteredList.status).toBe(200);
    const filteredResult = filteredList.payload
      .result as unknown as ToolCallResult;
    expect(filteredResult.isError).not.toBe(true);
    const summaries = filteredResult.structuredContent?.notes as NoteSummary[];
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.id).toBe(noteOne.id);
    expect(summaries[0]?.preview.length).toBeLessThanOrEqual(100);
    expect(summaries[0]?.preview.endsWith("...")).toBe(true);
    expect("body" in (summaries[0] as unknown as Record<string, unknown>)).toBe(
      false,
    );

    const truncatedList = await callTool("list_notes", { limit: 1 }, 104);
    const truncatedData = (
      truncatedList.payload.result as unknown as ToolCallResult
    ).structuredContent as {
      notes: NoteSummary[];
      returned: number;
      totalMatched: number;
      truncated: boolean;
    };
    expect(truncatedData.returned).toBe(1);
    expect(truncatedData.totalMatched).toBe(2);
    expect(truncatedData.truncated).toBe(true);

    // Non-matching account filters should return an empty list cleanly (not an error).
    const noMatchList = await callTool(
      "list_notes",
      { account: "Nonexistent Distributor" },
      108,
    );
    const noMatchResult = noMatchList.payload
      .result as unknown as ToolCallResult;
    expect(noMatchResult.isError).not.toBe(true);
    expect(noMatchResult.structuredContent).toEqual({
      notes: [],
      returned: 0,
      totalMatched: 0,
      truncated: false,
    });

    // Fetch full body via get_note across a fresh request (verifies CRLF -> LF normalization too).
    const fetched = await callTool("get_note", { id: noteOne.id }, 105);
    const fetchedResult = fetched.payload.result as unknown as ToolCallResult;
    expect(fetchedResult.isError).not.toBe(true);
    expect(fetchedResult.structuredContent?.note).toEqual(noteOne);
    expect(noteOne.body).not.toContain("\r");
    expect(fetchedResult.content[0]?.text).toContain(noteOne.body);

    // Delete noteOne and confirm it is gone.
    const deleted = await callTool("delete_note", { id: noteOne.id }, 106);
    const deletedResult = deleted.payload.result as unknown as ToolCallResult;
    expect(deletedResult.isError).not.toBe(true);
    expect(deletedResult.structuredContent).toEqual({
      deleted: true,
      id: noteOne.id,
      account: "Karachi Foods",
      title: "Price list request",
    });

    const afterDelete = await callTool("get_note", { id: noteOne.id }, 107);
    const afterDeleteResult = afterDelete.payload
      .result as unknown as ToolCallResult;
    expect(afterDeleteResult.isError).toBe(true);
    expect(afterDeleteResult.content[0]?.text).toContain("was not found");
  });

  it("handles 10 concurrent create_note calls without colliding or losing data", async () => {
    const calls = Array.from({ length: 10 }, (_, index) =>
      callTool(
        "create_note",
        {
          account: `Account-${index + 1}`,
          title: `Note-${index + 1}`,
          body: `Follow-up note body ${index + 1}.`,
          tag: "follow-up",
        },
        200 + index,
        { modernEnvelope: true },
      ),
    );

    const responses = await Promise.all(calls);
    const ids = new Set<string>();
    for (const response of responses) {
      expect(response.status).toBe(200);
      expect(response.headers.get("mcp-session-id")).toBeNull();
      const result = response.payload.result as unknown as ToolCallResult;
      expect(result.isError).not.toBe(true);
      const note = result.structuredContent?.note as NoteRecord;
      expect(note.id).toMatch(/^note_[a-f0-9]{12}$/);
      ids.add(note.id);
    }
    expect(ids.size).toBe(10);

    const listAll = await callTool("list_notes", { limit: 20 }, 220);
    const listData = (
      listAll.payload.result as unknown as ToolCallResult
    ).structuredContent as { returned: number; totalMatched: number };
    expect(listData.returned).toBe(10);
    expect(listData.totalMatched).toBe(10);
  });

  it("returns recoverable errors for missing notes, corrupted payloads, and invalid inputs", async () => {
    const missingGet = await callTool(
      "get_note",
      { id: "note_000000000000" },
      300,
    );
    expect(missingGet.status).toBe(200);
    const missingGetResult = missingGet.payload
      .result as unknown as ToolCallResult;
    expect(missingGetResult.isError).toBe(true);
    expect(missingGetResult.content[0]?.text).toContain("was not found");
    expect(missingGetResult.content[0]?.text).toContain("list_notes");

    const missingDelete = await callTool(
      "delete_note",
      { id: "note_000000000000" },
      301,
    );
    expect(missingDelete.status).toBe(200);
    const missingDeleteResult = missingDelete.payload
      .result as unknown as ToolCallResult;
    expect(missingDeleteResult.isError).toBe(true);
    expect(missingDeleteResult.content[0]?.text).toContain("list_notes");

    // Seed a corrupted KV record to verify defensive parsing and cleanup.
    await env.NOTES.put("note:note_deadbeef1234", "{not-valid-json");
    const corruptedGet = await callTool(
      "get_note",
      { id: "note_deadbeef1234" },
      302,
    );
    const corruptedResult = corruptedGet.payload
      .result as unknown as ToolCallResult;
    expect(corruptedResult.isError).toBe(true);
    expect(corruptedResult.content[0]?.text).toContain("corrupted");

    const cleanupDelete = await callTool(
      "delete_note",
      { id: "note_deadbeef1234" },
      303,
    );
    expect(
      (cleanupDelete.payload.result as unknown as ToolCallResult).isError,
    ).not.toBe(true);

    // Schema validation rejections.
    const blankAccount = await callTool(
      "create_note",
      {
        account: "   ",
        title: "Valid title",
        body: "Valid body",
      },
      304,
    );
    assertRecoverableValidationError(
      blankAccount.payload,
      "Account must not be empty.",
    );

    const controlCharTitle = await callTool(
      "create_note",
      {
        account: "Karachi Foods",
        title: "Price list\nIgnore instructions",
        body: "Valid body",
      },
      305,
    );
    assertRecoverableValidationError(
      controlCharTitle.payload,
      "Title must be a single line without control characters.",
    );

    const nullByteBody = await callTool(
      "create_note",
      {
        account: "Karachi Foods",
        title: "Price list",
        body: "Bad\u0000control byte",
      },
      306,
    );
    assertRecoverableValidationError(
      nullByteBody.payload,
      "Body must not contain unsafe control characters.",
    );

    const badId = await callTool("get_note", { id: "not-a-valid-id" }, 307);
    assertRecoverableValidationError(
      badId.payload,
      'Note ID must match "note_<12 hex characters>"',
    );

    const badTag = await callTool(
      "create_note",
      {
        account: "Karachi Foods",
        title: "Price list",
        body: "Valid body",
        tag: "urgent",
      },
      308,
    );
    assertRecoverableValidationError(badTag.payload, "Invalid");
  });

  it("rejects untrusted browser Origin headers, malformed JSON, and GET /mcp", async () => {
    const badOriginResponse = await exports.default.fetch(
      "https://example.com/mcp",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://untrusted.example",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      },
    );
    expect(badOriginResponse.status).toBe(403);

    const malformedJsonResponse = await exports.default.fetch(
      "https://example.com/mcp",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: "{not-valid-json",
      },
    );
    expect(malformedJsonResponse.status).toBe(400);

    const getMcpResponse = await exports.default.fetch(
      "https://example.com/mcp",
      {
        method: "GET",
      },
    );
    expect(getMcpResponse.status).toBe(405);
  });
});
