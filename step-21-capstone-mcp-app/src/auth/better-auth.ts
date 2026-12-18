import { passwordHooks } from "./password-rpc";
import { AsyncLocalStorage } from "node:async_hooks";
import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import { betterAuth } from "better-auth";
import { createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { getOrgAdapter } from "better-auth/plugins/organization";
import { adminAc, memberAc } from "better-auth/plugins/organization/access";
import type { RuntimeAuthEnv } from "../env";
import {
  TENANT_ROLES,
  type TenantContext,
  type TenantRole,
  type TenantTier,
  isTenantRole,
  isTenantTier,
} from "../tenant/helpers";
import { createCimdMetadataFetch } from "./cimd-fetch";

export { TENANT_ROLES, type TenantRole };

export const MIN_AUTH_SECRET_LENGTH = 32;
export const PLACEHOLDER_AUTH_SECRET =
  "replace-with-a-random-32-plus-character-secret-value";
export const MAX_COMPANY_NAME_LENGTH = 80;

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const signUpCompanyNameStorage = new AsyncLocalStorage<string | undefined>();

export const ORG_PLUGIN_OPTIONS = {
  // Restrict tenant roles strictly to "admin" and "member" (no "owner" role).
  creatorRole: "admin" as const,
  roles: {
    admin: adminAc,
    member: memberAc,
  },
  allowUserToCreateOrganization: true,
  requireEmailVerificationOnInvitation: true,
};

export interface VerifiedCaller {
  userId: string;
  membershipId: string;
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
  tier: TenantTier;
}

export class InvitationError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "InvitationError";
    this.status = status;
  }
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
  deliverVerification?: (email: string, link: string) => Promise<void>;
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
    return new URL(request.url).origin.trim();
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

  return parsed.origin.trim();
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
        'INSERT INTO "tenants" ("org_id", "tier", "db_binding", "created_at", "updated_at") VALUES (?, ?, ?, ?, ?)',
      )
      .bind(orgId, "shared", "HYPERDRIVE", nowIso, nowIso),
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
              m."id" AS membershipId,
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
      membershipId: string;
      memberRole: string;
    }>();

  if (!row || !row.membershipId?.trim() || !isTenantRole(row.memberRole)) {
    return null;
  }

  return {
    userId: row.userId,
    membershipId: row.membershipId,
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

/** Fetches a user's companies and isolation tiers for display on the consent screen and list_my_companies. */
export async function listUserCompaniesFromD1(
  db: D1Database,
  userId: string,
): Promise<UserCompanySummary[]> {
  const result = await db
    .prepare(
      `SELECT o."id" AS id,
              o."name" AS name,
              o."slug" AS slug,
              m."role" AS role,
              COALESCE(t."tier", 'shared') AS tier
       FROM "member" m
       INNER JOIN "organization" o ON o."id" = m."organizationId"
       LEFT JOIN "tenants" t ON t."org_id" = o."id"
       WHERE m."userId" = ?
       ORDER BY m."createdAt" ASC`,
    )
    .bind(userId)
    .all<{
      id: string;
      name: string;
      slug: string;
      role: string;
      tier: string;
    }>();

  return result.results
    .filter(
      (row): row is typeof row & { role: TenantRole; tier: TenantTier } =>
        isTenantRole(row.role) && isTenantTier(row.tier),
    )
    .map((row) => ({
      id: row.id,
      name: row.name,
      slug: row.slug,
      role: row.role,
      tier: row.tier,
    }));
}

export interface CompanyInvitationRecord {
  id: string;
  organizationId: string;
  organizationName: string;
  email: string;
  role: TenantRole;
  status: string;
  expiresAt: string;
}

async function createOrgAdapter(env: Env, baseURL: string) {
  const auth = createAuth(env, baseURL);
  const authCtx = await auth.$context;
  // Narrow concrete PluginContext<Options> to Better Auth's generic AuthContext expected by getOrgAdapter.
  return getOrgAdapter(
    authCtx as unknown as Parameters<typeof getOrgAdapter>[0],
    ORG_PLUGIN_OPTIONS,
  );
}

/** Creates a pending organization invitation through Better Auth's organization adapter (sends no email). */
export async function createCompanyInvitation(
  env: Env,
  baseURL: string,
  tenant: Pick<TenantContext, "orgId" | "orgName" | "userId" | "name" | "email" | "emailVerified">,
  input: { email: string; role: TenantRole },
): Promise<CompanyInvitationRecord> {
  const targetEmail = input.email.trim().toLowerCase();
  const orgAdapter = await createOrgAdapter(env, baseURL);

  const existingMember = await orgAdapter.findMemberByEmail({
    email: targetEmail,
    organizationId: tenant.orgId,
  });
  if (existingMember) {
    throw new InvitationError(
      409,
      `"${targetEmail}" is already a member of "${tenant.orgName}".`,
    );
  }

  const pendingInvites = await orgAdapter.findPendingInvitation({
    email: targetEmail,
    organizationId: tenant.orgId,
  });
  const activePending = pendingInvites.find(
    (inv) => new Date(inv.expiresAt).getTime() > Date.now(),
  );
  if (activePending) {
    throw new InvitationError(
      409,
      `A pending invitation already exists for "${targetEmail}" in "${tenant.orgName}".`,
    );
  }

  const now = new Date();
  const created = await orgAdapter.createInvitation({
    invitation: {
      email: targetEmail,
      role: input.role,
      organizationId: tenant.orgId,
      teamIds: [],
    },
    user: {
      id: tenant.userId,
      name: tenant.name,
      email: tenant.email,
      emailVerified: tenant.emailVerified,
      createdAt: now,
      updatedAt: now,
    },
  });

  return {
    id: created.id,
    organizationId: created.organizationId,
    organizationName: tenant.orgName,
    email: created.email,
    role: isTenantRole(created.role) ? created.role : input.role,
    status: created.status,
    expiresAt: new Date(created.expiresAt).toISOString(),
  };
}

/** Removes a member from the caller's company through Better Auth's adapter so their next MCP call fails immediately. */
export async function removeCompanyMemberByEmail(
  env: Env,
  baseURL: string,
  tenant: Pick<TenantContext, "orgId" | "orgName" | "userId">,
  targetEmail: string,
  expectedMembershipId?: string,
): Promise<{
  removedUserId: string;
  removedName: string;
  removedEmail: string;
  removedRole: TenantRole;
}> {
  const normalizedEmail = targetEmail.trim().toLowerCase();
  const orgAdapter = await createOrgAdapter(env, baseURL);

  const targetMember = await orgAdapter.findMemberByEmail({
    email: normalizedEmail,
    organizationId: tenant.orgId,
  });
  if (!targetMember) {
    throw new InvitationError(
      404,
      `Member "${normalizedEmail}" was not found in "${tenant.orgName}".`,
    );
  }
  if (
    expectedMembershipId !== undefined &&
    targetMember.id !== expectedMembershipId
  ) {
    throw new InvitationError(
      409,
      `Membership for "${normalizedEmail}" changed after confirmation was requested. Request a fresh confirmation for the current membership.`,
    );
  }

  const removedRole = isTenantRole(targetMember.role)
    ? targetMember.role
    : "member";

  const deleteRes = await env.AUTH_DB.prepare(
    `DELETE FROM "member"
     WHERE "id" = ? AND "organizationId" = ?
       AND (
         "role" <> 'admin'
         OR (SELECT COUNT(*) FROM "member" WHERE "organizationId" = ? AND "role" = 'admin') > 1
       )`,
  )
    .bind(targetMember.id, tenant.orgId, tenant.orgId)
    .run();

  if ((deleteRes.meta.changes ?? 0) === 0) {
    const stillExists = await env.AUTH_DB.prepare(
      'SELECT "role" FROM "member" WHERE "id" = ? AND "organizationId" = ? LIMIT 1',
    )
      .bind(targetMember.id, tenant.orgId)
      .first<{ role: string }>();

    if (stillExists?.role === "admin") {
      throw new InvitationError(
        400,
        `Cannot remove "${normalizedEmail}" because they are the only remaining admin in "${tenant.orgName}".`,
      );
    }
    throw new InvitationError(
      404,
      `Member "${normalizedEmail}" was not found in "${tenant.orgName}".`,
    );
  }

  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(
      'UPDATE "session" SET "activeOrganizationId" = NULL WHERE "userId" = ? AND "activeOrganizationId" = ?',
    ).bind(targetMember.userId, tenant.orgId),
    env.AUTH_DB.prepare(
      'DELETE FROM "oauthRefreshToken" WHERE "userId" = ? AND "referenceId" = ?',
    ).bind(targetMember.userId, tenant.orgId),
  ]);

  return {
    removedUserId: targetMember.userId,
    removedName: targetMember.user.name,
    removedEmail: targetMember.user.email,
    removedRole,
  };
}

