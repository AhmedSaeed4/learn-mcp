import { getUserStateStub } from "./durable-objects/user-state";
import { productionOrigin, stagingOrigin, mailConfig, validStagingLink, sendStagingVerification } from "./auth/staging-mail";
import { requireMcpAuth } from "@better-auth/mcp";
import { tracing } from "cloudflare:workers";
import { logDiagnostic } from "./telemetry/diagnostics";
import { withAuditDispatch, type AuditDispatch } from "./telemetry/mcp-dispatch";
import { installWorkerTracing } from "./telemetry/spans";
import { readAuditPayloads } from "./telemetry/audit-stream";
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
  requiresVerifiedInventoryUser,
  ownsVerifiedEmail,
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
import { handleCsvImportQueueBatch } from "./queues/imports";
import {
  AUDIT_BODY_CAP_BYTES,
  classifyAuditResult,
  logAudit,
  parseMcpCallTargets,
  type McpCallTarget,
} from "./security/audit";
import { buildSdkAuthContext } from "./security/scopes";
import { SERVICE_NAME, mcpHandler } from "./server";
import { resolveTenantContext } from "./tenant/context";
import type { TenantContext } from "./tenant/helpers";

export { PasswordKdf } from "./durable-objects/password-kdf";
export { UserState } from "./durable-objects/user-state";
export { StockroomLifecycleWorkflow } from "./workflows/stockroom";
export { mcpHandler };

installWorkerTracing(tracing);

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
  if (originHeader === null) {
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

  if (originHeader !== parsedOrigin.origin) return false;
  if (parsedOrigin.origin === new URL(baseURL.trim()).origin) {
    return true;
  }

  if (!["localhost", "127.0.0.1", "[::1]"].includes(new URL(baseURL).hostname)) return false;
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

const UNKNOWN_AUDIT_TARGET: McpCallTarget = {
  method: null,
  tool: "unknown",
  id: null,
};

/**
 * Reads the audit targets from the request body WITHOUT buffering it whole
 * (M3): oversized bodies (rare legitimate calls are far below the cap) are
 * skipped by Content-Length first, and the clone is streamed only up to the
 * cap with a short total time budget — a slow or huge pre-auth body can
 * neither memory-pressure nor stall the dispatch. Partial reads simply
 * audit unattributed (`"unknown"`), exactly like unparseable bodies.
 */
async function readAuditRequestTargets(
  request: Request,
): Promise<McpCallTarget[]> {
  try {
    const length = Number(request.headers.get("content-length") ?? "");
    if (Number.isFinite(length) && length > AUDIT_BODY_CAP_BYTES) {
      return [{ ...UNKNOWN_AUDIT_TARGET }];
    }
    const body = request.clone().body;
    if (!body) {
      return [{ ...UNKNOWN_AUDIT_TARGET }];
    }
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), 250);
    });
    try {
      for (;;) {
        const next = await Promise.race([reader.read(), timeout]);
        if (!next) return [{ ...UNKNOWN_AUDIT_TARGET }];
        if (next.done) {
          break;
        }
        total += next.value.byteLength;
        if (total > AUDIT_BODY_CAP_BYTES) {
          return [{ ...UNKNOWN_AUDIT_TARGET }];
        }
        chunks.push(next.value);
      }
    } finally {
      clearTimeout(timer);
      void reader.cancel().catch(() => undefined);
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return parseMcpCallTargets(new TextDecoder().decode(merged));
  } catch {
    return [{ ...UNKNOWN_AUDIT_TARGET }];
  }
}

