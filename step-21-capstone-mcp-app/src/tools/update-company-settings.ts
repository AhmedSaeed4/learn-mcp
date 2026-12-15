import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { authorizeManagerAction } from "../access/guard";
import { WORKING_DAYS_MODES } from "../access/rules";
import {
  deleteCompanyHolidayInDb,
  listCompanyHolidaysFromDb,
  upsertCompanyHolidayInDb,
  upsertCompanySettingsInDb,
} from "../db/access";
import { cutoffHourSchema, ToolInputError, workingDaysSchema } from "../db/queries";
import { isoDateSchema } from "./schemas";
import {
  confirmationInputFields,
  confirmationRequiredOutputSchema,
  requireConfirmation,
} from "../security/confirmations";
import { requireToolScope, SCOPE_ADMIN } from "../security/scopes";
import { withTenantDb } from "../tenant/router";
import {
  enforceWriteRateLimit,
  getRuntimeEnv,
  handleTenantToolError,
  requireAdminCallerForTool,
  toolError,
} from "./context";

function validateIanaTimezone(timezone: string): string {
  const trimmed = timezone.trim();
  if (!trimmed || trimmed.length > 64) {
    throw new ToolInputError("Timezone must be a valid IANA name (1-64 characters).");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
    return trimmed;
  } catch {
    throw new ToolInputError(`Unknown IANA timezone "${trimmed}". Try "Asia/Karachi".`);
  }
}

const updateCompanySettingsInputSchema = z
  .strictObject({
    timezone: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .optional()
      .describe("IANA timezone name, e.g. 'Asia/Karachi'."),
    workingDays: workingDaysSchema
      .optional()
      .describe("Working schedule: 'mon-sat' or 'mon-fri'."),
    cutoffHour: cutoffHourSchema
      .optional()
      .describe("End-of-working-day cutoff hour in 24-hour local time (0-23, default 18)."),
    addHolidays: z
      .array(
        z.strictObject({
          holidayDate: isoDateSchema,
          label: z.string().trim().min(2).max(80),
        }),
      )
      .max(20)
      .optional()
      .describe("Optional company holidays to add or update (YYYY-MM-DD)."),
    removeHolidayDates: z
      .array(isoDateSchema)
      .max(20)
      .optional()
      .describe("Optional configured holiday dates to remove (YYYY-MM-DD)."),
    ...confirmationInputFields,
  })
  .refine(
    (input) =>
      input.timezone !== undefined ||
      input.workingDays !== undefined ||
      input.cutoffHour !== undefined ||
      (input.addHolidays?.length ?? 0) > 0 ||
      (input.removeHolidayDates?.length ?? 0) > 0,
    {
      message:
        "Provide at least one setting or holiday change (timezone, workingDays, cutoffHour, addHolidays, or removeHolidayDates).",
    },
  );

const updateCompanySettingsOutputSchema = z.object({
  organizationId: z.string(),
  organizationName: z.string(),
  timezone: z.string(),
  workingDays: z.enum(WORKING_DAYS_MODES),
  cutoffHour: z.number().int().min(0).max(23),
  poManagerThresholdPkr: z.number().int().positive(),
  supervisorMaxUnits: z.number().int().nonnegative(),
  supervisorMaxValuePkr: z.number().int().nonnegative(),
  updatedAt: z.string().nullable(),
  holidays: z.array(
    z.object({
      holidayDate: z.string(),
      label: z.string(),
    }),
  ),
  summary: z.string(),
});

/**
 * Registers manager-only `update_company_settings`, requiring confirmation and
 * rechecking live D1 manager authority after confirmation before writing to Neon.
 */
