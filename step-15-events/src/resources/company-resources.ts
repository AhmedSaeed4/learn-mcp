import {
  type McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { DbConfigError, sanitizeDbError } from "../db/client";
import { getOrderById, tenantEntityIdSchema } from "../db/queries";
import {
  getRuntimeEnvFromMcpContext,
  requireTenantContext,
} from "../tenant/context";
import { tenantLogPrefix } from "../tenant/helpers";
import { withTenantDb } from "../tenant/router";

/**
 * Registers tenant-scoped MCP resources:
 * - `stockroom://company/profile`: active company metadata for the verified token
 * - `stockroom://orders/{orderId}`: single-order JSON scoped by `TenantContext` + RLS
 */
export function registerCompanyResources(server: McpServer): void {
  server.registerResource(
    "company-profile",
    "stockroom://company/profile",
    {
      title: "Active Company Profile",
      description:
        "Verified company identity, isolation tier, and live member role for the current OAuth token.",
      mimeType: "application/json",
      cacheHint: { ttlMs: 0, cacheScope: "private" },
    },
    async (uri) => {
      const auth = requireTenantContext();
      if (!auth.ok) {
        throw new Error(auth.message);
      }

      const { tenant } = auth;
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(
              {
                organizationId: tenant.orgId,
                organizationName: tenant.orgName,
                userId: tenant.userId,
                email: tenant.email,
                role: tenant.role,
                tier: tenant.tier,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerResource(
    "company-order",
    new ResourceTemplate("stockroom://orders/{orderId}", { list: undefined }),
    {
      title: "Company Order Record",
      description:
        "Read one Stockroom order and its line items scoped strictly to your active company.",
      mimeType: "application/json",
      cacheHint: { ttlMs: 0, cacheScope: "private" },
    },
    async (uri, variables) => {
      const auth = requireTenantContext();
      if (!auth.ok) {
        throw new Error(auth.message);
      }

      const rawOrderId = Array.isArray(variables.orderId)
        ? variables.orderId[0]
        : variables.orderId;
      const parsedId = tenantEntityIdSchema.safeParse(rawOrderId ?? "");
      if (!parsedId.success) {
        throw new ResourceNotFoundError(uri.href, "Order was not found.");
      }

      const { tenant } = auth;
      const runtimeEnv = getRuntimeEnvFromMcpContext();
      try {
        const order = await withTenantDb(runtimeEnv, tenant, (tx) =>
          getOrderById(tx, tenant.orgId, parsedId.data),
        );
        if (!order) {
          throw new ResourceNotFoundError(
            uri.href,
            `Order "${parsedId.data}" was not found.`,
          );
        }

        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "application/json",
              text: JSON.stringify(
                {
                  organizationId: tenant.orgId,
                  order,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (error) {
        if (error instanceof ResourceNotFoundError) {
          throw error;
        }
        if (error instanceof DbConfigError) {
          console.error(
            `${tenantLogPrefix(tenant)} [resource:company-order:config] Failed: ${sanitizeDbError(error)}`,
          );
          throw new Error("Could not read order resource right now.");
        }
        console.error(
          `${tenantLogPrefix(tenant)} [resource:company-order] Failed: ${sanitizeDbError(error)}`,
        );
        throw new Error("Could not read order resource right now.");
      }
    },
  );
}
