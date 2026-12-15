import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { TOOL_SCOPES } from "../src/security/tool-catalogue.ts";
import { WIDGET_URIS } from "../src/widgets/uris.ts";

const VALID_SCREENS = [
  "stock-table",
  "reorder-form",
  "po-card",
  "inventory-dashboard",
  "none",
] as const;

const clientResultSchema = z.object({
  status: z.enum(["pending", "pass", "fail"]),
  observed: z.string().nullable(),
  requestId: z.string().nullable(),
});

export const evalCaseSchema = z.object({
  id: z.string().regex(/^\d{2}$/),
  persona: z.enum(["staff", "supervisor", "manager"]),
  company: z.enum(["company-a", "company-b"]),
  prompt: z.string().trim().min(10),
  expectedTool: z
    .string()
    .refine(
      (tool) => Object.hasOwn(TOOL_SCOPES, tool),
      "Unknown tool not present in TOOL_SCOPES.",
    ),
  expectedScreen: z.enum(VALID_SCREENS),
  expectedOutcome: z.string().trim().min(1),
  passCriteria: z.string().trim().min(10),
  results: z.object({
    claudeWeb: clientResultSchema,
    claudeDesktop: clientResultSchema,
    chatGpt: clientResultSchema,
  }),
});

export const evalSuiteSchema = z
  .array(evalCaseSchema)
  .length(25)
  .superRefine((cases, ctx) => {
    const ids = new Set<string>();
    const personas = new Set<string>();
    const screens = new Set<string>();
    const tools = new Set<string>();
    for (const c of cases) {
      if (ids.has(c.id)) {
        ctx.addIssue({
          code: "custom",
          message: `Duplicate eval case id "${c.id}".`,
        });
      }
      ids.add(c.id);
      personas.add(c.persona);
      screens.add(c.expectedScreen);
      tools.add(c.expectedTool);
    }
    for (const p of ["staff", "supervisor", "manager"]) {
      if (!personas.has(p)) {
        ctx.addIssue({ code: "custom", message: `Missing persona "${p}".` });
      }
    }
    for (const s of ["stock-table", "reorder-form", "po-card", "inventory-dashboard"]) {
      if (!screens.has(s)) {
        ctx.addIssue({ code: "custom", message: `Missing UI screen coverage "${s}".` });
      }
    }
    if (!cases.some(c=>c.expectedOutcome==="refuse")) ctx.addIssue({code:"custom",message:"Missing refusal case"});
    if (!tools.has("preview_inventory_csv") || !tools.has("start_inventory_csv_import")) {
      ctx.addIssue({ code: "custom", message: "Missing CSV queue extra eval case." });
    }
    if (!tools.has("get_workflow_status")) {
      ctx.addIssue({ code: "custom", message: "Missing workflow extra eval case." });
    }
  });

export type EvalSuiteCase = z.infer<typeof evalCaseSchema>;

export async function loadAndValidateEvalSuite(
  promptsPath = resolve("evals/prompts.json"),
): Promise<{
  cases: EvalSuiteCase[];
  widgetCount: number;
  toolCount: number;
}> {
  const raw = await readFile(promptsPath, "utf8");
  const cases = evalSuiteSchema.parse(JSON.parse(raw));
  const matrix = await readFile(resolve("evals/manual-results.md"), "utf8");
  const tick = String.fromCharCode(96);
  for (const item of cases) {
    const row = matrix.split("\n").find(line => line.startsWith("| " + item.id + " |"));
    const fields = row?.split("|").map(cell => cell.trim());
    const persona = item.persona + " (Company " + item.company.slice(-1).toUpperCase() + ")";
    if (!fields || fields[2] !== persona || fields[3] !== tick + item.expectedTool + tick ||
        !fields[4]?.startsWith(tick + item.expectedScreen + tick) ||
        Object.values(item.results).some((result, i) =>
          fields[i+5]?.toLowerCase() !== result.status ||
          (result.status !== "pending" && !result.observed?.trim())
        )) throw new Error("Check manual client matrix and evidence for case " + item.id);
  }
  return {
    cases,
    widgetCount: Object.keys(WIDGET_URIS).length,
    toolCount: Object.keys(TOOL_SCOPES).length,
  };
}

/**
 * Optional online evaluation runner (`--paid`), matching Step 20's Anthropic API
 * MCP connector verification pattern against an authenticated read-only staging URL.
 */
async function runPaidStagingEvaluation() {
  const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
  const model = process.env.STOCKROOM_EVAL_MODEL?.trim() || "claude-sonnet-4-5-20250929";
  const mcpUrl = process.env.STOCKROOM_EVAL_STAGING_URL?.trim();
  const token = process.env.STOCKROOM_EVAL_READ_TOKEN?.trim();
  if (!apiKey || !mcpUrl || !token) {
    throw new Error(
      "Paid evaluation requires ANTHROPIC_API_KEY, STOCKROOM_EVAL_STAGING_URL, and STOCKROOM_EVAL_READ_TOKEN.",
    );
  }

  const { cases } = await loadAndValidateEvalSuite();
  const persona=z.enum(["manager","staff","supervisor"]).parse(process.env.STOCKROOM_EVAL_PERSONA);
  const company=z.enum(["company-a","company-b"]).parse(process.env.STOCKROOM_EVAL_COMPANY);
  const readOnlyCases = cases.filter((c) => c.persona===persona && c.company===company && !c.expectedOutcome.includes("refuse") &&
    ["open_inventory_dashboard", "list_warehouse_stock", "open_reorder_form", "get_purchase_order", "get_workflow_status"].includes(
      c.expectedTool,
    ),
  );

  const summaryRows: Array<{ id: string; expectedTool: string; toolObserved: boolean }> = [];
  for (const entry of readOnlyCases) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "mcp-client-2025-11-20",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model,
        max_tokens: 1024,
        mcp_servers: [
          {
            type: "url",
            url: mcpUrl,
            name: "stockroom-inventory",
            authorization_token: token,
          },
        ],
        messages: [{ role: "user", content: entry.prompt }],
      }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) {
      throw new Error(`Anthropic eval API returned HTTP ${res.status} on case ${entry.id}.`);
    }
    const data = (await res.json()) as { content?: Array<{ type?: string; name?: string }> };
    const calledTool = (data.content ?? []).some(
      (block) =>
        (block.type === "mcp_tool_use" || block.type === "tool_use") &&
        block.name === entry.expectedTool,
    );
    summaryRows.push({
      id: entry.id,
      expectedTool: entry.expectedTool,
      toolObserved: calledTool,
    });
  }

  await writeFile(
    resolve("evals/automated-results.json"),
    JSON.stringify(
      {
        checkedAt: new Date().toISOString(),
        model,
        casesChecked: summaryRows.length,
        persona,company,toolMatches: summaryRows.filter((r) => r.toolObserved).length,
        results: summaryRows,
      },
      null,
      2,
    ),
  );
}

if (import.meta.main) {
  const paid = process.argv.includes("--paid");
  if (paid) {
    runPaidStagingEvaluation().catch((err) => {
      console.error(err instanceof Error ? err.message : "Paid evaluation failed.");
      process.exitCode = 1;
    });
  } else {
    loadAndValidateEvalSuite()
      .then(({ cases, widgetCount, toolCount }) => {
        console.log(
          `Eval suite valid: ${cases.length} cases targeting ${new Set(cases.map(c => c.expectedTool)).size} of ${toolCount} registered tools and ${widgetCount} widgets (live client results remain pending).`,
        );
      })
      .catch((err) => {
        console.error(err instanceof Error ? err.message : "Eval validation failed.");
        process.exitCode = 1;
      });
  }
}
