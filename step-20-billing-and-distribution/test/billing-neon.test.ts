import { worker } from "../src/index";
import { confirmationFromPayload } from "./security/helpers";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { reconcile } from "../src/billing/recovery";
import { change, webhook } from "../src/billing/stripe";
import { plans } from "../src/billing/pricing";
import { credits } from "../src/durable-objects/credits";
import { withTenantDb, lookupBillingRoute } from "../src/tenant/router";
import { resolveTenantContext } from "../src/tenant/context";
import {
  issueTokenForExistingUser,
  sendMcpRequest,
  signUpAndIssueToken,
} from "./security/helpers";

async function signed(body: unknown, secret: string) {
  const text = JSON.stringify(body),
    t = Math.floor(Date.now() / 1000),
    encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(t + "." + text),
  );
  const signature = Array.from(new Uint8Array(mac), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
  return new Request("https://fixture.invalid/billing/webhook", {
    method: "POST",
    body: text,
    headers: { "Stripe-Signature": "t=" + t + ",v1=" + signature },
  });
}

it("uses test Neon row locks, isolated routes and signed synthetic Stripe events", async () => {
  const user = async () =>
    signUpAndIssueToken({
      name: "Billing fixture",
      email: crypto.randomUUID() + "@stockroom.test",
    });
  const a = await user(),
    b = await user();
  await env.AUTH_DB.prepare(
    "UPDATE tenants SET tier='enterprise', db_binding='HYPERDRIVE_ENTERPRISE' WHERE org_id=?",
  )
    .bind(b.orgId)
    .run();
  const one = (await resolveTenantContext(
    env.AUTH_DB,
    a.userId,
    a.orgId,
    crypto.randomUUID(),
  ))!;
  const two = (await resolveTenantContext(
    env.AUTH_DB,
    b.userId,
    b.orgId,
    crypto.randomUUID(),
  ))!;
  expect(two.tier).toBe("enterprise");
  const suffix = crypto.randomUUID().replaceAll("-", "");
  let cancelled = false,
    initialInvoice = "in_initial";
  let id = "cs_test_" + suffix,
    sub = "sub_" + suffix,
    customer = "cus_" + suffix;
  const secret = "whsec_" + suffix;
  const testEnv = {
    ...env,
    PORTAL_CONFIGURATION: "bpc_test",
    STRIPE_SECRET_KEY: "sk_test_fixture",
    STRIPE_WEBHOOK_SECRET: secret,
  };
  const keys = new Set<string>();
  let paymentCaptured = false;
  let expired = false,
    expires = 0;
  const portalKeys = new Set<string>();
  let loseFirst = true,
    voided = false;
  let upgrades = 0,
    pending = false,
    team = false,
    ending = false,
    schedule: string | null = null;
  const invoiceLink = "https://billing.stripe.com/p/session/test";
  let creates = 0,
    complete = false;
  const now = Math.floor(Date.now() / 1000);
  const mock = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.startsWith("https://api.stripe.com/v1/checkout/sessions")) {
        expect(new Headers(init?.headers).get("Stripe-Version")).toBe(
          "2025-06-30.basil",
        );
        if (url.endsWith("/expire")) {
          expires++;
          expired = true;
        } else if (init?.method === "POST") {
          const key = new Headers(init.headers).get("Idempotency-Key")!;
          expect(new URLSearchParams(String(init.body)).has("expires_at")).toBe(
            false,
          );
          if (!keys.has(key)) creates++;
          expired = false;
          keys.add(key);
          if (loseFirst) {
            loseFirst = false;
            throw Error("lost Checkout response");
          }
        }
        return Response.json({
          id: creates === 1 ? id + "first" : creates === 2 ? id + "second" : id,
          livemode: false,
          mode: "subscription",
          url:
            "https://checkout.stripe.com/c/pay/" +
            (creates === 1 ? id + "first" : creates === 2 ? id + "second" : id),
          customer,
          subscription: sub,
          status: expired ? "expired" : complete ? "complete" : "open",
          payment_status: complete && paymentCaptured ? "paid" : "unpaid",
        });
      }
      const params = new URLSearchParams(String(init?.body));
      if (url.includes("/billing_portal/configurations/bpc_test"))
        return Response.json({
          id: "bpc_test",
          livemode: false,
          active: true,
          features: {
            subscription_update: {
              enabled: true,
              proration_behavior: "always_invoice",
              default_allowed_updates: ["price"],
              products: [
                { product: plans.Team.product, prices: [plans.Team.price] },
              ],
            },
          },
        });
      if (url.endsWith("/billing_portal/sessions")) {
        expect(params.get("flow_data[type]")).toBe(
          "subscription_update_confirm",
        );
        expect(
          params.get("flow_data[subscription_update_confirm][subscription]"),
        ).toBe(sub);
        expect(
          params.get("flow_data[subscription_update_confirm][items][0][id]"),
        ).toBe("si_test");
        expect(
          params.get("flow_data[subscription_update_confirm][items][0][price]"),
        ).toBe(plans.Team.price);
        const key = new Headers(init?.headers).get("Idempotency-Key")!;
        if (!portalKeys.has(key)) upgrades++;
        portalKeys.add(key);
        return Response.json({
          id: "bps_test",
          configuration: "bpc_test",
          customer,
          livemode: false,
          url: invoiceLink,
        });
      }
      if (url.endsWith("/subscription_schedules")) {
        expect(params.get("from_subscription")).toBe(sub);
        schedule = "sub_sched_1";
        return Response.json({ livemode: false, id: schedule });
      }
      if (url.endsWith("/sub_sched_1")) {
        expect(params.get("phases[0][end_date]")).toBe(String(now + 2592000));
        expect(params.get("phases[1][items][0][price]")).toBe(plans.Pro.price);
        return Response.json({ livemode: false, id: schedule });
      }
      if (url.endsWith("/sub_sched_1/release")) {
        schedule = null;
        return Response.json({ livemode: false });
      }
      if (!url.startsWith("https://api.stripe.com/v1/subscriptions/" + sub))
        throw Error("Unexpected network request");
      if (init?.method === "POST") {
        if (params.get("cancel_at_period_end") === "true") ending = true;
        else throw Error("Direct charges are forbidden");
      }
      const price = team ? plans.Team : plans.Pro;
      return Response.json({
        id: sub,
        customer,
        livemode: false,
        status: cancelled ? "canceled" : "active",
        cancel_at_period_end: ending,
        schedule,
        pending_update: pending ? {} : null,
        latest_invoice: {
          id: team ? "in_test" : voided ? "in_void" : initialInvoice,
          customer,
          currency: "usd",
          parent: {
            type: "subscription_details",
            subscription_details: { subscription: sub },
          },
          lines: {
            data: [
              {
                invoice: team ? "in_test" : initialInvoice,
                amount: team ? 1500 : 1900,
                pricing: { price_details: { price: price.price } },
                parent: {
                  type: "subscription_item_details",
                  subscription_item_details: {
                    subscription: sub,
                    subscription_item: "si_test",
                    proration: team,
                  },
                },
                period: { start: team ? now + 100 : now, end: now + 2592000 },
              },
            ],
          },
          livemode: false,
          billing_reason:
            team || pending || voided
              ? "subscription_update"
              : "subscription_create",
          status: voided ? "void" : pending ? "open" : "paid",
          hosted_invoice_url: pending ? invoiceLink : null,
        },
        items: {
          data: [
            {
              id: "si_test",
              quantity: 1,
              current_period_start: now,
              current_period_end: now + 2592000,
              price: {
                id: price.price,
                product: price.product,
                unit_amount: price.cents,
                currency: "usd",
                recurring: { interval: "month", interval_count: 1 },
              },
            },
          ],
        },
      });
    });
  try {
    const start = () => change(testEnv, one, "Pro", "https://fixture.invalid");
    await expect(start()).rejects.toThrow("lost Checkout response");
    const links = await Promise.all([start(), start()]);
    expect(links[0]).toBe(links[1]);
    expect(creates).toBe(1);
    expect(
      await change(testEnv, one, "Team", "https://fixture.invalid"),
    ).toContain(id + "second");
    expect(expires).toBe(1);
    expired = true;
    expect(await start()).toBe("https://checkout.stripe.com/c/pay/" + id);
    expect(keys.size).toBe(3);
    expect(expires).toBe(1);
    const ledger = credits(env, a.orgId),
      cycle = (await ledger.snapshot()).cycle;
    await ledger.reserve("committed", "write", 2, 0, cycle, null);
    await ledger.reserve("abandoned", "write", 2, 0, cycle, null);
    await withTenantDb(testEnv, one, async (tx) => {
      await tx.query(
        "INSERT INTO billing_operations(org_id,operation,cost) VALUES($1,'committed',2)",
        [a.orgId],
      );
      const flags = await tx.query(
        "SELECT relname,relrowsecurity,relforcerowsecurity FROM pg_class WHERE relnamespace='public'::regnamespace AND relname IN ('billing_accounts','billing_events','billing_refs','billing_operations')",
      );
      expect(flags.rows).toHaveLength(4);
      for (const table of flags.rows)
        expect(table).toMatchObject({
          relrowsecurity: true,
          relforcerowsecurity: true,
        });
    });
    await reconcile(testEnv, one, undefined, "committed");
    await reconcile(testEnv, one, undefined, "abandoned");
    await reconcile(testEnv, one, undefined, "committed");
    expect(await ledger.snapshot()).toMatchObject({
      reserved: 0,
      used: 2,
      remaining: 98,
    });
    const receipt = crypto.randomUUID();
    expect(
      await ledger.reserve("abandoned", "write", 2, 0, cycle, null, receipt),
    ).toBe("ok");
    await withTenantDb(testEnv, one, async (tx) => {
      await tx.query(
        "INSERT INTO billing_operations(org_id,operation,cost) VALUES($1,$2,0)",
        [one.orgId, receipt],
      );
    });
    await reconcile(testEnv, one, undefined, "abandoned");
    expect((await ledger.snapshot()).reserved).toBe(0);
    expect(await lookupBillingRoute(testEnv, id)).toMatchObject({
      orgId: a.orgId,
      dbBinding: "HYPERDRIVE",
    });
    await withTenantDb(testEnv, two, async (tx) => {
      expect(
        (await tx.query("SELECT * FROM billing_refs WHERE ref=$1", [id])).rows,
      ).toEqual([]);
      await tx.query(
        "INSERT INTO billing_refs(org_id,environment,ref,session_id) VALUES($1,$2,$3,$3)",
        [two.orgId, env.QUEUE_NAME_PREFIX, id + "B"],
      );
    });
    expect(await lookupBillingRoute(testEnv, id + "B")).toMatchObject({
      orgId: b.orgId,
      dbBinding: "HYPERDRIVE_ENTERPRISE",
    });
    expect(await ledger.reserve("free-spend", "read", 98, 0, cycle, null)).toBe(
      "ok",
    );
    await ledger.settle("free-spend", 98);
    expect((await ledger.snapshot()).remaining).toBe(0);
    complete = true;
    await expect(start()).rejects.toThrow("Pending reconciliation");
    expect(creates).toBe(3);
    const event = {
      id: "evt_" + suffix,
      created: now,
      type: "checkout.session.completed",
      api_version: "2025-06-30.basil",
      livemode: false,
      data: { object: { id, livemode: false, metadata: { orgId: b.orgId } } },
    };
    const send = async (body: unknown, environment = testEnv) =>
      (await webhook(await signed(body, secret), environment)).status;
    expect(
      await send(event, { ...testEnv, QUEUE_NAME_PREFIX: "other-environment" }),
    ).toBe(204);
    expect((await credits(env, a.orgId).snapshot()).plan).toBe("Free");
    expect(await send({ ...event, api_version: "2024-06-20" })).toBe(400);
    expect(await send({ ...event, livemode: true })).toBe(400);
    expect(await send({ ...event, id: event.id + "unpaid" })).toBe(204);
    expect(await ledger.snapshot()).toMatchObject({
      plan: "Free",
      used: 100,
      remaining: 0,
      cycle,
    });
    paymentCaptured = true;
    expect(await send(event)).toBe(204);
    expect(await send(event)).toBe(204);
    expect(
      await send({ ...event, id: event.id + "old", created: now - 60 }),
    ).toBe(204);
    expect(await credits(env, a.orgId).snapshot()).toMatchObject({
      plan: "Pro",
      revision: 1,
      remaining: 2000,
      used: 0,
      reserved: 0,
      cycle: cycle + 1,
    });
    expect(
      await ledger.reserve("paid-spend", "write", 2, 1, cycle + 1, null),
    ).toBe("ok");
    await ledger.settle("paid-spend", 2);
    expect(await send(event)).toBe(204);
    expect((await ledger.snapshot()).remaining).toBe(1998);
    expect((await credits(env, b.orgId).snapshot()).plan).toBe("Free");
    await withTenantDb(testEnv, one, async (tx) => {
      expect(
        (
          await tx.query("SELECT * FROM billing_events WHERE event_id=$1", [
            event.id,
          ])
        ).rows,
      ).toHaveLength(1);
      expect(
        (
          await tx.query("SELECT * FROM billing_refs WHERE org_id=$1", [
            b.orgId,
          ])
        ).rows,
      ).toHaveLength(0);
    });
    const switchTo = (p: "Pro" | "Team" | "Free") =>
      change(testEnv, one, p, "https://fixture.invalid");
    expect(await Promise.all([switchTo("Team"), switchTo("Team")])).toEqual([
      invoiceLink,
      invoiceLink,
    ]);
    expect(upgrades).toBe(1);
    expect((await ledger.snapshot()).plan).toBe("Pro");
    const fetchOverride = (request: Request) =>
      Promise.resolve(
        worker.fetch!(
          request as Request<unknown, IncomingRequestCfProperties<unknown>>,
          testEnv,
          {
            waitUntil() {},
            passThroughOnException() {},
            props: {},
          } as unknown as ExecutionContext,
        ),
      );
    const call = (params: Record<string, unknown>, modern = false) =>
      sendMcpRequest(
        "tools/call",
        { name: "manage_subscription", arguments: { plan: "Team" }, ...params },
        71,
        {
          token: a.accessToken,
          fetchOverride,
          ...(modern
            ? { modernCapabilities: { elicitation: { form: {}, url: {} } } }
            : {}),
        },
      );
    const fallback = confirmationFromPayload((await call({})).payload)!;
    const link = await call({
      arguments: {
        plan: "Team",
        confirmationToken: fallback.token,
        confirmation: "TEAM",
      },
    });
    expect(
      (link.payload.result?.structuredContent as { url: string }).url,
    ).toBe(invoiceLink);
    const prompt = await call({}, true);
    const approval = await call(
      {
        requestState: prompt.payload.result?.requestState,
        inputResponses: {
          confirm: { action: "accept", content: { confirmation: "TEAM" } },
        },
      },
      true,
    );
    expect(approval.payload.result?.resultType).toBe("input_required");
    expect(JSON.stringify(approval.payload.result?.inputRequests)).toContain(
      invoiceLink,
    );
    expect((await ledger.snapshot()).plan).toBe("Pro");
    pending = true;
    expect(await switchTo("Team")).toBe(invoiceLink);
    expect(upgrades).toBe(1);
    pending = false;
    voided = true;
    expect(await switchTo("Team")).toBe(invoiceLink);
    expect(upgrades).toBe(2);
    voided = false;
    team = true;
    pending = false;
    const paid = {
      ...event,
      type: "invoice.paid",
      id: event.id + "paid",
      data: {
        object: {
          id: "in_test",
          livemode: false,
          parent: {
            type: "subscription_details",
            subscription_details: { subscription: sub },
          },
        },
      },
    };
    expect(
      await send({
        ...paid,
        id: event.id + "wrong",
        data: {
          object: {
            ...paid.data.object,
            parent: { ...paid.data.object.parent, type: "quote_details" },
          },
        },
      }),
    ).toBe(204);
    expect((await ledger.snapshot()).plan).toBe("Pro");
    expect(await send(paid)).toBe(204);
    expect(await send(paid)).toBe(204);
    expect(await ledger.snapshot()).toMatchObject({
      plan: "Team",
      used: 2,
      remaining: 9998,
      cycle: cycle + 1,
    });
    await switchTo("Pro");
    expect(
      await send({
        ...event,
        type: "customer.subscription.updated",
        id: event.id + "scheduled",
        data: { object: { id: sub, livemode: false } },
      }),
    ).toBe(204);
    expect(await ledger.snapshot()).toMatchObject({
      plan: "Team",
      scheduled: "Pro",
    });
    expect(schedule).toBe("sub_sched_1");
    expect((await ledger.snapshot()).plan).toBe("Team");
    await switchTo("Free");
    expect(schedule).toBeNull();
    expect(ending).toBe(true);
    expect(
      await send({
        ...event,
        type: "customer.subscription.updated",
        id: event.id + "end",
        data: { object: { id: sub, livemode: false } },
      }),
    ).toBe(204);
    expect(await ledger.snapshot()).toMatchObject({
      ending: true,
      plan: "Team",
      remaining: 9998,
    });
    cancelled = true;
    expect(
      await send({
        ...event,
        id: event.id + "deleted",
        type: "customer.subscription.deleted",
        data: { object: { id: sub, livemode: false } },
      }),
    ).toBe(204);
    expect(await ledger.snapshot()).toMatchObject({
      plan: "Free",
      used: 2,
      remaining: 98,
    });
    cancelled = false;
    ending = false;
    team = false;
    complete = false;
    id += "again";
    sub += "again";
    initialInvoice = "in_again";
    expect(await start()).toContain(id);
    complete = true;
    expect(
      await send({
        ...event,
        id: event.id + "again",
        data: { object: { id, livemode: false } },
      }),
    ).toBe(204);
    expect(await ledger.snapshot()).toMatchObject({
      plan: "Pro",
      used: 2,
      remaining: 1998,
      cycle: cycle + 1,
    });
    expect((await credits(env, b.orgId).snapshot()).plan).toBe("Free");
  } finally {
    mock.mockRestore();
  }
}, 240000);

