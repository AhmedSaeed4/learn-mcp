import { AsyncLocalStorage } from "node:async_hooks";
import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import { betterAuth } from "better-auth";
import { createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { adminAc, memberAc } from "better-auth/plugins/organization/access";
import type { RuntimeAuthEnv } from "../env";
import { createCimdMetadataFetch } from "./cimd-fetch";

export const MIN_AUTH_SECRET_LENGTH = 32;
export const PLACEHOLDER_AUTH_SECRET =
  "replace-with-a-random-32-plus-character-secret-value";
export const MAX_COMPANY_NAME_LENGTH = 80;
export const TENANT_ROLES = ["admin", "member"] as const;
export type TenantRole = (typeof TENANT_ROLES)[number];

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const signUpCompanyNameStorage = new AsyncLocalStorage<string | undefined>();

export interface VerifiedCaller {
  userId: string;
  name: string;
  email: string;
  orgId: string;
  orgName: string;
  role: TenantRole;
}

export interface CompanyMemberRecord {
  userId: string;
  name: string;
  email: string;
  role: TenantRole;
  joinedAt: string;
}

export interface UserCompanySummary {
  id: string;
  name: string;
  slug: string;
  role: TenantRole;
}

export class AuthConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthConfigError";
  }
}

export class InvalidCompanyNameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidCompanyNameError";
  }
}

export interface CreateAuthOptions {
  fetchClientMetadataResource?: ClientMetadataResourceFetch;
}

/** Validates that `BETTER_AUTH_SECRET` is configured, non-placeholder, and meets minimum entropy length (fail closed). */
export function requireAuthSecret(env: Env): string {
  const secret = (env as RuntimeAuthEnv).BETTER_AUTH_SECRET?.trim();
  if (
    !secret ||
    secret.length < MIN_AUTH_SECRET_LENGTH ||
    secret === PLACEHOLDER_AUTH_SECRET
  ) {
    throw new AuthConfigError(
      `BETTER_AUTH_SECRET must be configured with at least ${MIN_AUTH_SECRET_LENGTH} random characters.`,
    );
  }
  return secret;
}

/**
 * Resolves the canonical server origin (`baseURL`).
 * Uses `BETTER_AUTH_URL` when configured (pinned for production issuer/audience safety),
 * falling back to the incoming request origin only when `BETTER_AUTH_URL` is unset.
 */
export function resolveBaseUrl(request: Request, env: Env): string {
  const configured = (env as RuntimeAuthEnv).BETTER_AUTH_URL?.trim();
  if (!configured) {
    return new URL(request.url).origin;
  }

  let parsed: URL;
  try {
    parsed = new URL(configured);
  } catch {
    throw new AuthConfigError("BETTER_AUTH_URL must be a valid absolute URL.");
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new AuthConfigError("BETTER_AUTH_URL must use http: or https:.");
  }
  if (
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (parsed.pathname !== "/" && parsed.pathname !== "")
  ) {
    throw new AuthConfigError(
      "BETTER_AUTH_URL must be a bare origin without credentials, path, query, or fragment.",
    );
  }

  return parsed.origin;
}

/** Validates and normalizes an optional Company Name supplied during sign-up. */
export function normalizeCompanyName(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw !== "string") {
    throw new InvalidCompanyNameError("Company name must be a string.");
  }

  const collapsed = raw.replace(/[\t ]+/g, " ").trim();
  if (collapsed.length === 0) {
    return undefined;
  }
  if (CONTROL_CHAR_RE.test(collapsed)) {
    throw new InvalidCompanyNameError(
      "Company name must be a single line without control characters.",
    );
  }
  if (collapsed.length > MAX_COMPANY_NAME_LENGTH) {
    throw new InvalidCompanyNameError(
      `Company name must be ${MAX_COMPANY_NAME_LENGTH} characters or fewer.`,
    );
  }
  return collapsed;
}

function buildFallbackCompanyName(user: { name: string; email: string }): string {
  const base =
    user.name.trim() || user.email.split("@")[0]?.trim() || "Personal";
  const prefix = base.slice(0, MAX_COMPANY_NAME_LENGTH - 10).trim() || "Personal";
  return `${prefix}'s Company`;
}

function buildUniqueCompanySlug(companyName: string): string {
  const slugBase =
    companyName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "company";
  const randomSuffix = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  return `${slugBase}-${randomSuffix}`;
}

function isTenantRole(role: string | null | undefined): role is TenantRole {
  return role === "admin" || role === "member";
}

