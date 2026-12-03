import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  describeSalesSchema,
  schemaTableInfoSchema,
} from "../db/queries";
import { withAuthenticatedPg } from "./context";

const describeSchemaInputSchema = z.object({});

const describeSchemaOutputSchema = z.object({
  tables: z.array(schemaTableInfoSchema),
});

/** Registers `describe_schema` for inspecting Stockroom's 3NF Neon tables, keys, constraints, and `staging.flat_sales`. */
export function registerDescribeSchemaTool(server: McpServer): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe Sales Schema",
      description:
        "Inspect Stockroom's Neon Postgres sales database design: columns, data types, composite primary keys (including org_id), foreign keys, UNIQUE constraints, and CHECK constraints across the normalized 3NF tables (categories, customers, products, orders, order_items) and staging.flat_sales. Use this first when asked to explain the database schema or normalization rules. Read-only; does not accept SQL.",
      inputSchema: describeSchemaInputSchema,
      outputSchema: describeSchemaOutputSchema,
      annotations: {
        title: "Describe Sales Schema",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    () =>
      withAuthenticatedPg(
        "Could not inspect the Neon Postgres schema right now.",
        async (client) => {
          const result = await describeSalesSchema(client);
          const lines = result.tables.map((t) => {
            const pk =
              t.primaryKey.length > 0 ? `PK (${t.primaryKey.join(", ")})` : "no PK";
            const fks =
              t.foreignKeys.length > 0
                ? t.foreignKeys
                    .map(
                      (fk) =>
                        `FK (${fk.columns.join(", ")}) -> ${fk.referencesTable} (${fk.referencesColumns.join(", ")}) [${fk.onDelete}]`,
                    )
                    .join("; ")
                : "no FKs";
            return `- ${t.schema}.${t.tableName} [${t.role}]: ${t.columns.length} cols | ${pk} | ${fks}`;
          });

          return {
            content: [
              {
                type: "text",
                text: `Stockroom Postgres schema (${result.tables.length} tables):\n${lines.join("\n")}`,
              },
            ],
            structuredContent: result,
          };
        },
      ),
  );
}