export async function ownsVerifiedEmail(db:D1Database,user:{id:string;email:string;emailVerified:boolean}) {
  return user.emailVerified===true && Boolean(await db.prepare(
    'SELECT 1 FROM "user" WHERE id=? AND lower(email)=lower(?) AND "emailVerified"=1'
  ).bind(user.id,user.email).first());
}

/** Lists pending, unexpired invitations matching the signed-in user's email address. */
export async function listPendingInvitationsForEmail(
  db: D1Database,
  user:{id:string;email:string;emailVerified:boolean},
): Promise<CompanyInvitationRecord[]> {
  if (!await ownsVerifiedEmail(db,user)) return [];
  const email=user.email;
  const result = await db
    .prepare(
      `SELECT i."id" AS id,
              i."organizationId" AS organizationId,
              o."name" AS organizationName,
              i."email" AS email,
              i."role" AS role,
              i."status" AS status,
              i."expiresAt" AS expiresAt
       FROM "invitation" i
       INNER JOIN "organization" o ON o."id" = i."organizationId"
       WHERE LOWER(i."email") = LOWER(?) AND i."status" = 'pending'
       ORDER BY i."createdAt" DESC`,
    )
    .bind(email.trim())
    .all<{
      id: string;
      organizationId: string;
      organizationName: string;
      email: string;
      role: string | null;
      status: string;
      expiresAt: string | number;
    }>();

  const now = Date.now();
  return result.results
    .filter((row) => {
      const expiresMs = parseD1TimestampMs(row.expiresAt);
      return Number.isFinite(expiresMs) && expiresMs > now;
    })
    .map((row) => ({
      id: row.id,
      organizationId: row.organizationId,
      organizationName: row.organizationName,
      email: row.email,
      role: isTenantRole(row.role) ? row.role : "member",
      status: row.status,
      expiresAt: new Date(parseD1TimestampMs(row.expiresAt)).toISOString(),
    }));
}

