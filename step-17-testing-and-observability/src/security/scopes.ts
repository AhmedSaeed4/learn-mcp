import {
  ProtocolError,
  ProtocolErrorCode,
  requireScopes,
  type ScopeChallengeHandler,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { getMcpAuthContext } from "agents/mcp/server";

/**
 * OAuth scopes for this MCP server (Step 17, threat model R1).
 *
 * Three least-privilege tiers, granted at OAuth consent and advertised in the
 * Protected Resource Metadata document:
 * - `stockroom:read` — read-only tools and resources.
 * - `stockroom:write` — member-level write tools (drafts, orders, reports).
 * - `stockroom:admin` — admin-only tools (settings, members, imports, approvals).
 *
 * The SDK's `requireScopes` checks the *token* scopes before a handler runs
 * (403 `insufficient_scope`); the live database role check in the tenant
 * context remains the independent second guard (book lesson 18.4: two guards
 * for every rule that matters). A member holding the admin *scope* is still
 * refused by role; an admin whose token lacks the admin *scope* is refused
 * by the challenge. Neither guard alone can be bypassed by the other failing.
 */
import type { StockroomScope } from "./tool-catalogue";
export { SCOPE_READ, SCOPE_WRITE, SCOPE_ADMIN, STOCKROOM_SCOPES, TOOL_SCOPES, type StockroomScope, type StockroomToolName } from "./tool-catalogue";

/** Anything with an assignable scope-challenge slot (a `RegisteredTool`). */
export interface ScopeChallengeable {
  scopeChallenge?: ScopeChallengeHandler;
}

/**
 * Attaches the SDK per-tool scope challenge to a just-registered tool.
 *
 * The challenge is assigned on the returned `RegisteredTool` rather than in
 * the registration config because `@modelcontextprotocol/ext-apps`'
 * `registerAppTool` config type does not carry `scopeChallenge` (the runtime
 * resolver reads the same field either way). Returns the tool for chaining.
 */
export function requireToolScope<T extends ScopeChallengeable>(
  registered: T,
  scope: StockroomScope,
): T {
  registered.scopeChallenge = requireScopes(scope);
  return registered;
}

/**
 * Reads the granted scopes from verified access-token claims.
 * Better Auth issues `scope` as one space-joined string; tolerate arrays and
 * the OIDC `scp` spelling defensively, and fail closed (empty) on anything else.
 */
export function parseTokenScopes(claims: Record<string, unknown>): string[] {
  const raw = claims.scope ?? claims.scp;
  if (typeof raw === "string") {
    return raw.split(/\s+/).map((s) => s.trim()).filter(Boolean);
  }
  if (Array.isArray(raw)) {
    return raw.filter((s): s is string => typeof s === "string" && s.length > 0);
  }
  return [];
}

export interface SdkAuthContext {
  /** Shape the `agents` handler maps to SDK `AuthInfo` (verified OAuth context). */
  auth: {
    token: string;
    audience: string;
    scope: string[];
    clientId: string;
    expiresAt?: number;
  };
  scopes: readonly string[];
}

/**
 * Builds the verified-context `auth` object placed next to `ctx.props` in
 * `src/index.ts`, so the SDK lanes receive `AuthInfo.scopes` and
 * `requireScopes` actually fires. Returns `null` when the bearer token or
 * client identity cannot be established (the handler then sees no scopes and
 * every challenge fails closed).
 */
export function buildSdkAuthContext(
  authorizationHeader: string | null,
  claims: Record<string, unknown>,
  baseURL: string,
): SdkAuthContext | null {
  const token = bearerToken(authorizationHeader);
  if (!token) {
    return null;
  }
  const clientId =
    typeof claims.azp === "string" && claims.azp.trim()
      ? claims.azp.trim()
      : typeof claims.client_id === "string" && claims.client_id.trim()
        ? claims.client_id.trim()
        : "mcp-client";
  const scopes = parseTokenScopes(claims);
  const expiresAt =
    typeof claims.exp === "number" && Number.isFinite(claims.exp) && claims.exp > 0
      ? claims.exp
      : undefined;
  return {
    auth: {
      token,
      audience: `${baseURL.replace(/\/+$/, "")}/mcp`,
      scope: scopes,
      clientId,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    },
    scopes,
  };
}

/**
 * Extracts the access token from an `Authorization` header.
 *
 * Both `Bearer` and `DPoP` schemes are accepted (case-insensitive): Better
 * Auth may bind tokens to a DPoP key, in which case clients send
 * `Authorization: DPoP <token>` plus a DPoP proof. Accepting only `Bearer`
 * here previously dropped `authInfo` for DPoP clients and silently skipped
 * every per-tool scope challenge (fail-open) — the dispatch layer now also
 * fails closed when this returns null (see `src/index.ts`).
 */
function bearerToken(authorizationHeader: string | null): string | null {
  if (!authorizationHeader) {
    return null;
  }
  const match = /^(?:Bearer|DPoP)\s+(.+)$/i.exec(authorizationHeader.trim());
  const token = match?.[1]?.trim();
  return token ? token : null;
}

/** Scopes from the SDK handler context (`ctx.http.authInfo`), if present. */
export function getContextScopes(
  ctx: Pick<ServerContext, "http">,
): readonly string[] | undefined {
  const scopes = (ctx.http?.authInfo as { scopes?: unknown } | undefined)?.scopes;
  if (!Array.isArray(scopes)) {
    return undefined;
  }
  return scopes.filter((s): s is string => typeof s === "string");
}

/** Scopes stashed in the agents auth-context props by `src/index.ts` (fallback). */
export function getPropsScopes(): readonly string[] | undefined {
  const props = getMcpAuthContext()?.props as { scopes?: unknown } | undefined;
  if (!props || !Array.isArray(props.scopes)) {
    return undefined;
  }
  return props.scopes.filter(
    (s): s is string => typeof s === "string" && s.length > 0,
  );
}

export function hasScope(scopes: readonly string[], required: string): boolean {
  return scopes.includes(required);
}

/**
 * Manual scope guard for extension methods (`tasks/*`, `events/*`).
 *
 * The SDK scope-challenge resolver only covers `tools/call`,
 * `resources/read` and `prompts/get`, so extension handlers call this first
 * thing. It prefers the SDK `authInfo` scopes and falls back to the scopes
 * the index layer placed in auth-context props (legacy lane). Fail closed:
 * missing scopes — including tokens issued before Step 17 — are refused.
 */
export function requireExtensionScope(
  ctx: Pick<ServerContext, "http">,
  required: StockroomScope,
): void {
  const scopes = getContextScopes(ctx) ?? getPropsScopes() ?? [];
  if (!hasScope(scopes, required)) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `insufficient_scope: this operation requires the "${required}" OAuth scope. Reconnect the client to grant it.`,
      { reason: "insufficient_scope", requiredScope: required },
    );
  }
}
