import { readAuditPayloads } from "../../src/telemetry/audit-stream";

import { afterEach, describe, expect, it } from "vitest";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { observeMcpDispatch, withAuditDispatch, type AuditDispatch } from "../../src/telemetry/mcp-dispatch";
import { verifyCiTestEndpoints } from "../../scripts/ci-test-endpoints";
import { sendEventQueueMessages } from "../../src/queues/event-messages";
import { eventQueueMessageSchema } from "../../src/events/types";
import { classifyAuditResult } from "../../src/security/audit";
import { captureTrace, inSpan, installWorkerTracing } from "../../src/telemetry/spans";
import { diagnosticErrorType, readTraceCarrier, traceCarrierField } from "../../src/telemetry/trace-context";

const carrier = { traceId: "12345678123456781234567812345678", spanId: "aa55aa55aa55aa55" };

describe("audit and trace boundaries", () => {
  const restoreTracing: (() => void)[] = [];
  afterEach(() => {
    while (restoreTracing.length) restoreTracing.pop()?.();
  });
  function useTracing(driver: Parameters<typeof installWorkerTracing>[0]): void {
    restoreTracing.push(installWorkerTracing(driver));
  }

  it("validates trace metadata and gracefully handles older or malformed envelopes", () => {
    expect(readTraceCarrier({ ...carrier, hidden: "discarded" })).toEqual(carrier);
    const message = { version: 1, envelope: { orgId: "org-a", userId: "user-a", requestId: "req-a" },
      eventId: "event-a", name: "order.created" };
    expect(eventQueueMessageSchema.parse(message).traceContext).toBeUndefined();
    expect(eventQueueMessageSchema.parse({ ...message, traceContext: { traceId: "secret" } }).traceContext).toBeUndefined();
    expect(traceCarrierField.parse({ ...carrier, spanId: "0".repeat(16) })).toBeUndefined();
  });

  it("adds only a producer link and request identifier, and falls back on the request identifier", async () => {
    const links: unknown[] = [];
    const attributes: unknown[] = [];
    // Narrow native-span double. Only the methods the feature calls are needed.
    const span = { setAttribute(name: string, value: string) { attributes.push([name, value]); },
      addLink(link: unknown) { links.push(link); },
      spanContext: () => ({ ...carrier, traceFlags: 1 }),
    } as unknown as Span;
    useTracing({
      enterSpan(_name, callback, ...parameters) { return callback(span, ...parameters); },
      getActiveSpan() { return span; },
    });

    expect(captureTrace()).toEqual(carrier);
    const bodies: unknown[] = [];
    await sendEventQueueMessages({
      async sendBatch(batch) {
        for (const { body } of batch) bodies.push(body);
        return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
      },
    }, [{ version: 1, envelope: { orgId: "org-a", userId: "user-a", requestId: "req-send" },
      eventId: "event-a", name: "order.created" }]);
    expect(eventQueueMessageSchema.parse(bodies[0]).traceContext).toEqual(carrier);

    await inSpan("stockroom.queue.events.consume", { requestId: "req-a", traceContext: carrier }, async () => "ok");
    await inSpan("stockroom.queue.events.dlq", { requestId: "req-b", traceContext: { traceId: "bad" } }, async () => "ok");
    expect(links).toEqual([{ context: { ...carrier, traceFlags: 0 } }]);
    expect(attributes).toEqual([
      ["stockroom.request_id", "req-send"], ["stockroom.request_id", "req-a"], ["stockroom.request_id", "req-b"],
    ]);
  });

  it("does not replay a consequential callback when telemetry or the callback throws", () => {
    let calls = 0;
    useTracing({
      enterSpan() { throw new Error("tracer is unavailable"); },
      getActiveSpan() { return undefined; },
    });
    expect(inSpan("stockroom.workflow.step", {}, () => ++calls)).toBe(1);
    useTracing({
      enterSpan(_name, run, ...args) { return run({} as Span, ...args); },
      getActiveSpan() { return undefined; },
    });
    expect(() => inSpan("stockroom.workflow.step", {}, () => { calls++; throw new Error("failed"); })).toThrow("failed");
    expect(calls).toBe(2);
  });

  it("classifies limited outcomes and never copies diagnostic input", () => {
    expect(classifyAuditResult(200, { result: { resultType: "input_required" } }))
      .toEqual({ outcome: "pending", errorType: "confirmation_required" });
    expect(classifyAuditResult(200, { error: { code: -32602 } }).errorType).toBe("invalid_input");
    expect(classifyAuditResult(200, { error: { message: "Rate limit exceeded: email user@example.test" } }).errorType).toBe("rate_limited");
    expect(classifyAuditResult(200, null, true)).toEqual({ outcome: "unknown", errorType: "unknown" });
    expect(diagnosticErrorType({ code: "ETIMEDOUT", message: "postgresql://user:password@test" })).toBe("timeout");
  });

  it("fails closed in CI for an absent forbidden-dev list, overlapping aliases, or a mismatched owner host", () => {
    const shared = "postgresql://shared-test.us.neon.tech/db";
    const enterprise = "postgresql://enterprise-test.us.neon.tech/db";
    const candidates = {
      TEST_CONNECTOR_DATABASE_URL: shared, TEST_OWNER_DATABASE_URL: shared,
      TEST_ENTERPRISE_CONNECTOR_DATABASE_URL: enterprise, TEST_ENTERPRISE_OWNER_DATABASE_URL: enterprise,
    };
    expect(() => verifyCiTestEndpoints(candidates, undefined)).toThrow("TEST_FORBIDDEN_DEV_HOSTS");
    expect(() => verifyCiTestEndpoints(candidates, "shared-test-pooler.us.neon.tech")).toThrow("same Neon endpoint");
    expect(() => verifyCiTestEndpoints({
      ...candidates, TEST_OWNER_DATABASE_URL: enterprise,
    }, "shared-dev.us.neon.tech")).toThrow("same isolated Neon endpoint");
    const forbidden = "shared-dev.us.neon.tech, enterprise-dev.us.neon.tech";
    expect(() => verifyCiTestEndpoints({
      ...candidates, TEST_OWNER_DATABASE_URL: shared.replace("/db", "/other"),
    }, forbidden)).toThrow("same isolated Neon endpoint and database");
    expect(() => verifyCiTestEndpoints({
      ...candidates,
      TEST_ENTERPRISE_CONNECTOR_DATABASE_URL: "postgresql://shared-test-pooler.us.neon.tech/%64b",
      TEST_ENTERPRISE_OWNER_DATABASE_URL: shared,
    }, forbidden)).toThrow("distinct Neon databases");
    expect(() => verifyCiTestEndpoints({
      ...candidates,
      TEST_ENTERPRISE_CONNECTOR_DATABASE_URL: shared.replace("/db", "/enterprise"),
      TEST_ENTERPRISE_OWNER_DATABASE_URL: shared.replace("/db", "/enterprise"),
    }, forbidden)).not.toThrow();
    expect(() => verifyCiTestEndpoints({
      ...candidates, TEST_OWNER_DATABASE_URL: shared + "?host=shared-dev.us.neon.tech",
    }, forbidden)).toThrow("explicit Postgres database path");
    expect(() => verifyCiTestEndpoints(candidates, forbidden)).not.toThrow();
  });
});