export function registerUpdateCompanySettingsTool(server: McpServer): void {
  requireToolScope(
    server.registerTool(
      "update_company_settings",
      {
        title: "Update Company Settings",
        description:
          "Update your active company's working calendar settings (timezone, workingDays, cutoffHour) in Neon Postgres. Requires company manager ('admin') authority and user confirmation.",
        inputSchema: updateCompanySettingsInputSchema,
        outputSchema: z.union([
          updateCompanySettingsOutputSchema,
          confirmationRequiredOutputSchema,
        ]),
        annotations: {
          title: "Update Company Settings",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (input, ctx) => {
        const initialAdmin = requireAdminCallerForTool("update_company_settings");
        if (!initialAdmin.ok) {
          return initialAdmin.response;
        }

        const env = getRuntimeEnv();
        const preCheck = await authorizeManagerAction(env, initialAdmin.caller);
        if (!preCheck.ok) {
          return toolError(preCheck.reason);
        }

        const caller = preCheck.tenant;
        let normalizedTimezone: string | undefined;
        try {
          normalizedTimezone =
            input.timezone !== undefined
              ? validateIanaTimezone(input.timezone)
              : undefined;
        } catch (error) {
          return handleTenantToolError(
            caller,
            "update_company_settings",
            "Invalid timezone value.",
            error,
          );
        }

        const patch = {
          ...(normalizedTimezone !== undefined ? { timezone: normalizedTimezone } : {}),
          ...(input.workingDays !== undefined ? { workingDays: input.workingDays } : {}),
          ...(input.cutoffHour !== undefined ? { cutoffHour: input.cutoffHour } : {}),
        };
        const addHolidays = input.addHolidays ?? [];
        const removeHolidayDates = input.removeHolidayDates ?? [];
        const boundPatch = {
          ...patch,
          ...(addHolidays.length > 0 ? { addHolidays } : {}),
          ...(removeHolidayDates.length > 0 ? { removeHolidayDates } : {}),
        };

        const gate = await requireConfirmation({
          caller,
          ctx,
          tool: "update_company_settings",
          boundArgs: boundPatch,
          summary: `Update inventory settings for "${caller.orgName}" (${Object.entries(boundPatch).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ")})?`,
          typedValue: "CONFIRM",
          typedNoun: "the word CONFIRM",
          confirmationToken: input.confirmationToken,
          confirmation: input.confirmation,
        });
        if (!gate.confirmed) {
          return gate.response;
        }

        const rateLimit = await enforceWriteRateLimit(caller);
        if (!rateLimit.ok) {
          return rateLimit.response;
        }

        // Recheck live D1 membership and role after confirmation in case authority changed mid-flow.
        const postCheck = await authorizeManagerAction(env, caller);
        if (!postCheck.ok) {
          return toolError(postCheck.reason);
        }
        if (postCheck.tenant.membershipId !== caller.membershipId) {
          return toolError(
            "Your company membership changed after confirmation was requested. Request a fresh confirmation.",
          );
        }

        try {
          const result = await withTenantDb(env, postCheck.tenant, async (tx) => {
            const updated = await upsertCompanySettingsInDb(
              tx,
              postCheck.tenant.orgId,
              patch,
            );
            for (const date of removeHolidayDates) {
              await deleteCompanyHolidayInDb(tx, postCheck.tenant.orgId, date);
            }
            for (const hol of addHolidays) {
              await upsertCompanyHolidayInDb(tx, {
                orgId: postCheck.tenant.orgId,
                holidayDate: hol.holidayDate,
                label: hol.label,
                createdBy: postCheck.tenant.userId,
              });
            }
            const holidays = await listCompanyHolidaysFromDb(
              tx,
              postCheck.tenant.orgId,
            );
            return { updated, holidays };
          });
          const { updated } = result;
          const holidays = result.holidays.map((h) => ({
            holidayDate: h.holidayDate,
            label: h.label,
          }));
          const summary = `Updated inventory settings for "${postCheck.tenant.orgName}" (${postCheck.tenant.orgId}): timezone ${updated.timezone}, working days ${updated.workingDays}, transfer cutoff ${String(updated.cutoffHour).padStart(2, "0")}:00, holidays ${holidays.length}.`;

          return {
            content: [{ type: "text", text: summary }],
            structuredContent: {
              organizationId: postCheck.tenant.orgId,
              organizationName: postCheck.tenant.orgName,
              timezone: updated.timezone,
              workingDays: updated.workingDays,
              cutoffHour: updated.cutoffHour,
              poManagerThresholdPkr: updated.poManagerThresholdPkr,
              supervisorMaxUnits: updated.supervisorMaxUnits,
              supervisorMaxValuePkr: updated.supervisorMaxValuePkr,
              updatedAt: updated.updatedAt,
              holidays,
              summary,
            },
          };
        } catch (error) {
          return handleTenantToolError(
            postCheck.tenant,
            "update_company_settings",
            "Could not update company settings right now. Retry the call.",
            error,
          );
        }
      },
    ),
    SCOPE_ADMIN,
  );
}
