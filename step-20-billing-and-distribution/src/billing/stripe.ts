import { z } from "zod";
import { withTenantDb, lookupBillingRoute } from "../tenant/router";
import {
  resolveTenantRoutingForOrg,
  resolveTenantContext,
} from "../tenant/context";
import type { TenantContext } from "../tenant/helpers";
import type { PgClientLike } from "../db/client";
import { credits } from "../durable-objects/credits";
import { freeGrant, listed, plans, type Grant, type Plan } from "./pricing";

export const events = [
  "checkout.session.completed",
  "checkout.session.expired",
  "checkout.session.async_payment_succeeded",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.paid",
  "invoice.payment_failed",
] as const;
const identifier = z.string().regex(/^[a-zA-Z0-9_]+$/);
const apiVersion = "2025-06-30.basil";
const eventSchema = z.object({
  api_version: z.literal(apiVersion),
  id: identifier,
  created: z.number().int(),
  type: z.enum(events),
  livemode: z.literal(false),
  data: z.object({
    object: z.object({
      id: identifier,
      livemode: z.literal(false),
      parent: z
        .object({
          type: z.string(),
          subscription_details: z
            .object({ subscription: identifier })
            .nullish(),
        })
        .nullish(),
    }),
  }),
});
const session = z.object({
  id: identifier.regex(/^cs_test_/),
  livemode: z.literal(false),
  mode: z.literal("subscription"),
  url: z.string().nullish(),
  customer: identifier.nullish(),
  subscription: identifier.nullish(),
  status: z.string(),
  payment_status: z.string(),
});
const invoice = z.object({
  id: identifier,
  livemode: z.literal(false),
  status: z.string(),
  billing_reason: z.string().nullish(),
  attempt_count: z.number().int().optional(),
  customer: identifier.optional(),
  currency: z.string().optional(),
  parent: z
    .object({
      type: z.string(),
      subscription_details: z.object({ subscription: identifier }).nullish(),
    })
    .nullish(),
  lines: z
    .object({
      data: z.array(
        z.object({
          invoice: identifier.nullish(),
          amount: z.number(),
          period: z.object({ start: z.number(), end: z.number() }),
          pricing: z
            .object({
              price_details: z.object({ price: identifier }).nullish(),
            })
            .nullish(),
          parent: z
            .object({
              type: z.string(),
              subscription_item_details: z
                .object({
                  subscription: identifier,
                  subscription_item: identifier,
                  proration: z.boolean(),
                })
                .nullish(),
            })
            .nullish(),
        }),
      ),
    })
    .optional(),
  hosted_invoice_url: z.string().nullish(),
});
const subscription = z.object({
  id: identifier,
  livemode: z.literal(false),
  customer: identifier,
  status: z.string(),
  cancel_at_period_end: z.boolean(),
  latest_invoice: invoice.nullable(),
  pending_update: z.object({}).nullish(),
  schedule: identifier.nullish(),
  items: z.object({
    data: z
      .array(
        z.object({
          id: identifier,
          quantity: z.literal(1),
          current_period_start: z.number(),
          current_period_end: z.number(),
          price: z.object({
            id: identifier,
            product: identifier,
            currency: z.literal("usd"),
            unit_amount: z.number(),
            recurring: z.object({
              interval: z.literal("month"),
              interval_count: z.literal(1),
            }),
          }),
        }),
      )
      .length(1),
  }),
});
type Sub = z.infer<typeof subscription>;
interface Account extends Grant {
  session?: string;
  sub?: string;
  customer?: string;
  last?: number;
  attempt?: number;
  requested?: Plan;
  invoiceId?: string;
  intent?: {
    plan: Plan;
    origin: string;
    created: number;
    // Absent on legacy requests that used an absolute expires_at.
    request?: { key: string; params: Record<string, string> };
  };
  portal?: { until: number; source: string; key: string };
  upgrade?: { item: string; end: number; fromInvoice: string };
}
export function reference(e: z.infer<typeof eventSchema>) {
  const o = e.data.object;
  return e.type.startsWith("invoice.")
    ? o.parent?.type === "subscription_details"
      ? o.parent.subscription_details?.subscription
      : undefined
    : o.id;
}
export async function verifySignature(
  body: ArrayBuffer,
  header: string,
  secret: string,
  now = Date.now(),
) {
  const parts = header.split(",").map((s) => s.trim());
  const t = parts.find((p) => p.startsWith("t="))?.slice(2);
  if (
    !secret.startsWith("whsec_") ||
    !t ||
    !/^\d+$/.test(t) ||
    Math.abs(now - Number(t) * 1000) > 300000
  )
    return false;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const bytes = encoder.encode(t + ".");
  const raw = new Uint8Array(bytes.length + body.byteLength);
  raw.set(bytes);
  raw.set(new Uint8Array(body), bytes.length);
  for (const p of parts) {
    if (!/^v1=[\da-f]{64}$/i.test(p)) continue;
    const mac = Uint8Array.from(p.slice(3).match(/../g)!, (h) =>
      parseInt(h, 16),
    );
    if (await crypto.subtle.verify("HMAC", key, mac, raw)) return true;
  }
  return false;
}
export async function api(
  env: Env,
  path: string,
  params?: Record<string, string>,
  key?: string,
) {
  const secret = env.STRIPE_SECRET_KEY;
  if (!secret?.startsWith("sk_test_")) throw Error("Test credentials required");
  const response = await fetch("https://api.stripe.com/v1/" + path, {
    method: params ? "POST" : "GET",
    redirect: "manual",
    signal: AbortSignal.timeout(8000),
    headers: {
      Authorization: "Bearer " + secret,
      "Stripe-Version": apiVersion,
      ...(key ? { "Idempotency-Key": key } : {}),
    },
    body: params ? new URLSearchParams(params) : undefined,
  });
  if (!response.ok) throw Error("Stripe unavailable");
  const data = z
    .object({ livemode: z.literal(false) })
    .passthrough()
    .parse(await response.json());
  return data;
}
async function current(env: Env, id: string) {
  const s = subscription.parse(
    await api(
      env,
      "subscriptions/" + identifier.parse(id) + "?expand[]=latest_invoice",
    ),
  );
  if (s.id !== id) throw Error("Subscription mismatch");
  return s;
}
export function validatedPlan(s: Sub) {
  const price = s.items.data[0]!.price;
  const plan = (["Pro", "Team"] as const).find(
    (p) =>
      plans[p].price === price.id &&
      plans[p].product === price.product &&
      plans[p].cents === price.unit_amount,
  );
  if (!plan) throw Error("Unknown price"); // Never infer tier from an amount alone.
  return plan;
}
function matchesInvoice(s: Sub, upgrade: boolean) {
  const bill = s.latest_invoice,
    item = s.items.data[0]!;
  if (
    !bill ||
    bill.customer !== s.customer ||
    bill.currency !== "usd" ||
    bill.parent?.type !== "subscription_details" ||
    bill.parent.subscription_details?.subscription !== s.id
  )
    return false;
  return (
    bill.lines?.data.some((line) => {
      const detail = line.parent?.subscription_item_details;
      return (
        line.invoice === bill.id &&
        line.parent?.type === "subscription_item_details" &&
        detail?.subscription === s.id &&
        detail.subscription_item === item.id &&
        detail.proration === upgrade &&
        line.pricing?.price_details?.price === item.price.id &&
        line.amount > 0 &&
        line.period.end === item.current_period_end &&
        (upgrade
          ? line.period.start >= item.current_period_start &&
            line.period.start < line.period.end
          : line.period.start === item.current_period_start)
      );
    }) === true
  );
}
// Reconcile the current provider object rather than applying an event snapshot.
export function transition(a: Account, s: Sub, created: number): Account {
  if (created < (a.last ?? 0) || s.id !== a.sub || s.customer !== a.customer)
    return a;
  const item = s.items.data[0]!,
    start = item.current_period_start * 1000,
    end = item.current_period_end * 1000;
  const next = {
    ...a,
    last: created,
    revision: a.revision + 1,
    cancel: s.cancel_at_period_end,
    scheduled: s.schedule ? a.scheduled : undefined,
  };
  if (["canceled", "incomplete_expired", "paused"].includes(s.status)) {
    return {
      ...freeGrant(),
      generation: a.generation + 1,
      revision: next.revision,
      last: created,
      attempt: (a.attempt ?? 0) + 1,
      renewal: a.renewal,
    };
  }
  if (s.status === "past_due" || s.status === "unpaid")
    return {
      ...next,
      failed:
        a.plan !== "Free" &&
        s.latest_invoice?.billing_reason === "subscription_cycle" &&
        ["open", "uncollectible"].includes(s.latest_invoice.status) &&
        (s.latest_invoice.attempt_count ?? 0) > 0 &&
        start === a.end &&
        matchesInvoice(s, false),
      cancel: s.cancel_at_period_end,
    };
  if (s.status !== "active" || s.latest_invoice?.status !== "paid") return next;
  const plan = validatedPlan(s);
  if (start < a.start || end < a.end || end <= start) return a;
  const renewed =
    a.end > 0 &&
    start >= a.end &&
    s.latest_invoice.billing_reason === "subscription_cycle";
  // A proration must never move the credit boundary.
  if (a.end && !renewed && (start !== a.start || end !== a.end)) return next;
  if (
    a.end &&
    !renewed &&
    plan !== a.plan &&
    s.latest_invoice.billing_reason !== "subscription_update"
  )
    return next;
  const upgrade = a.plan === "Pro" && plan === "Team" && !renewed;
  if (a.invoiceId === s.latest_invoice.id) return next;
  if (!a.end && s.latest_invoice.billing_reason !== "subscription_create")
    return next;
  if (
    upgrade &&
    (!a.upgrade ||
      a.upgrade.item !== item.id ||
      a.upgrade.end !== end ||
      a.upgrade.fromInvoice !== a.invoiceId)
  )
    return next;
  if (a.end && !renewed && !upgrade) return next;
  if (!matchesInvoice(s, upgrade)) return next;
  if (!renewed && plans[plan].credits < plans[a.plan].credits) return next;
  return {
    ...next,
    plan,
    invoiceId: s.latest_invoice.id,
    scheduled: renewed ? undefined : next.scheduled,
    upgrade: undefined,
    portal: undefined,
    start,
    end,
    cancel: s.cancel_at_period_end,
    failed: false,
    renewal: renewed ? start : a.renewal,
  };
}
async function lock(tx: PgClientLike, keys: string[]): Promise<Account> {
  await tx.query(
    "INSERT INTO billing_accounts(org_id,environment) VALUES($1,$2) ON CONFLICT DO NOTHING",
    keys,
  );
  const r = await tx.query<{ state: Account }>(
    "SELECT state FROM billing_accounts WHERE org_id=$1 AND environment=$2 FOR UPDATE",
    keys,
  );
  return { ...freeGrant(), ...r.rows[0]!.state };
}
async function save(tx: PgClientLike, keys: string[], a: Account) {
  await tx.query(
    "UPDATE billing_accounts SET state=$3,plan=$4,revision=$5 WHERE org_id=$1 AND environment=$2",
    [...keys, JSON.stringify(a), a.plan, a.revision],
  );
}
async function bind(
  tx: PgClientLike,
  keys: string[],
  ref: string,
  sessionId: string,
) {
  await tx.query(
    "INSERT INTO billing_refs(org_id,environment,ref,session_id) VALUES($1,$2,$3,$4) ON CONFLICT(org_id,environment,ref) DO NOTHING",
    [...keys, ref, sessionId],
  );
}
export async function webhook(request: Request, env: Env) {
  const reply = (status: number) => new Response(null, { status });
  if (request.method !== "POST") return reply(405);
  if (!env.STRIPE_WEBHOOK_SECRET) return reply(503);
  const raw = await request.arrayBuffer();
  if (
    raw.byteLength > 1048576 ||
    !(await verifySignature(
      raw,
      request.headers.get("stripe-signature") ?? "",
      env.STRIPE_WEBHOOK_SECRET,
    ))
  )
    return reply(400);
  try {
    const parsed = eventSchema.safeParse(
      JSON.parse(new TextDecoder().decode(raw)),
    );
    if (!parsed.success) return reply(400);
    const e = parsed.data,
      ref = reference(e);
    if (!ref) return reply(204);
    const route = await lookupBillingRoute(env, ref);
    if (!route) return reply(204);
    const tenant = await resolveTenantRoutingForOrg(env.AUTH_DB, route.orgId);
    if (!tenant || tenant.dbBinding !== route.dbBinding) return reply(503);
    const keys = [tenant.orgId, env.QUEUE_NAME_PREFIX];
    const grant = await withTenantDb(env, tenant, async (tx) => {
      const a = await lock(tx, keys);
      const inserted = await tx.query(
        "INSERT INTO billing_events(org_id,environment,event_id,created,kind,reference) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING event_id",
        [...keys, e.id, e.created, e.type, ref],
      );
      if (!inserted.rowCount || e.created < (a.last ?? 0)) return a;
      if (e.type.startsWith("checkout.")) {
        if (a.session !== ref) return a;

        const checkout = session.parse(
          await api(env, "checkout/sessions/" + ref),
        );
        if (checkout.id !== ref) throw Error("Session mismatch");
        if (checkout.status === "expired" && !a.sub) {
          delete a.session;
          delete a.requested;
          a.attempt = (a.attempt ?? 0) + 1;
          await save(tx, keys, a);
          return a;
        }
        if (
          checkout.status !== "complete" ||
          !checkout.subscription ||
          !checkout.customer
        )
          throw Error("Incomplete checkout");
        if (checkout.payment_status !== "paid") return a;
        if (
          a.sub &&
          (a.sub !== checkout.subscription || a.customer !== checkout.customer)
        )
          throw Error("Changed checkout");
        a.sub = checkout.subscription;
        a.customer = checkout.customer;
        await bind(tx, keys, a.sub, ref);
      } else if (a.sub !== ref) return a;
      const s = await current(env, a.sub!);
      if (s.customer !== a.customer) throw Error("Customer mismatch");
      if (
        a.plan === "Free" &&
        s.status === "active" &&
        validatedPlan(s) !== a.requested
      )
        throw Error("Unexpected checkout price");
      const result = transition(a, s, e.created);
      // Persist a one-use invoice claim under the same tenant lock as entitlement.
      if (result.invoiceId && result.invoiceId !== a.invoiceId) {
        // The current plan alone cannot distinguish a first purchase from
        // resubscription. Check immutable claims under the billing account lock.
        const firstPurchase =
          a.plan === "Free" &&
          s.latest_invoice?.billing_reason === "subscription_create" &&
          !(
            await tx.query(
              "SELECT 1 FROM billing_events WHERE org_id=$1 AND environment=$2 AND kind='entitlement' LIMIT 1",
              keys,
            )
          ).rowCount;
        const claim = await tx.query(
          "INSERT INTO billing_events(org_id,environment,event_id,created,kind,reference) VALUES($1,$2,$3,$4,'entitlement',$5) ON CONFLICT DO NOTHING RETURNING event_id",
          [...keys, "invoice:" + result.invoiceId, e.created, s.id],
        );
        if (!claim.rowCount) return a;
        if (firstPurchase) result.firstPaidInvoice = result.invoiceId;
      }
      await save(tx, keys, result);
      return result;
    });
    await credits(env, tenant.orgId).sync(grant);
    return reply(204);
  } catch {
    return reply(503);
  }
}
export function safeLink(url: string | undefined | null) {
  if (!url) return undefined;
  const u = new URL(url);
  if (
    ![
      "https://checkout.stripe.com",
      "https://invoice.stripe.com",
      "https://billing.stripe.com",
    ].includes(u.origin) ||
    u.username ||
    u.password
  )
    throw Error("Unexpected payment host");
  return u.href;
}
export function canManage(role: string) {
  return role === "admin" || role === "owner";
}
// Stripe starts its default 24-hour lifetime when it creates the session.
// Persist the exact parameters before sending, including the selected price.
function checkoutIntent(plan: Plan, origin: string, key: string) {
  return {
    plan,
    origin,
    created: Date.now(),
    request: {
      key,
      params: {
        mode: "subscription",
        "payment_method_types[0]": "card",
        "line_items[0][price]": plans[plan].price,
        "line_items[0][quantity]": "1",
        success_url: origin + "/billing/return",
        cancel_url: origin + "/billing/return",
      },
    },
  };
}

