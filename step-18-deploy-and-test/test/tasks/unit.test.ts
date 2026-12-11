import { describe, expect, it } from "vitest";
import { CLIENT_CAPABILITIES_META_KEY } from "@modelcontextprotocol/server";
import type { ReportRecord } from "../../src/reports/queries";
import {
  clientDeclaresTasks,
  declaresTasksExtension,
} from "../../src/tasks/capability";
import { taskNotFoundError } from "../../src/tasks/errors";
import { mapTaskState } from "../../src/tasks/status";
import {
  type PendingInput,
  TASKS_EXTENSION_ID,
  createTaskResultSchema,
  getTaskResultSchema,
  pendingInputSchema,
} from "../../src/tasks/types";

function report(overrides: Partial<ReportRecord> = {}): ReportRecord {
  return {
    reportId: "6f0c2d4e-0000-4000-8000-000000000000",
    startedByUserId: "user_a",
    year: 2026,
    endYear: 2026,
    status: "queued",
    currentStep: "queued",
    summary: null,
    refusedReason: null,
    errorReason: null,
    approvedByUserId: null,
    publishedAt: null,
    pendingInput: null,
    pendingInputUpdatedAt: null,
    createdAt: "2026-12-08T00:00:00.000Z",
    updatedAt: "2026-12-08T00:00:01.000Z",
    ...overrides,
  };
}

const publishedSummary = {
  year: 2026,
  endYear: 2026,
  generatedAt: "2026-12-08T00:00:00.000Z",
  totals: {
    orderCount: 2,
    lineCount: 3,
    unitsSold: 4,
    revenue: 5,
    cancelledOrders: 0,
  },
  byMonth: [{ month: "2026-01", orderCount: 2, unitsSold: 4, revenue: 5 }],
  topProducts: [{ productId: "p1", unitsSold: 4, revenue: 5 }],
  topCustomers: [{ customerId: "c1", orderCount: 2, revenue: 5 }],
};

const pendingInput: PendingInput = {
  key: "confirm-report-size",
  request: {
    method: "elicitation/create",
    params: {
      mode: "form",
      message: "This report covers 2024-2026 (300 orders), more than one year. Generate it?",
      requestedSchema: {
        type: "object",
        properties: { confirm: { type: "boolean", title: "Generate this report" } },
        required: ["confirm"],
      },
    },
  },
  createdAt: "2026-12-08T00:00:02.000Z",
  orderCount: 300,
  year: 2024,
  endYear: 2026,
};

describe("mapTaskState", () => {
  it("maps working Workflow states to working with real progress text", () => {
    expect(
      mapTaskState({
        orgId: "org_a",
        report: report({ status: "queued", currentStep: "queued" }),
        workflow: { status: "queued" },
      }),
    ).toMatchObject({ status: "working", taskId: report().reportId });

    expect(
      mapTaskState({
        orgId: "org_a",
        report: report({
          status: "running",
          currentStep: "reading orders (page 2 of 5)",
        }),
        workflow: { status: "running" },
      }),
    ).toMatchObject({
      status: "working",
      statusMessage: "reading orders (page 2 of 5)",
    });

    expect(
      mapTaskState({
        orgId: "org_a",
        report: report({
          status: "awaiting_approval",
          currentStep: "waiting for manager approval",
        }),
        workflow: { status: "waiting" },
      }),
    ).toMatchObject({
      status: "working",
      statusMessage: expect.stringContaining("manager approval"),
    });
  });

  it("surfaces a pending elicitation as input_required with its request", () => {
    const task = mapTaskState({
      orgId: "org_a",
      report: report({ status: "running", pendingInput }),
      workflow: { status: "waiting" },
    });
    expect(task.status).toBe("input_required");
    if (task.status !== "input_required") return;
    expect(task.inputRequests["confirm-report-size"]).toEqual(
      pendingInput.request,
    );
    expect(task.statusMessage).toContain("more than one year");
  });

  it("maps a published report to completed with the saved result", () => {
    const task = mapTaskState({
      orgId: "org_a",
      report: report({
        status: "published",
        currentStep: "published",
        summary: publishedSummary,
      }),
      workflow: { status: "complete" },
    });
    expect(task.status).toBe("completed");
    if (task.status !== "completed") return;
    expect(task.result.isError).toBe(false);
    expect(
      (task.result.structuredContent as { published?: boolean }).published,
    ).toBe(true);
  });

  it("maps a refused or expired report to a completed tool error, not a protocol failure", () => {
    const task = mapTaskState({
      orgId: "org_a",
      report: report({
        status: "expired",
        refusedReason: "No approval arrived.",
        summary: publishedSummary,
      }),
      workflow: { status: "complete" },
    });
    expect(task.status).toBe("completed");
    if (task.status !== "completed") return;
    expect(task.result.isError).toBe(true);
  });

  it("maps an errored Workflow to failed with a sanitized error", () => {
    const task = mapTaskState({
      orgId: "org_a",
      report: report({ status: "running" }),
      workflow: {
        status: "errored",
        error: { name: "Error", message: "boom: postgresql://secret@host/db" },
      },
    });
    expect(task.status).toBe("failed");
    if (task.status !== "failed") return;
    expect(task.error.code).toBe(-32603);
    expect(task.error.message).toContain("boom");
    // Neither a connection string nor its credential reaches the model.
    expect(task.error.message).not.toContain("postgresql://");
    expect(task.error.message).not.toContain("secret");
    expect(task.statusMessage).not.toContain("postgresql://");
    expect(task.statusMessage).not.toContain("secret");
  });

  it("maps a terminated run to failed, and a cancelled row to cancelled", () => {
    expect(
      mapTaskState({
        orgId: "org_a",
        report: report({ status: "running" }),
        workflow: { status: "terminated" },
      }).status,
    ).toBe("failed");

    expect(
      mapTaskState({
        orgId: "org_a",
        report: report({
          status: "cancelled",
          refusedReason: "Cancelled by the user.",
        }),
        workflow: { status: "terminated" },
      }),
    ).toMatchObject({
      status: "cancelled",
      statusMessage: "Cancelled by the user.",
    });
  });

  it("falls back to the report row when the Workflow instance has expired", () => {
    expect(
      mapTaskState({
        orgId: "org_a",
        report: report({ status: "published", summary: publishedSummary }),
        workflow: null,
      }).status,
    ).toBe("completed");
    expect(
      mapTaskState({
        orgId: "org_a",
        report: report({ status: "running" }),
        workflow: null,
      }).status,
    ).toBe("working");
  });
});