async function findFirstOrganizationIdForUser(
  db: D1Database,
  userId: string,
): Promise<string | null> {
  const row = await db
    .prepare(
      'SELECT "organizationId" FROM "member" WHERE "userId" = ? ORDER BY "createdAt" ASC LIMIT 1',
    )
    .bind(userId)
    .first<{ organizationId: string }>();
  return row?.organizationId ?? null;
}

/**
 * Ensures a user belongs to at least one company, creating exactly one initial company (`role: "admin"`)
 * with a unique random slug suffix when none exists yet.
 */
export async function ensureUserInitialCompany(
  db: D1Database,
  user: { id: string; name: string; email: string },
  preferredCompanyName?: string,
): Promise<string> {
  const existingOrgId = await findFirstOrganizationIdForUser(db, user.id);
  if (existingOrgId) {
    return existingOrgId;
  }

  const companyName =
    preferredCompanyName ?? buildFallbackCompanyName(user);
  const orgId = crypto.randomUUID();
  const memberId = crypto.randomUUID();
  const slug = buildUniqueCompanySlug(companyName);
  const nowIso = new Date().toISOString();

  await db.batch([
    db
      .prepare(
        'INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)',
      )
      .bind(orgId, companyName, slug, nowIso),
    db
      .prepare(
        'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
      )
      .bind(memberId, orgId, user.id, "admin", nowIso),
  ]);

  return orgId;
}

function parseD1TimestampMs(value: string | number | null | undefined): number {
  if (value === null || value === undefined) {
    return Number.NaN;
  }
  if (typeof value === "number") {
    return value > 1e12 ? value : value * 1000;
  }
  const trimmed = String(value).trim();
  if (/^\d+$/.test(trimmed)) {
    const numeric = Number(trimmed);
    return numeric > 1e12 ? numeric : numeric * 1000;
  }
  return Date.parse(trimmed);
}

/**
 * Verifies that a session ID referenced by an access token's `sid` claim still exists
 * in D1 for that user and has not expired (closing the JWT window on sign-out).
 */
export async function verifyActiveSessionFromD1(
  db: D1Database,
  userId: string,
  sessionId: string,
): Promise<boolean> {
  const row = await db
    .prepare(
      'SELECT "expiresAt" FROM "session" WHERE "id" = ? AND "userId" = ? LIMIT 1',
    )
    .bind(sessionId, userId)
    .first<{ expiresAt: string | number | null }>();

  const expiresMs = parseD1TimestampMs(row?.expiresAt);
  return Number.isFinite(expiresMs) && expiresMs > Date.now();
}

/**
 * Verifies a caller's active membership and current role directly in D1 on every request.
 * Returns `null` if the membership no longer exists or the role is invalid.
 */
export async function verifyCallerFromD1(
  db: D1Database,
  userId: string,
  orgId: string,
): Promise<VerifiedCaller | null> {
  const row = await db
    .prepare(
      `SELECT u."id" AS userId,
              u."name" AS userName,
              u."email" AS userEmail,
              o."id" AS orgId,
              o."name" AS orgName,
              m."role" AS memberRole
       FROM "member" m
       INNER JOIN "user" u ON u."id" = m."userId"
       INNER JOIN "organization" o ON o."id" = m."organizationId"
       WHERE m."organizationId" = ? AND m."userId" = ?
       LIMIT 1`,
    )
    .bind(orgId, userId)
    .first<{
      userId: string;
      userName: string;
      userEmail: string;
      orgId: string;
      orgName: string;
      memberRole: string;
    }>();

  if (!row || !isTenantRole(row.memberRole)) {
    return null;
  }

  return {
    userId: row.userId,
    name: row.userName,
    email: row.userEmail,
    orgId: row.orgId,
    orgName: row.orgName,
    role: row.memberRole,
  };
}

/** Lists members of one specific company from D1 (never accepting a caller-supplied org ID from tool args). */
export async function listCompanyMembersFromD1(
  db: D1Database,
  orgId: string,
  limit: number,
): Promise<{ members: CompanyMemberRecord[]; total: number }> {
  const [membersResult, countRow] = await Promise.all([
    db
      .prepare(
        `SELECT u."id" AS userId,
                u."name" AS name,
                u."email" AS email,
                m."role" AS role,
                m."createdAt" AS joinedAt
         FROM "member" m
         INNER JOIN "user" u ON u."id" = m."userId"
         WHERE m."organizationId" = ?
         ORDER BY m."createdAt" ASC, u."email" ASC
         LIMIT ?`,
      )
      .bind(orgId, limit)
      .all<{
        userId: string;
        name: string;
        email: string;
        role: string;
        joinedAt: string;
      }>(),
    db
      .prepare(
        `SELECT COUNT(*) AS total
         FROM "member"
         WHERE "organizationId" = ? AND "role" IN ('admin', 'member')`,
      )
      .bind(orgId)
      .first<{ total: number }>(),
  ]);

  const members: CompanyMemberRecord[] = membersResult.results
    .filter((row): row is typeof row & { role: TenantRole } =>
      isTenantRole(row.role),
    )
    .map((row) => ({
      userId: row.userId,
      name: row.name,
      email: row.email,
      role: row.role,
      joinedAt: String(row.joinedAt),
    }));

  return {
    members,
    total: Number(countRow?.total ?? members.length),
  };
}

