import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { verifyLiveCompanyMembership } from "../access/guard";
import { WORKING_DAYS_MODES } from "../access/rules";
import {
  DEFAULT_COMPANY_INVENTORY_SETTINGS,
  getCompanySettingsFromDb,
  listCompanyHolidaysFromDb,
} from "../db/access";
import { requireToolScope, SCOPE_READ } from "../security/scopes";
import { withTenantDb } from "../tenant/router";
import {
  getRuntimeEnv,
  handleTenantToolError,
  requireReadCallerForTool,
  toolError,
} from "./context";

const getCompanySettingsInputSchema = z.strictObject({});

const getCompanySettingsOutputSchema = z.object({
  organizationId: z.string(),
  organizationName: z.string(),
  timezone: z.string(),
  workingDays: z.enum(WORKING_DAYS_MODES),
  cutoffHour: z.number().int().min(0).max(23),
  poManagerThresholdPkr: z.number().int().positive(),
  supervisorMaxUnits: z.number().int().nonnegative(),
  supervisorMaxValuePkr: z.number().int().nonnegative(),
  source: z.enum(["database", "default"]),
  updatedAt: z.string().nullable(),
  holidays: z.array(
    z.object({
      holidayDate: z.string(),
      label: z.string(),
    }),
  ),
  summary: z.string(),
});

function formatSettingsSummary(
  orgName: string,
  orgId: string,
  source: "database" | "default",
  values: {
    timezone: string;
    workingDays: string;
    cutoffHour: number;
    poManagerThresholdPkr: number;
    supervisorMaxUnits: number;
    supervisorMaxValuePkr: number;
  },
  holidayCount: number,
): string {
  const sourceNote =
    source === "default"
      ? "Using Stockroom Inventory defaults (not yet customized by a manager)"
      : "Loaded from Neon Postgres";
  return `Inventory settings for "${orgName}" (${orgId}) — ${sourceNote}: timezone ${values.timezone}, working days ${values.workingDays}, transfer cutoff ${String(values.cutoffHour).padStart(2, "0")}:00, holidays configured ${holidayCount}, supervisor PO limit PKR ${values.poManagerThresholdPkr.toLocaleString("en-US")}, supervisor correction limit ${values.supervisorMaxUnits} units and PKR ${values.supervisorMaxValuePkr.toLocaleString("en-US")}.`;
}

/**
 * Registers `get_company_settings`, reading operational inventory settings
 * directly from Neon Postgres under row-level security after verifying live D1 membership.
 */
export function registerGetCompanySettingsTool(server: McpServer): void {
  requireToolScope(
    server.registerTool(
      "get_company_settings",
      {
        title: "Get Company Settings",
        description:
          "Read company-level inventory operational settings: timezone (Asia/Karachi by default), working days (mon-sat or mon-fri), transfer cutoff hour, and supervisor approval thresholds.",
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

        const env = getRuntimeEnv();
        const membership = await verifyLiveCompanyMembership(env, authResult.caller);
        if (!membership.ok) {
          return toolError(membership.reason);
        }
        const caller = membership.tenant;

        try {
          const data = await withTenantDb(env, caller, async (tx) => {
            const [row, holidays] = await Promise.all([
              getCompanySettingsFromDb(tx, caller.orgId),
              listCompanyHolidaysFromDb(tx, caller.orgId),
            ]);
            return { row, holidays };
          });
          const values = data.row ?? {
            ...DEFAULT_COMPANY_INVENTORY_SETTINGS,
            updatedAt: null,
          };
          const source: "database" | "default" = data.row ? "database" : "default";
          const holidays = data.holidays.map((h) => ({
            holidayDate: h.holidayDate,
            label: h.label,
          }));
          const summary = formatSettingsSummary(
            caller.orgName,
            caller.orgId,
            source,
            values,
            holidays.length,
          );

          return {
            content: [{ type: "text", text: summary }],
            structuredContent: {
              organizationId: caller.orgId,
              organizationName: caller.orgName,
              timezone: values.timezone,
              workingDays: values.workingDays,
              cutoffHour: values.cutoffHour,
              poManagerThresholdPkr: values.poManagerThresholdPkr,
              supervisorMaxUnits: values.supervisorMaxUnits,
              supervisorMaxValuePkr: values.supervisorMaxValuePkr,
              source,
              updatedAt: values.updatedAt,
              holidays,
              summary,
            },
          };
        } catch (error) {
          return handleTenantToolError(
            caller,
            "get_company_settings",
            "Could not load company settings right now. Retry the call.",
            error,
          );
        }
      },
    ),
    SCOPE_READ,
  );
}
