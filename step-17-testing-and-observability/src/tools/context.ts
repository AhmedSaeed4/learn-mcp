import type { StockroomToolName } from "../security/tool-catalogue";
import { sanitizeAuditTool } from "../security/audit";
import { logDiagnostic } from "../telemetry/diagnostics";
import { getMcpAuthContext } from "agents/mcp/server";
import { DbConfigError, type PgClientLike } from "../db/client";
import { ToolInputError } from "../db/queries";
import { getUserStateStub } from "../durable-objects/user-state";
import { EmbeddingError } from "../embeddings/embedder";
import {
  getRuntimeEnvFromMcpContext,
  requireTenantContext,
} from "../tenant/context";
import { type TenantContext } from "../tenant/helpers";
import { withTenantDb } from "../tenant/router";

/** Builds an actionable MCP tool error response instead of throwing an unhandled exception. */
export function toolError(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

export function getRuntimeEnv(): Env {
  return getRuntimeEnvFromMcpContext();
}

export function getRuntimeBaseUrl(): string {
  const props = getMcpAuthContext()?.props;
  if (props && typeof props === "object") {
    const baseURL = (props as { baseURL?: unknown }).baseURL;
    if (typeof baseURL === "string" && baseURL.trim().length > 0) {
      return new URL(baseURL.trim()).origin;
    }
  }
  const configured = (getRuntimeEnv() as { BETTER_AUTH_URL?: string })
    .BETTER_AUTH_URL?.trim();
  return configured ? new URL(configured).origin : "http://localhost:8787";
}

export function requireCallerForTool():
  | { ok: true; caller: TenantContext }
  | { ok: false; response: ReturnType<typeof toolError> } {
  const result = requireTenantContext();
  if (!result.ok) {
    return {
      ok: false,
      response: toolError(result.message),
    };
  }
  return {
    ok: true,
    caller: result.tenant,
  };
}

export function requireAdminCallerForTool(toolName: string):
  | { ok: true; caller: TenantContext }
  | { ok: false; response: ReturnType<typeof toolError> } {
  const authResult = requireCallerForTool();
  if (!authResult.ok) {
    return authResult;
  }
  if (authResult.caller.role !== "admin") {
    return {
      ok: false,
      response: toolError(
        `403 Forbidden: Only company admins can call ${toolName}. Your current role in "${authResult.caller.orgName}" is "${authResult.caller.role}". Use who_am_i to inspect your own identity and role.`,
      ),
    };
  }
  return authResult;
}

/** Maps recoverable input/embedding/database errors to a safe MCP `toolError` response. */
export function handleTenantToolError(
  tenant: TenantContext,
  toolName: string,
  fallbackErrorMessage: string,
  error: unknown,
) {
  if (error instanceof ToolInputError || error instanceof EmbeddingError) {
    return toolError(error.message);
  }
  if (error instanceof DbConfigError) {
    logDiagnostic("error", "tool.database_config." + sanitizeAuditTool(toolName), error, tenant.requestId);
    return toolError(fallbackErrorMessage);
  }
  logDiagnostic("error", "tool.operation_failed." + sanitizeAuditTool(toolName), error, tenant.requestId);
  return toolError(fallbackErrorMessage);
}

/**
 * Checks and records one write call in the caller's `UserState` Durable Object
 * (sliding 60-second window, max 20 write calls per user).
 * Returns a recoverable MCP `toolError` telling the model when to retry if exceeded.
 */
export async function enforceWriteRateLimit(
  caller: TenantContext,
): Promise<{ ok: true } | { ok: false; response: ReturnType<typeof toolError> }> {
  try {
    const stub = getUserStateStub(getRuntimeEnv(), caller);
    const result = await stub.checkAndConsumeWriteRateLimit();
    if (!result.allowed) {
      return {
        ok: false,
        response: toolError(
          `Rate limit exceeded: you have reached the limit of ${result.limit} write tool calls per 60 seconds. Wait ${result.retryAfterSeconds} second(s) and try again after ${result.resetAt}. Retrying sooner will not succeed.`,
        ),
      };
    }
    return { ok: true };
  } catch (error) {
    logDiagnostic("error", "rate_limit.write_check_failed", error, caller.requestId);
    return {
      ok: false,
      response: toolError(
        "Could not verify write rate limit right now. Retry the call.",
      ),
    };
  }
}

/**
 * Checks and records one read call in the caller's `UserState` Durable Object
 * (sliding 60-second window, max 120 read calls per user — Step 17, R5).
 * The read bucket is separate from the write bucket: reads never consume
 * write budget and vice versa.
 */
export async function enforceReadRateLimit(
  caller: TenantContext,
): Promise<{ ok: true } | { ok: false; response: ReturnType<typeof toolError> }> {
  try {
    const stub = getUserStateStub(getRuntimeEnv(), caller);
    const result = await stub.checkAndConsumeReadRateLimit();
    if (!result.allowed) {
      return {
        ok: false,
        response: toolError(
          `Rate limit exceeded: you have reached the limit of ${result.limit} read tool calls per 60 seconds. Wait ${result.retryAfterSeconds} second(s) and try again after ${result.resetAt}. Retrying sooner will not succeed.`,
        ),
      };
    }
    return { ok: true };
  } catch (error) {
    logDiagnostic("error", "rate_limit.read_check_failed", error, caller.requestId);
    return {
      ok: false,
      response: toolError(
        "Could not verify read rate limit right now. Retry the call.",
      ),
    };
  }
}

/** Authenticates the caller and enforces the per-user 120/min read rate limit. */
export async function requireReadCallerForTool(): Promise<
  { ok: true; caller: TenantContext } | { ok: false; response: ReturnType<typeof toolError> }
> {
  const authResult = requireCallerForTool();
  if (!authResult.ok) {
    return authResult;
  }
  const rateLimit = await enforceReadRateLimit(authResult.caller);
  if (!rateLimit.ok) {
    return rateLimit;
  }
  return authResult;
}

/** Authenticates an admin caller (403 for members) and enforces the read rate limit. */
export async function requireAdminReadCallerForTool(
  toolName: string,
): Promise<
  { ok: true; caller: TenantContext } | { ok: false; response: ReturnType<typeof toolError> }
> {
  const adminCheck = requireAdminCallerForTool(toolName);
  if (!adminCheck.ok) {
    return adminCheck;
  }
  const rateLimit = await enforceReadRateLimit(adminCheck.caller);
  if (!rateLimit.ok) {
    return rateLimit;
  }
  return adminCheck;
}

/** Authenticates the caller and enforces the per-user 20/min write rate limit. */
export async function requireWriteCallerForTool(): Promise<
  { ok: true; caller: TenantContext } | { ok: false; response: ReturnType<typeof toolError> }
> {
  const authResult = requireCallerForTool();
  if (!authResult.ok) {
    return authResult;
  }
  const rateLimit = await enforceWriteRateLimit(authResult.caller);
  if (!rateLimit.ok) {
    return rateLimit;
  }
  return authResult;
}

/** Authenticates an admin caller (403 for members) and enforces the per-user 20/min write rate limit. */
export async function requireAdminWriteCallerForTool(
  toolName: string,
): Promise<
  { ok: true; caller: TenantContext } | { ok: false; response: ReturnType<typeof toolError> }
> {
  const adminCheck = requireAdminCallerForTool(toolName);
  if (!adminCheck.ok) {
    return adminCheck;
  }
  const rateLimit = await enforceWriteRateLimit(adminCheck.caller);
  if (!rateLimit.ok) {
    return rateLimit;
  }
  return adminCheck;
}

/**
 * Runs an authenticated tool against the caller's routed Neon Postgres database (`HYPERDRIVE` or
 * `HYPERDRIVE_ENTERPRISE`) inside a single `withTenantDb` transaction with `app.tenant_id` bound
 * from the verified `TenantContext`.
 */
export async function runTenantTool<TResult>(
  toolName: StockroomToolName,
  fallbackErrorMessage: string,
  action: (tx: PgClientLike, caller: TenantContext) => Promise<TResult>,
  preValidate?: () => void,
  options?: { rateLimitWrite?: boolean; rateLimitRead?: boolean },
) {
  const authResult = requireCallerForTool();
  if (!authResult.ok) {
    return authResult.response;
  }

  const tenant = authResult.caller;
  try {
    if (options?.rateLimitWrite) {
      const rateLimit = await enforceWriteRateLimit(tenant);
      if (!rateLimit.ok) {
        return rateLimit.response;
      }
    }
    if (options?.rateLimitRead) {
      const rateLimit = await enforceReadRateLimit(tenant);
      if (!rateLimit.ok) {
        return rateLimit.response;
      }
    }
    preValidate?.();
    return await withTenantDb(getRuntimeEnv(), tenant, (tx) =>
      action(tx, tenant),
    );
  } catch (error) {
    return handleTenantToolError(tenant, toolName, fallbackErrorMessage, error);
  }
}