it("charges a composed dashboard once, deduplicates a retried read and charges a fresh refresh", async () => {
  const u = await signUpAndIssueToken({
    name: "Dashboard billing",
    email: crypto.randomUUID() + "@stockroom.test",
  });
  const period = { dateFrom: "2025-01-01", dateTo: "2025-12-31" };
  const call = (id: number, key: string) =>
    sendMcpRequest(
      "tools/call",
      {
        name: "open_sales_dashboard",
        arguments: {
          panels: [{ kind: "kpi", period }, { kind: "ordersTable" }],
        },
        _meta: { "stockroom.dev/idempotency-key": key },
      },
      id,
      { token: u.accessToken },
    );
  const a = credits(env, u.orgId);
  const first = await call(1, "one");
  expect(first.payload.result?.isError).not.toBe(true);
  expect((await a.snapshot()).used).toBe(3);
  expect((await call(2, "one")).payload.result?.isError).toBe(true);
  expect((await a.snapshot()).used).toBe(3);
  await call(3, "two");
  expect((await a.snapshot()).used).toBe(6);
}, 60000);

it("serializes twenty authenticated calls from two live company members", async () => {
  const email = crypto.randomUUID() + "@stockroom.test",
    password = "StrongPass123!";
  const admin = await signUpAndIssueToken({
    name: "Owner",
    email: crypto.randomUUID() + "@stockroom.test",
  });
  const other = await signUpAndIssueToken({ name: "Member", email, password });
  await env.AUTH_DB.prepare(
    "UPDATE member SET organizationId=?,role='member' WHERE userId=?",
  )
    .bind(admin.orgId, other.userId)
    .run();
  const member = await issueTokenForExistingUser({ email, password });
  expect(member.orgId).toBe(admin.orgId);
  const ledger = credits(env, admin.orgId);
  await ledger.reserve(
    "prior",
    "prior",
    97,
    0,
    (await ledger.snapshot()).cycle,
    null,
  );
  await ledger.settle("prior", 97);
  const calls = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      sendMcpRequest(
        "tools/call",
        { name: "list_orders", arguments: {} },
        800 + i,
        { token: (i % 2 ? member : admin).accessToken },
      ),
    ),
  );
  expect(
    calls.filter((r) => r.payload.result && !r.payload.result.isError),
  ).toHaveLength(3);
  expect(
    calls.filter((r) =>
      JSON.stringify(r.payload).includes("Usage limit reached"),
    ),
  ).toHaveLength(17);
  expect(await ledger.snapshot()).toMatchObject({
    remaining: 0,
    used: 100,
    reserved: 0,
  });
}, 90000);

