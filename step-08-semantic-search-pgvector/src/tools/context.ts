import { getMcpAuthContext } from "agents/mcp/server";
import { DbConfigError, type PgClientLike, sanitizeDbError } from "../db/client";
import { ToolInputError } from "../db/queries";
import { EmbeddingError } from "../embeddings/embedder";
import {
  getRuntimeEnvFromMcpContext,
  requireTenantContext,
} from "../tenant/context";
import { type TenantContext, tenantLogPrefix } from "../tenant/helpers";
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
    console.error(
      `${tenantLogPrefix(tenant)} [${toolName}] DB config error: ${sanitizeDbError(error)}`,
    );
    return toolError(fallbackErrorMessage);
  }
  console.error(
    `${tenantLogPrefix(tenant)} [${toolName}] Unexpected error: ${sanitizeDbError(error)}`,
  );
  return toolError(fallbackErrorMessage);
}

/**
 * Runs an authenticated tool against the caller's routed Neon Postgres database (`HYPERDRIVE` or
 * `HYPERDRIVE_ENTERPRISE`) inside a single `withTenantDb` transaction with `app.tenant_id` bound
 * from the verified `TenantContext`.
 */
export async function runTenantTool<TResult>(
  fallbackErrorMessage: string,
  action: (tx: PgClientLike, caller: TenantContext) => Promise<TResult>,
  preValidate?: () => void,
) {
  const authResult = requireCallerForTool();
  if (!authResult.ok) {
    return authResult.response;
  }

  const tenant = authResult.caller;
  try {
    preValidate?.();
    return await withTenantDb(getRuntimeEnv(), tenant, (tx) =>
      action(tx, tenant),
    );
  } catch (error) {
    return handleTenantToolError(tenant, "mcp-pg", fallbackErrorMessage, error);
  }
}
