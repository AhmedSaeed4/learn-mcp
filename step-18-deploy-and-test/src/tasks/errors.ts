import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";

export type TaskMethod = "get" | "update" | "cancel";

/**
 * One error shape for both "no such task" and "another company's task".
 * RLS already makes the foreign row invisible; this keeps the wire answer
 * identical by construction, per method.
 */
export function taskNotFoundError(method: TaskMethod): ProtocolError {
  const verb = method === "get" ? "retrieve" : method;
  return new ProtocolError(
    ProtocolErrorCode.InvalidParams,
    `Failed to ${verb} task: Task not found`,
  );
}
