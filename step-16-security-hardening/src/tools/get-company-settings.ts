import type { McpServer } from "@modelcontextprotocol/server";
import { requireToolScope, SCOPE_READ } from "../security/scopes";
import { z } from "zod";
import { sanitizeDbError } from "../db/client";
import {
  DEFAULT_COMPANY_SETTINGS,
  companySettingsValuesSchema,
  formatFiscalMonthLabel,
  getCompanySettingsFromDb,
} from "../db/queries";
import { tenantKey, tenantLogPrefix } from "../tenant/helpers";
import {
  getRuntimeEnv,
  requireReadCallerForTool,
  runTenantTool,
} from "./context";

const SETTINGS_CACHE_TTL_SECONDS = 60;

const getCompanySettingsInputSchema = z.strictObject({});

const getCompanySettingsOutputSchema = z.object({
  organizationId: z.string(),
  organizationName: z.string(),
  currency: z.string(),
  fiscalYearStartMonth: z.number().int().min(1).max(12),
  salesAlertThreshold: z.number().nonnegative(),
  source: z.enum(["cache", "database", "default"]),
  updatedAt: z.string().nullable(),
  summary: z.string(),
});

const cachedCompanySettingsSchema = companySettingsValuesSchema.extend({
  organizationId: z.string(),
  updatedAt: z.string().nullable(),
});

function formatSettingsSummary(
  orgName: string,
  orgId: string,
  source: "cache" | "database" | "default",
  values: {
    currency: string;
    fiscalYearStartMonth: number;
    salesAlertThreshold: number;
  },
): string {
  const sourceNote =
    source === "default"
      ? "Using Stockroom defaults (not yet customized by an admin)"
      : `Loaded from ${source === "cache" ? "Workers KV cache" : "Neon Postgres"}`;
  return `Settings for "${orgName}" (${orgId}) — ${sourceNote}: currency ${values.currency}, fiscal year starts in ${formatFiscalMonthLabel(values.fiscalYearStartMonth)}, sales alert threshold ${values.salesAlertThreshold.toLocaleString("en-US")} ${values.currency}.`;
}

/**
 * Registers `get_company_settings`, reading from KV cache (`org:<orgId>:settings`) BEFORE
 * opening any Neon database transaction, with a 60s TTL on cache population.
 */
export function registerGetCompanySettingsTool(server: McpServer): void {
  requireToolScope(server.registerTool(
    "get_company_settings",
    {
      title: "Get Company Settings",
      description:
        "Return your active company's Stockroom settings (currency, fiscalYearStartMonth, salesAlertThreshold), reading from tenant-scoped Workers KV cache or your company's Neon database with defaults if not yet configured. Available to all signed-in company members.",
      inputSchema: getCompanySettingsInputSchema,
      outputSchema: getCompanySettingsOutputSchema,
      annotations: {
        title: "Get Company Settings",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const authResult = await requireReadCallerForTool();
      if (!authResult.ok) {
        return authResult.response;
      }

      const caller = authResult.caller;
      const kv = getRuntimeEnv().TENANT_KV;
      const cacheKey = tenantKey(caller, "settings");

      if (kv) {
        try {
          const rawCached = await kv.get(cacheKey, "json");
          const parsed = cachedCompanySettingsSchema.safeParse(rawCached);
          if (parsed.success && parsed.data.organizationId === caller.orgId) {
            const summary = formatSettingsSummary(
              caller.orgName,
              caller.orgId,
              "cache",
              parsed.data,
            );
            return {
              content: [{ type: "text" as const, text: summary }],
              structuredContent: {
                organizationId: caller.orgId,
                organizationName: caller.orgName,
                currency: parsed.data.currency,
                fiscalYearStartMonth: parsed.data.fiscalYearStartMonth,
                salesAlertThreshold: parsed.data.salesAlertThreshold,
                source: "cache" as const,
                updatedAt: parsed.data.updatedAt,
                summary,
              },
            };
          }
        } catch (cacheReadErr) {
          console.error(
            `${tenantLogPrefix(caller)} [get_company_settings] KV read failed: ${sanitizeDbError(cacheReadErr)}`,
          );
        }
      }

      return runTenantTool(
        "Could not load company settings right now.",
        async (tx) => {
          const dbRecord = await getCompanySettingsFromDb(tx, caller.orgId);
          const source = dbRecord ? ("database" as const) : ("default" as const);
          const values = dbRecord ?? {
            ...DEFAULT_COMPANY_SETTINGS,
            updatedAt: null,
          };

          if (kv && dbRecord) {
            try {
              await kv.put(
                cacheKey,
                JSON.stringify({
                  organizationId: caller.orgId,
                  currency: dbRecord.currency,
                  fiscalYearStartMonth: dbRecord.fiscalYearStartMonth,
                  salesAlertThreshold: dbRecord.salesAlertThreshold,
                  updatedAt: dbRecord.updatedAt,
                }),
                { expirationTtl: SETTINGS_CACHE_TTL_SECONDS },
              );
            } catch (cacheWriteErr) {
              console.error(
                `${tenantLogPrefix(caller)} [get_company_settings] KV write failed: ${sanitizeDbError(cacheWriteErr)}`,
              );
            }
          }

          const summary = formatSettingsSummary(
            caller.orgName,
            caller.orgId,
            source,
            values,
          );

          return {
            content: [{ type: "text", text: summary }],
            structuredContent: {
              organizationId: caller.orgId,
              organizationName: caller.orgName,
              currency: values.currency,
              fiscalYearStartMonth: values.fiscalYearStartMonth,
              salesAlertThreshold: values.salesAlertThreshold,
              source,
              updatedAt: values.updatedAt,
              summary,
            },
          };
        },
      );
    },
  ), SCOPE_READ);
}