/** Fetches a user's companies for display on the consent screen. */
export async function listUserCompaniesFromD1(
  db: D1Database,
  userId: string,
): Promise<UserCompanySummary[]> {
  const result = await db
    .prepare(
      `SELECT o."id" AS id,
              o."name" AS name,
              o."slug" AS slug,
              m."role" AS role
       FROM "member" m
       INNER JOIN "organization" o ON o."id" = m."organizationId"
       WHERE m."userId" = ?
       ORDER BY m."createdAt" ASC`,
    )
    .bind(userId)
    .all<{
      id: string;
      name: string;
      slug: string;
      role: string;
    }>();

  return result.results
    .filter((row): row is typeof row & { role: TenantRole } =>
      isTenantRole(row.role),
    )
    .map((row) => ({
      id: row.id,
      name: row.name,
      slug: row.slug,
      role: row.role,
    }));
}

function extractVerifiedCimdDomain(clientId: string): string | null {
  try {
    const parsed = new URL(clientId);
    return parsed.protocol === "https:" && parsed.hostname
      ? parsed.hostname
      : null;
  } catch {
    return null;
  }
}

/** Looks up display metadata and verified CIMD client domain for an OAuth client from D1. */
export async function getOAuthClientDisplayInfo(
  db: D1Database,
  clientId: string,
): Promise<{ name: string; uri: string | null; verifiedDomain: string | null }> {
  const row = await db
    .prepare(
      'SELECT "name", "uri", "clientDiscoveryId" FROM "oauthClient" WHERE "clientId" = ? LIMIT 1',
    )
    .bind(clientId)
    .first<{
      name: string | null;
      uri: string | null;
      clientDiscoveryId: string | null;
    }>();

  const isCimdClient = Boolean(
    row?.clientDiscoveryId && row.clientDiscoveryId.trim().length > 0,
  );

  return {
    name: row?.name?.trim() || clientId,
    uri: row?.uri?.trim() || null,
    verifiedDomain: isCimdClient ? extractVerifiedCimdDomain(clientId) : null,
  };
}