/** Looks up one invitation scoped strictly to the signed-in user's email (prevents IDOR details leaks). */
export async function findInvitationDetailsForEmail(
  db: D1Database,
  invitationId: string,
  user:{id:string;email:string;emailVerified:boolean},
): Promise<CompanyInvitationRecord | null> {
  if (!await ownsVerifiedEmail(db,user)) return null;
  const userEmail=user.email;
  const row = await db
    .prepare(
      `SELECT i."id" AS id,
              i."organizationId" AS organizationId,
              o."name" AS organizationName,
              i."email" AS email,
              i."role" AS role,
              i."status" AS status,
              i."expiresAt" AS expiresAt
       FROM "invitation" i
       INNER JOIN "organization" o ON o."id" = i."organizationId"
       WHERE i."id" = ? AND LOWER(i."email") = LOWER(?)
       LIMIT 1`,
    )
    .bind(invitationId.trim(), userEmail.trim())
    .first<{
      id: string;
      organizationId: string;
      organizationName: string;
      email: string;
      role: string | null;
      status: string;
      expiresAt: string | number;
    }>();

  if (!row) {
    return null;
  }

  return {
    id: row.id,
    organizationId: row.organizationId,
    organizationName: row.organizationName,
    email: row.email,
    role: isTenantRole(row.role) ? row.role : "member",
    status: row.status,
    expiresAt: new Date(parseD1TimestampMs(row.expiresAt)).toISOString(),
  };
}

/**
 * Accepts a pending invitation for a signed-in user ONLY when `user.emailVerified === true`
 * and the signed-in user's email matches the invitation email (case-insensitively).
 * Checks email match first (returning generic 404 on mismatch) and commits atomically via D1 batch.
 */
