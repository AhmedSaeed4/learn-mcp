
import { AsyncLocalStorage } from "node:async_hooks";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { AUDIT_BATCH_CAP, classifyAuditResult, type AuditClassification } from "../security/audit";
import { inSpan } from "./spans";
import { diagnosticErrorType } from "./trace-context";

export interface CallMeasurement extends AuditClassification {
  durationMs: number;
}

export interface AuditDispatch {
  requestId: string;
  measurements: Map<string | number, (CallMeasurement | undefined)[]>;
  measurementCount: number;
}

const state = new AsyncLocalStorage<AuditDispatch>();

export function withAuditDispatch<T>(dispatch: AuditDispatch, run: () => T): T {
  return state.run(dispatch, run);
}

type RpcHandler = (request: unknown, context: ServerContext) => unknown | Promise<unknown>;

/** Wrap the SDK's built-in and extension registrations at the shared dispatch seam. */
export function observeMcpDispatch(server: McpServer): void {
  const protocol = server.server;
  const register = protocol.setRequestHandler;
  // The SDK exposes both (method, handler) and (method, schemas, handler).
  // Preserve the overloads and each untouched schema while wrapping only the callback.
  protocol.setRequestHandler = ((method: string, ...rest: unknown[]) => {
    const last = rest.length - 1;
    const handler = rest[last];
    if (typeof handler !== "function") throw new TypeError("Invalid MCP request handler.");
    const run = handler as RpcHandler;
    rest[last] = async (request: unknown, context: ServerContext) => {
      const dispatch = state.getStore();
      if (!dispatch) return run(request, context);
      const id = context.mcpReq.id;
      const started = performance.now();
      let measurements: (CallMeasurement | undefined)[] | undefined;
      let slot = 0;
      if (dispatch.measurementCount < AUDIT_BATCH_CAP && (typeof id === "string" || typeof id === "number")) {
        measurements = dispatch.measurements.get(id) ?? [];
        dispatch.measurements.set(id, measurements);
        // Reserve before invoking the handler so concurrent calls keep dispatch order.
        slot = measurements.push(undefined) - 1;
        dispatch.measurementCount++;
      }
      let classification: AuditClassification = { outcome: "error", errorType: "internal" };
      try {
        const result = await inSpan("stockroom.mcp.dispatch", dispatch, () => run(request, context));
        classification = classifyAuditResult(200, { result });
        return result;
      } catch (error) {
        classification = classifyAuditResult(200, { error });
        if (diagnosticErrorType(error) === "timeout") classification.errorType = "dependency_timeout";
        throw error;
      } finally {
        if (measurements) {
          measurements[slot] = { ...classification, durationMs: performance.now() - started };
        }
      }
    };
    Reflect.apply(register, protocol, [method, ...rest]);
  }) as typeof register;
}
