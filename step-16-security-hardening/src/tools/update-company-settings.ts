import type { McpServer } from "@modelcontextprotocol/server";
import { requireToolScope, SCOPE_ADMIN } from "../security/scopes";
import { z } from "zod";
import { sanitizeDbError } from "../db/client";
import {
  type CompanySettingsRecord,
  ToolInputError,
  currencyCodeSchema,
  fiscalYearStartMonthSchema,
  formatFiscalMonthLabel,
  salesAlertThresholdSchema,
  upsertCompanySettingsInDb,
} from "../db/queries";
import { tenantKey, tenantLogPrefix } from "../tenant/helpers";
import {
  getRuntimeEnv,
  requireAdminCallerForTool,
  runTenantTool,
} from "./context";

const updateCompanySettingsInputSchema = z
  .strictObject({
    currency: currencyCodeSchema
      .optional()
      .describe("3-letter ISO currency code (e.g. 'USD', 'PKR', 'EUR')."),
    fiscalYearStartMonth: fiscalYearStartMonthSchema
      .optional()
      .describe("Fiscal year start month (1 = January through 12 = December)."),
    salesAlertThreshold: salesAlertThresholdSchema
      .optional()
      .describe(
        "Order or revenue alert threshold in company currency (>= 0).",
      ),
  })
  .refine(
    (input) =>
      input.currency !== undefined ||
      input.fiscalYearStartMonth !== undefined ||
      input.salesAlertThreshold !== undefined,
    {
      message:
        "Provide at least one setting to update (currency, fiscalYearStartMonth, or salesAlertThreshold).",
    },
  );

const updateCompanySettingsOutputSchema = z.object({
  organizationId: z.string(),
  organizationName: z.string(),
  currency: z.string(),
  fiscalYearStartMonth: z.number().int().min(1).max(12),
  salesAlertThreshold: z.number().nonnegative(),
  cacheInvalidated: z.boolean(),
  updatedAt: z.string(),
  summary: z.string(),
});

/**
 * Registers admin-only `update_company_settings`, supporting partial updates,
 * committing to Neon with RLS first, and invalidating KV cache only after COMMIT.
 */
export function registerUpdateCompanySettingsTool(server: McpServer): void {
  requireToolScope(server.registerTool(
    "update_company_settings",
    {
      title: "Update Company Settings",
      description:
        "Update one or more numeric/calendar settings for your active company (currency as 3-letter ISO code, fiscalYearStartMonth 1–12, salesAlertThreshold >= 0) in Neon and invalidate the tenant KV cache after commit. Requires the 'admin' role—members receive a 403 Forbidden error. (Use update_company_playbook for qualitative targets, product terms, and sign-off rules.)",
      inputSchema: updateCompanySettingsInputSchema,
      outputSchema: updateCompanySettingsOutputSchema,
      annotations: {
        title: "Update Company Settings",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      const adminCheck = requireAdminCallerForTool("update_company_settings");
      if (!adminCheck.ok) {
        return adminCheck.response;
      }

      const caller = adminCheck.caller;

      const dbResult = await runTenantTool(
        "Could not update company settings right now.",
        async (tx) => {
          const saved = await upsertCompanySettingsInDb(tx, caller.orgId, input);
          return { isError: false as const, saved };
        },
        () => {
          if (
            input.currency === undefined &&
            input.fiscalYearStartMonth === undefined &&
            input.salesAlertThreshold === undefined
          ) {
            throw new ToolInputError(
              "Provide at least one setting to update (currency, fiscalYearStartMonth, or salesAlertThreshold).",
            );
          }
        },
        { rateLimitWrite: true },
      );

      if (dbResult.isError) {
        return dbResult;
      }

      const saved: CompanySettingsRecord = dbResult.saved;

      // Invalidate KV only after withTenantDb has committed so readers never re-cache pre-commit rows.
      let cacheInvalidated = false;
      const kv = getRuntimeEnv().TENANT_KV;
      if (kv) {
        try {
          await kv.delete(tenantKey(caller, "settings"));
          cacheInvalidated = true;
        } catch (cacheDelErr) {
          console.error(
            `${tenantLogPrefix(caller)} [update_company_settings] KV delete failed: ${sanitizeDbError(cacheDelErr)}`,
          );
        }
      }

      const summary = `Updated settings for "${caller.orgName}" (${caller.orgId}): currency ${saved.currency}, fiscal year starts in ${formatFiscalMonthLabel(saved.fiscalYearStartMonth)}, sales alert threshold ${saved.salesAlertThreshold.toLocaleString("en-US")} ${saved.currency}${cacheInvalidated ? " (KV cache cleared)" : ""}.`;

      return {
        content: [{ type: "text", text: summary }],
        structuredContent: {
          organizationId: caller.orgId,
          organizationName: caller.orgName,
          currency: saved.currency,
          fiscalYearStartMonth: saved.fiscalYearStartMonth,
          salesAlertThreshold: saved.salesAlertThreshold,
          cacheInvalidated,
          updatedAt: saved.updatedAt,
          summary,
        },
      };
    },
  ), SCOPE_ADMIN);
}
