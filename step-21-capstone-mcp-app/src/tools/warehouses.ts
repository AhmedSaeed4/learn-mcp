import {resolveEffectiveInventoryRole} from "../access/rules";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  authorizeManagerAction,
  resolveCompanyMemberByEmailFromD1,
  verifyLiveCompanyMembership,
} from "../access/guard";
import {
  ACCESS_KINDS,
  computeTemporaryExpiryMs,
  DEFAULT_TEMP_ACCESS_HOURS,
  evaluateWarehouseAccess,
  INVENTORY_ROLES,
  MAX_TEMP_ACCESS_HOURS,
} from "../access/rules";
import {
  createWarehouseInDb,
  getInventoryRoleFromDb,
  getWarehouseInDb,
  grantWarehouseAccessInDb,
  listWarehouseGrantsForUserInDb,
  listWarehousesInDb,
  revokeWarehouseAccessInDb,
  upsertInventoryRoleInDb,
} from "../db/access";
import {
  confirmationInputFields,
  confirmationRequiredOutputSchema,
  requireConfirmation,
} from "../security/confirmations";
import { requireToolScope, SCOPE_ADMIN, SCOPE_READ } from "../security/scopes";
import { withTenantDb } from "../tenant/router";
import {
  enforceWriteRateLimit,
  getRuntimeEnv,
  handleTenantToolError,
  requireAdminCallerForTool,
  requireReadCallerForTool,
  toolError,
} from "./context";

const WAREHOUSE_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{1,31}$/;

const warehouseCodeSchema = z
  .string()
  .trim()
  .min(2, "Warehouse code must be at least 2 characters.")
  .max(32, "Warehouse code must be 32 characters or fewer.")
  .regex(
    WAREHOUSE_CODE_RE,
    "Warehouse code may contain only letters, numbers, hyphens, and underscores.",
  )
  .transform((value) => value.toUpperCase());

const memberEmailSchema = z
  .string()
  .trim()
  .email("Provide a valid company member email address.")
  .max(254, "Email must be 254 characters or fewer.")
  .transform((value) => value.toLowerCase());

const createWarehouseInputSchema = z.strictObject({
  code: warehouseCodeSchema.describe(
    "Short unique warehouse code within your company (e.g. 'WH-LHR-1').",
  ),
  name: z
    .string()
    .trim()
    .min(2, "Warehouse name must be at least 2 characters.")
    .max(80, "Warehouse name must be 80 characters or fewer.")
    .describe("Human-readable warehouse name (e.g. 'Lahore Main')."),
  isPilot: z
    .boolean()
    .optional()
    .default(false)
    .describe("Whether this warehouse is the pilot site."),
  ...confirmationInputFields,
});

const createWarehouseOutputSchema = z.object({
  organizationId: z.string(),
  warehouseId: z.string(),
  code: z.string(),
  name: z.string(),
  isPilot: z.boolean(),
  active: z.boolean(),
  summary: z.string(),
});

const listMyWarehousesInputSchema = z.strictObject({});

const listMyWarehousesOutputSchema = z.object({
  organizationId: z.string(),
  organizationName: z.string(),
  effectiveRole: z.enum(INVENTORY_ROLES).nullable(),
  warehouses: z.array(
    z.object({
      warehouseId: z.string(),
      code: z.string(),
      name: z.string(),
      isPilot: z.boolean(),
      active: z.boolean(),
      accessKind: z.enum(["permanent", "temporary", "manager_company_wide"]),
      canWrite: z.boolean(),
      expiresAt: z.string().nullable(),
    }),
  ),
  summary: z.string(),
});

const setMemberInventoryRoleInputSchema = z.strictObject({
  memberEmail: memberEmailSchema.describe(
    "Email address of the active company member to assign an operational role.",
  ),
  role: z
    .enum(["staff", "supervisor"])
    .describe(
      "Operational inventory role for a company member ('staff' or 'supervisor'). Company admins automatically act as 'manager'.",
    ),
  ...confirmationInputFields,
});

const setMemberInventoryRoleOutputSchema = z.object({
  organizationId: z.string(),
  memberEmail: z.string(),
  memberName: z.string(),
  role: z.enum(["staff", "supervisor"]),
  updatedAt: z.string(),
  summary: z.string(),
});