// Stop replaying before Stripe can prune the idempotency key.
const checkoutReplayWindow = 23 * 60 * 60 * 1000;

async function hostedUpgrade(env: Env, s: Sub, origin: string, key: string) {
  const config = env.PORTAL_CONFIGURATION;
  if (!/^bpc_[A-Za-z0-9]+$/.test(config))
    throw Error("Missing portal configuration");
  const policy = z
    .object({
      id: z.literal(config),
      active: z.literal(true),
      features: z.object({
        subscription_update: z.object({
          enabled: z.literal(true),
          proration_behavior: z.literal("always_invoice"),
          default_allowed_updates: z.array(z.string()),
          products: z
            .array(
              z.object({ product: identifier, prices: z.array(identifier) }),
            )
            .nullish(),
        }),
      }),
    })
    .parse(await api(env, "billing_portal/configurations/" + config));
  const feature = policy.features.subscription_update;
  if (
    feature.default_allowed_updates.length !== 1 ||
    !feature.default_allowed_updates.includes("price") ||
    (feature.products &&
      !feature.products.some(
        (p) =>
          p.product === plans.Team.product &&
          p.prices.includes(plans.Team.price),
      ))
  )
    throw Error("Unsupported portal configuration");
  const item = s.items.data[0]!;
  const result = await api(
    env,
    "billing_portal/sessions",
    {
      customer: s.customer,
      configuration: config,
      return_url: origin + "/billing/return",
      "flow_data[type]": "subscription_update_confirm",
      "flow_data[subscription_update_confirm][subscription]": s.id,
      "flow_data[subscription_update_confirm][items][0][id]": item.id,
      "flow_data[subscription_update_confirm][items][0][price]":
        plans.Team.price,
      "flow_data[subscription_update_confirm][items][0][quantity]": "1",
      "flow_data[after_completion][type]": "redirect",
      "flow_data[after_completion][redirect][return_url]":
        origin + "/billing/return",
    },
    key,
  );
  if (
    result.customer !== s.customer ||
    result.configuration !== config ||
    typeof result.url !== "string" ||
    new URL(result.url).origin !== "https://billing.stripe.com"
  )
    throw Error("Invalid portal response");
  return safeLink(result.url);
}