describe("MCP audit response stream", () => {
  it("waits for delayed result frames, matches typed batch IDs, and preserves the client stream", async () => {
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    const encoder = new TextEncoder();
    const response = new Response(new ReadableStream<Uint8Array>({
      start(stream) { controller = stream; },
    }), { headers: { "content-type": "text/event-stream" } });
    const original = response;
    const audit = readAuditPayloads(response, new Set([1, "1"]), 2_000);
    const client = original.text();
    controller!.enqueue(encoder.encode('data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n'));
    controller!.enqueue(encoder.encode('data: {"jsonrpc":"2.0","id":1,"result":{}}\n\n'));
    await new Promise((resolve) => setTimeout(resolve, 175));
    controller!.enqueue(encoder.encode('data: {"jsonrpc":"2.0","id":"1","error":{"code":-32602}}\n\n'));
    controller!.close();

    const results = await audit;
    expect(results.map((payload) => payload.id)).toEqual([1, "1"]);
    expect(classifyAuditResult(200, results[1]!).errorType).toBe("invalid_input");
    expect(await client).toContain("notifications/progress");
  });

  it("skips non-JSON frames and flushes the last unterminated result for a duplicate ID", async () => {
    const first = 'data: {"id":7,"result":{}}\r\n\r\n';
    const last = 'data: {"id":7,"error":{"code":-32602,"message":"entrée"}}';
    const body = ': keepalive\r\n\r\nevent: endpoint\r\ndata: /mcp\r\n\r\n' +
      first + 'data: keepalive\n\n' + last;
    const bytes = new TextEncoder().encode(body);
    const split = bytes.indexOf(0xc3) + 1;
    const response = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.subarray(0, split));
        controller.enqueue(bytes.subarray(split));
        controller.close();
      },
    }), { headers: { "content-type": "text/event-stream" } });
    const [audit, client] = await Promise.all([readAuditPayloads(response, [7, 7], 1_000), response.text()]);
    expect(audit).toEqual([{ id: 7, result: {} }, { id: 7, error: { code: -32602, message: "entrée" } }]);
    expect(client).toBe(body);
  });

  it("finishes a long-lived stream peek without waiting for the client to close it", async () => {
    const response = new Response(new ReadableStream<Uint8Array>(), {
      headers: { "content-type": "text/event-stream" },
    });
    expect(await readAuditPayloads(response, new Set([1]), 10)).toEqual([]);
    await response.body?.cancel();
  });
});

it("measures duplicate dispatch IDs in handler order when the second handler finishes first", async () => {
  type Handler = (input: unknown, context: ServerContext) => Promise<unknown>;
  const handlers = new Map<string, Handler>();
  const server = { server: {
    setRequestHandler(method: string, ...args: [Handler] | [object, Handler]) {
      handlers.set(method, args.length === 1 ? args[0] : args[1]);
    },
  } } as unknown as McpServer;
  observeMcpDispatch(server);

  const { promise: pending, resolve: release } = Promise.withResolvers<void>();
  server.server.setRequestHandler("ping", async () => {
    await pending;
    return {};
  });
  // The overload with explicit schemas must also wrap its final argument.
  (server.server.setRequestHandler as (method: string, schemas: object, handler: Handler) => void)(
    "test/failure", {}, async () => { throw Object.assign(new Error("dependency timeout"), { code: "ETIMEDOUT" }); },
  );
  const dispatch: AuditDispatch = { requestId: "req-test", measurements: new Map(), measurementCount: 0 };
  const context = { mcpReq: { id: 42 } } as ServerContext;
  await withAuditDispatch(dispatch, async () => {
    const first = handlers.get("ping")!({}, context);
    try {
      await expect(handlers.get("test/failure")!({}, context)).rejects.toThrow("dependency timeout");
      expect(dispatch.measurements.get(42)?.[0]).toBeUndefined();
    } finally {
      release();
      await first;
    }
  });
  expect(dispatch.measurements.get(42)).toEqual([
    { outcome: "ok", errorType: null, durationMs: expect.any(Number) },
    { outcome: "error", errorType: "dependency_timeout", durationMs: expect.any(Number) },
  ]);
  expect(dispatch.measurementCount).toBe(2);
});