const grantWarehouseAccessInputSchema = z.strictObject({
  memberEmail: memberEmailSchema.describe(
    "Email address of the active company member receiving warehouse access.",
  ),
  warehouseCode: warehouseCodeSchema.describe(
    "Code or identifier of the target warehouse in your company.",
  ),
  accessKind: z
    .enum(ACCESS_KINDS)
    .optional()
    .default("temporary")
    .describe("Access type: 'temporary' (default) or 'permanent'."),
  durationHours: z
    .number()
    .positive("Duration hours must be greater than zero.")
    .max(
      MAX_TEMP_ACCESS_HOURS,
      `Temporary access cannot exceed ${MAX_TEMP_ACCESS_HOURS} hours (7 days).`,
    )
    .optional()
    .describe(
      `Temporary grant duration in hours (defaults to ${DEFAULT_TEMP_ACCESS_HOURS}h, maximum ${MAX_TEMP_ACCESS_HOURS}h / 7 days). Rejected for permanent grants.`,
    ),
  canWrite: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      "Whether this warehouse grant permits write actions (default false = read-only). Never raises the user's underlying role.",
    ),
  ...confirmationInputFields,
});

const grantWarehouseAccessOutputSchema = z.object({
  organizationId: z.string(),
  accessId: z.string(),
  memberEmail: z.string(),
  warehouseCode: z.string(),
  warehouseName: z.string(),
  accessKind: z.enum(ACCESS_KINDS),
  canWrite: z.boolean(),
  expiresAt: z.string().nullable(),
  summary: z.string(),
});

const revokeWarehouseAccessInputSchema = z.strictObject({
  memberEmail: memberEmailSchema.describe(
    "Email address of the company member whose warehouse access should be revoked.",
  ),
  warehouseCode: warehouseCodeSchema.describe(
    "Code of the warehouse to revoke access from.",
  ),
  ...confirmationInputFields,
});

const revokeWarehouseAccessOutputSchema = z.object({
  organizationId: z.string(),
  memberEmail: z.string(),
  warehouseCode: z.string(),
  revokedCount: z.number().int().nonnegative(),
  summary: z.string(),
});

