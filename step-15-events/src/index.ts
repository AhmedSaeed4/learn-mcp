import { requireMcpAuth } from "@better-auth/mcp";
import {
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
  verifyOAuthQueryParams,
} from "@better-auth/oauth-provider";
import {
  AuthConfigError,
  type CreateAuthOptions,
  InvitationError,
  acceptCompanyInvitationForUser,
  createAuth,
  findInvitationDetailsForEmail,
  getOAuthClientDisplayInfo,
  handleBetterAuthRequest,
  listPendingInvitationsForEmail,
  listUserCompaniesFromD1,
  parseSignUpCompanyName,
  requireAuthSecret,
  resolveBaseUrl,
  verifyActiveSessionFromD1,
} from "./auth/better-auth";
import {
  renderAuthErrorPage,
  renderConsentPage,
  renderInvitationAcceptPage,
  renderLoginPage,
} from "./auth/pages";
import {
  DLQ_EVENTS_QUEUE,
  MAIN_EVENTS_QUEUE,
  handleEventsQueueBatch,
} from "./queues/events";
import { handleOrderImportQueueBatch } from "./queues/order-imports";
import { SERVICE_NAME, mcpHandler } from "./server";
import { resolveTenantContext } from "./tenant/context";

export { CompanyEvents } from "./durable-objects/company-events";
export { UserState } from "./durable-objects/user-state";
export { SalesReportWorkflow } from "./workflows/sales-report";
export { mcpHandler };

const PUBLIC_OAUTH_CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, Authorization, DPoP, MCP-Protocol-Version",
  "Access-Control-Max-Age": "86400",
} as const;

function jsonRpcErrorResponse(
  status: number,
  code: number,
  message: string,
  headers?: HeadersInit,
): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("Content-Type", "application/json");
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code, message },
      id: null,
    }),
    { status, headers: responseHeaders },
  );
}

function withPublicOAuthCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(PUBLIC_OAUTH_CORS_HEADERS)) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function isPublicOAuthPath(pathname: string): boolean {
  return (
    pathname.startsWith("/.well-known/") ||
    pathname === "/api/auth/jwks" ||
    pathname === "/api/auth/oauth2/token" ||
    pathname === "/api/auth/oauth2/register" ||
    pathname === "/api/auth/oauth2/revoke" ||
    pathname === "/api/auth/oauth2/introspect"
  );
}

function isAllowedMcpOrigin(request: Request, baseURL: string): boolean {
  const originHeader = request.headers.get("origin");
  if (!originHeader) {
    return true;
  }

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(originHeader);
  } catch {
    return false;
  }

  if (
    parsedOrigin.protocol !== "http:" &&
    parsedOrigin.protocol !== "https:"
  ) {
    return false;
  }

  if (parsedOrigin.origin === new URL(baseURL.trim()).origin) {
    return true;
  }

  const hostname = parsedOrigin.hostname.toLowerCase();
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]"
  );
}

function appendVaryHeader(headers: Headers, token: string): void {
  const existing = headers.get("Vary");
  if (!existing) {
    headers.set("Vary", token);
    return;
  }
  const hasToken = existing
    .split(",")
    .some((part) => part.trim().toLowerCase() === token.toLowerCase());
  if (!hasToken) {
    headers.set("Vary", `${existing}, ${token}`);
  }
}