export async function change(
  env: Env,
  caller: TenantContext,
  plan: Plan,
  origin: string,
  expectedRevision?: number,
) {
  if (!canManage(caller.role) || listed(env)) throw Error("Forbidden");
  const keys = [caller.orgId, env.QUEUE_NAME_PREFIX];
  for (let pass = 0; pass < 5; pass++) {
    const outcome = await withTenantDb(env, caller, async (tx) => {
      const a = await lock(tx, keys);
      if (expectedRevision !== undefined && expectedRevision !== a.revision)
        throw Error("Stale consent");
      const live = await resolveTenantContext(
        env.AUTH_DB,
        caller.userId,
        caller.orgId,
        caller.requestId,
      );
      if (!live || !canManage(live.role) || live.dbBinding !== caller.dbBinding)
        throw Error("Permission changed");
      const attemptKey = () =>
        [env.QUEUE_NAME_PREFIX, caller.orgId, a.attempt ?? 0].join("-");
      if (!a.sub) {
        if (a.intent && !a.session) {
          const { request, created, plan: requested } = a.intent;
          if (request && Date.now() - created < checkoutReplayWindow) {
            const checkout = session.parse(
              await api(env, "checkout/sessions", request.params, request.key),
            );
            a.session = checkout.id;
            a.requested = requested;
            await bind(tx, keys, checkout.id, checkout.id);
            delete a.intent;
            await save(tx, keys, a);
            // A replay can return a cached open response. Check current status
            // after committing the binding, before handing out any URL.
            return false as const;
          }
          // Legacy or stale unbound attempts never returned a URL: links are
          // released only after the session reference transaction commits.
          delete a.intent;
          a.attempt = (a.attempt ?? 0) + 1;
          if (plan === "Free") {
            await save(tx, keys, a);
            return undefined;
          }
        }
        if (a.session) {
          delete a.intent;
          const path = "checkout/sessions/" + identifier.parse(a.session);
          let prior = session.parse(await api(env, path));
          if (prior.id !== a.session) throw Error("Session mismatch");
          if (prior.status === "open") {
            if (a.requested === plan && prior.url) return safeLink(prior.url);
            prior = session.parse(
              await api(env, path + "/expire", {}, attemptKey() + "-expire"),
            );
          }
          if (prior.id !== a.session || prior.status !== "expired")
            throw Error("Pending reconciliation");
          delete a.session;
          delete a.requested;
          a.attempt = (a.attempt ?? 0) + 1;
          if (plan === "Free") {
            await save(tx, keys, a);
            return undefined;
          }
        }
        if (plan === "Free") throw Error("Already Free");
        a.intent = checkoutIntent(plan, origin, attemptKey() + "-checkout-v2");
        await save(tx, keys, a);
        return false as const;
      }
      const key = attemptKey();
      const s = await current(env, a.sub);
      if (s.customer !== a.customer) throw Error("Wrong customer");
      if (plan === "Free") {
        // Let an administrator cancel even after a scheduled downgrade.
        if (s.schedule)
          await api(
            env,
            "subscription_schedules/" + s.schedule + "/release",
            {},
            key + "-release-" + s.schedule,
          );
        if (!s.cancel_at_period_end)
          await api(
            env,
            "subscriptions/" + s.id,
            { cancel_at_period_end: "true" },
            key + "-end-" + s.id,
          );
        return undefined;
      }
      if (
        s.latest_invoice?.status === "open" &&
        (s.pending_update
          ? plan === "Team" && a.plan === "Pro"
          : a.plan === plan)
      )
        return safeLink(s.latest_invoice.hosted_invoice_url);
      const expiredUpgrade =
        !s.pending_update &&
        s.latest_invoice?.status === "void" &&
        s.latest_invoice.billing_reason === "subscription_update";
      if (
        (s.schedule && plan !== "Pro") ||
        s.pending_update ||
        s.status !== "active" ||
        s.cancel_at_period_end ||
        (!expiredUpgrade && s.latest_invoice?.status !== "paid")
      )
        throw Error("Pending change or payment");
      const item = s.items.data[0]!,
        currentPlan = validatedPlan(s);
      if (currentPlan === plan || a.plan !== currentPlan)
        throw Error("Check current plan");
      const updateKey =
        key +
        "-" +
        s.id +
        "-" +
        item.current_period_start +
        "-" +
        currentPlan +
        "-" +
        plan;
      if (plan === "Team") {
        if (
          !a.invoiceId ||
          item.current_period_end * 1000 !== a.end ||
          Date.now() >= a.end
        )
          throw Error("Unverified period");
        const source = s.latest_invoice!.id;
        // Only Stripe presents the final prorated invoice and collects consent.
        if (
          !a.portal ||
          a.portal.until <= Date.now() ||
          a.portal.source !== source
        ) {
          a.portal = {
            until: Date.now() + 120000,
            source,
            key: updateKey + "-" + crypto.randomUUID(),
          };
        }
        a.upgrade = { item: item.id, end: a.end, fromInvoice: a.invoiceId };
        const link = await hostedUpgrade(env, s, origin, a.portal.key);
        await save(tx, keys, a);
        return link;
      } else {
        // Replay the original create on a retry. Never edit an unrelated schedule.
        const schedule = identifier.parse(
          (
            await api(
              env,
              "subscription_schedules",
              { from_subscription: s.id },
              updateKey + "-schedule",
            )
          ).id,
        );
        if (s.schedule && s.schedule !== schedule)
          throw Error("Schedule mismatch");
        await api(
          env,
          "subscription_schedules/" + schedule,
          {
            end_behavior: "release",
            "phases[0][start_date]": String(item.current_period_start),
            "phases[0][end_date]": String(item.current_period_end),
            "phases[0][items][0][price]": item.price.id,
            "phases[0][items][0][quantity]": "1",
            "phases[1][items][0][price]": plans.Pro.price,
            "phases[1][items][0][quantity]": "1",
            "phases[1][iterations]": "1",
            "phases[1][proration_behavior]": "none",
          },
          updateKey + "-phases",
        );
        a.scheduled = "Pro";
        await save(tx, keys, a);
      }
      return undefined;
    });
    if (outcome !== false) return outcome;
  }
  throw Error("Checkout changed concurrently");
}