export async function acceptCompanyInvitationForUser(
  env: Env,
  baseURL: string,
  invitationId: string,
  user: { id: string; email: string; emailVerified: boolean },
  sessionId?: string,
): Promise<{ organizationId: string; organizationName: string; role: TenantRole }> {
  const trimmedId = invitationId.trim();
  if (!trimmedId) {
    throw new InvitationError(400, "Invitation ID is required.");
  }

  if (!await ownsVerifiedEmail(env.AUTH_DB,user)) {
    throw new InvitationError(
      403,
      "Your email address must be verified before accepting a company invitation.",
    );
  }

  const orgAdapter = await createOrgAdapter(env, baseURL);

  const invitation = await orgAdapter.findInvitationById(trimmedId);
  if (
    !invitation ||
    user.email.trim().toLowerCase() !== invitation.email.trim().toLowerCase()
  ) {
    throw new InvitationError(404, "Invitation was not found.");
  }

  if (invitation.status !== "pending") {
    throw new InvitationError(
      409,
      `Invitation is already ${invitation.status}.`,
    );
  }

  if (new Date(invitation.expiresAt).getTime() <= Date.now()) {
    throw new InvitationError(410, "This invitation has expired.");
  }

  const org = await orgAdapter.findOrganizationById(invitation.organizationId);
  if (!org) {
    throw new InvitationError(404, "Invited company no longer exists.");
  }

  const assignedRole: TenantRole = isTenantRole(invitation.role)
    ? invitation.role
    : "member";
  const nowIso = new Date().toISOString();
  const joinedId = crypto.randomUUID();
  const normalizedUserEmail = user.email.trim();

  const statements: D1PreparedStatement[] = [
    env.AUTH_DB.prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
       SELECT ?, ?, ?, ?, ?
       WHERE EXISTS (
         SELECT 1 FROM "invitation"
         WHERE "id" = ? AND "status" = 'pending' AND LOWER("email") = LOWER(?) AND julianday("expiresAt") > julianday('now')
       )
       AND NOT EXISTS (
         SELECT 1 FROM "member"
         WHERE "organizationId" = ? AND "userId" = ?
       )`,
    ).bind(
      joinedId,
      invitation.organizationId,
      user.id,
      assignedRole,
      nowIso,
      invitation.id,
      normalizedUserEmail,
      invitation.organizationId,
      user.id,
    ),
    env.AUTH_DB.prepare(
      `UPDATE "invitation"
       SET "status" = 'accepted'
       WHERE EXISTS (SELECT 1 FROM "member" WHERE id=?) AND "id" = ? AND "status" = 'pending' AND LOWER("email") = LOWER(?) AND julianday("expiresAt") > julianday('now')`,
    ).bind(joinedId, invitation.id, normalizedUserEmail),
  ];

  if (sessionId) {
    statements.push(
      env.AUTH_DB.prepare(
        'UPDATE "session" SET "activeOrganizationId" = ?, "updatedAt" = ? WHERE "id" = ? AND "userId" = ? AND EXISTS (SELECT 1 FROM "member" WHERE id=?)',
      ).bind(invitation.organizationId, nowIso, sessionId, user.id, joinedId),
    );
  }

  const batchResults = await env.AUTH_DB.batch(statements);
  if ((batchResults[1]?.meta.changes ?? 0) !== 1) {
    throw new InvitationError(409, "Invitation was already processed.");
  }

  return {
    organizationId: invitation.organizationId,
    organizationName: org.name,
    role: assignedRole,
  };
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
export function requiresVerifiedInventoryUser(env: Pick<Env,"QUEUE_NAME_PREFIX">) {
  return !["learn-mcp-step-21-dev","learn-mcp-step-21-test"].includes(env.QUEUE_NAME_PREFIX);
}

export function createAuth(
  env: Env,
  baseURL: string,
  options: CreateAuthOptions = {},
) {
  const secret = requireAuthSecret(env);
  if (!env.AUTH_DB) {
    throw new AuthConfigError(
      "D1 binding AUTH_DB is not configured. Add AUTH_DB in cloudflare.config.ts.",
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
    emailVerification: {
      sendOnSignUp: false,
      autoSignInAfterVerification: false,
      expiresIn: 900,
      async sendVerificationEmail({user,url}) {
        if (!options.deliverVerification) throw new Error("Delivery unavailable");
        await options.deliverVerification(user.email,url);
      },
    },
    emailAndPassword: {
      password: passwordHooks(env),
      enabled: true,
      requireEmailVerification: false,
    },
    plugins: [
      jwt(),
      mcp({
        loginPage: "/login",
        consentPage: "/consent",
        resource: `${baseURL}/mcp`,
        // Step 18: least-privilege tool scopes (read/write/admin) alongside the
        // OIDC identity scopes. Non-OIDC scopes are advertised in the Protected
        // Resource Metadata document, so MCP clients discover and request them
        // at authorize time; the per-tool check itself lives in src/security/scopes.ts.
        scopes: [
          "openid",
          "profile",
          "email",
          "offline_access",
          "stockroom:read",
          "stockroom:write",
          "stockroom:admin",
        ],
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
          if (requiresVerifiedInventoryUser(env) && !await ownsVerifiedEmail(db, user)) return {};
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
        ...ORG_PLUGIN_OPTIONS,
        organizationHooks: {
          afterCreateOrganization: async ({ organization: createdOrg }) => {
            const nowIso = new Date().toISOString();
            await db
              .prepare(
                'INSERT INTO "tenants" ("org_id", "tier", "db_binding", "created_at", "updated_at") VALUES (?, ?, ?, ?, ?) ON CONFLICT("org_id") DO NOTHING',
              )
              .bind(createdOrg.id, "shared", "HYPERDRIVE", nowIso, nowIso)
              .run();
          },
        },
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
