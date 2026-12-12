import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { costs, importCost, listed, MAX_REPORT_YEARS } from "./pricing";
import { getUserStateStub } from "../durable-objects/user-state";
import { operation } from "./operation";
import { credits } from "../durable-objects/credits";
import { argsHashFor } from "../security/confirmations";
import { parseOrderImportCsv } from "../queues/order-imports";
import {
  requireCallerForTool,
  handleTenantToolError,
  getRuntimeEnv,
  getRuntimeBaseUrl,
  toolError,
} from "../tools/context";
import { reconcile } from "./recovery";

type Args = Record<string, unknown>;
type Callback = (input: Args, ctx: ServerContext) => Promise<unknown>;
export function installMeter(server: McpServer) {
  const register = server.registerTool.bind(server);
  server.registerTool = ((
    name: string,
    config: unknown,
    callback: Callback,
  ) => {
    if (!Object.hasOwn(costs, name)) throw Error("Unpriced tool " + name);
    const wrapped: Callback = async (input, ctx) => {
      const auth = requireCallerForTool();
      if (!auth.ok) return auth.response;
      const { caller } = auth,
        env = getRuntimeEnv(),
        stub = credits(env, caller.orgId);
      const unit = costs[name as keyof typeof costs];
      const prior =
        name === "submit_draft"
          ? await getUserStateStub(env, caller).peekDraftForSubmit()
          : undefined;
      const recovery =
        name === "get_my_plan" ||
        name === "manage_subscription" ||
        prior?.status === "already_submitted";
      const weight =
        unit === "csv"
          ? 25
          : unit === "annual"
            ? 20
            : name === "open_order_form"
              ? 5
              : 1;
      if (!(await stub.throttle(recovery, weight)))
        return toolError(
          "Company request rate exceeded. Retry next minute. If the monthly operations budget is exhausted, contact support.",
        );
      if (!recovery && (await stub.claimSweep())) await reconcile(env, caller);
      const v = await stub.snapshot();
      if (name === "submit_draft") {
        // Mark this execution read-only. A concurrent replacement must never enter the write path.
        if (prior?.status === "already_submitted")
          return operation.run(
            {
              receiptOnly: true,
              id: "",
              amount: 0,
              job: null,
              cycle: v.cycle,
              revision: v.revision,
              writing: false,
              quote: "",
            },
            () => callback(input, ctx),
          );
      }
      if (!unit) return callback(input, ctx); // Recovery and company administration remain accessible.
      const year = Number(input.year ?? new Date().getUTCFullYear());
      const years = Number(input.endYear ?? year) - year + 1;
      if (unit === "annual" && years < 1)
        return toolError(
          `endYear (${input.endYear}) must be the same as or later than year (${year}).`,
        );
      if (unit === "annual" && years > MAX_REPORT_YEARS)
        return toolError(
          `A report covers at most ${MAX_REPORT_YEARS} years; narrow the span.`,
        );
      let amount: number;
      try {
        amount =
          unit === "csv"
            ? importCost(parseOrderImportCsv(String(input.csv)).totalRows)
            : unit === "annual"
              ? 10 * years
              : unit;
      } catch (error) {
        return handleTenantToolError(
          caller,
          name,
          "Could not parse CSV input.",
          error,
        );
      }
      const fingerprint = await argsHashFor({
        name,
        input,
        user: caller.userId,
      });
      const retry = (ctx.mcpReq._meta as Record<string, unknown> | undefined)?.[
        "stockroom.dev/idempotency-key"
      ];
      const id =
        typeof retry === "string" && retry.length > 0 && retry.length <= 128
          ? await argsHashFor({ retry, user: caller.userId, name })
          : typeof unit === "number" &&
              !["create_order", "submit_draft", "add_policy_document"].includes(
                name,
              )
            ? "rpc-" +
              (await argsHashFor({ fingerprint, request: ctx.mcpReq.id }))
            : crypto.randomUUID();
      const job =
        unit === "csv"
          ? "IMP-" +
            crypto.randomUUID().replaceAll("-", "").slice(0, 16).toUpperCase()
          : unit === "annual"
            ? crypto.randomUUID()
            : null;
      // The client key deduplicates successful calls. A fresh receipt fences each write attempt.
      const receipt = crypto.randomUUID();
      const decision = await stub.reserve(
        id,
        fingerprint,
        amount,
        v.revision,
        v.cycle,
        job,
        receipt,
        job ? v.remaining : undefined,
      );
      if (decision === "limit") {
        const latest = await stub.snapshot();
        const help = listed(env)
          ? ""
          : caller.role === "admin" && latest.plan !== "Team"
            ? ` Ask to upgrade via manage_subscription or check get_my_plan. Upgrade instructions: ${getRuntimeBaseUrl()}/billing/options`
            : " Check get_my_plan for recovery options.";
        return toolError(
          `Usage limit reached. Need ${amount} credits, ${latest.remaining} remaining. Reset ${new Date(latest.reset).toISOString()}.${help}`,
        );
      }
      if (decision !== "ok")
        return toolError(
          "Operation " +
            decision +
            ". Check status before starting another action.",
        );
      // Future high-cost tools must opt into sealed consent before dispatch.
      if (amount * 10 >= v.allowance && unit !== "annual" && unit !== "csv") {
        await stub.settle(id, 0, receipt);
        return toolError(
          "This request needs cost confirmation before it can run.",
        );
      }
      const op = {
        id: receipt,
        amount,
        job,
        cycle: v.cycle,
        revision: v.revision,
        writing: false,
        quote: `Maximum ${amount} credits (${+((100 * amount) / v.allowance).toFixed(3)}% of ${v.allowance}). ${v.remaining} remaining, at least ${v.remaining - amount} afterward.`,
      };
      let success = false;
      try {
        const result = (await operation.run(op, () =>
          callback(input, ctx),
        )) as {
          isError?: boolean;
          resultType?: string;
          structuredContent?: Args;
        };
        const panels = result.structuredContent?.panels;
        const unavailable =
          name === "open_sales_dashboard" &&
          Array.isArray(panels) &&
          panels.every((p) => p?.kind === "unavailable");
        success =
          !unavailable &&
          !result.isError &&
          result.resultType !== "input_required" &&
          result.structuredContent?.status !== "confirmation_required" &&
          !result.structuredContent?.alreadySubmitted;
        return result;
      } finally {
        if (!op.writing)
          await stub.settle(id, success && !job ? amount : 0, receipt);
        else if (success && job) await stub.dispatched(job);
        else if (success && !job) await stub.settle(id, amount, receipt);
        else if (!success) await reconcile(env, caller, job ?? undefined, id);
      }
    };
    return Reflect.apply(register, server, [name, config, wrapped]);
  }) as typeof server.registerTool;
}