function withMcpCors(response: Response, request: Request): Response {
  const originHeader = request.headers.get("origin");
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  appendVaryHeader(headers, "Authorization");
  if (originHeader) {
    headers.set("Access-Control-Allow-Origin", originHeader);
    headers.set(
      "Access-Control-Allow-Headers",
      "Content-Type, Accept, Authorization, DPoP, MCP-Protocol-Version, Mcp-Method, Mcp-Name, mcp-session-id, mcp-protocol-version",
    );
    headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    headers.set(
      "Access-Control-Expose-Headers",
      "WWW-Authenticate, mcp-session-id",
    );
    appendVaryHeader(headers, "Origin");
  } else {
    headers.delete("Access-Control-Allow-Origin");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function extractSignedOAuthQuery(search: string): string | null {
  const params = new URLSearchParams(search);
  if (!params.has("sig")) {
    return null;
  }
  const paramNames = params.getAll("ba_param");
  if (paramNames.length === 0) {
    return null;
  }
  const allowed = new Set(paramNames);
  const signed = new URLSearchParams();
  for (const [key, value] of params.entries()) {
    if (key === "sig" || key === "ba_param" || allowed.has(key)) {
      signed.append(key, value);
    }
  }
  const serialized = signed.toString();
  return serialized.length > 0 ? serialized : null;
}

function configErrorResponse(error: unknown): Response {
  const message =
    error instanceof AuthConfigError
      ? error.message
      : "Server authentication configuration is invalid.";
  return jsonRpcErrorResponse(500, -32603, message);
}

async function handleWellKnownMetadataRequest(
  request: Request,
  metadataHandler: (req: Request) => Promise<Response>,
): Promise<Response> {
  const response = await metadataHandler(request);
  const corsResponse = withPublicOAuthCors(response);
  return request.method === "HEAD"
    ? new Response(null, {
        status: corsResponse.status,
        headers: corsResponse.headers,
      })
    : corsResponse;
}

/** Wraps `/mcp` with OAuth Bearer JWT validation and live D1 company/role verification. */
async function handleMcpRequest(
  request: Request,
  workerEnv: Env,
  ctx: ExecutionContext,
  auth: ReturnType<typeof createAuth>,
  baseURL: string,
): Promise<Response> {
  const protectedHandler = requireMcpAuth(
    auth,
    async (authedRequest, accessTokenClaims) => {
      if (authedRequest.method !== "POST") {
        return jsonRpcErrorResponse(405, -32000, "Method not allowed.", {
          Allow: "POST, OPTIONS",
        });
      }

      const userId =
        typeof accessTokenClaims.sub === "string"
          ? accessTokenClaims.sub.trim()
          : "";
      const orgId =
        typeof accessTokenClaims.org_id === "string"
          ? accessTokenClaims.org_id.trim()
          : "";

      const sessionId =
        typeof accessTokenClaims.sid === "string"
          ? accessTokenClaims.sid.trim()
          : "";
      if (!sessionId) {
        return jsonRpcErrorResponse(
          401,
          -32000,
          "Access token is missing an active session identifier. Sign in again.",
          {
            "WWW-Authenticate": `Bearer resource_metadata="${baseURL}/.well-known/oauth-protected-resource/mcp", error="invalid_token", error_description="The access token is missing a session identifier"`,
          },
        );
      }

      let isActiveSession = false;
      try {
        isActiveSession =
          userId.length > 0 &&
          (await verifyActiveSessionFromD1(
            workerEnv.AUTH_DB,
            userId,
            sessionId,
          ));
      } catch {
        return jsonRpcErrorResponse(
          500,
          -32603,
          "Could not verify session status right now. Retry the call.",
        );
      }
      if (!isActiveSession) {
        return jsonRpcErrorResponse(
          401,
          -32000,
          "Invalid or ended session for access token. Sign in again or refresh your token.",
          {
            "WWW-Authenticate": `Bearer resource_metadata="${baseURL}/.well-known/oauth-protected-resource/mcp", error="invalid_token", error_description="The session for this access token has ended"`,
          },
        );
      }

      if (!userId || !orgId) {
        return jsonRpcErrorResponse(
          403,
          -32000,
          "Access token is missing verified user or company claims. Re-authorize your connection.",
        );
      }

      let tenant: Awaited<ReturnType<typeof resolveTenantContext>> = null;
      try {
        tenant = await resolveTenantContext(
          workerEnv.AUTH_DB,
          userId,
          orgId,
          crypto.randomUUID(),
        );
      } catch {
        return jsonRpcErrorResponse(
          500,
          -32603,
          "Could not verify company membership right now. Retry the call.",
        );
      }
      if (!tenant) {
        return jsonRpcErrorResponse(
          403,
          -32000,
          "Your membership in this company is no longer active. Sign in again to reconnect.",
        );
      }

      const ctxWithTenant = Object.create(ctx, {
        props: {
          value: { tenant, env: workerEnv, baseURL },
          enumerable: true,
        },
      }) as ExecutionContext;

      return mcpHandler(authedRequest, workerEnv, ctxWithTenant);
    },
    { resource: `${baseURL}/mcp` },
  );

  return withMcpCors(await protectedHandler(request), request);
}

/** Creates the Worker fetch handler (parameterizable for deterministic offline CIMD tests). */
export function createWorkerHandler(
  authOptions: CreateAuthOptions = {},
): ExportedHandler<Env> {
  return {
    async fetch(
      request: Request,
      workerEnv: Env,
      ctx: ExecutionContext,
    ): Promise<Response> {
      const url = new URL(request.url);

      if (request.method === "GET" && url.pathname === "/health") {
        return Response.json({
          ok: true,
          service: SERVICE_NAME,
        });
      }

      if (isPublicOAuthPath(url.pathname) && request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: PUBLIC_OAUTH_CORS_HEADERS,
        });
      }

      const isKnownAuthOrMcpRoute =
        url.pathname === "/mcp" ||
        url.pathname === "/login" ||
        url.pathname === "/consent" ||
        url.pathname === "/invitations" ||
        url.pathname === "/invitations/accept" ||
        url.pathname === "/.well-known/oauth-authorization-server" ||
        url.pathname === "/.well-known/openid-configuration" ||
        url.pathname.startsWith("/.well-known/") ||
        url.pathname.startsWith("/api/auth/") ||
        url.pathname === "/api/auth";

      if (!isKnownAuthOrMcpRoute) {
        return new Response("Not Found", { status: 404 });
      }

      // Check method restrictions before creating Better Auth so synchronous 405s never leave init running.
      if (
        (url.pathname === "/login" ||
          url.pathname === "/consent" ||
          url.pathname === "/invitations") &&
        request.method !== "GET" &&
        request.method !== "HEAD"
      ) {
        return new Response("Method Not Allowed", {
          status: 405,
          headers: { Allow: "GET, HEAD" },
        });
      }

      if (
        url.pathname === "/invitations/accept" &&
        request.method !== "POST"
      ) {
        return new Response("Method Not Allowed", {
          status: 405,
          headers: { Allow: "POST" },
        });
      }

      if (
        (url.pathname === "/.well-known/oauth-authorization-server" ||
          url.pathname === "/.well-known/openid-configuration") &&
        request.method !== "GET" &&
        request.method !== "HEAD"
      ) {
        return withPublicOAuthCors(
          new Response(null, {
            status: 405,
            headers: { Allow: "GET, HEAD, OPTIONS" },
          }),
        );
      }

      let secret: string;
      let baseURL: string;
      try {
        secret = requireAuthSecret(workerEnv);
        baseURL = resolveBaseUrl(request, workerEnv);
      } catch (error) {
        return configErrorResponse(error);
      }

      if (url.pathname === "/login") {
        const errorParam =
          url.searchParams.get("error_description") ??
          url.searchParams.get("error");
        const modeParam =
          url.searchParams.get("mode") === "signup" ? "signup" : "login";
        const page = renderLoginPage({
          errorMessage: errorParam,
          mode: modeParam,
        });
        return request.method === "HEAD"
          ? new Response(null, { status: page.status, headers: page.headers })
          : page;
      }

      // Validate /mcp and /invitations/accept Origin before initializing Better Auth
      // so early 403/preflight responses never leave unawaited D1 auth initialization running.
      if (url.pathname === "/mcp") {
        if (!isAllowedMcpOrigin(request, baseURL)) {
          return jsonRpcErrorResponse(403, -32000, "Origin not allowed.");
        }
        if (request.method === "OPTIONS") {
          const preflight = await mcpHandler(request, workerEnv, ctx);
          return withMcpCors(preflight, request);
        }
      }

      if (url.pathname === "/invitations/accept") {
        const originHeader = request.headers.get("origin");
        if (originHeader) {
          const trimmedOrigin = originHeader.trim();
          let allowed = false;
          if (trimmedOrigin.toLowerCase() === "null") {
            allowed =
              request.headers.get("sec-fetch-site")?.trim().toLowerCase() ===
              "same-origin";
          } else {
            try {
              allowed =
                new URL(trimmedOrigin).origin === new URL(baseURL.trim()).origin;
            } catch {
              allowed = false;
            }
          }
          if (!allowed) {
            return Response.json(
              { error: "Origin not allowed." },
              { status: 403 },
            );
          }
        }
      }

      // Validate optional sign-up companyName before initializing Better Auth
      // so a 400 validation failure never leaves D1 initialization running unawaited.
      const parsedSignUp = await parseSignUpCompanyName(request);
      if (!parsedSignUp.ok) {
        return parsedSignUp.response;
      }

      let auth: ReturnType<typeof createAuth>;
      try {
        auth = createAuth(workerEnv, baseURL, authOptions);
      } catch (error) {
        return configErrorResponse(error);
      }

      if (url.pathname === "/mcp") {
        return handleMcpRequest(request, workerEnv, ctx, auth, baseURL);
      }

      if (url.pathname === "/consent") {
        const session = await auth.api.getSession({
          headers: request.headers,
        });
        if (!session) {
          return new Response(null, {
            status: 302,
            headers: {
              Location: `/login${url.search}`,
              "Cache-Control": "no-store",
            },
          });
        }

        const signedQuery = extractSignedOAuthQuery(url.search);
        if (!signedQuery || !(await verifyOAuthQueryParams(signedQuery, secret))) {
          return renderAuthErrorPage(
            "Invalid Authorization Request",
            "The authorization parameters are missing, tampered, or expired.",
            400,
          );
        }

        const clientId =
          url.searchParams.get("client_id")?.trim() || "Unknown client";
        const rawScope = url.searchParams.get("scope") ?? "";
        const scopes = rawScope
          .split(/\s+/)
          .map((s) => s.trim())
          .filter(Boolean);
        const [clientInfo, companies] = await Promise.all([
          getOAuthClientDisplayInfo(workerEnv.AUTH_DB, clientId),
          listUserCompaniesFromD1(workerEnv.AUTH_DB, session.user.id),
        ]);

        const activeOrgId =
          typeof (session.session as { activeOrganizationId?: unknown })
            .activeOrganizationId === "string"
            ? ((session.session as { activeOrganizationId?: string })
                .activeOrganizationId ?? null)
            : null;

        const page = renderConsentPage({
          userName: session.user.name,
          userEmail: session.user.email,
          clientId,
          clientName: clientInfo.name,
          clientUri: clientInfo.uri,
          verifiedClientDomain: clientInfo.verifiedDomain,
          scopes,
          companies,
          activeOrganizationId: activeOrgId,
        });
        return request.method === "HEAD"
          ? new Response(null, { status: page.status, headers: page.headers })
          : page;
      }

      if (url.pathname === "/invitations") {
        const session = await auth.api.getSession({
          headers: request.headers,
        });
        if (!session) {
          const target = `${url.pathname}${url.search}`;
          return new Response(null, {
            status: 302,
            headers: {
              Location: `/login?redirect=${encodeURIComponent(target)}`,
              "Cache-Control": "no-store",
            },
          });
        }

        const requestedId = url.searchParams.get("id")?.trim() || null;
        const [requestedInvitation, invitations] = await Promise.all([
          requestedId
            ? findInvitationDetailsForEmail(
                workerEnv.AUTH_DB,
                requestedId,
                session.user.email,
              )
            : Promise.resolve(null),
          listPendingInvitationsForEmail(workerEnv.AUTH_DB, session.user.email),
        ]);

        const page = renderInvitationAcceptPage({
          userName: session.user.name,
          userEmail: session.user.email,
          emailVerified: Boolean(session.user.emailVerified),
          invitations,
          requestedInvitation,
          requestedInvitationId: requestedId,
        });
        return request.method === "HEAD"
          ? new Response(null, { status: page.status, headers: page.headers })
          : page;
      }

      if (url.pathname === "/invitations/accept") {
        const wantsJson =
          (request.headers.get("accept") ?? "").includes("application/json") ||
          (request.headers.get("content-type") ?? "").includes(
            "application/json",
          );

        const session = await auth.api.getSession({
          headers: request.headers,
        });
        if (!session) {
          if (wantsJson) {
            return Response.json(
              { error: "Authentication required to accept an invitation." },
              { status: 401 },
            );
          }
          return new Response(null, {
            status: 302,
            headers: {
              Location: `/login?redirect=${encodeURIComponent("/invitations")}`,
              "Cache-Control": "no-store",
            },
          });
        }

        let invitationId = "";
        const contentType =
          request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ??
          "";
        if (contentType === "application/json") {
          const body = (await request.json().catch(() => null)) as {
            invitationId?: unknown;
          } | null;
          invitationId =
            typeof body?.invitationId === "string"
              ? body.invitationId.trim()
              : "";
        } else if (contentType === "application/x-www-form-urlencoded") {
          const params = new URLSearchParams(await request.text());
          invitationId = params.get("invitationId")?.trim() ?? "";
        }

        try {
          const accepted = await acceptCompanyInvitationForUser(
            workerEnv,
            baseURL,
            invitationId,
            {
              id: session.user.id,
              email: session.user.email,
              emailVerified: Boolean(session.user.emailVerified),
            },
            session.session.id,
          );
          if (wantsJson) {
            return Response.json({ ok: true, ...accepted }, { status: 200 });
          }
          const invitations = await listPendingInvitationsForEmail(
            workerEnv.AUTH_DB,
            session.user.email,
          );
          return renderInvitationAcceptPage({
            userName: session.user.name,
            userEmail: session.user.email,
            emailVerified: Boolean(session.user.emailVerified),
            invitations,
            successMessage: `Joined "${accepted.organizationName}" with role "${accepted.role}". Reconnect your MCP client to use this company.`,
          });
        } catch (error) {
          const status = error instanceof InvitationError ? error.status : 500;
          const message =
            error instanceof InvitationError
              ? error.message
              : "Could not accept invitation right now.";
          if (wantsJson) {
            return Response.json({ error: message }, { status });
          }
          const [requestedInvitation, invitations] = await Promise.all([
            invitationId
              ? findInvitationDetailsForEmail(
                  workerEnv.AUTH_DB,
                  invitationId,
                  session.user.email,
                )
              : Promise.resolve(null),
            listPendingInvitationsForEmail(
              workerEnv.AUTH_DB,
              session.user.email,
            ),
          ]);
          return renderInvitationAcceptPage(
            {
              userName: session.user.name,
              userEmail: session.user.email,
              emailVerified: Boolean(session.user.emailVerified),
              invitations,
              requestedInvitation,
              requestedInvitationId: invitationId || null,
              errorMessage: message,
            },
            status,
          );
        }
      }

      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return handleWellKnownMetadataRequest(
          request,
          oauthProviderAuthServerMetadata(auth),
        );
      }

      if (url.pathname === "/.well-known/openid-configuration") {
        return handleWellKnownMetadataRequest(
          request,
          oauthProviderOpenIdConfigMetadata(auth),
        );
      }

      if (
        url.pathname.startsWith("/.well-known/") ||
        url.pathname.startsWith("/api/auth/") ||
        url.pathname === "/api/auth"
      ) {
        const authResponse = await handleBetterAuthRequest(
          request,
          auth,
          parsedSignUp.companyName,
        );
        if (authResponse.status !== 404 && isPublicOAuthPath(url.pathname)) {
          return withPublicOAuthCors(authResponse);
        }
        return authResponse;
      }

      return new Response("Not Found", { status: 404 });
    },

    async queue(
      batch: MessageBatch<unknown>,
      env: Env,
      ctx: ExecutionContext,
    ): Promise<void> {
      if (batch.queue === MAIN_EVENTS_QUEUE || batch.queue === DLQ_EVENTS_QUEUE) {
        await handleEventsQueueBatch(batch, env, ctx);
        return;
      }
      await handleOrderImportQueueBatch(batch, env, ctx);
    },
  };
}

export const worker = createWorkerHandler();
export default worker;
