import {
  type Resource,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/server";
import {
  type Skill,
  type SkillReadResult,
  type SkillSource,
  SkillsExtension,
} from "@modelcontextprotocol/server/ext/skills";
import { sanitizeDbError } from "../db/client";
import { getCompanyPlaybookFromDb } from "../db/queries";
import {
  SCOPE_READ,
  getPropsScopes,
  hasScope,
} from "../security/scopes";
import {
  getRuntimeEnvFromMcpContext,
  requireTenantContext,
} from "../tenant/context";
import { type TenantContext, tenantLogPrefix } from "../tenant/helpers";
import { withTenantDb } from "../tenant/router";
import {
  COMPANY_PLAYBOOK_URI,
  buildCompanyPlaybookSkillEntry,
} from "./company-playbook";
import {
  MONTHLY_SALES_REVIEW_FILES,
  MONTHLY_SALES_REVIEW_URI,
  MONTHLY_SALES_REVIEW_WIDGET_GUIDE_URI,
  getMonthlySalesReviewSkillEntry,
} from "./monthly-sales-review";

export const COMPANY_PLAYBOOK_LOAD_ERROR_MESSAGE =
  "Could not load your company playbook right now.";

function canonicalizeUri(rawUri: string): string | null {
  try {
    return new URL(rawUri).href;
  } catch {
    return null;
  }
}

/**
 * Step 16 (L4): the per-company playbook is tenant data like any read tool,
 * so direct get/read of it requires the `stockroom:read` token scope. The
 * SkillsExtension has no scope-challenge option, so the guard is manual here
 * against the props scopes the index layer attached to the verified context
 * (dispatch fails closed before this point when scopes are unavailable).
 */
function hasPlaybookReadScope(): boolean {
  return hasScope(getPropsScopes() ?? [], SCOPE_READ);
}

function requirePlaybookReadScope(): void {
  if (!hasPlaybookReadScope()) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `insufficient_scope: the company playbook requires the "${SCOPE_READ}" OAuth scope.`,
      { reason: "insufficient_scope", requiredScope: SCOPE_READ },
    );
  }
}

function requireAuthenticatedTenantForSkills(): TenantContext {
  const auth = requireTenantContext();
  if (!auth.ok) {
    throw new ProtocolError(ProtocolErrorCode.InvalidRequest, auth.message);
  }
  return auth.tenant;
}

async function loadCallerCompanyPlaybook(tenant: TenantContext): Promise<{
  skill: Skill;
  markdown: string;
}> {
  const runtimeEnv = getRuntimeEnvFromMcpContext();
  try {
    const record = await withTenantDb(runtimeEnv, tenant, (tx) =>
      getCompanyPlaybookFromDb(tx, tenant.orgId),
    );
    return await buildCompanyPlaybookSkillEntry(tenant, record);
  } catch (error) {
    console.error(
      `${tenantLogPrefix(tenant)} [skills:company-playbook] Failed to load playbook: ${sanitizeDbError(error)}`,
    );
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      COMPANY_PLAYBOOK_LOAD_ERROR_MESSAGE,
    );
  }
}

/**
 * Loads both shared and caller-private skills sorted deterministically by URI.
 * If the per-company playbook query fails, degrades gracefully to the shared skill so
 * `skills/list` and `resources/list` (including `ui://` widgets) remain available.
 */
async function loadOrderedCallerSkills(tenant: TenantContext): Promise<Skill[]> {
  const [sharedSkill, companyPlaybook] = await Promise.all([
    getMonthlySalesReviewSkillEntry(),
    loadCallerCompanyPlaybook(tenant).catch(() => null),
  ]);
  const skills = companyPlaybook
    ? [sharedSkill, companyPlaybook.skill]
    : [sharedSkill];
  return skills.sort((a, b) => (a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0));
}

/**
 * Unified `SkillSource` combining Stockroom's shared `monthly-sales-review` skill with the
 * authenticated caller's private per-company `company-playbook` skill from Neon.
 *
 * Served through one `SkillsExtension` with explicit `cacheHint: { ttlMs: 0, cacheScope: "private" }`
 * so `skills/list`, `skills/get`, and `resources/read` never leak one company's playbook through
 * a shared cache.
 */
export function createStockroomSkillsExtension(): SkillsExtension {
  const source: SkillSource = {
    async list({ cursor }) {
      const tenant = requireAuthenticatedTenantForSkills();
      if (cursor !== undefined) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          "Invalid pagination cursor.",
        );
      }

      const skills = await loadOrderedCallerSkills(tenant);
      // Without the read scope the playbook entry is not listed at all.
      return {
        skills: hasPlaybookReadScope()
          ? skills
          : skills.filter((s) => s.uri !== COMPANY_PLAYBOOK_URI),
      };
    },

    async get(uri) {
      const tenant = requireAuthenticatedTenantForSkills();
      const canonical = canonicalizeUri(uri);
      if (!canonical) {
        return undefined;
      }
      if (canonical === MONTHLY_SALES_REVIEW_URI) {
        return getMonthlySalesReviewSkillEntry();
      }
      if (canonical === COMPANY_PLAYBOOK_URI) {
        requirePlaybookReadScope();
        const companyPlaybook = await loadCallerCompanyPlaybook(tenant);
        return companyPlaybook.skill;
      }
      return undefined;
    },

    async read(uri): Promise<SkillReadResult | undefined> {
      const tenant = requireAuthenticatedTenantForSkills();
      const canonical = canonicalizeUri(uri);
      if (!canonical) {
        return undefined;
      }
      if (canonical === MONTHLY_SALES_REVIEW_URI) {
        return {
          text: MONTHLY_SALES_REVIEW_FILES["SKILL.md"],
          mimeType: "text/markdown",
        };
      }
      if (canonical === MONTHLY_SALES_REVIEW_WIDGET_GUIDE_URI) {
        return {
          text: MONTHLY_SALES_REVIEW_FILES["references/widget-guide.md"],
          mimeType: "text/markdown",
        };
      }
      if (canonical === COMPANY_PLAYBOOK_URI) {
        requirePlaybookReadScope();
        const companyPlaybook = await loadCallerCompanyPlaybook(tenant);
        return {
          text: companyPlaybook.markdown,
          mimeType: "text/markdown",
        };
      }
      return undefined;
    },

    async listResources(): Promise<Resource[]> {
      const tenant = requireAuthenticatedTenantForSkills();
      const loaded = await loadOrderedCallerSkills(tenant);
      const skills = hasPlaybookReadScope()
        ? loaded
        : loaded.filter((s) => s.uri !== COMPANY_PLAYBOOK_URI);

      return skills.map((skill) => ({
        uri: skill.uri,
        name: skill.frontmatter.name,
        description: skill.frontmatter.description,
        mimeType: "text/markdown",
        size: skill.resources === "dynamic" ? undefined : skill.resources[0]?.size,
      }));
    },
  };

  return new SkillsExtension({
    source,
    baseUri: "skill://",
    cacheHint: { ttlMs: 0, cacheScope: "private" },
    strict: true,
  });
}