/** Registers manager-only `create_warehouse`. */
export function registerCreateWarehouseTool(server: McpServer): void {
  requireToolScope(
    server.registerTool(
      "create_warehouse",
      {
        title: "Create Warehouse",
        description:
          "Create an active warehouse in your active company. Manager ('admin') only; requires confirmation and rechecks manager authority after confirmation.",
        inputSchema: createWarehouseInputSchema,
        outputSchema: z.union([
          createWarehouseOutputSchema,
          confirmationRequiredOutputSchema,
        ]),
        annotations: {
          title: "Create Warehouse",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async (input, ctx) => {
        const initialAdmin = requireAdminCallerForTool("create_warehouse");
        if (!initialAdmin.ok) {
          return initialAdmin.response;
        }

        const env = getRuntimeEnv();
        const preCheck = await authorizeManagerAction(env, initialAdmin.caller);
        if (!preCheck.ok) {
          return toolError(preCheck.reason);
        }
        const caller = preCheck.tenant;

        const gate = await requireConfirmation({
          caller,
          ctx,
          tool: "create_warehouse",
          boundArgs: {
            code: input.code,
            name: input.name,
            isPilot: input.isPilot,
          },
          summary: `Create warehouse ${input.code} ("${input.name}") in "${caller.orgName}"${input.isPilot ? " as the pilot site" : ""}?`,
          typedValue: input.code,
          typedNoun: "the warehouse code exactly as shown above",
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
          const created = await withTenantDb(env, postCheck.tenant, async (tx) => {
            const existing = await getWarehouseInDb(
              tx,
              postCheck.tenant.orgId,
              input.code,
            );
            if (existing) {
              throw new Error(`DUPLICATE_WAREHOUSE:${input.code}`);
            }
            return createWarehouseInDb(tx, {
              orgId: postCheck.tenant.orgId,
              warehouseId: `wh_${crypto.randomUUID()}`,
              code: input.code,
              name: input.name,
              isPilot: input.isPilot,
            });
          });

          const summary = `Created warehouse ${created.code} ("${created.name}", ID: ${created.warehouseId}) in "${postCheck.tenant.orgName}".`;
          return {
            content: [{ type: "text", text: summary }],
            structuredContent: {
              organizationId: postCheck.tenant.orgId,
              warehouseId: created.warehouseId,
              code: created.code,
              name: created.name,
              isPilot: created.isPilot,
              active: created.active,
              summary,
            },
          };
        } catch (error) {
          if (
            error instanceof Error &&
            error.message.startsWith("DUPLICATE_WAREHOUSE:")
          ) {
            return toolError(
              `Warehouse code "${input.code}" already exists in "${postCheck.tenant.orgName}".`,
            );
          }
          return handleTenantToolError(
            postCheck.tenant,
            "create_warehouse",
            "Could not create warehouse right now. Retry the call.",
            error,
          );
        }
      },
    ),
    SCOPE_ADMIN,
  );
}

/** Registers `list_my_warehouses` using the shared `evaluateWarehouseAccess` rule engine. */
export function registerListMyWarehousesTool(server: McpServer): void {
  requireToolScope(
    server.registerTool(
      "list_my_warehouses",
      {
        title: "List My Warehouses",
        description:
          "List active warehouses you can access in your active company, along with your effective inventory role and whether each warehouse allows write actions.",
        inputSchema: listMyWarehousesInputSchema,
        outputSchema: listMyWarehousesOutputSchema,
        annotations: {
          title: "List My Warehouses",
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
        const nowMs = Date.now();

        try {
          const { storedRole, warehouses, grants } = await withTenantDb(
            env,
            caller,
            async (tx) => {
              const [roleRow, warehouseRows, grantRows] = await Promise.all([
                getInventoryRoleFromDb(
                  tx,
                  caller.orgId,
                  caller.userId,
                  caller.membershipId,
                ),
                listWarehousesInDb(tx, caller.orgId),
                listWarehouseGrantsForUserInDb(
                  tx,
                  caller.orgId,
                  caller.userId,
                  caller.membershipId,
                ),
              ]);
              return {
                storedRole: roleRow,
                warehouses: warehouseRows,
                grants: grantRows,
              };
            },
          );

          let effectiveRole = resolveEffectiveInventoryRole(caller.role,storedRole);
          const visible = [];
          for (const warehouse of warehouses) {
            const decision = evaluateWarehouseAccess({
              tenant: caller,
              storedInventoryRole: storedRole,
              warehouse,
              grants,
              accessMode: "read",
              nowMs,
            });
            if (!decision.allowed) {
              continue;
            }
            effectiveRole = decision.effectiveRole;
            visible.push({
              warehouseId: warehouse.warehouseId,
              code: warehouse.code,
              name: warehouse.name,
              isPilot: warehouse.isPilot,
              active: warehouse.active,
              accessKind: decision.accessKind,
              canWrite: decision.canWrite,
              expiresAt:
                decision.expiresAtMs !== null
                  ? new Date(decision.expiresAtMs).toISOString()
                  : null,
            });
          }

          const summary =
            visible.length === 0
              ? effectiveRole === null
                ? `You do not yet have an assigned inventory role or warehouse grant in "${caller.orgName}". Ask a company manager to assign your role and warehouse access.`
                : `No active warehouses are currently accessible to you in "${caller.orgName}".`
              : `Accessible warehouses in "${caller.orgName}" (${visible.length}, role: ${effectiveRole ?? "unassigned"}): ${visible.map((w) => `${w.code} (${w.accessKind}, ${w.canWrite ? "read/write" : "read-only"})`).join(", ")}.`;

          return {
            content: [{ type: "text", text: summary }],
            structuredContent: {
              organizationId: caller.orgId,
              organizationName: caller.orgName,
              effectiveRole,
              warehouses: visible,
              summary,
            },
          };
        } catch (error) {
          return handleTenantToolError(
            caller,
            "list_my_warehouses",
            "Could not list warehouses right now. Retry the call.",
            error,
          );
        }
      },
    ),
    SCOPE_READ,
  );
}

/** Registers manager-only `set_member_inventory_role`. */
export function registerSetMemberInventoryRoleTool(server: McpServer): void {
  requireToolScope(
    server.registerTool(
      "set_member_inventory_role",
      {
        title: "Set Member Inventory Role",
        description:
          "Assign an operational inventory role ('staff' or 'supervisor') to an active company member by email. Manager ('admin') only; requires confirmation and rechecks manager authority after confirmation.",
        inputSchema: setMemberInventoryRoleInputSchema,
        outputSchema: z.union([
          setMemberInventoryRoleOutputSchema,
          confirmationRequiredOutputSchema,
        ]),
        annotations: {
          title: "Set Member Inventory Role",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (input, ctx) => {
        const initialAdmin = requireAdminCallerForTool("set_member_inventory_role");
        if (!initialAdmin.ok) {
          return initialAdmin.response;
        }

        const env = getRuntimeEnv();
        const preCheck = await authorizeManagerAction(env, initialAdmin.caller);
        if (!preCheck.ok) {
          return toolError(preCheck.reason);
        }
        const caller = preCheck.tenant;
        if (!env.AUTH_DB) {
          return toolError("Auth database binding AUTH_DB is not configured.");
        }

        const memberBefore = await resolveCompanyMemberByEmailFromD1(
          env.AUTH_DB,
          caller.orgId,
          input.memberEmail,
        );
        if (!memberBefore) {
          return toolError(
            `No active member with email ${input.memberEmail} belongs to "${caller.orgName}".`,
          );
        }
        if (memberBefore.d1Role === "admin") {
          return toolError(
            `${memberBefore.email} is a company admin and already acts as company-wide manager. Demote company admin status separately before assigning staff/supervisor.`,
          );
        }

        const gate = await requireConfirmation({
          caller,
          ctx,
          tool: "set_member_inventory_role",
          boundArgs: {
            memberEmail: memberBefore.email.toLowerCase(),
            targetMembershipId: memberBefore.membershipId,
            role: input.role,
          },
          summary: `Assign operational role "${input.role}" to ${memberBefore.name} (${memberBefore.email}) in "${caller.orgName}"?`,
          typedValue: memberBefore.email.toLowerCase(),
          typedNoun: "the member email exactly as shown above",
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

        const postCheck = await authorizeManagerAction(env, caller);
        if (!postCheck.ok) {
          return toolError(postCheck.reason);
        }
        if (postCheck.tenant.membershipId !== caller.membershipId) {
          return toolError(
            "Your company membership changed after confirmation was requested. Request a fresh confirmation.",
          );
        }

        const memberAfter = await resolveCompanyMemberByEmailFromD1(
          env.AUTH_DB,
          postCheck.tenant.orgId,
          input.memberEmail,
        );
        if (!memberAfter) {
          return toolError(
            `${input.memberEmail} is no longer an active member of "${postCheck.tenant.orgName}".`,
          );
        }
        if (memberAfter.membershipId !== memberBefore.membershipId) {
          return toolError(
            `${memberAfter.email}'s company membership changed after confirmation was requested. Request a fresh confirmation for the new membership.`,
          );
        }
        if (memberAfter.d1Role === "admin") {
          return toolError(
            `${memberAfter.email} is now a company admin and acts as manager.`,
          );
        }

        try {
          const updated = await withTenantDb(env, postCheck.tenant, (tx) =>
            upsertInventoryRoleInDb(tx, {
              orgId: postCheck.tenant.orgId,
              membershipId: memberAfter.membershipId,
              userId: memberAfter.userId,
              role: input.role,
              assignedBy: postCheck.tenant.userId,
            }),
          );
          const summary = `Assigned "${updated.role}" role to ${memberAfter.name} (${memberAfter.email}) in "${postCheck.tenant.orgName}".`;
          return {
            content: [{ type: "text", text: summary }],
            structuredContent: {
              organizationId: postCheck.tenant.orgId,
              memberEmail: memberAfter.email,
              memberName: memberAfter.name,
              role: input.role,
              updatedAt: updated.updatedAt,
              summary,
            },
          };
        } catch (error) {
          return handleTenantToolError(
            postCheck.tenant,
            "set_member_inventory_role",
            "Could not update member inventory role right now. Retry the call.",
            error,
          );
        }
      },
    ),
    SCOPE_ADMIN,
  );
}

/** Registers manager-only `grant_warehouse_access`. */
export function registerGrantWarehouseAccessTool(server: McpServer): void {
  requireToolScope(
    server.registerTool(
      "grant_warehouse_access",
      {
        title: "Grant Warehouse Access",
        description:
          "Grant a company member permanent or temporary warehouse access by email and warehouse code. Temporary grants default to read-only for 24 hours and cannot exceed 7 days (168 hours). Manager ('admin') only; requires confirmation and rechecks manager authority and live membership after confirmation.",
        inputSchema: grantWarehouseAccessInputSchema,
        outputSchema: z.union([
          grantWarehouseAccessOutputSchema,
          confirmationRequiredOutputSchema,
        ]),
        annotations: {
          title: "Grant Warehouse Access",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async (input, ctx) => {
        const initialAdmin = requireAdminCallerForTool("grant_warehouse_access");
        if (!initialAdmin.ok) {
          return initialAdmin.response;
        }

        if (input.accessKind === "permanent" && input.durationHours !== undefined) {
          return toolError(
            "Do not specify durationHours for a permanent warehouse grant.",
          );
        }

        const env = getRuntimeEnv();
        const preCheck = await authorizeManagerAction(env, initialAdmin.caller);
        if (!preCheck.ok) {
          return toolError(preCheck.reason);
        }
        const caller = preCheck.tenant;
        if (!env.AUTH_DB) {
          return toolError("Auth database binding AUTH_DB is not configured.");
        }

        const memberBefore = await resolveCompanyMemberByEmailFromD1(
          env.AUTH_DB,
          caller.orgId,
          input.memberEmail,
        );
        if (!memberBefore) {
          return toolError(
            `No active member with email ${input.memberEmail} belongs to "${caller.orgName}".`,
          );
        }
        if (memberBefore.d1Role === "admin") {
          return toolError(
            `${memberBefore.email} is a company manager ('admin') and already has access to all active warehouses in "${caller.orgName}".`,
          );
        }

        const warehouseBefore = await withTenantDb(env, caller, (tx) =>
          getWarehouseInDb(tx, caller.orgId, input.warehouseCode),
        );
        if (!warehouseBefore || !warehouseBefore.active) {
          return toolError(
            `Active warehouse "${input.warehouseCode}" was not found in "${caller.orgName}".`,
          );
        }

        const effectiveDurationHours =
          input.accessKind === "temporary"
            ? (input.durationHours ?? DEFAULT_TEMP_ACCESS_HOURS)
            : null;
        if (input.accessKind === "temporary") {
          const boundaryCheck = computeTemporaryExpiryMs(
            Date.now(),
            effectiveDurationHours ?? DEFAULT_TEMP_ACCESS_HOURS,
          );
          if (!boundaryCheck.ok) {
            return toolError(boundaryCheck.reason);
          }
        }

        const gate = await requireConfirmation({
          caller,
          ctx,
          tool: "grant_warehouse_access",
          boundArgs: {
            memberEmail: memberBefore.email.toLowerCase(),
            targetMembershipId: memberBefore.membershipId,
            warehouseCode: warehouseBefore.code,
            accessKind: input.accessKind,
            durationHours: effectiveDurationHours,
            canWrite: input.canWrite,
          },
          summary: `Grant ${input.accessKind} ${input.canWrite ? "read/write" : "read-only"} access to warehouse ${warehouseBefore.code} ("${warehouseBefore.name}") for ${memberBefore.email}${effectiveDurationHours !== null ? ` for ${effectiveDurationHours}h` : ""}?`,
          typedValue: warehouseBefore.code,
          typedNoun: "the warehouse code exactly as shown above",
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

        const postCheck = await authorizeManagerAction(env, caller);
        if (!postCheck.ok) {
          return toolError(postCheck.reason);
        }
        if (postCheck.tenant.membershipId !== caller.membershipId) {
          return toolError(
            "Your company membership changed after confirmation was requested. Request a fresh confirmation.",
          );
        }

        const memberAfter = await resolveCompanyMemberByEmailFromD1(
          env.AUTH_DB,
          postCheck.tenant.orgId,
          input.memberEmail,
        );
        if (!memberAfter) {
          return toolError(
            `${input.memberEmail} is no longer an active member of "${postCheck.tenant.orgName}".`,
          );
        }
        if (memberAfter.membershipId !== memberBefore.membershipId) {
          return toolError(
            `${memberAfter.email}'s company membership changed after confirmation was requested. Request a fresh confirmation for the new membership.`,
          );
        }

        const grantedAtMs = Date.now();
        let expiresAtIso: string | null = null;
        if (input.accessKind === "temporary") {
          const expiry = computeTemporaryExpiryMs(
            grantedAtMs,
            effectiveDurationHours ?? DEFAULT_TEMP_ACCESS_HOURS,
          );
          if (!expiry.ok) {
            return toolError(expiry.reason);
          }
          expiresAtIso = new Date(expiry.expiresAtMs).toISOString();
        }

        try {
          const grant = await withTenantDb(env, postCheck.tenant, async (tx) => {
            const warehouse = await getWarehouseInDb(
              tx,
              postCheck.tenant.orgId,
              input.warehouseCode,
            );
            if (!warehouse || !warehouse.active) {
              throw new Error(`MISSING_WAREHOUSE:${input.warehouseCode}`);
            }
            return {
              warehouse,
              record: await grantWarehouseAccessInDb(tx, {
                orgId: postCheck.tenant.orgId,
                accessId: `wa_${crypto.randomUUID()}`,
                membershipId: memberAfter.membershipId,
                userId: memberAfter.userId,
                warehouseId: warehouse.warehouseId,
                accessKind: input.accessKind,
                canWrite: input.canWrite,
                grantedBy: postCheck.tenant.userId,
                createdAtIso: new Date(grantedAtMs).toISOString(),
                expiresAtIso,
              }),
            };
          });

          const summary = `Granted ${grant.record.accessKind} ${grant.record.canWrite ? "read/write" : "read-only"} access on ${grant.warehouse.code} to ${memberAfter.email}${expiresAtIso ? ` (expires ${expiresAtIso})` : ""}.`;
          return {
            content: [{ type: "text", text: summary }],
            structuredContent: {
              organizationId: postCheck.tenant.orgId,
              accessId: grant.record.accessId,
              memberEmail: memberAfter.email,
              warehouseCode: grant.warehouse.code,
              warehouseName: grant.warehouse.name,
              accessKind: grant.record.accessKind,
              canWrite: grant.record.canWrite,
              expiresAt: expiresAtIso,
              summary,
            },
          };
        } catch (error) {
          if (
            error instanceof Error &&
            error.message.startsWith("MISSING_WAREHOUSE:")
          ) {
            return toolError(
              `Active warehouse "${input.warehouseCode}" is no longer available in "${postCheck.tenant.orgName}".`,
            );
          }
          return handleTenantToolError(
            postCheck.tenant,
            "grant_warehouse_access",
            "Could not grant warehouse access right now. Retry the call.",
            error,
          );
        }
      },
    ),
    SCOPE_ADMIN,
  );
}

/** Registers manager-only `revoke_warehouse_access`. */
export function registerRevokeWarehouseAccessTool(server: McpServer): void {
  requireToolScope(
    server.registerTool(
      "revoke_warehouse_access",
      {
        title: "Revoke Warehouse Access",
        description:
          "Revoke a company member's active permanent or temporary grant on a warehouse immediately. Manager ('admin') only; requires confirmation and rechecks manager authority after confirmation.",
        inputSchema: revokeWarehouseAccessInputSchema,
        outputSchema: z.union([
          revokeWarehouseAccessOutputSchema,
          confirmationRequiredOutputSchema,
        ]),
        annotations: {
          title: "Revoke Warehouse Access",
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async (input, ctx) => {
        const initialAdmin = requireAdminCallerForTool("revoke_warehouse_access");
        if (!initialAdmin.ok) {
          return initialAdmin.response;
        }

        const env = getRuntimeEnv();
        const preCheck = await authorizeManagerAction(env, initialAdmin.caller);
        if (!preCheck.ok) {
          return toolError(preCheck.reason);
        }
        const caller = preCheck.tenant;
        if (!env.AUTH_DB) {
          return toolError("Auth database binding AUTH_DB is not configured.");
        }

        const memberBefore = await resolveCompanyMemberByEmailFromD1(
          env.AUTH_DB,
          caller.orgId,
          input.memberEmail,
        );
        if (!memberBefore) {
          return toolError(
            `No active member with email ${input.memberEmail} belongs to "${caller.orgName}".`,
          );
        }

        const warehouseBefore = await withTenantDb(env, caller, (tx) =>
          getWarehouseInDb(tx, caller.orgId, input.warehouseCode),
        );
        if (!warehouseBefore) {
          return toolError(
            `Warehouse "${input.warehouseCode}" was not found in "${caller.orgName}".`,
          );
        }

        const gate = await requireConfirmation({
          caller,
          ctx,
          tool: "revoke_warehouse_access",
          boundArgs: {
            memberEmail: memberBefore.email.toLowerCase(),
            targetMembershipId: memberBefore.membershipId,
            warehouseCode: warehouseBefore.code,
          },
          summary: `Revoke warehouse ${warehouseBefore.code} access for ${memberBefore.email} in "${caller.orgName}"?`,
          typedValue: warehouseBefore.code,
          typedNoun: "the warehouse code exactly as shown above",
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

        const postCheck = await authorizeManagerAction(env, caller);
        if (!postCheck.ok) {
          return toolError(postCheck.reason);
        }
        if (postCheck.tenant.membershipId !== caller.membershipId) {
          return toolError(
            "Your company membership changed after confirmation was requested. Request a fresh confirmation.",
          );
        }

        const memberAfter = await resolveCompanyMemberByEmailFromD1(
          env.AUTH_DB,
          postCheck.tenant.orgId,
          input.memberEmail,
        );
        if (!memberAfter) {
          return toolError(
            `${input.memberEmail} is no longer an active member of "${postCheck.tenant.orgName}".`,
          );
        }
        if (memberAfter.membershipId !== memberBefore.membershipId) {
          return toolError(
            `${memberAfter.email}'s company membership changed after confirmation was requested. Request a fresh confirmation for the current membership.`,
          );
        }

        try {
          const result = await withTenantDb(env, postCheck.tenant, async (tx) => {
            const warehouse = await getWarehouseInDb(
              tx,
              postCheck.tenant.orgId,
              input.warehouseCode,
            );
            if (!warehouse) {
              throw new Error(`MISSING_WAREHOUSE:${input.warehouseCode}`);
            }
            const revokedCount = await revokeWarehouseAccessInDb(tx, {
              orgId: postCheck.tenant.orgId,
              membershipId: memberAfter.membershipId,
              userId: memberAfter.userId,
              warehouseId: warehouse.warehouseId,
              revokedBy: postCheck.tenant.userId,
              revokedAtIso: new Date().toISOString(),
            });
            return { warehouse, revokedCount };
          });

          const summary =
            result.revokedCount > 0
              ? `Revoked ${result.revokedCount} active grant(s) on warehouse ${result.warehouse.code} for ${memberAfter.email}.`
              : `No active grant existed on warehouse ${result.warehouse.code} for ${memberAfter.email}.`;

          return {
            content: [{ type: "text", text: summary }],
            structuredContent: {
              organizationId: postCheck.tenant.orgId,
              memberEmail: memberAfter.email,
              warehouseCode: result.warehouse.code,
              revokedCount: result.revokedCount,
              summary,
            },
          };
        } catch (error) {
          if (
            error instanceof Error &&
            error.message.startsWith("MISSING_WAREHOUSE:")
          ) {
            return toolError(
              `Warehouse "${input.warehouseCode}" was not found in "${postCheck.tenant.orgName}".`,
            );
          }
          return handleTenantToolError(
            postCheck.tenant,
            "revoke_warehouse_access",
            "Could not revoke warehouse access right now. Retry the call.",
            error,
          );
        }
      },
    ),
    SCOPE_ADMIN,
  );
}
