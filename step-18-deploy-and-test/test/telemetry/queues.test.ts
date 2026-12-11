
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { worker } from "../../src/index";
import { buildOrderImportQueueMessages, sendPreparedOrderImportBatches } from "../../src/queues/order-imports";
import { installWorkerTracing } from "../../src/telemetry/spans";

it.each([
  "learn-mcp-step-18",
  "learn-mcp-step-18-staging",
  "learn-mcp-step-18-dev",
  "learn-mcp-step-18-test",
])("dispatches each Queue and DLQ for %s and acknowledges unknown tenants before Neon", async (prefix) => {
  const modeEnv = { ...env, QUEUE_NAME_PREFIX: prefix };
  const seen: { name: string; requestId?: string; traceId?: string }[] = [];
  const restore = installWorkerTracing({
    enterSpan(name, callback, ...args) {
      const observation: (typeof seen)[number] = { name };
      seen.push(observation);
      const span = {
        setAttribute(key: string, value: string) { if (key === "stockroom.request_id") observation.requestId = value; },
        addLink(link: TracingSpanLink) { observation.traceId = link.context.traceId; },
      } as unknown as Span;
      return callback(span, ...args);
    },
    getActiveSpan() { return undefined; },
  });
  const acknowledgements: string[] = [];
  try {
    for (const [queue, event] of [
      [`${prefix}-events`, true],
      [`${prefix}-events-dlq`, true],
      [`${prefix}-order-imports`, false],
      [`${prefix}-order-imports-dlq`, false],
    ] as const) {
      const ctx = createExecutionContext();
      const messages = ["one", "two"].map((id, index) => {
        const envelope = { orgId: "missing-" + id, userId: "test-user", requestId: "req-" + id };
        const traceContext = index ? { traceId: "bad" } : { traceId: "a".repeat(32), spanId: "b".repeat(16) };
        const body = event
          ? { version: 1, envelope, traceContext, eventId: id, name: "order.created" }
          : { version: 1, envelope, traceContext, importId: "IMP-" + id, batchIndex: 0,
              rows: [{ rowNumber: 1, customerId: "C001", orderDate: "2026-01-01",
                productId: "P001", quantity: "1", status: "pending", unitPrice: "" }] };
        const message: Message<unknown> = {
          id, body, timestamp: new Date(), attempts: 1,
          ack: () => { acknowledgements.push(queue + "/" + id); },
          retry: () => { throw new Error("Unexpected delivery retry."); },
        };
        return message;
      });
      await worker.queue!({
        queue, messages, metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
        ackAll() { throw new Error("Expected per-message acknowledgement."); },
        retryAll() { throw new Error("Unexpected batch retry."); },
      }, modeEnv, ctx);
    }
  } finally {
    restore();
  }
  expect(acknowledgements).toHaveLength(8);
  expect(seen.map(({ name, requestId, traceId }) => [name, requestId, traceId])).toEqual(
    ["events.consume", "events.dlq", "import.consume", "import.dlq"].flatMap((operation) => [
      ["stockroom.queue." + operation, "req-one", "a".repeat(32)],
      ["stockroom.queue." + operation, "req-two", undefined],
    ]),
  );
});

it("acknowledges an unexpected environment's queue without processing its messages", async () => {
  let acked = false;
  await worker.queue!({
    queue: "learn-mcp-step-18-staging-events",
    get messages(): readonly Message<unknown>[] { throw new Error("Unexpected queue messages were read."); },
    metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
    ackAll() { acked = true; },
    retryAll() { throw new Error("Unexpected batch retry."); },
  }, env, createExecutionContext());
  expect(acked).toBe(true);
});

it("reserves carrier bytes and propagates the order import send span to the queue", async () => {
  const outer = { traceId: "a".repeat(32), spanId: "b".repeat(16) };
  const producer = { ...outer, spanId: "c".repeat(16) };
  const spanWithContext = (context: typeof outer) => ({
    spanContext: () => ({ ...context, traceFlags: 1 }),
    setAttribute() {},
  }) as unknown as Span;
  let active = spanWithContext(outer);
  const restore = installWorkerTracing({
    enterSpan(name, callback, ...args) {
      expect(name).toBe("stockroom.queue.import.send");
      const parent = active;
      active = spanWithContext(producer);
      try { return callback(active, ...args); }
      finally { active = parent; }
    },
    getActiveSpan: () => active,
  });

  try {
    const caller = { orgId: "org-a", userId: "user-a", requestId: "req-import" };
    const rows = [{ rowNumber: 1, customerId: "C001", orderDate: "2026-01-01",
      productId: "P001", quantity: "1", status: "pending", unitPrice: "" }];
    const prepared = buildOrderImportQueueMessages(caller, "IMP-test", rows);
    expect(prepared[0]!.request.body.traceContext).toBeUndefined();
    const bodies: unknown[] = [];
    const queue = { async sendBatch(messages: Iterable<{ body: unknown }>) {
      for (const { body } of messages) bodies.push(body);
    } } as unknown as Queue;
    await sendPreparedOrderImportBatches(queue, prepared);
    expect(bodies).toEqual([{ ...prepared[0]!.request.body, traceContext: producer }]);
    expect(new TextEncoder().encode(JSON.stringify(bodies[0])).byteLength).toBe(prepared[0]!.byteLength);
  } finally {
    restore();
  }
});
