import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  BUSINESS_QUESTIONS,
  answerBusinessQuestion,
  answerBusinessQuestionOutputSchema,
} from "../db/queries";
import { withAuthenticatedPg } from "./context";

const answerBusinessQuestionInputSchema = z.object({
  question: z
    .enum(BUSINESS_QUESTIONS)
    .describe(
      "Named business question to run via fixed parameterized SQL scoped to your active company: 'monthly_revenue', 'top_products', 'best_customers', 'revenue_by_category', 'revenue_by_city', 'order_status_breakdown', 'average_order_value', 'price_drift_check', 'unordered_catalog_products', or 'repeat_customer_rate'.",
    ),
  limit: z
    .number()
    .int("Limit must be a whole number.")
    .min(1, "Limit must be at least 1.")
    .max(50, "Limit must be 50 or fewer.")
    .default(10)
    .describe(
      "Maximum number of result rows to return (1 to 50, defaults to 10).",
    ),
});

/** Registers `answer_business_question` executing fixed parameterized SQL scoped strictly to `caller.orgId`. */
export function registerAnswerBusinessQuestionTool(server: McpServer): void {
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer Sales Business Question",
      description:
        "Answer one of ten named Stockroom wholesale sales questions (monthly_revenue, top_products, best_customers, revenue_by_category, revenue_by_city, order_status_breakdown, average_order_value, price_drift_check, unordered_catalog_products, repeat_customer_rate) against the normalized 3NF tables in Neon Postgres. Uses fixed parameterized SQL strictly scoped to your signed-in company—never accepts raw SQL or company IDs.",
      inputSchema: answerBusinessQuestionInputSchema,
      outputSchema: answerBusinessQuestionOutputSchema,
      annotations: {
        title: "Answer Sales Business Question",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    ({ question, limit }) =>
      withAuthenticatedPg(
        `Could not run business question "${question}" against Neon Postgres right now.`,
        async (client, caller) => {
          const answer = await answerBusinessQuestion(
            client,
            caller.orgId,
            question,
            limit,
          );
          const formattedRows = answer.rows
            .map((row) =>
              Object.entries(row)
                .map(([k, v]) => `${k}: ${String(v)}`)
                .join(" | "),
            )
            .join("\n");

          const text =
            answer.rows.length > 0
              ? `${answer.summary}\n${formattedRows}`
              : answer.summary;

          return {
            content: [{ type: "text", text }],
            structuredContent: { ...answer },
          };
        },
      ),
  );
}
