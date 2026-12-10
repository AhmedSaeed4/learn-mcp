import { traceCarrierField } from "../telemetry/trace-context";
import { z } from "zod";

/**
 * The MCP Tasks extension (`io.modelcontextprotocol/tasks`, SEP-2663).
 *
 * These schemas mirror the extension's 2026-07-28 snapshot. The installed
 * MCP SDK ships only the removed 2025-11-25 core task vocabulary (as
 * deprecated types with no runtime), so the extension is implemented here.
 */
export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";

export const taskStatusSchema = z.enum([
  "working",
  "input_required",
  "completed",
  "failed",
  "cancelled",
]);

export type TaskStatus = z.infer<typeof taskStatusSchema>;

const taskIdSchema = z.string().trim().min(1).max(128);

const jsonRpcErrorSchema = z.object({
  code: z.number().int(),
  message: z.string(),
  data: z.unknown().optional(),
});

/** A `Task` as the extension defines it: durable metadata about ongoing work. */
export const taskSchema = z.object({
  taskId: taskIdSchema,
  status: taskStatusSchema,
  statusMessage: z.string().max(2000).optional(),
  createdAt: z.string(),
  lastUpdatedAt: z.string(),
  ttlMs: z.number().int().nonnegative().nullable(),
  pollIntervalMs: z.number().int().positive().optional(),
});

export type Task = z.infer<typeof taskSchema>;

/** One embedded server-to-client request, keyed by a stable identifier. */
export const inputRequestsSchema = z.record(z.string(), z.unknown());

/** One embedded client response, keyed like its request. */
export const inputResponsesSchema = z.record(z.string(), z.unknown());

/**
 * `tasks/get` carries a status-specific variant: `inputRequests` while
 * waiting, `result` when completed, `error` when failed.
 */
export const detailedTaskSchema = z.discriminatedUnion("status", [
  taskSchema.extend({ status: z.literal("working") }),
  taskSchema.extend({
    status: z.literal("input_required"),
    inputRequests: inputRequestsSchema,
  }),
  taskSchema.extend({
    status: z.literal("completed"),
    result: z.record(z.string(), z.unknown()),
  }),
  taskSchema.extend({
    status: z.literal("failed"),
    error: jsonRpcErrorSchema,
  }),
  taskSchema.extend({ status: z.literal("cancelled") }),
]);

export type DetailedTask = z.infer<typeof detailedTaskSchema>;

/**
 * The seed returned from `tools/call` in place of a normal result. It is flat
 * (`Result & Task`), discriminated by `resultType: "task"`.
 */
export const createTaskResultSchema = taskSchema.extend({
  resultType: z.literal("task"),
});

export type CreateTaskResult = z.infer<typeof createTaskResultSchema>;

export const getTaskParamsSchema = z.object({ taskId: taskIdSchema });

export const getTaskResultSchema = z.intersection(
  z.object({ resultType: z.literal("complete") }),
  detailedTaskSchema,
);

export type GetTaskResult = DetailedTask & { resultType: "complete" };
export type UpdateTaskResult = { resultType: "complete" };
export type CancelTaskResult = { resultType: "complete" };

export const updateTaskParamsSchema = z.object({
  taskId: taskIdSchema,
  /**
   * The SDK lifts multi-round-trip `inputResponses` out of the request params
   * into `ctx.mcpReq.inputResponses`, so it is optional here and read from the
   * context in the handler.
   */
  inputResponses: inputResponsesSchema.optional(),
});

export const updateTaskResultSchema = z.object({
  resultType: z.literal("complete"),
});

export const cancelTaskParamsSchema = z.object({ taskId: taskIdSchema });

export const cancelTaskResultSchema = z.object({
  resultType: z.literal("complete"),
});

/**
 * A pending elicitation stored on the report row while the Workflow waits.
 * The key is unique for the task's lifetime, as the extension requires.
 */
export const pendingInputSchema = z.object({
  key: z.string().trim().min(1).max(128),
  request: z.object({
    method: z.literal("elicitation/create"),
    params: z.object({
      mode: z.literal("form"),
      message: z.string().trim().min(1).max(2000),
      requestedSchema: z.object({
        type: z.literal("object"),
        properties: z.record(z.string(), z.unknown()),
        required: z.array(z.string()).optional(),
      }),
    }),
  }),
  createdAt: z.string(),
  orderCount: z.number().int().nonnegative(),
  year: z.number().int(),
  endYear: z.number().int(),
});

export type PendingInput = z.infer<typeof pendingInputSchema>;

/** The accepted content of the large-report confirmation form. */
export const confirmReportSizeContentSchema = z.object({
  confirm: z.boolean(),
});

/** The client's bare elicitation result, validated without trusting the caller. */
export const elicitResultSchema = z.object({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z.record(z.string(), z.unknown()).optional(),
});

/** The event the Workflow waits on after the user answers the form. */
export const reportSizeConfirmationPayloadSchema = z.object({
  requestId: z.string().optional(),
  traceContext: traceCarrierField,
  orgId: z.string().trim().min(1).max(128),
  approved: z.boolean(),
  respondedByUserId: z.string().trim().min(1).max(128),
  respondedAt: z.string().trim().min(1).max(64),
});

export type ReportSizeConfirmationPayload = z.infer<
  typeof reportSizeConfirmationPayloadSchema
>;
