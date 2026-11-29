import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  SUBSCRIPTION_ID_META_KEY,
} from "@modelcontextprotocol/server";
import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mcpHandler } from "../src/index";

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

interface ListedResource {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
  annotations?: {
    lastModified?: string;
  };
}

interface ListedResourceTemplate {
  name: string;
  uriTemplate: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

interface ListedPrompt {
  name: string;
  title?: string;
  description?: string;
  arguments?: Array<{
    name: string;
    description?: string;
    required?: boolean;
  }>;
}

interface JsonRpcNotificationMessage {
  jsonrpc: string;
  method: string;
  params?: Record<string, unknown>;
}

async function openListenStream(
  notifications: Record<string, unknown>,
  id: number | string,
): Promise<{
  status: number;
  headers: Headers;
  readNextMessage: (timeoutMs?: number) => Promise<JsonRpcNotificationMessage | null>;
  close: () => Promise<void>;
}> {
  const abortController = new AbortController();
  const request = new Request("https://example.com/mcp", {
    method: "POST",
    signal: abortController.signal,
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": MODERN_PROTOCOL_VERSION,
      "Mcp-Method": "subscriptions/listen",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "subscriptions/listen",
      params: {
        notifications,
        _meta: {
          [PROTOCOL_VERSION_META_KEY]: MODERN_PROTOCOL_VERSION,
          [CLIENT_INFO_META_KEY]: { name: "vitest-client", version: "1.0.0" },
          [CLIENT_CAPABILITIES_META_KEY]: {},
        },
      },
    }),
  });
  // Invoke mcpHandler.fetch in the test runner's request context so workerd does not block
  // cross-request writes into the SSE stream controller when create_note/delete_note notify.
  const response = await mcpHandler.fetch(request);

  if (!response.body) {
    throw new Error("subscriptions/listen response had no body");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const pendingMessages: JsonRpcNotificationMessage[] = [];
  let pendingRead: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;
  let eof = false;

  const drainBuffer = () => {
    const events = buffer.split(/\r?\n\r?\n/);
    buffer = events.pop() ?? "";
    for (const rawEvent of events) {
      const dataLines = rawEvent
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .filter((line) => line.length > 0 && line !== "[DONE]");
      if (dataLines.length > 0) {
        pendingMessages.push(
          JSON.parse(dataLines.join("\n")) as JsonRpcNotificationMessage,
        );
      }
    }
  };

  const readNextMessage = async (
    timeoutMs = 1500,
  ): Promise<JsonRpcNotificationMessage | null> => {
    if (pendingMessages.length > 0) {
      return pendingMessages.shift() ?? null;
    }
    if (eof) {
      return null;
    }

    const deadline = Date.now() + timeoutMs;
    while (pendingMessages.length === 0 && !eof) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return null;
      }

      pendingRead ??= reader.read();
      let timedOut = false;
      const outcome = await Promise.race([
        pendingRead.then((chunk) => ({ timedOut: false as const, chunk })),
        new Promise<{ timedOut: true }>((resolve) =>
          setTimeout(() => {
            timedOut = true;
            resolve({ timedOut: true });
          }, remaining),
        ),
      ]);

      if (timedOut || outcome.timedOut) {
        return null;
      }

      pendingRead = null;
      if (outcome.chunk.done) {
        eof = true;
        break;
      }
      buffer += decoder.decode(outcome.chunk.value, { stream: true });
      drainBuffer();
    }

    return pendingMessages.shift() ?? null;
  };

  const close = async () => {
    try {
      await reader.cancel();
    } catch {
      // Ignore already-closed reader errors on teardown.
    }
    abortController.abort();
  };

  return {
    status: response.status,
    headers: response.headers,
    readNextMessage,
    close,
  };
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
    } else if (typeof params?.uri === "string") {
      headers["Mcp-Name"] = params.uri;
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

describe("learn-mcp-step-03 Stockroom notes MCP server", () => {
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
      service: "learn-mcp-step-03",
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
    expect(discover.payload.result?.capabilities).toMatchObject({
      tools: { listChanged: true },
      resources: { listChanged: true },
      prompts: { listChanged: true },
    });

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

  it("publishes note://{id} resource templates, lists saved notes, reads note text, and validates URIs", async () => {
    const templatesRes = await sendMcpRequest(
      "resources/templates/list",
      {},
      400,
    );
    expect(templatesRes.status).toBe(200);
    expect(templatesRes.payload.error).toBeUndefined();
    const templates = (templatesRes.payload.result?.resourceTemplates ??
      []) as ListedResourceTemplate[];
    expect(templates).toHaveLength(1);
    expect(templates[0]).toMatchObject({
      name: "account_note",
      uriTemplate: "note://{id}",
      mimeType: "text/plain",
    });

    const emptyResources = await sendMcpRequest("resources/list", {}, 401);
    expect(emptyResources.status).toBe(200);
    expect(emptyResources.payload.result?.resources).toEqual([]);

    const created = await callTool(
      "create_note",
      {
        account: "Karachi Foods",
        title: "Q4 price sheet",
        body: "Send updated cooking oil tiers before Thursday.",
        tag: "pricing",
      },
      402,
    );
    const note = (created.payload.result as unknown as ToolCallResult)
      .structuredContent?.note as NoteRecord;

    const listedResources = await sendMcpRequest("resources/list", {}, 403, {
      modernEnvelope: true,
    });
    expect(listedResources.status).toBe(200);
    const resources = (listedResources.payload.result?.resources ??
      []) as ListedResource[];
    expect(resources).toHaveLength(1);
    expect(resources[0]).toMatchObject({
      uri: `note://${note.id}`,
      name: note.id,
      title: "Karachi Foods: Q4 price sheet",
      mimeType: "text/plain",
      annotations: {
        lastModified: note.createdAt,
      },
    });
    expect(resources[0]?.description).toContain("[pricing]");

    const readRes = await sendMcpRequest(
      "resources/read",
      { uri: `note://${note.id}` },
      404,
      { modernEnvelope: true },
    );
    expect(readRes.status).toBe(200);
    expect(readRes.payload.error).toBeUndefined();
    const contents = readRes.payload.result?.contents as Array<{
      uri: string;
      mimeType?: string;
      text?: string;
    }>;
    expect(contents).toHaveLength(1);
    expect(contents[0]?.uri).toBe(`note://${note.id}`);
    expect(contents[0]?.mimeType).toBe("text/plain");
    expect(contents[0]?.text).toContain("Karachi Foods");
    expect(contents[0]?.text).toContain(note.body);

    // Deleting the note removes it from resources/list and makes resources/read fail cleanly.
    await callTool("delete_note", { id: note.id }, 405);
    const afterDeleteList = await sendMcpRequest("resources/list", {}, 406);
    expect(afterDeleteList.payload.result?.resources).toEqual([]);

    const missingRead = await sendMcpRequest(
      "resources/read",
      { uri: `note://${note.id}` },
      407,
    );
    expect(missingRead.payload.error?.code).toBe(-32602);
    expect(missingRead.payload.error?.message).toContain("Resource not found");

    const invalidIdRead = await sendMcpRequest(
      "resources/read",
      { uri: "note://not-a-valid-id" },
      408,
    );
    expect(invalidIdRead.payload.error?.code).toBe(-32602);
    expect(invalidIdRead.payload.error?.message).toContain("Invalid note resource URI");

    const badSchemeRead = await sendMcpRequest(
      "resources/read",
      { uri: "other://note_000000000000" },
      409,
    );
    expect(badSchemeRead.payload.error?.code).toBe(-32602);

    const malformedUriRead = await sendMcpRequest(
      "resources/read",
      { uri: "not a valid uri" },
      411,
    );
    expect(malformedUriRead.payload.error?.code).toBe(-32602);

    // Corrupted KV records must not break resources/list for valid notes, and fail cleanly on direct read.
    await callTool(
      "create_note",
      {
        account: "Quetta Traders",
        title: "Credit limit check",
        body: "Verify trade reference.",
      },
      412,
    );
    await env.NOTES.put("note:note_deadbeef1234", "{corrupted-json");
    const listWithCorrupted = await sendMcpRequest("resources/list", {}, 413);
    expect(listWithCorrupted.payload.error).toBeUndefined();
    const listedWithCorrupted = (listWithCorrupted.payload.result?.resources ??
      []) as ListedResource[];
    expect(listedWithCorrupted).toHaveLength(1);
    expect(listedWithCorrupted[0]?.title).toBe(
      "Quetta Traders: Credit limit check",
    );

    const toolListWithCorrupted = await callTool("list_notes", {}, 414);
    expect(
      (toolListWithCorrupted.payload.result as unknown as ToolCallResult)
        .isError,
    ).not.toBe(true);
    expect(
      (
        (toolListWithCorrupted.payload.result as unknown as ToolCallResult)
          .structuredContent?.notes as NoteSummary[]
      ).length,
    ).toBe(1);

    const corruptedRead = await sendMcpRequest(
      "resources/read",
      { uri: "note://note_deadbeef1234" },
      410,
    );
    expect(corruptedRead.payload.error?.code).toBe(-32603);
    expect(corruptedRead.payload.error?.message).toContain("corrupted");
  });

  it("exposes summarize_notes prompt, validates optional tag, and supports completions", async () => {
    const promptsRes = await sendMcpRequest("prompts/list", {}, 500);
    expect(promptsRes.status).toBe(200);
    expect(promptsRes.payload.error).toBeUndefined();
    const prompts = (promptsRes.payload.result?.prompts ?? []) as ListedPrompt[];
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({
      name: "summarize_notes",
      title: "Summarize Account Notes",
    });
    expect(prompts[0]?.arguments).toEqual([
      {
        name: "tag",
        description:
          "Optional tag filter ('sales-call', 'follow-up', 'pricing', 'support', or 'general'). Omit or leave blank to summarize all notes.",
        required: false,
      },
    ]);

    const allNotesPrompt = await sendMcpRequest(
      "prompts/get",
      { name: "summarize_notes" },
      501,
    );
    expect(allNotesPrompt.status).toBe(200);
    expect(allNotesPrompt.payload.error).toBeUndefined();
    const allMessages = allNotesPrompt.payload.result?.messages as Array<{
      role: string;
      content: { type: string; text: string };
    }>;
    expect(allMessages).toHaveLength(1);
    expect(allMessages[0]?.role).toBe("user");
    expect(allMessages[0]?.content.text).toContain("across all tags");
    expect(allMessages[0]?.content.text).toContain("list_notes");
    expect(allMessages[0]?.content.text).toContain("get_note");
    expect(allMessages[0]?.content.text).toContain("note://{id}");

    const blankTagPrompt = await sendMcpRequest(
      "prompts/get",
      { name: "summarize_notes", arguments: { tag: "   " } },
      502,
    );
    expect(blankTagPrompt.status).toBe(200);
    expect(blankTagPrompt.payload.error).toBeUndefined();
    const blankMessages = blankTagPrompt.payload.result?.messages as Array<{
      content: { text: string };
    }>;
    expect(blankMessages[0]?.content.text).toContain("across all tags");

    const emptyTagPrompt = await sendMcpRequest(
      "prompts/get",
      { name: "summarize_notes", arguments: { tag: "" } },
      508,
    );
    expect(emptyTagPrompt.status).toBe(200);
    expect(emptyTagPrompt.payload.error).toBeUndefined();
    expect(
      (emptyTagPrompt.payload.result?.messages as Array<{ content: { text: string } }>)[0]
        ?.content.text,
    ).toContain("across all tags");

    const pricingPrompt = await sendMcpRequest(
      "prompts/get",
      { name: "summarize_notes", arguments: { tag: "pricing" } },
      503,
      { modernEnvelope: true },
    );
    expect(pricingPrompt.status).toBe(200);
    expect(pricingPrompt.payload.error).toBeUndefined();
    const pricingMessages = pricingPrompt.payload.result?.messages as Array<{
      content: { text: string };
    }>;
    expect(pricingMessages[0]?.content.text).toContain('tagged "pricing"');
    expect(pricingMessages[0]?.content.text).toContain('{ tag: "pricing" }');

    const invalidTagPrompt = await sendMcpRequest(
      "prompts/get",
      { name: "summarize_notes", arguments: { tag: "urgent" } },
      504,
    );
    expect(invalidTagPrompt.payload.error?.code).toBe(-32602);
    expect(invalidTagPrompt.payload.error?.message).toContain(
      "Tag must be one of",
    );

    const missingPrompt = await sendMcpRequest(
      "prompts/get",
      { name: "nonexistent_prompt" },
      509,
    );
    expect(missingPrompt.payload.error?.code).toBe(-32602);
    expect(missingPrompt.payload.error?.message).toContain("not found");

    // Autocomplete prompt tags and note://{id} resource URIs.
    const tagCompletion = await sendMcpRequest(
      "completion/complete",
      {
        ref: { type: "ref/prompt", name: "summarize_notes" },
        argument: { name: "tag", value: "pr" },
      },
      505,
    );
    expect(tagCompletion.payload.error).toBeUndefined();
    expect(tagCompletion.payload.result?.completion).toMatchObject({
      values: ["pricing"],
      total: 1,
      hasMore: false,
    });

    const created = await callTool(
      "create_note",
      {
        account: "Lahore Mart",
        title: "Shelf space",
        body: "Discuss end-cap placement.",
      },
      506,
    );
    const createdNote = (created.payload.result as unknown as ToolCallResult)
      .structuredContent?.note as NoteRecord;

    const resourceCompletion = await sendMcpRequest(
      "completion/complete",
      {
        ref: { type: "ref/resource", uri: "note://{id}" },
        argument: { name: "id", value: createdNote.id.slice(0, 8) },
      },
      507,
    );
    expect(resourceCompletion.payload.error).toBeUndefined();
    expect(resourceCompletion.payload.result?.completion).toMatchObject({
      values: [createdNote.id],
      total: 1,
      hasMore: false,
    });
  });

  it("notifies open subscriptions/listen streams when notes are created or deleted, respects filters, and ignores failed deletes", async () => {
    const notifySpy = vi.spyOn(mcpHandler.notify, "resourcesChanged");
    const stream = await openListenStream(
      { resourcesListChanged: true },
      "sub-notes-1",
    );
    const toolsOnlyStream = await openListenStream(
      { toolsListChanged: true },
      "sub-tools-only",
    );
    try {
      expect(stream.status).toBe(200);
      expect(stream.headers.get("content-type")).toContain("text/event-stream");

      const ack = await stream.readNextMessage();
      expect(ack).toMatchObject({
        jsonrpc: "2.0",
        method: "notifications/subscriptions/acknowledged",
        params: {
          notifications: { resourcesListChanged: true },
          _meta: {
            [SUBSCRIPTION_ID_META_KEY]: "sub-notes-1",
          },
        },
      });

      const toolsAck = await toolsOnlyStream.readNextMessage();
      expect(toolsAck).toMatchObject({
        jsonrpc: "2.0",
        method: "notifications/subscriptions/acknowledged",
        params: {
          notifications: { toolsListChanged: true },
        },
      });

      const created = await callTool(
        "create_note",
        {
          account: "Multan Grocers",
          title: "Reorder cadence",
          body: "Confirm weekly Tuesday delivery.",
          tag: "follow-up",
        },
        600,
      );
      const note = (created.payload.result as unknown as ToolCallResult)
        .structuredContent?.note as NoteRecord;
      expect(notifySpy).toHaveBeenCalledTimes(1);

      const afterCreate = await stream.readNextMessage();
      expect(afterCreate).toMatchObject({
        jsonrpc: "2.0",
        method: "notifications/resources/list_changed",
        params: {
          _meta: {
            [SUBSCRIPTION_ID_META_KEY]: "sub-notes-1",
          },
        },
      });
      expect(await toolsOnlyStream.readNextMessage(50)).toBeNull();

      // Deleting a nonexistent note must return an error and NOT notify listeners.
      const failedDelete = await callTool(
        "delete_note",
        { id: "note_000000000000" },
        601,
      );
      expect(
        (failedDelete.payload.result as unknown as ToolCallResult).isError,
      ).toBe(true);
      expect(notifySpy).toHaveBeenCalledTimes(1);

      const deleted = await callTool("delete_note", { id: note.id }, 602);
      expect(
        (deleted.payload.result as unknown as ToolCallResult).isError,
      ).not.toBe(true);
      expect(notifySpy).toHaveBeenCalledTimes(2);

      const afterDelete = await stream.readNextMessage();
      expect(afterDelete).toMatchObject({
        jsonrpc: "2.0",
        method: "notifications/resources/list_changed",
        params: {
          _meta: {
            [SUBSCRIPTION_ID_META_KEY]: "sub-notes-1",
          },
        },
      });

      // Verify no second spurious notification arrived from the failed delete.
      const extraMessage = await stream.readNextMessage(50);
      expect(extraMessage).toBeNull();
    } finally {
      notifySpy.mockRestore();
      await stream.close();
      await toolsOnlyStream.close();
    }
  });
});
