import {
  CLIENT_CAPABILITIES_META_KEY,
  inputRequired,
  type McpServer,
} from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import {
  getContextScopes,
  getPropsScopes,
  SCOPE_ADMIN,
  SCOPE_READ,
  requireToolScope,
} from "../security/scopes";
import { credits } from "../durable-objects/credits";
import { canManage, change } from "../billing/stripe";
import { listed, plans } from "../billing/pricing";
import {
  confirmationInputFields,
  confirmationRequiredOutputSchema,
  requireConfirmation,
  getRequestStateCodec,
  argsHashFor,
  type ConfirmationPayload,
} from "../security/confirmations";
import {
  enforceWriteRateLimit,
  requireCallerForTool,
  getRuntimeEnv,
  getRuntimeBaseUrl,
  toolError,
} from "./context";
import { WIDGET_URIS } from "../widgets/registry";

const usage = z.object({
  company: z.string(),
  targets: z.record(
    z.string(),
    z.object({ monthly: z.number(), credits: z.number() }),
  ),
  plan: z.string(),
  allowance: z.number(),
  used: z.number(),
  reserved: z.number(),
  remaining: z.number(),
  reset: z.string(),
  advice: z.string(),
  options: z.array(z.string()),
});
const update = z.object({ message: z.string(), url: z.string().optional() });
export function registerBilling(server: McpServer) {
  if (listed(getRuntimeEnv())) return;
  requireToolScope(
    registerAppTool(
      server,
      "get_my_plan",
      {
        title: "Company usage",
        description:
          "Check this company's subscription, remaining credits, holds and next reset. Always free.",
        inputSchema: z.strictObject({}),
        outputSchema: usage,
        _meta: { ui: { resourceUri: WIDGET_URIS.plan } },
        annotations: {
          title: "Company usage",
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (_, ctx) => {
        const auth = requireCallerForTool();
        if (!auth.ok) return auth.response;
        const v = await credits(getRuntimeEnv(), auth.caller.orgId).snapshot();
        const manager =
          canManage(auth.caller.role) &&
          (getContextScopes(ctx) ?? getPropsScopes() ?? []).includes(
            SCOPE_ADMIN,
          );
        const advice =
          v.phase === "pending"
            ? "Renewal is being processed. Existing jobs remain authorized. Check again after payment verification."
            : v.phase === "revoked"
              ? "Renewal grace expired. Ask an admin to resolve the outstanding invoice."
              : v.scheduled
                ? `Scheduled change to ${v.scheduled} at renewal.`
                : v.grace
                  ? "Failed renewal in grace. Ask an admin to select the current paid plan to reopen the hosted invoice."
                  : v.ending
                    ? "Access ends at renewal."
                    : !manager
                      ? "Ask your company admin or reconnect with admin permission."
                      : v.plan === "Team"
                        ? "Wait for renewal if credits run out."
                        : "Ask to upgrade in chat. Payment opens separately on Stripe.";
        const data = usage.parse({
          ...v,
          company: auth.caller.orgName,
          targets: Object.fromEntries(
            Object.entries(plans).map(([code, p]) => [
              code,
              { monthly: p.cents / 100, credits: p.credits },
            ]),
          ),
          reset: new Date(v.reset).toISOString(),
          advice,
          options:
            manager && !v.ending
              ? v.phase === "pending"
                ? []
                : v.scheduled
                  ? ["Free"]
                  : v.grace || v.phase === "revoked"
                    ? [v.paidPlan, "Free"]
                    : Object.keys(plans).filter((p) => p !== v.plan)
              : [],
        });
        return {
          content: [
            {
              type: "text" as const,
              text: `${data.company} / ${v.plan}: ${v.remaining} of ${v.allowance} credits left, ${v.used} used, ${v.reserved} reserved. Next boundary ${data.reset}. ${advice} ${data.options.map((code) => `${code} ${data.targets[code]!.monthly}/month for ${data.targets[code]!.credits} credits`).join(". ")}`,
            },
          ],
          structuredContent: data,
        };
      },
    ),
    SCOPE_READ,
  );
  requireToolScope(
    server.registerTool(
      "manage_subscription",
      {
        title: "Change company subscription",
        description:
          "Only on an explicit admin request. Pro $19/month, Team $49/month, Free cancels at renewal. Use Stripe outside chat. Never collect payment details.",
        inputSchema: z.strictObject({
          plan: z.enum(["Free", "Pro", "Team"]),
          ...confirmationInputFields,
        }),
        outputSchema: z.union([update, confirmationRequiredOutputSchema]),
        annotations: {
          title: "Change company subscription",
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async ({ plan, confirmationToken, confirmation }, ctx) => {
        const auth = requireCallerForTool();
        if (!auth.ok) return auth.response;
        const { caller } = auth,
          env = getRuntimeEnv();
        if (!canManage(caller.role) || listed(env))
          return toolError(
            "Only a company owner or admin can change the subscription.",
          );
        const rate = await enforceWriteRateLimit(caller);
        if (!rate.ok) return rate.response;
        const result = (message: string, url?: string) => ({
          content: [
            { type: "text" as const, text: message + (url ? " " + url : "") },
          ],
          structuredContent: update.parse({ message, url }),
        });
        const state = ctx.mcpReq.requestState<ConfirmationPayload>();
        if (state?.tool === "stripe_return") {
          if (
            state.userId !== caller.userId ||
            state.orgId !== caller.orgId ||
            state.argsHash !== (await argsHashFor({ plan }))
          )
            return toolError("Invalid checkout response.");
          return result(
            "Check get_my_plan. Only verified Stripe notifications change access.",
          );
        }
        const v = await credits(env, caller.orgId).snapshot();
        const gate = await requireConfirmation({
          caller,
          ctx,
          tool: "manage_subscription",
          boundArgs: { plan, revision: v.revision },
          summary: `Change ${caller.orgName} to ${plan} ($${plans[plan].cents / 100}/month)? Review the exact prorated difference on Stripe before approving payment. Downgrades and cancellation apply at renewal. Changing plans closes any unfinished Checkout.`,
          typedValue: plan.toUpperCase(),
          typedNoun: "the selected plan in uppercase",
          confirmationToken,
          confirmation,
        });
        if (!gate.confirmed) return gate.response;
        try {
          const url = await change(
            env,
            caller,
            plan,
            getRuntimeBaseUrl(),
            v.revision,
          );
          if (!url)
            return result(
              "Change requested. Check get_my_plan for verified status.",
            );
          const caps = (
            ctx.mcpReq.envelope as Record<string, unknown> | undefined
          )?.[CLIENT_CAPABILITIES_META_KEY] as
            { elicitation?: { url?: unknown } } | undefined;
          if (caps?.elicitation?.url) {
            const requestState = await getRequestStateCodec().mint(
              {
                v: 1,
                tool: "stripe_return",
                orgId: caller.orgId,
                userId: caller.userId,
                argsHash: await argsHashFor({ plan }),
                jti: crypto.randomUUID(),
              },
              ctx,
            );
            return inputRequired({
              requestState,
              inputRequests: {
                checkout: inputRequired.elicitUrl({
                  message:
                    "Review the amount on Stripe and approve only if correct.",
                  url,
                }),
              },
            });
          }
          return result(
            "Open Stripe in your browser and review the amount before approval. Access changes after payment verification.",
            url,
          );
        } catch {
          return toolError(
            "Unable to change subscription. Check current or pending changes and Stripe test configuration.",
          );
        }
      },
    ),
    SCOPE_ADMIN,
  );
}
