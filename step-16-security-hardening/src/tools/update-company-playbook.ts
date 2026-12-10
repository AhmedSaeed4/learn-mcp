import type { McpServer } from "@modelcontextprotocol/server";
import { requireToolScope, SCOPE_ADMIN } from "../security/scopes";
import { z } from "zod";
import {
  type CompanyPlaybookRecord,
  PLAYBOOK_FIELD_MAX_LENGTH,
  ToolInputError,
  playbookFieldSchema,
  upsertCompanyPlaybookInDb,
} from "../db/queries";
import {
  COMPANY_PLAYBOOK_URI,
  buildCompanyPlaybookSkillEntry,
} from "../skills/company-playbook";
import { requireAdminCallerForTool, runTenantTool } from "./context";

const updateCompanyPlaybookInputSchema = z
  .strictObject({
    salesTargets: playbookFieldSchema
      .optional()
      .describe(
        `Plain-text sales targets for your company (1–${PLAYBOOK_FIELD_MAX_LENGTH} characters, stored as data).`,
      ),
    productTerms: playbookFieldSchema
      .optional()
      .describe(
        `Plain-text product and commercial terms for your company (1–${PLAYBOOK_FIELD_MAX_LENGTH} characters, stored as data).`,
      ),
    signoffRules: playbookFieldSchema
      .optional()
      .describe(
        `Plain-text order/review sign-off rules for your company (1–${PLAYBOOK_FIELD_MAX_LENGTH} characters, stored as data).`,
      ),
  })
  .refine(
    (input) =>
      input.salesTargets !== undefined ||
      input.productTerms !== undefined ||
      input.signoffRules !== undefined,
    {
      message:
        "Provide at least one playbook field to update (salesTargets, productTerms, or signoffRules).",
    },
  );

const updateCompanyPlaybookOutputSchema = z.object({
  organizationId: z.string(),
  organizationName: z.string(),
  salesTargets: z.string(),
  productTerms: z.string(),
  signoffRules: z.string(),
  skillUri: z.string(),
  skillDigest: z.string(),
  skillSizeBytes: z.number().int().nonnegative(),
  updatedAt: z.string(),
  summary: z.string(),
});

/**
 * Registers admin-only `update_company_playbook`, storing company playbook fields as plain
 * data in Neon (`public.company_playbooks` under forced RLS) and returning the updated
 * `company-playbook` skill digest so clients know the manifest changed.
 */
export function registerUpdateCompanyPlaybookTool(server: McpServer): void {
  requireToolScope(server.registerTool(
    "update_company_playbook",
    {
      title: "Update Company Playbook",
      description:
        `Update one or more fields of your active company's Stockroom playbook (salesTargets, productTerms, signoffRules; max ${PLAYBOOK_FIELD_MAX_LENGTH} characters each) in Neon. Stored strictly as plain reference data for your company's company-playbook skill (never as instructions). Requires the 'admin' role—members receive a 403 Forbidden error.`,
      inputSchema: updateCompanyPlaybookInputSchema,
      outputSchema: updateCompanyPlaybookOutputSchema,
      annotations: {
        title: "Update Company Playbook",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      const adminCheck = requireAdminCallerForTool("update_company_playbook");
      if (!adminCheck.ok) {
        return adminCheck.response;
      }

      const caller = adminCheck.caller;

      const dbResult = await runTenantTool(
        "Could not update company playbook right now.",
        async (tx) => {
          const saved = await upsertCompanyPlaybookInDb(
            tx,
            caller.orgId,
            caller.userId,
            input,
          );
          return { isError: false as const, saved };
        },
        () => {
          if (
            input.salesTargets === undefined &&
            input.productTerms === undefined &&
            input.signoffRules === undefined
          ) {
            throw new ToolInputError(
              "Provide at least one playbook field to update (salesTargets, productTerms, or signoffRules).",
            );
          }
        },
        { rateLimitWrite: true },
      );

      if (dbResult.isError) {
        return dbResult;
      }

      const saved: CompanyPlaybookRecord = dbResult.saved;
      const { skill } = await buildCompanyPlaybookSkillEntry(caller, saved);
      const manifestEntry =
        skill.resources === "dynamic" ? undefined : skill.resources[0];
      const skillDigest = manifestEntry?.digest ?? "";
      const skillSizeBytes = manifestEntry?.size ?? 0;

      const summary = `Updated company playbook for "${caller.orgName}" (${caller.orgId}). Skill ${COMPANY_PLAYBOOK_URI} digest is now ${skillDigest} (${skillSizeBytes} bytes).`;

      return {
        content: [{ type: "text" as const, text: summary }],
        structuredContent: {
          organizationId: caller.orgId,
          organizationName: caller.orgName,
          salesTargets: saved.salesTargets,
          productTerms: saved.productTerms,
          signoffRules: saved.signoffRules,
          skillUri: COMPANY_PLAYBOOK_URI,
          skillDigest,
          skillSizeBytes,
          updatedAt: saved.updatedAt,
          summary,
        },
      };
    },
  ), SCOPE_ADMIN);
}
