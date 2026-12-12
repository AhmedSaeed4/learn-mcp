import {
  type McpServer,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/server";
import {
  SCOPE_READ,
  SCOPE_WRITE,
  requireExtensionScope,
} from "../security/scopes";
import { requireTenantContext } from "../tenant/context";
import type { TenantContext } from "../tenant/helpers";
import { enforceReadRateLimit, enforceWriteRateLimit } from "../tools/context";
import { assertClientDeclaresTasks } from "./capability";
import { cancelTask, getTask, updateTask } from "./service";
import {
  TASKS_EXTENSION_ID,
  cancelTaskParamsSchema,
  cancelTaskResultSchema,
  getTaskParamsSchema,
  getTaskResultSchema,
  updateTaskParamsSchema,
  updateTaskResultSchema,
} from "./types";

/** The /mcp middleware already resolved this; the check is defense in depth. */
function requireCaller() {
  const result = requireTenantContext();
  if (!result.ok) {
    throw new ProtocolError(ProtocolErrorCode.InternalError, result.message);
  }
  return result.tenant;
}

/** Task reads share the per-user 120/min read limit (Step 18, R5). */
async function enforceTaskReadLimit(caller: TenantContext): Promise<void> {
  const limit = await enforceReadRateLimit(caller);
  if (limit.ok) {
    return;
  }
  const message =
    limit.response.content[0]?.text ?? "Rate limit exceeded. Wait and retry.";
  throw new ProtocolError(ProtocolErrorCode.InternalError, message);
}

/** Task writes share the per-user 20/min limit the tool writes use. */
async function enforceTaskWriteLimit(caller: TenantContext): Promise<void> {
  const limit = await enforceWriteRateLimit(caller);
  if (limit.ok) {
    return;
  }
  const message =
    limit.response.content[0]?.text ?? "Rate limit exceeded. Wait and retry.";
  throw new ProtocolError(ProtocolErrorCode.InternalError, message);
}

/**
 * Serves the Tasks extension on this server:
 *
 * - advertises `extensions["io.modelcontextprotocol/tasks"]` in `server/discover`
 * - handles `tasks/get`, `tasks/update` and `tasks/cancel`
 *
 * `tasks/result` is deliberately absent: the 2026-07-28 extension returns a
 * finished task's result from `tasks/get`, and the SDK's era gate rejects the
 * removed 2025-11-25 method on this protocol revision.
 */
export function registerTasksExtension(server: McpServer): void {
  server.server.registerCapabilities({
    extensions: { [TASKS_EXTENSION_ID]: {} },
  });

  server.server.setRequestHandler(
    "tasks/get",
    { params: getTaskParamsSchema, result: getTaskResultSchema },
    async (params, ctx) => {
      assertClientDeclaresTasks(ctx);
      // Step 18 (R1): the SDK scope resolver does not cover extension
      // methods, so the token-scope guard is manual here; tenant/role
      // checks inside the service remain the second guard.
      requireExtensionScope(ctx, SCOPE_READ);
      const caller = requireCaller();
      await enforceTaskReadLimit(caller);
      return getTask(caller, params.taskId);
    },
  );

  server.server.setRequestHandler(
    "tasks/update",
    { params: updateTaskParamsSchema, result: updateTaskResultSchema },
    async (params, ctx) => {
      assertClientDeclaresTasks(ctx);
      requireExtensionScope(ctx, SCOPE_WRITE);
      const caller = requireCaller();
      await enforceTaskWriteLimit(caller);
      return updateTask(caller, {
        taskId: params.taskId,
        inputResponses: ctx.mcpReq.inputResponses ?? params.inputResponses ?? {},
      });
    },
  );

  server.server.setRequestHandler(
    "tasks/cancel",
    { params: cancelTaskParamsSchema, result: cancelTaskResultSchema },
    async (params, ctx) => {
      assertClientDeclaresTasks(ctx);
      requireExtensionScope(ctx, SCOPE_WRITE);
      const caller = requireCaller();
      await enforceTaskWriteLimit(caller);
      return cancelTask(caller, params.taskId);
    },
  );
}
