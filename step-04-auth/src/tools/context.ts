import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { getMcpAuthContext } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import type { VerifiedCaller } from "../auth/better-auth";
import type { NoteScope } from "../notes/store";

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

export function getCallerFromContext(): VerifiedCaller | null {
  const props = getMcpAuthContext()?.props;
  if (!props || typeof props !== "object") {
    return null;
  }
  const caller = (props as { caller?: unknown }).caller;
  return isVerifiedCaller(caller) ? caller : null;
}

export function requireCallerForTool():
  | { ok: true; caller: VerifiedCaller; scope: NoteScope }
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
    scope: { orgId: caller.orgId, userId: caller.userId },
  };
}

export function requireCallerForProtocol(): {
  caller: VerifiedCaller;
  scope: NoteScope;
} {
  const caller = getCallerFromContext();
  if (!caller) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidRequest,
      "Authentication context is missing. Sign in and supply a valid Bearer access token.",
    );
  }
  return {
    caller,
    scope: { orgId: caller.orgId, userId: caller.userId },
  };
}

/** Runs a Workers KV tool handler scoped to the verified caller with consistent error recovery. */
export async function withScopedNotesKv<TResult>(
  kvErrorMessage: string,
  action: (
    kv: KVNamespace,
    scope: NoteScope,
    caller: VerifiedCaller,
  ) => Promise<TResult>,
) {
  const authResult = requireCallerForTool();
  if (!authResult.ok) {
    return authResult.response;
  }

  const kv = env.NOTES;
  if (!kv) {
    return toolError(
      "Storage binding NOTES is not configured. Add the NOTES KV namespace binding in wrangler.jsonc and retry.",
    );
  }

  try {
    return await action(kv, authResult.scope, authResult.caller);
  } catch {
    return toolError(kvErrorMessage);
  }
}

/** Runs a Workers KV resource handler scoped to the verified caller, surfacing MCP JSON-RPC errors. */
export async function withScopedNotesKvForResource<TResult>(
  kvErrorMessage: string,
  action: (
    kv: KVNamespace,
    scope: NoteScope,
    caller: VerifiedCaller,
  ) => Promise<TResult>,
): Promise<TResult> {
  const { caller, scope } = requireCallerForProtocol();
  const kv = env.NOTES;
  if (!kv) {
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      "Storage binding NOTES is not configured. Add the NOTES KV namespace binding in wrangler.jsonc and retry.",
    );
  }

  try {
    return await action(kv, scope, caller);
  } catch (error) {
    if (ProtocolError.isInstance(error)) {
      throw error;
    }
    throw new ProtocolError(ProtocolErrorCode.InternalError, kvErrorMessage);
  }
}