it("replays a committed but undispatched report by ID and persists terminal failure without charging twice", async () => {
  const admin = await signUpAndIssueToken({
    name: "Lost dispatch",
    email: crypto.randomUUID() + "@stockroom.test",
  });
  const caller = (await resolveTenantContext(
    env.AUTH_DB,
    admin.userId,
    admin.orgId,
    crypto.randomUUID(),
  ))!;
  const ledger = credits(env, admin.orgId),
    job = crypto.randomUUID(),
    id = crypto.randomUUID();
  expect(
    await ledger.reserve(
      id,
      "report",
      10,
      0,
      (await ledger.snapshot()).cycle,
      job,
    ),
  ).toBe("ok");
  const params = {
    orgId: admin.orgId,
    userId: admin.userId,
    requestId: caller.requestId,
    reportId: job,
    year: 2025,
    endYear: 2025,
    confirmLargeReport: false,
  };
  await ledger.stage(
    job,
    admin.orgId,
    caller.dbBinding,
    JSON.stringify(params),
  );
  await withTenantDb(env, caller, async (tx) => {
    await tx.query(
      "INSERT INTO reports(org_id,report_id,started_by_user_id,report_year,report_end_year,status,current_step) VALUES($1,$2,$3,2025,2025,'queued','queued')",
      [caller.orgId, job, caller.userId],
    );
    await tx.query(
      "INSERT INTO billing_operations(org_id,operation,job,cost) VALUES($1,$2,$3,10)",
      [caller.orgId, id, job],
    );
  });
  let state = "unknown";
  const create = vi.fn(async () => {
    state = "running";
    return { id: job };
  });
  const fake = {
    ...env,
    SALES_REPORT_WORKFLOW: {
      create,
      get: async () => ({ status: async () => ({ status: state }) }),
    },
  } as unknown as Env;
  await reconcile(fake, caller, job, undefined, true);
  expect(create).toHaveBeenCalledWith({ id: job, params });
  await reconcile(fake, caller, job, undefined, true);
  expect(create).toHaveBeenCalledOnce();
  expect((await ledger.snapshot()).reserved).toBe(10);
  state = "errored";
  await reconcile(fake, caller, job, undefined, true);
  await reconcile(fake, caller, job, undefined, true);
  expect(await ledger.snapshot()).toMatchObject({ used: 0, reserved: 0 });
  const row = await withTenantDb(
    env,
    caller,
    async (tx) =>
      (
        await tx.query(
          "SELECT status FROM reports WHERE org_id=$1 AND report_id=$2",
          [caller.orgId, job],
        )
      ).rows[0],
  );
  expect(row).toMatchObject({ status: "failed" });
}, 90000);

