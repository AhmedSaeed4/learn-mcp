import { getMcpAuthContext } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import type { VerifiedCaller } from "../auth/better-auth";
import {
  DbConfigError,
  type PgClientLike,
  sanitizeDbError,
  withPgClient,
} from "../db/client";

/** Builds an actionable MCP tool error response instead of throwing an unhandled exception. */
export function toolError(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

function isVerifiedCaller(value: unknown): value is VerifiedCaller {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.userId === "string" &&
    candidate.userId.length > 0 &&
    typeof candidate.name === "string" &&
    typeof candidate.email === "string" &&
    typeof candidate.orgId === "string" &&
    candidate.orgId.length > 0 &&
    typeof candidate.orgName === "string" &&
    (candidate.role === "admin" || candidate.role === "member")
  );
}

export function getRuntimeEnv(): Env {
  const props = getMcpAuthContext()?.props;
  if (props && typeof props === "object") {
    const requestEnv = (props as { env?: unknown }).env;
    if (requestEnv && typeof requestEnv === "object") {
      return requestEnv as Env;
    }
  }
  return env;
}

export function getCallerFromContext(): VerifiedCaller | null {
  const props = getMcpAuthContext()?.props;
  if (!props || typeof props !== "object") {
    return null;
  }
  const caller = (props as { caller?: unknown }).caller;
  return isVerifiedCaller(caller) ? caller : null;
}

export function requireCallerForTool():
  | { ok: true; caller: VerifiedCaller }
  | { ok: false; response: ReturnType<typeof toolError> } {
  const caller = getCallerFromContext();
  if (!caller) {
    return {
      ok: false,
      response: toolError(
        "Authentication context is missing. Reconnect your MCP client and sign in again.",
      ),
    };
  }
  return {
    ok: true,
    caller,
  };
}

/** Runs an authenticated tool query against Neon Postgres using a fresh per-request `pg.Client`. */
export async function withAuthenticatedPg<TResult>(
  fallbackErrorMessage: string,
  action: (client: PgClientLike, caller: VerifiedCaller) => Promise<TResult>,
) {
  const authResult = requireCallerForTool();
  if (!authResult.ok) {
    return authResult.response;
  }

  try {
    return await withPgClient(getRuntimeEnv(), (client) =>
      action(client, authResult.caller),
    );
  } catch (error) {
    if (error instanceof DbConfigError) {
      return toolError(error.message);
    }
    console.error(`[mcp-pg] ${fallbackErrorMessage}: ${sanitizeDbError(error)}`);
    return toolError(fallbackErrorMessage);
  }
}