/** Builds a request-scoped Better Auth instance backed by Cloudflare D1 (`env.AUTH_DB`). */
export function createAuth(
  env: Env,
  baseURL: string,
  options: CreateAuthOptions = {},
) {
  const secret = requireAuthSecret(env);
  if (!env.AUTH_DB) {
    throw new AuthConfigError(
      "D1 binding AUTH_DB is not configured. Add AUTH_DB in wrangler.jsonc.",
    );
  }

  const db = env.AUTH_DB;
  const fetchClientMetadataResource =
    options.fetchClientMetadataResource ?? createCimdMetadataFetch();

  return betterAuth({
    database: db,
    secret,
    baseURL,
    trustedOrigins: [baseURL],
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: false,
    },
    plugins: [
      jwt(),
      mcp({
        loginPage: "/login",
        consentPage: "/consent",
        resource: `${baseURL}/mcp`,
        scopes: ["openid", "profile", "email", "offline_access"],
        // Keep per-adapter seeding so isolated D1 snapshots/environments always seed oauthResource reliably.
        resourceSeedScope: "adapter",
        // Keep DCR enabled as the backward-compatible fallback while preferring CIMD.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",
        postLogin: {
          page: "/consent",
          consentReferenceId: ({ session }) =>
            typeof session.activeOrganizationId === "string"
              ? session.activeOrganizationId
              : undefined,
          shouldRedirect: ({ session }) => !session.activeOrganizationId,
        },
        customAccessTokenClaims: async ({ user, referenceId }) => {
          if (!user) {
            return {};
          }
          if (referenceId) {
            const verified = await verifyCallerFromD1(db, user.id, referenceId);
            return verified ? { org_id: verified.orgId } : {};
          }
          const orgId = await findFirstOrganizationIdForUser(db, user.id);
          return orgId ? { org_id: orgId } : {};
        },
      }),
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
      organization({
        // Restrict tenant roles strictly to "admin" and "member" (no "owner" role).
        creatorRole: "admin",
        roles: {
          admin: adminAc,
          member: memberAc,
        },
        allowUserToCreateOrganization: true,
        requireEmailVerificationOnInvitation: true,
      }),
    ],
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (
          ctx.path !== "/oauth2/authorize" &&
          ctx.path !== "/oauth2/consent"
        ) {
          return;
        }

        const session = await getSessionFromCtx(ctx);
        if (!session?.session?.id || !session.user?.id) {
          return;
        }

        const currentActiveOrgId =
          typeof session.session.activeOrganizationId === "string" &&
          session.session.activeOrganizationId.trim().length > 0
            ? session.session.activeOrganizationId.trim()
            : null;

        if (currentActiveOrgId) {
          const verified = await verifyCallerFromD1(
            db,
            session.user.id,
            currentActiveOrgId,
          );
          if (verified) {
            return;
          }
        }

        const repairedOrgId = await ensureUserInitialCompany(db, {
          id: session.user.id,
          name: session.user.name,
          email: session.user.email,
        });

        await db
          .prepare(
            'UPDATE "session" SET "activeOrganizationId" = ?, "updatedAt" = ? WHERE "id" = ? AND "userId" = ?',
          )
          .bind(
            repairedOrgId,
            new Date().toISOString(),
            session.session.id,
            session.user.id,
          )
          .run();

        ctx.context.session = {
          ...session,
          session: {
            ...session.session,
            activeOrganizationId: repairedOrgId,
          },
        };
      }),
    },
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            await ensureUserInitialCompany(
              db,
              {
                id: user.id,
                name: user.name,
                email: user.email,
              },
              signUpCompanyNameStorage.getStore(),
            );
          },
        },
      },
      session: {
        create: {
          before: async (session) => {
            let activeOrgId =
              typeof session.activeOrganizationId === "string" &&
              session.activeOrganizationId.length > 0
                ? session.activeOrganizationId
                : null;

            if (activeOrgId) {
              const verified = await verifyCallerFromD1(
                db,
                session.userId,
                activeOrgId,
              );
              if (!verified) {
                activeOrgId = null;
              }
            }

            if (!activeOrgId) {
              const userRow = await db
                .prepare(
                  'SELECT "id", "name", "email" FROM "user" WHERE "id" = ? LIMIT 1',
                )
                .bind(session.userId)
                .first<{ id: string; name: string; email: string }>();

              if (userRow) {
                activeOrgId = await ensureUserInitialCompany(
                  db,
                  userRow,
                  signUpCompanyNameStorage.getStore(),
                );
              }
            }

            return {
              data: {
                ...session,
                activeOrganizationId: activeOrgId,
              },
            };
          },
        },
        delete: {
          before: async (session) => {
            if (!session?.id) {
              return;
            }
            await db
              .prepare('DELETE FROM "oauthRefreshToken" WHERE "sessionId" = ?')
              .bind(session.id)
              .run();
          },
        },
      },
    },
  });
}

async function extractSignUpCompanyName(
  request: Request,
): Promise<string | undefined> {
  const contentType =
    request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ??
    "";

  if (contentType === "application/x-www-form-urlencoded") {
    const params = new URLSearchParams(await request.clone().text());
    return normalizeCompanyName(params.get("companyName"));
  }

  if (contentType === "application/json" || contentType === "") {
    const parsed = await request
      .clone()
      .json()
      .catch(() => null);
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      "companyName" in parsed
    ) {
      return normalizeCompanyName(
        (parsed as { companyName?: unknown }).companyName,
      );
    }
  }

  return undefined;
}

/** Validates optional `companyName` on `POST /api/auth/sign-up/email` before Better Auth initializes D1. */
export async function parseSignUpCompanyName(
  request: Request,
): Promise<
  | { ok: true; companyName: string | undefined }
  | { ok: false; response: Response }
> {
  const pathname = new URL(request.url).pathname;
  if (request.method !== "POST" || pathname !== "/api/auth/sign-up/email") {
    return { ok: true, companyName: undefined };
  }

  try {
    return { ok: true, companyName: await extractSignUpCompanyName(request) };
  } catch (error) {
    if (error instanceof InvalidCompanyNameError) {
      return {
        ok: false,
        response: Response.json(
          {
            code: "INVALID_COMPANY_NAME",
            message: error.message,
          },
          { status: 400 },
        ),
      };
    }
    throw error;
  }
}

/** Dispatches Better Auth HTTP requests while binding optional validated `companyName` per request. */
export async function handleBetterAuthRequest(
  request: Request,
  auth: ReturnType<typeof createAuth>,
  companyName?: string,
): Promise<Response> {
  if (companyName !== undefined) {
    return signUpCompanyNameStorage.run(companyName, () =>
      auth.handler(request),
    );
  }

  return auth.handler(request);
}