it("recovers legacy Checkout and retries identical requests at 31 and 59 minutes without a stale expiration", async () => {
  const user = await signUpAndIssueToken({
    name: "Delayed Checkout",
    email: crypto.randomUUID() + "@stockroom.test",
  });
  const caller = (await resolveTenantContext(
    env.AUTH_DB,
    user.userId,
    user.orgId,
    crypto.randomUUID(),
  ))!;
  const fixture = { ...env, STRIPE_SECRET_KEY: "sk_test_fixture" };
  const origin = "https://fixture.invalid";
  const keys = [user.orgId, env.QUEUE_NAME_PREFIX];
  const start = () => change(fixture, caller, "Pro", origin);
  const ago = (minutes: number) => Date.now() - minutes * 60000;
  const ageIntent = (minutes: number) =>
    withTenantDb(env, caller, async (tx) => {
      const result = await tx.query(
        "UPDATE billing_accounts SET state=jsonb_set(state,'{intent,created}',to_jsonb($3::bigint)) WHERE org_id=$1 AND environment=$2 AND state ? 'intent'",
        [...keys, ago(minutes)],
      );
      expect(result.rowCount).toBe(1);
    });
  await withTenantDb(env, caller, async (tx) => {
    await tx.query(
      "INSERT INTO billing_accounts(org_id,environment,state) VALUES($1,$2,$3)",
      [
        ...keys,
        JSON.stringify({
          attempt: 7,
          intent: { plan: "Pro", origin, created: ago(45) },
        }),
      ],
    );
  });
  const posts: { key: string; body: string }[] = [];
  let status = "open";
  let failures = 2;
  let created = 0;
  const prefix = "cs_test_" + crypto.randomUUID().replaceAll("-", "");
  const mock = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input, init) => {
      const endpoint = "https://api.stripe.com/v1/checkout/sessions";
      expect(init?.redirect).toBe("manual");
      if (init?.method === "POST") {
        expect(String(input)).toBe(endpoint);
        const key = new Headers(init.headers).get("Idempotency-Key")!;
        const body = String(init.body);
        expect(key).toBeTruthy();
        expect(new URLSearchParams(body).has("expires_at")).toBe(false);
        expect(new URLSearchParams(body).get("line_items[0][price]")).toBe(
          plans.Pro.price,
        );
        posts.push({ key, body });
        if (failures-- > 0)
          return Response.json(
            { error: { type: "rate_limit" } },
            { status: 429 },
          );
        created++;
        status = "open";
      } else expect(String(input)).toBe(endpoint + "/" + prefix + created);
      const id = prefix + created;
      return Response.json({
        id,
        livemode: false,
        mode: "subscription",
        status,
        payment_status: status === "complete" ? "paid" : "unpaid",
        url:
          status === "open" ? "https://checkout.stripe.com/c/pay/" + id : null,
      });
    });
  try {
    await expect(start()).rejects.toThrow("Stripe unavailable");
    expect(posts[0]!.key).not.toBe(
      [env.QUEUE_NAME_PREFIX, user.orgId, 7].join("-"),
    );
    await ageIntent(31);
    await expect(start()).rejects.toThrow("Stripe unavailable");
    await ageIntent(59);
    const first = await start();
    expect(first).toContain(prefix + "1");
    expect(posts).toEqual([posts[0], posts[0], posts[0]]);
    expect(await start()).toBe(first);
    expect(created).toBe(1);
    status = "expired";
    failures = 1;
    await expect(start()).rejects.toThrow("Stripe unavailable");
    expect(posts[3]!.key).not.toBe(posts[0]!.key);
    await ageIntent(24 * 60 + 1);
    const links = await Promise.all([start(), start()]);
    expect(links[0]).toContain(prefix + "2");
    expect(links[1]).toEqual(links[0]);
    expect(posts[4]!.key).not.toBe(posts[3]!.key);
    status = "complete";
    await expect(start()).rejects.toThrow("Pending reconciliation");
    expect(posts).toHaveLength(5);
    expect(created).toBe(2);
    expect((await credits(env, user.orgId).snapshot()).plan).toBe("Free");
  } finally {
    mock.mockRestore();
  }
}, 240000);