/** Wraps `/mcp` with OAuth Bearer JWT validation and live D1 company/role verification. */
async function handleMcpRequest(
  request: Request,
  workerEnv: Env,
  ctx: ExecutionContext,
  auth: ReturnType<typeof createAuth>,
  baseURL: string,
): Promise<Response> {
  // Step 18 audit (R4): identify the call target (method + tool name only —
  // never arguments) and time the whole authenticated dispatch. Failures in
  // the audit path must never change the response.
  const startedAtMs = performance.now();
  const auditRequestId = crypto.randomUUID();
  const dispatch: AuditDispatch = {
    requestId: auditRequestId,
    measurements: new Map(),
    measurementCount: 0,
  };
  type AuditIdentity = Pick<TenantContext, "orgId" | "userId">;
  let auditIdentity: AuditIdentity | null = null;
  const getAuditIdentity = (): AuditIdentity | null => auditIdentity;
  const auditTargets: McpCallTarget[] = await readAuditRequestTargets(request);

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

      // Better Auth verified the token and D1 confirmed its session. These
      // claims identify a refusal even if the membership check fails.
      auditIdentity = { orgId, userId };
      let tenant: Awaited<ReturnType<typeof resolveTenantContext>> = null;
      try {
        tenant = await resolveTenantContext(
          workerEnv.AUTH_DB,
          userId,
          orgId,
          auditRequestId,
        );
      } catch {
        return jsonRpcErrorResponse(
          500,
          -32603,
          "Could not verify company membership right now. Retry the call.",
        );
      }
      if (tenant && requiresVerifiedInventoryUser(workerEnv) && !tenant.emailVerified) {
        return jsonRpcErrorResponse(403, -32000, "Verify your email before accessing inventory. Open /invitations or contact the operator.");
      }
      if (!tenant) {
        return jsonRpcErrorResponse(
          403,
          -32000,
          "Your membership in this company is no longer active. Sign in again to reconnect.",
        );
      }

      // Step 18 (R1): hand the verified token scopes to the SDK lanes as
      // `authInfo` (via the agents handler's verified-context shape on
      // `ctx.auth`) so per-tool `requireScopes` challenges can fire, and as
      // props scopes for the manual extension-method guards. The raw token
      // stays in this execution context only — it is never logged or forwarded.
      const sdkAuth = buildSdkAuthContext(
        authedRequest.headers.get("authorization"),
        accessTokenClaims as unknown as Record<string, unknown>,
        baseURL,
      );
      if (!sdkAuth) {
        // Fail closed (H1): the token verified, but its Authorization scheme
        // or client identity could not be turned into SDK authInfo. Dispatching
        // without authInfo would silently skip every per-tool scope challenge
        // (`requireScopes` passes through when authInfo is undefined), so the
        // request is refused here instead.
        return jsonRpcErrorResponse(
          401,
          -32000,
          "Access token could not be validated for this server. Sign in again.",
          {
            "WWW-Authenticate": `Bearer resource_metadata="${baseURL}/.well-known/oauth-protected-resource/mcp", error="invalid_token", error_description="The access token could not be validated for this server"`,
          },
        );
      }
      const ctxWithTenant = Object.create(ctx, {
        props: {
          value: { tenant, env: workerEnv, baseURL, scopes: sdkAuth.scopes },
          enumerable: true,
        },
        auth: { value: sdkAuth.auth, enumerable: true },
      }) as ExecutionContext;

      return mcpHandler(authedRequest, workerEnv, ctxWithTenant);
    },
    { resource: `${baseURL}/mcp` },
  );


  const response = withMcpCors(await withAuditDispatch(dispatch, () => protectedHandler(request))
    .catch((error: unknown) => {
      logDiagnostic("error", "mcp.dispatch_failed", error, auditRequestId);
      return jsonRpcErrorResponse(500, -32603, "Could not process the MCP request.");
    }), request);

  async function emitAudit(): Promise<void> {
    const counts = new Map<string | number, number>();
    for (const { id } of auditTargets) {
      if (id !== null) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    const unresolved = auditTargets.filter(({ id }) => {
      if (id === null) return true;
      const measurements = dispatch.measurements.get(id);
      return !measurements || measurements.length !== counts.get(id) || measurements.includes(undefined);
    });
    const ids = unresolved.flatMap(({ id }) => id === null ? [] : [id]);
    const waitsForCall = unresolved.some(({ id, method }) => id !== null && method !== "subscriptions/listen");
    const payloads = unresolved.length
      ? await readAuditPayloads(response, ids, waitsForCall ? 25_000 : 150)
      : [];
    const byId = new Map<string | number, Record<string, unknown>[]>();
    for (const payload of payloads) {
      if (typeof payload.id !== "string" && typeof payload.id !== "number") continue;
      const entries = byId.get(payload.id) ?? [];
      entries.push(payload);
      byId.set(payload.id, entries);
    }

    const identity = getAuditIdentity();
    const unresolvedIds = new Set(ids);
    for (const target of auditTargets) {
      const { id } = target;
      const payload = id === null ? payloads[0] ?? null : byId.get(id)?.shift() ?? null;
      const measured = id === null ? undefined : dispatch.measurements.get(id)?.shift();
      const trustedMeasurement = id !== null && !unresolvedIds.has(id) ? measured : undefined;
      const fallback = classifyAuditResult(response.status, payload, response.status === 200);
      const classification = response.status < 400 && trustedMeasurement ? trustedMeasurement
        : response.status === 403 && response.headers.get("WWW-Authenticate")?.includes("insufficient_scope")
          ? { outcome: "refused" as const, errorType: "insufficient_scope" as const }
          : fallback;
      logAudit({
        timestamp: new Date().toISOString(),
        orgId: identity?.orgId ?? null,
        userId: identity?.userId ?? null,
        tool: target.tool,
        outcome: classification.outcome,
        errorType: classification.errorType,
        httpStatus: response.status,
        durationMs: trustedMeasurement?.durationMs ?? performance.now() - startedAtMs,
        requestId: auditRequestId,
      });
    }
  }

  const audit = emitAudit().catch(() => undefined);
  ctx.waitUntil(audit);
  // Legacy streams can start before a callback completes. Let clients begin reading.
  if (!response.headers.get("content-type")?.includes("text/event-stream")) await audit;
  return response;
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

      // Only the company selector is exposed from the organization plugin.
      if (url.pathname.startsWith("/api/auth/") &&
          (/[%\\]/.test(url.pathname) || url.pathname.includes("//") ||
           (/\/organization(?:\/|$)/i.test(url.pathname) && url.pathname !== "/api/auth/organization/set-active"))) {
        return new Response(null, {status:404});
      }
      const verification = url.pathname === "/api/auth/send-verification-email";
      const mailEnv = workerEnv as Env & {STAGING_MAIL?:string; PRODUCTION_MAIL?:string};
      const hosted = url.origin === productionOrigin || url.origin === stagingOrigin;
      const rawMail = url.origin === productionOrigin && workerEnv.QUEUE_NAME_PREFIX === "learn-mcp-step-21"
        ? mailEnv.PRODUCTION_MAIL
        : url.origin === stagingOrigin && workerEnv.QUEUE_NAME_PREFIX === "learn-mcp-step-21-staging"
          ? mailEnv.STAGING_MAIL : undefined;
      const hostedMail = verification && hosted ? mailConfig(rawMail,url.origin) : null;
      if (verification && !hostedMail && (hosted || !authOptions.deliverVerification)) {
        return new Response("Verification delivery unavailable", {status:503});
      }
      if (request.method === "GET" && url.pathname === "/health") {
        return Response.json({
          ok: true,
          service: SERVICE_NAME,
          worker: workerEnv.QUEUE_NAME_PREFIX,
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
          // Preflight has no OAuth session and must never dispatch a tool.
          return withMcpCors(new Response(null, {status:200}), request);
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

      let recipient: {email:string; id:string} | undefined;
      let delivered = false;
      let auth: ReturnType<typeof createAuth>;
      try {
        auth = createAuth(workerEnv, baseURL, hostedMail ? {
          async deliverVerification(email, link) {
            if (recipient?.email === email && baseURL === url.origin)
              delivered = await sendStagingVerification(hostedMail,email,recipient.id,link,secret,fetch,baseURL);
          },
        } : authOptions);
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

        if (!await ownsVerifiedEmail(workerEnv.AUTH_DB,session.user)) {
          return renderInvitationAcceptPage({userName:session.user.name,userEmail:session.user.email,
            emailVerified:false,invitations:[]},403);
        }
        const requestedId = url.searchParams.get("id")?.trim() || null;
        const [requestedInvitation, invitations] = await Promise.all([
          requestedId
            ? findInvitationDetailsForEmail(
                workerEnv.AUTH_DB,
                requestedId,
                session.user,
              )
            : Promise.resolve(null),
          listPendingInvitationsForEmail(workerEnv.AUTH_DB, session.user),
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

        if (!await ownsVerifiedEmail(workerEnv.AUTH_DB,session.user)) return Response.json({error:"Verify email first."},{status:403});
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
            session.user,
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
                  session.user,
                )
              : Promise.resolve(null),
            listPendingInvitationsForEmail(
              workerEnv.AUTH_DB,
              session.user,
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
        if ((baseURL === stagingOrigin || baseURL === productionOrigin) && url.pathname.replace(/\/$/,"").toLowerCase() === "/api/auth/verify-email") {
          const session = await auth.api.getSession({headers:request.headers});
          if (request.method !== "GET" || !session ||
              !await validStagingLink(session.user.email,session.user.id,request.url,secret,baseURL))
            return new Response("Open the original link while signed in to the matching account.",{
              status:403, headers:{"Cache-Control":"no-store","Referrer-Policy":"no-referrer"},
            });
        }
        if (url.pathname === "/api/auth/send-verification-email" && request.method === "POST") {
          if (request.headers.get("Origin") !== baseURL) return new Response(null,{status:403});
          const session = await auth.api.getSession({headers:request.headers});
          if (!session) return new Response(null,{status:401});
          if (hostedMail) {
            const orgId = session.session.activeOrganizationId;
            if (!orgId || session.user.emailVerified || !hostedMail.recipients.includes(session.user.email))
              return new Response(null,{status:403});
            const state = getUserStateStub(workerEnv,{orgId,userId:session.user.id});
            if (!await state.consumeConfirmationJti("verification-mail", Date.now()+300_000))
              return new Response(null,{status:429,headers:{"Retry-After":"300"}});
            recipient = session.user;
          }
          const headers = new Headers(request.headers);
          headers.set("Content-Type","application/json");
          headers.delete("Content-Length");
          request = new Request(request.url,{method:"POST",headers,
            body:JSON.stringify({email:session.user.email,callbackURL:"/invitations"})});
        }
        const authResponse = await handleBetterAuthRequest(
          request,
          auth,
          parsedSignUp.companyName,
        );
        if (hostedMail && authResponse.ok && !delivered)
          return new Response("Verification delivery unavailable",{status:502});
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
      _ctx: ExecutionContext,
    ): Promise<void> {
      await handleCsvImportQueueBatch(batch, env);
    },
  };
}

export const worker = createWorkerHandler();
export default worker;
