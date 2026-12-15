import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import { queueNames } from "../../src/queues/names";

function makeQueueMessage(body: unknown, attempts = 1) {
  const ack = vi.fn();
  const retry = vi.fn();
  return {
    message: {
      id: `msg-${crypto.randomUUID()}`,
      timestamp: new Date(),
      body,
      attempts,
      ack,
      retry,
    },
    ack,
    retry,
  };
}

describe("CSV import Worker queue & DLQ consumer (Step 21 offline)", () => {
  it("acks unexpected queue names cleanly with constant redacted telemetry", async () => {
    const logs: string[] = [];
    const warnSpy = vi.spyOn(console, "warn").mockImplementation((...args) => {
      logs.push(args.map(String).join(" "));
    });
    try {
      const entry = makeQueueMessage({ bogus: "secret-csv-value" });
      const batch = {
        queue: "unexpected-unrelated-queue",
        messages: [entry.message],
        ackAll: vi.fn(),
        retryAll: vi.fn(),
      } as unknown as MessageBatch<unknown>;

      const ctx = createExecutionContext();
      await worker.queue!(batch, env, ctx);
      await waitOnExecutionContext(ctx);

      expect(entry.ack).toHaveBeenCalledTimes(1);
      expect(entry.retry).not.toHaveBeenCalled();
      const combined = logs.join("\n");
      expect(combined).toContain("stockroom_queue_job");
      expect(combined).toContain("unexpected_queue");
      expect(combined).not.toContain("secret-csv-value");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("acks malformed payloads on the main queue and logs redacted failure telemetry", async () => {
    const logs: string[] = [];
    const warnSpy = vi.spyOn(console, "warn").mockImplementation((...args) => {
      logs.push(args.map(String).join(" "));
    });

    try {
      const { csvImports } = queueNames(env.QUEUE_NAME_PREFIX);
      const entry = makeQueueMessage({
        bogus: true,
        rawCsv: "FLR-20KG,Secret Flour Price 9999",
        token: "secret-token-value",
      });
      const batch = {
        queue: csvImports,
        messages: [entry.message],
        ackAll: vi.fn(),
        retryAll: vi.fn(),
      } as unknown as MessageBatch<unknown>;

      const ctx = createExecutionContext();
      await worker.queue!(batch, env, ctx);
      await waitOnExecutionContext(ctx);

      expect(entry.ack).toHaveBeenCalledTimes(1);
      expect(entry.retry).not.toHaveBeenCalled();

      const combined = logs.join("\n");
      expect(combined).toContain("stockroom_queue_job");
      expect(combined).toContain("invalid_message");
      expect(combined).not.toContain("Secret Flour");
      expect(combined).not.toContain("secret-token-value");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("acks unknown-org messages without retrying and preserves D1 isolation", async () => {
    const logs: string[] = [];
    const warnSpy = vi.spyOn(console, "warn").mockImplementation((...args) => {
      logs.push(args.map(String).join(" "));
    });
    try {
      const { csvImports } = queueNames(env.QUEUE_NAME_PREFIX);
      const entry = makeQueueMessage({
        version: 1,
        importId: "IMP-offline-missing-org-1",
        batchIndex: 0,
        envelope: {
          orgId: "org_does_not_exist_in_d1",
          userId: "user_missing",
          membershipId: "mem_missing",
          role: "supervisor",
          requestId: "req-missing-org-1",
        },
        traceContext: {
          traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
          spanId: "00f067aa0ba902b7",
        },
      });
      const batch = {
        queue: csvImports,
        messages: [entry.message],
        ackAll: vi.fn(),
        retryAll: vi.fn(),
      } as unknown as MessageBatch<unknown>;

      const ctx = createExecutionContext();
      await worker.queue!(batch, env, ctx);
      await waitOnExecutionContext(ctx);

      expect(entry.ack).toHaveBeenCalledTimes(1);
      expect(entry.retry).not.toHaveBeenCalled();
      const combined = logs.join("\n");
      expect(combined).toContain("stockroom_queue_job");
      expect(combined).toContain("tenant_not_found");
      expect(combined).toContain("IMP-offline-missing-org-1");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("acks invalid DLQ messages safely while emitting redacted invalid-DLQ telemetry", async () => {
    const logs: string[] = [];
    const warnSpy = vi.spyOn(console, "warn").mockImplementation((...args) => {
      logs.push(args.map(String).join(" "));
    });
    try {
      const { csvImportsDlq } = queueNames(env.QUEUE_NAME_PREFIX);
      const entry = makeQueueMessage(
        {
          version: 1,
          unexpectedField: "should-never-appear-in-logs@stockroom.pk",
        },
        3,
      );
      const batch = {
        queue: csvImportsDlq,
        messages: [entry.message],
        ackAll: vi.fn(),
        retryAll: vi.fn(),
      } as unknown as MessageBatch<unknown>;

      const ctx = createExecutionContext();
      await worker.queue!(batch, env, ctx);
      await waitOnExecutionContext(ctx);

      expect(entry.ack).toHaveBeenCalledTimes(1);
      expect(entry.retry).not.toHaveBeenCalled();
      const combined = logs.join("\n");
      expect(combined).toContain("stockroom_queue_job");
      expect(combined).toContain("csv_import.dlq.invalid");
      expect(combined).not.toContain("should-never-appear-in-logs");
    } finally {
      warnSpy.mockRestore();
    }
  });
});
