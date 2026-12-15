import { type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { listAuthorizedWarehousesForCaller } from "../access/guard";
import { requireToolScope, SCOPE_READ } from "../security/scopes";
import { withTenantDb } from "../tenant/router";
import {
  WORKFLOW_KINDS,
  WORKFLOW_STATUSES,
  listWorkflowsFromDb,
} from "../workflows/service";
import {
  getRuntimeEnv,
  handleTenantToolError,
  requireReadCallerForTool,
  toolError,
} from "./context";
import { referenceCodeSchema } from "./schemas";

const getWorkflowStatusInputSchema = z.strictObject({
  workflowId: z.string().trim().min(1).max(80).optional(),
  entityNumberOrId: referenceCodeSchema.optional(),
});

const getWorkflowStatusOutputSchema = z.object({
  organizationId: z.string(),
  scopeStatus: z.enum(["ok", "no_assigned_warehouses"]),
  overdueCount: z.number().int().nonnegative(),
  workflows: z.array(
    z.object({
      workflowId: z.string(),
      workflowKind: z.enum(WORKFLOW_KINDS),
      entityId: z.string(),
      entityNumber: z.string(),
      warehouseCode: z.string(),
      status: z.enum(WORKFLOW_STATUSES),
      nextDeadlineAt: z.string().nullable(),
      reminderFlaggedAt: z.string().nullable(),
      reminderReason: z.string().nullable(),
      createdAt: z.string(),
      updatedAt: z.string(),
      completedAt: z.string().nullable(),
    }),
  ),
  summary: z.string(),
});

export function registerWorkflowTools(server: McpServer): void {
  requireToolScope(
    server.registerTool(
      "get_workflow_status",
      {
        title: "Get Durable Workflow & Reminder Status",
        description:
          "Read durable waiting states and missing-receipt/delivery/approval reminders across authorized warehouses (Cloudflare Workflows backed by Neon reconciliation). Never modifies stock or auto-approves orders.",
        inputSchema: getWorkflowStatusInputSchema,
        outputSchema: getWorkflowStatusOutputSchema,
        annotations: {
          title: "Get Durable Workflow & Reminder Status",
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (input) => {
        const readAuth = await requireReadCallerForTool();
        if (!readAuth.ok) return readAuth.response;

        const env = getRuntimeEnv();

        const access = await listAuthorizedWarehousesForCaller({
          env,
          caller: readAuth.caller,
          accessMode: "read",
        });
        if (!access.ok) return toolError(access.reason);

        const warehouseIds = access.warehouses.map((w) => w.warehouse.warehouseId);
        if (warehouseIds.length === 0) {
          const summary =
            "No active warehouses assigned to your membership; no workflow reminders are visible.";
          return {
            content: [{ type: "text", text: summary }],
            structuredContent: {
              organizationId: access.tenant.orgId,
              scopeStatus: "no_assigned_warehouses" as const,
              overdueCount: 0,
              workflows: [],
              summary,
            },
          };
        }

        try {
          const rows = await withTenantDb(env, access.tenant, (tx) =>
            listWorkflowsFromDb(tx, {
              orgId: access.tenant.orgId,
              accessibleWarehouseIds: warehouseIds,
              entityNumberFilter: input.entityNumberOrId,
              workflowIdFilter: input.workflowId,
            }),
          );

          const overdueCount = rows[0]?.overdueTotal ?? 0;
          const summary =
            rows.length === 0
              ? "No matching tracked workflows found in your authorized warehouses."
              : `Showing ${rows.length}${rows.length === 30 ? " (latest 30, possibly partial)" : ""} workflow(s) (${overdueCount} overdue reminder(s)): ` +
                rows
                  .slice(0, 8)
                  .map(
                    (w) =>
                      `${w.entityNumber} [${w.workflowKind}: ${w.status}${w.reminderReason ? ` - ${w.reminderReason}` : ""}]`,
                  )
                  .join("; ");

          return {
            content: [{ type: "text", text: summary }],
            structuredContent: {
              organizationId: access.tenant.orgId,
              scopeStatus: "ok" as const,
              overdueCount,
              workflows: rows.map((w) => ({
                workflowId: w.workflowId,
                workflowKind: w.workflowKind,
                entityId: w.entityId,
                entityNumber: w.entityNumber,
                warehouseCode: w.warehouseCode,
                status: w.status,
                nextDeadlineAt: w.nextDeadlineAt,
                reminderFlaggedAt: w.reminderFlaggedAt,
                reminderReason: w.reminderReason,
                createdAt: w.createdAt,
                updatedAt: w.updatedAt,
                completedAt: w.completedAt,
              })),
              summary,
            },
          };
        } catch (error) {
          return handleTenantToolError(
            access.tenant,
            "get_workflow_status",
            "Could not load durable workflow statuses right now.",
            error,
          );
        }
      },
    ),
    SCOPE_READ,
  );
}
