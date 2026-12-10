import { logDiagnostic } from "../telemetry/diagnostics";
import {
  type McpServer,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/server";
import {
  getRuntimeEnvFromMcpContext,
  requireTenantContext,
} from "../tenant/context";
import {
  SCOPE_READ,
  SCOPE_WRITE,
  requireExtensionScope,
} from "../security/scopes";
import { enforceReadRateLimit, enforceWriteRateLimit } from "../tools/context";
import {
  listEventTypes,
  pollEvents,
  subscribeToWebhook,
  unsubscribeFromWebhook,
} from "./service";
import {
  EVENTS_ERROR_CODES,
  EVENTS_EXTENSION_ID,
  listEventsParamsSchema,
  listEventsResultSchema,
  pollEventsParamsSchema,
  pollEventsResultSchema,
  streamEventsParamsSchema,
  streamEventsResultSchema,
  subscribeEventsParamsSchema,
  subscribeEventsResultSchema,
  unsubscribeEventsParamsSchema,
  unsubscribeEventsResultSchema,
} from "./types";

/** The /mcp middleware already resolved this; the check is defense in depth. */
function requireCaller() {
  const result = requireTenantContext();
  if (!result.ok) {
    throw new ProtocolError(ProtocolErrorCode.InternalError, result.message);
  }
  return result.tenant;
}

/** Event reads share the per-user 120/min read limit (Step 17, R5). */
async function enforceEventsReadLimit(
  caller: ReturnType<typeof requireCaller>,
): Promise<void> {
  const limit = await enforceReadRateLimit(caller);
  if (limit.ok) {
    return;
  }
  const message =
    limit.response.content[0]?.text ?? "Rate limit exceeded. Wait and retry.";
  throw new ProtocolError(EVENTS_ERROR_CODES.ResourceExhausted, message, {
    reason: "rate_limited",
  });
}

/** Subscription writes share the per-user 20/min limit the tool writes use. */
async function enforceEventsWriteLimit(
  caller: ReturnType<typeof requireCaller>,
): Promise<void> {
  const limit = await enforceWriteRateLimit(caller);
  if (limit.ok) {
    return;
  }
  const message =
    limit.response.content[0]?.text ?? "Rate limit exceeded. Wait and retry.";
  throw new ProtocolError(EVENTS_ERROR_CODES.ResourceExhausted, message, {
    reason: "rate_limited",
  });
}

/**
 * Maps any `events/*` failure to a safe protocol error: protocol errors pass
 * through unchanged, anything else is logged (sanitized) and answered as a
 * generic internal error so raw DB/DO/internal text never reaches the client.
 */
function toSafeEventsError(
  operation: "poll" | "subscribe" | "unsubscribe",
  error: unknown,
  requestId: string | undefined,
): ProtocolError {
  if (error instanceof ProtocolError) {
    return error;
  }
  logDiagnostic("error", "events." + operation + "_failed", error, requestId);
  return new ProtocolError(
    ProtocolErrorCode.InternalError,
    "The events request failed. Retry the call.",
  );
}

/**
 * Serves the Events extension (`io.modelcontextprotocol/events`) on this server:
 *
 * - advertises the extension in `server/discover` capabilities
 * - `events/list` describes `order.created` and `sales.threshold_reached`
 *   with delivery `["poll", "webhook"]`
 * - `events/poll` reads this company's outbox after a cursor (SEP-3415)
 * - `events/subscribe` / `events/unsubscribe` manage webhook subscriptions
 *   in the company-scoped `CompanyEvents` Durable Object (ChatGPT's mode)
 * - `events/stream` (push) answers `-32026 Unsupported`: no target client
 *   supports push today and this stateless server holds no long-lived streams
 *
 * Unlike Tasks we do not hard-require the client to declare the extension
 * first: `events/list`/`events/poll` only ever read the caller's own company
 * events, and the tenant context is verified on every request by middleware.
 */
export function registerEventsExtension(server: McpServer): void {
  server.server.registerCapabilities({
    extensions: { [EVENTS_EXTENSION_ID]: { listChanged: false } },
  });

  server.server.setRequestHandler(
    "events/list",
    { params: listEventsParamsSchema, result: listEventsResultSchema },
    async (_params, ctx) => {
      // Step 17 (L4): even the static catalog requires the read scope —
      // extension methods sit outside the SDK scope-challenge resolver, so
      // the guard is manual (tenant checks still apply downstream).
      requireExtensionScope(ctx, SCOPE_READ);
      return {
        resultType: "complete" as const,
      events: listEventTypes().map((definition) => ({
        name: definition.name,
        description: definition.description,
        delivery: [...definition.delivery],
        inputSchema: { ...definition.inputSchema },
        payloadSchema: definition.payloadSchema,
      })),
        nextCursor: null,
      };
    },
  );

  server.server.setRequestHandler(
    "events/poll",
    { params: pollEventsParamsSchema, result: pollEventsResultSchema },
    async (params, ctx) => {
      let requestId: string | undefined;
      try {
        // Step 17 (R1): manual scope guard — the SDK resolver does not
        // cover extension methods; tenant checks in the service remain.
        requireExtensionScope(ctx, SCOPE_READ);
        const caller = requireCaller();
        requestId = caller.requestId;
        await enforceEventsReadLimit(caller);
        return await pollEvents(
          getRuntimeEnvFromMcpContext(),
          caller,
          params,
        );
      } catch (error) {
        throw toSafeEventsError("poll", error, requestId);
      }
    },
  );

  server.server.setRequestHandler(
    "events/subscribe",
    {
      params: subscribeEventsParamsSchema,
      result: subscribeEventsResultSchema,
    },
    async (params, ctx) => {
      let requestId: string | undefined;
      try {
        requireExtensionScope(ctx, SCOPE_WRITE);
        const caller = requireCaller();
        requestId = caller.requestId;
        await enforceEventsWriteLimit(caller);
        return await subscribeToWebhook(
          getRuntimeEnvFromMcpContext(),
          caller,
          params,
        );
      } catch (error) {
        throw toSafeEventsError("subscribe", error, requestId);
      }
    },
  );

  server.server.setRequestHandler(
    "events/unsubscribe",
    {
      params: unsubscribeEventsParamsSchema,
      result: unsubscribeEventsResultSchema,
    },
    async (params, ctx) => {
      let requestId: string | undefined;
      try {
        requireExtensionScope(ctx, SCOPE_WRITE);
        const caller = requireCaller();
        requestId = caller.requestId;
        await enforceEventsWriteLimit(caller);
        return await unsubscribeFromWebhook(
          getRuntimeEnvFromMcpContext(),
          caller,
          params,
        );
      } catch (error) {
        throw toSafeEventsError("unsubscribe", error, requestId);
      }
    },
  );

  server.server.setRequestHandler(
    "events/stream",
    { params: streamEventsParamsSchema, result: streamEventsResultSchema },
    async () => {
      throw new ProtocolError(
        EVENTS_ERROR_CODES.Unsupported,
        "Push delivery (events/stream) is not supported by this server. Use events/poll or webhook delivery via events/subscribe.",
        { feature: "deliveryMode", value: "push" },
      );
    },
  );
}