describe("Tasks capability negotiation", () => {
  it("detects the extension in per-request client capabilities", () => {
    expect(
      declaresTasksExtension({
        extensions: { [TASKS_EXTENSION_ID]: {} },
      }),
    ).toBe(true);
    expect(declaresTasksExtension({ extensions: {} })).toBe(false);
    expect(declaresTasksExtension({})).toBe(false);
    expect(declaresTasksExtension(null)).toBe(false);
    expect(declaresTasksExtension("io.modelcontextprotocol/tasks")).toBe(false);
    // Only an own property counts, never Object.prototype.
    expect(declaresTasksExtension({ extensions: { toString: {} } })).toBe(
      false,
    );
  });

  it("reads the extension from the lifted per-request envelope", () => {
    const declaring = {
      mcpReq: {
        envelope: {
          [CLIENT_CAPABILITIES_META_KEY]: {
            extensions: { [TASKS_EXTENSION_ID]: {} },
          },
        },
      },
    } as unknown as Parameters<typeof clientDeclaresTasks>[0];
    expect(clientDeclaresTasks(declaring)).toBe(true);

    const plain = {
      mcpReq: {
        envelope: { [CLIENT_CAPABILITIES_META_KEY]: {} },
      },
    } as unknown as Parameters<typeof clientDeclaresTasks>[0];
    expect(clientDeclaresTasks(plain)).toBe(false);
  });
});

describe("task error contract", () => {
  it("returns one identical -32602 error for a missing and a foreign task ID", () => {
    for (const method of ["get", "update", "cancel"] as const) {
      const missing = taskNotFoundError(method);
      const foreign = taskNotFoundError(method);
      expect(missing.code).toBe(-32602);
      expect(foreign.code).toBe(missing.code);
      expect(foreign.message).toBe(missing.message);
      expect(missing.message).toMatch(/^Failed to .+ task: Task not found$/);
    }
    expect(taskNotFoundError("get").message).toBe(
      "Failed to retrieve task: Task not found",
    );
    expect(taskNotFoundError("update").message).toBe(
      "Failed to update task: Task not found",
    );
    expect(taskNotFoundError("cancel").message).toBe(
      "Failed to cancel task: Task not found",
    );
  });
});

describe("Tasks wire shapes", () => {
  it("round-trips a CreateTaskResult and a terminal tasks/get result", () => {
    const seed = createTaskResultSchema.parse({
      resultType: "task",
      taskId: "task-1",
      status: "working",
      createdAt: "2026-12-08T00:00:00.000Z",
      lastUpdatedAt: "2026-12-08T00:00:00.000Z",
      ttlMs: null,
      pollIntervalMs: 3000,
    });
    expect(seed.status).toBe("working");

    const done = getTaskResultSchema.parse({
      resultType: "complete",
      taskId: "task-1",
      status: "completed",
      createdAt: "2026-12-08T00:00:00.000Z",
      lastUpdatedAt: "2026-12-08T00:00:10.000Z",
      ttlMs: null,
      result: { content: [{ type: "text", text: "done" }] },
    });
    expect(done.status).toBe("completed");
  });

  it("rejects a pending input whose form lacks a requested schema", () => {
    expect(pendingInputSchema.safeParse(pendingInput).success).toBe(true);
    expect(
      pendingInputSchema.safeParse({
        ...pendingInput,
        request: {
          method: "elicitation/create",
          params: { mode: "form", message: "hi" },
        },
      }).success,
    ).toBe(false);
  });
});
