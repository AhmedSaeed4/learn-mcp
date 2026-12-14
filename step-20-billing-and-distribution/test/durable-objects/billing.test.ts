import { runInDurableObject } from "cloudflare:test";
import { worker } from "../../src/index";
import { parseMcpResponse } from "../security/helpers";
import { env } from "cloudflare:workers";
import { describe, it, expect, vi } from "vitest";
import { credits } from "../../src/durable-objects/credits";
import {
  costs,
  importCost,
  effective,
  freeGrant,
  grace,
  nextMonth,
  plans,
  listed,
} from "../../src/billing/pricing";
import {
  api,
  canManage,
  verifySignature,
  transition,
  safeLink,
} from "../../src/billing/stripe";
import { TOOL_SCOPES } from "../../src/security/tool-catalogue";
import {
  callToolRaw,
  confirmationFromPayload,
  resultTextOf,
  signUpAndIssueToken,
  structuredContentOf,
  FULL_SCOPES,
} from "../security/helpers";

function evidence(
  id: string,
  customer: string,
  sub: string,
  item: string,
  price: string,
  start: number,
  end: number,
) {
  return {
    customer,
    currency: "usd",
    parent: {
      type: "subscription_details",
      subscription_details: { subscription: sub },
    },
    lines: {
      data: [
        {
          invoice: id,
          amount: 1900,
          period: { start, end },
          pricing: { price_details: { price } },
          parent: {
            type: "subscription_item_details",
            subscription_item_details: {
              subscription: sub,
              subscription_item: item,
              proration: false,
            },
          },
        },
      ],
    },
  };
}
const newAccount = () => credits(env, crypto.randomUUID());
const identity = () =>
  signUpAndIssueToken({
    name: "Billing manager",
    email: crypto.randomUUID() + "@stockroom.test",
    scopes: FULL_SCOPES,
  });
const paid = () => ({
  ...freeGrant(),
  revision: 1,
  plan: "Pro" as const,
  start: Date.now() - 5000,
  end: Date.now() + 86400000,
});
describe("company credits in real SQLite Durable Objects", () => {
  it("covers every scope and prices composition once", () => {
    expect(Object.keys(costs).sort()).toEqual(Object.keys(TOOL_SCOPES).sort());
    expect(costs.open_sales_dashboard).toBe(3);
    expect(costs.submit_draft).toBe(costs.create_order);
    expect(costs.get_my_plan + costs.manage_subscription).toBe(0);
  });
  it.each([
    [0, 0],
    [1, 5],
    [100, 5],
    [101, 10],
    [200, 10],
    [201, 15],
    [300, 15],
  ])("rounds %i committed rows once", (n, c) => expect(importCost(n!)).toBe(c));
  it("serializes 20 competing members with 3 left and isolates another company", async () => {
    const a = newAccount(),
      b = newAccount(),
      v = await a.snapshot();
    await a.reserve("initial", "seed", 97, 0, v.cycle, null);
    await a.settle("initial", 97);
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        a.reserve(String(i), "order", 1, 0, v.cycle, null),
      ),
    );
    expect(results.filter((r) => r === "ok")).toHaveLength(3);
    expect(await a.snapshot()).toMatchObject({
      remaining: 0,
      reserved: 3,
      used: 97,
    });
    expect((await b.snapshot()).remaining).toBe(100);
  });
  it("guards interrupted holds, duplicate retries and partial completion", async () => {
    const a = newAccount(),
      v = await a.snapshot();
    expect(await a.reserve("id", "file", 15, 0, v.cycle, "import")).toBe("ok");
    expect(await a.reserve("id", "file", 15, 0, v.cycle, "import")).toBe(
      "pending",
    );
    expect(await a.reserve("id", "other", 15, 0, v.cycle, "import")).toBe(
      "conflict",
    );
    expect(await a.outstanding("import")).toHaveLength(1);
    await a.settle("id", importCost(101));
    await a.settle("id", 15);
    expect(await a.reserve("id", "file", 15, 0, v.cycle, "import")).toBe(
      "duplicate",
    );
    expect(await a.snapshot()).toMatchObject({
      used: 10,
      reserved: 0,
      remaining: 90,
    });
  });
  it("fences delayed settlement after an interrupted write and checks quotes atomically", async () => {
    const ledger = newAccount(),
      { cycle } = await ledger.snapshot();
    expect(
      await ledger.reserve("retry", "order", 2, 0, cycle, null, "first"),
    ).toBe("ok");
    await ledger.settle("retry", 0, "first");
    expect(
      await ledger.reserve("retry", "order", 2, 0, cycle, null, "second"),
    ).toBe("ok");
    await ledger.settle("retry", 0, "first");
    expect(
      await ledger.reserve("file", "csv", 5, 0, cycle, "import", "third", 100),
    ).toBe("stale");
    expect(await ledger.snapshot()).toMatchObject({ used: 0, reserved: 2 });
    await ledger.settle("retry", 2, "second");
    expect(await ledger.snapshot()).toMatchObject({ used: 2, reserved: 0 });
  });
  it("releases failures, preserves upgrades, resets renewal once and ignores older projections", async () => {
    const a = newAccount(),
      v = await a.snapshot(),
      g = paid();
    await a.reserve("r", "dashboard", 3, 0, v.cycle, null);
    await a.settle("r", 0);
    await a.reserve("refresh", "dashboard", 3, 0, v.cycle, null);
    await a.settle("refresh", 3);
    await a.sync(g);
    await a.sync({ ...g, plan: "Team", revision: 2 });
    expect((await a.snapshot()).remaining).toBe(9997);
    const renewal = { ...g, revision: 3, renewal: Date.now() };
    await a.sync(renewal);
    await a.sync(renewal);
    await a.sync(g);
    expect(await a.snapshot()).toMatchObject({
      plan: "Pro",
      used: 0,
      remaining: 2000,
    });
  });
  it.each(["report", "csv"])(
    "stops queued %s after immediate revocation",
    async (job) => {
      const a = newAccount(),
        g = paid();
      await a.sync(g);
      await a.reserve("id", job, 10, 1, (await a.snapshot()).cycle, job);
      expect(await a.authorized(job)).toBe(true);
      await a.sync({ ...g, revision: 2, cancel: true });
      expect(await a.authorized(job)).toBe(true);
      await a.sync({ ...freeGrant(), revision: 3, generation: 1 });
      expect(await a.authorized(job)).toBe(false);
    },
  );
  it("uses UTC, preserves the paid allowance in grace and ends normal cancellations on time", () => {
    expect(nextMonth(Date.UTC(2028, 1, 29))).toBe(Date.UTC(2028, 2, 1));
    const g = { ...paid(), failed: true };
    expect(effective({ ...g, failed: false }, g.end).plan).toBe("Free");
    expect(effective(g, g.end + grace - 1).plan).toBe("Pro");
    expect(effective(g, g.end + grace).plan).toBe("Free");
    expect(effective({ ...g, cancel: true }, g.end).plan).toBe("Free");
  });
  it("keeps recovery available at exhaustion and refuses an admin-scoped member", async () => {
    const u = await identity(),
      a = credits(env, u.orgId);
    await a.reserve("spent", "x", 100, 0, (await a.snapshot()).cycle, null);
    await a.settle("spent", 100);
    expect(
      structuredContentOf(
        await callToolRaw(u.accessToken, "get_my_plan", {}, 1),
      ).remaining,
    ).toBe(0);
    expect(
      resultTextOf(await callToolRaw(u.accessToken, "list_orders", {}, 2)),
    ).toMatch(/limit reached/);
    expect(
      confirmationFromPayload(
        (
          await callToolRaw(
            u.accessToken,
            "manage_subscription",
            { plan: "Pro" },
            3,
          )
        ).payload,
      ),
    ).toBeTruthy();
    await env.AUTH_DB.prepare(
      "UPDATE member SET role=? WHERE organizationId=? AND userId=?",
    )
      .bind("member", u.orgId, u.userId)
      .run();
    expect(
      resultTextOf(
        await callToolRaw(
          u.accessToken,
          "manage_subscription",
          { plan: "Pro" },
          4,
        ),
      ),
    ).toMatch(/owner or admin/i);
    expect(canManage("owner")).toBe(true);
  });
  it("quotes annual cost, rejects changed arguments and releases the preview", async () => {
    const u = await identity();
    const quote = await callToolRaw(
      u.accessToken,
      "start_sales_report",
      { year: 2024 },
      1,
    );
    expect(resultTextOf(quote)).toContain("10 credits");
    const token = confirmationFromPayload(quote.payload)!.token;
    const changed = await callToolRaw(
      u.accessToken,
      "start_sales_report",
      { year: 2025, confirmationToken: token, confirmation: "REPORT" },
      2,
    );
    expect(resultTextOf(changed)).toContain("does not match");
    expect((await credits(env, u.orgId).snapshot()).remaining).toBe(100);
  });
  it("separates private and public profiles and rejects untrusted link hosts", () => {
    expect(listed({ ...env, DISTRIBUTION: "chatgpt-public" })).toBe(true);
    expect(listed(env)).toBe(false);
    expect(listed({ ...env, DISTRIBUTION: "misspelled" })).toBe(true);
    expect(() =>
      safeLink("https://checkout.stripe.com.example.org/"),
    ).toThrow();
  });
  it("verifies exact Stripe fixture bytes, rejects forgery, replay after tolerance and cross-secret delivery", async () => {
    const secret = "whsec_fixture",
      raw = '{"livemode":false}',
      t = 1700000000,
      enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      enc.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const mac = await crypto.subtle.sign(
      "HMAC",
      key,
      enc.encode(t + "." + raw),
    );
    const header =
      "t=" +
      t +
      ",v1=" +
      Array.from(new Uint8Array(mac), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join("");
    const verify = (s: string, k = secret, n = t) =>
      verifySignature(enc.encode(s).buffer, header, k, n * 1000);
    expect(await verify(raw)).toBe(true);
    expect(await verify(raw + " ")).toBe(false);
    expect(await verify(raw, "whsec_another")).toBe(false);
    expect(await verify(raw, secret, t + 301)).toBe(false);
  });
  it("ignores stale and wrong customer notifications and never grants unpaid upgrades", () => {
    const a = { ...paid(), sub: "sub_x", customer: "cus_x", last: 10 };
    const s = {
      id: a.sub,
      customer: a.customer,
      status: "past_due",
      livemode: false as const,
      cancel_at_period_end: false,
      latest_invoice: {
        ...evidence(
          "in_failed",
          a.customer,
          a.sub,
          "si_x",
          plans.Team.price,
          a.end / 1000,
          a.end / 1000 + 2592000,
        ),
        id: "in_failed",
        livemode: false as const,
        status: "open",
        billing_reason: "subscription_cycle",
        attempt_count: 1,
      },
      items: {
        data: [
          {
            id: "si_x",
            quantity: 1 as const,
            current_period_start: a.end / 1000,
            current_period_end: a.end / 1000 + 2592000,
            price: {
              id: plans.Team.price,
              product: plans.Team.product,
              unit_amount: 4900,
              currency: "usd" as const,
              recurring: {
                interval: "month" as const,
                interval_count: 1 as const,
              },
            },
          },
        ],
      },
    };
    expect(transition(a, s, 9)).toEqual(a);
    expect(transition(a, { ...s, customer: "cus_y" }, 11)).toEqual(a);
    expect(transition(a, { ...s, latest_invoice: null }, 11).failed).toBe(
      false,
    );
    expect(
      transition(
        a,
        {
          ...s,
          latest_invoice: {
            ...s.latest_invoice,
            billing_reason: "subscription_update",
          },
        },
        11,
      ).failed,
    ).toBe(false);
    expect(transition(a, s, 11)).toMatchObject({
      failed: true,
      plan: "Pro",
      end: a.end,
    });
  });
});

it("public discovery and exhausted direct calls expose no commercial paths", async () => {
  const u = await identity(),
    a = credits(env, u.orgId);
  await a.reserve("spent", "orders", 100, 0, (await a.snapshot()).cycle, null);
  await a.settle("spent", 100);
  const call = async (method: string, params: Record<string, unknown>) => {
    const request = new Request("https://example.com/mcp", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + u.accessToken,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ method, params, id: 1, jsonrpc: "2.0" }),
    });
    const res = await worker.fetch!(
      request as Request<unknown, IncomingRequestCfProperties<unknown>>,
      { ...env, DISTRIBUTION: "chatgpt-public" },
      {
        props: {},
        waitUntil() {},
        passThroughOnException() {},
      } as unknown as ExecutionContext,
    );
    return parseMcpResponse(res);
  };
  const tools = await call("tools/list", {}),
    resources = await call("resources/list", {});
  expect(tools.result?.tools).toHaveLength(28);
  expect(JSON.stringify([tools, resources])).not.toMatch(
    /manage_subscription|get_my_plan|plan\.html|stripe\.com|\$19/,
  );
  const limit = await call("tools/call", {
    name: "list_orders",
    arguments: {},
  });
  expect(JSON.stringify(limit)).toContain("Usage limit reached");
  expect(JSON.stringify(limit)).not.toMatch(
    /get_my_plan|upgrade|checkout|stripe|\$19/i,
  );
  const hidden = await call("tools/call", {
    name: "manage_subscription",
    arguments: { plan: "Team" },
  });
  expect(hidden.error || hidden.result?.isError).toBeTruthy();
  const plan = await call("tools/call", { name: "get_my_plan", arguments: {} });
  const resource = await call("resources/read", {
    uri: "ui://stockroom/plan.html",
  });
  expect(plan.error || plan.result?.isError).toBeTruthy();
  expect(resource.error).toBeTruthy();
  expect(JSON.stringify([plan, resource, limit])).not.toMatch(
    /stripe\.com|billing\/options|\$49|\$19|switch to pro/i,
  );
  for (const mode of ["private", "chatgpt-public"]) {
    const response = await worker.fetch!(
      new Request("https://example.com/billing/options") as Request<
        unknown,
        IncomingRequestCfProperties<unknown>
      >,
      { ...env, DISTRIBUTION: mode },
      {} as ExecutionContext,
    );
    expect(response.status).toBe(mode === "private" ? 200 : 404);
  }
});

it("verifies paid renewal and schedules a lower allowance only at the paid boundary", async () => {
  const start = Math.floor(Date.now() / 1000) - 100,
    end = start + 2592000;
  const a = {
    ...freeGrant(),
    plan: "Team" as const,
    sub: "sub_a",
    customer: "cus_a",
    start: start * 1000,
    end: end * 1000,
    revision: 1,
  };
  const sub = {
    id: a.sub,
    customer: a.customer,
    livemode: false as const,
    status: "active",
    cancel_at_period_end: false,
    latest_invoice: {
      ...evidence(
        "in_a",
        a.customer,
        a.sub,
        "si_a",
        plans.Pro.price,
        end,
        end + 2592000,
      ),
      id: "in_a",
      billing_reason: "subscription_cycle",
      livemode: false as const,
      status: "paid",
    },
    items: {
      data: [
        {
          id: "si_a",
          quantity: 1 as const,
          current_period_start: start,
          current_period_end: end,
          price: {
            id: plans.Pro.price,
            product: plans.Pro.product,
            unit_amount: 1900,
            currency: "usd" as const,
            recurring: {
              interval: "month" as const,
              interval_count: 1 as const,
            },
          },
        },
      ],
    },
  };
  expect(transition(a, sub, 22).plan).toBe("Team");
  sub.items.data[0]!.current_period_start = end;
  sub.items.data[0]!.current_period_end = end + 2592000;
  const prorated = transition(
    { ...a, plan: "Pro" },
    {
      ...sub,
      latest_invoice: {
        ...sub.latest_invoice,
        billing_reason: "subscription_update",
      },
    },
    23,
  );
  expect(prorated).toMatchObject({ renewal: 0, end: a.end });
  expect(transition({ ...a, invoiceId: "in_a" }, sub, 23).plan).toBe("Team");
  expect(
    transition(
      a,
      {
        ...sub,
        latest_invoice: { ...sub.latest_invoice, customer: "cus_wrong" },
      },
      23,
    ).plan,
  ).toBe("Team");
  const renewed = transition(a, sub, 23);
  expect(renewed).toMatchObject({ plan: "Pro", renewal: end * 1000 });
  expect(transition(renewed, sub, 24).renewal).toBe(renewed.renewal);
  const cancelled = transition(renewed, { ...sub, status: "canceled" }, 25);
  expect(cancelled.plan).toBe("Free");
  expect(transition(cancelled, sub, 26).plan).toBe("Free");
});
it("keeps a separate recovery budget after a free-call burst", async () => {
  const a = newAccount();
  let blocked = false;
  for (let n = 0; n < 601 && !blocked; n++)
    blocked = !(await a.throttle(false));
  expect(blocked).toBe(true);
  expect(await a.throttle(true)).toBe(true);
});

it("demands a fresh quote when the shared balance changes before confirmation", async () => {
  const u = await identity(),
    a = credits(env, u.orgId);
  const first = await callToolRaw(
    u.accessToken,
    "start_sales_report",
    { year: 2025 },
    1,
  );
  const token = confirmationFromPayload(first.payload)!.token;
  await a.reserve("other", "other", 1, 0, (await a.snapshot()).cycle, null);
  await a.settle("other", 1);
  const retry = await callToolRaw(
    u.accessToken,
    "start_sales_report",
    { year: 2025, confirmationToken: token, confirmation: "REPORT" },
    2,
  );
  expect(resultTextOf(retry)).toMatch(/does not match/i);
  expect(await a.snapshot()).toMatchObject({ used: 1, reserved: 0 });
});

it("preserves reserved jobs during renewal processing and never resurrects a revoked epoch", async () => {
  const ledger = newAccount(),
    g = paid();
  await ledger.sync(g);
  const { cycle } = await ledger.snapshot();
  for (const job of ["csv", "report"])
    expect(await ledger.reserve(job, job, 10, 1, cycle, job)).toBe("ok");
  const pending = { ...g, end: Date.now() - 1000, revision: 2 };
  await ledger.sync(pending);
  expect(await ledger.snapshot()).toMatchObject({
    phase: "pending",
    reserved: 20,
    remaining: 80,
  });
  expect(await ledger.authorized("csv")).toBe(true);
  await ledger.sync({ ...pending, failed: true, revision: 3 });
  expect(await ledger.snapshot()).toMatchObject({
    phase: "grace",
    reserved: 20,
    remaining: 1980,
  });
  expect(await ledger.authorized("report")).toBe(true);
  await ledger.sync({
    ...pending,
    failed: true,
    end: Date.now() - grace - 1,
    revision: 4,
  });
  expect(await ledger.authorized("csv")).toBe(false);
  await ledger.sync({ ...g, renewal: Date.now(), revision: 5 });
  expect((await ledger.snapshot()).remaining).toBe(2000);
  expect(await ledger.authorized("csv")).toBe(false);
  expect(await ledger.authorized("report")).toBe(false);
});
it("keeps recovery independent of the monthly operational budget", async () => {
  const ledger = newAccount();
  expect(await ledger.throttle(false, 60000)).toBe(true);
  expect(await ledger.throttle(false, 25)).toBe(false);
  expect(await ledger.throttle(true)).toBe(true);
});

it("prunes old settled receipts while keeping recent retries and unsettled work", async () => {
  const ledger = newAccount(),
    { cycle } = await ledger.snapshot();
  for (const id of ["old", "recent", "pending"]) {
    expect(await ledger.reserve(id, "order", 2, 0, cycle, null)).toBe("ok");
    if (id !== "pending") await ledger.settle(id, 2);
  }
  await runInDurableObject(ledger, async (_, state) => {
    state.storage.sql.exec(
      "UPDATE ledger SET created=0 WHERE id IN ('old','pending')",
    );
  });
  await ledger.throttle(false);
  const rows = await runInDurableObject(ledger, async (_, state) =>
    state.storage.sql.exec("SELECT id FROM ledger ORDER BY id").toArray(),
  );
  expect(rows).toEqual([{ id: "pending" }, { id: "recent" }]);
  expect(await ledger.snapshot()).toMatchObject({ reserved: 2, used: 4 });
});

it("accepts Stripe Checkout success and rejects redirects without following them", async () => {
  const fixture = { ...env, STRIPE_SECRET_KEY: "sk_test_fixture" };
  const checkout = { id: "cs_test_fixture", livemode: false };
  const request = () =>
    api(fixture, "checkout/sessions", { mode: "subscription" });
  const mock = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (url, init) => {
      // Exercise workerd's Request constructor before returning the simulated response.
      const req = new Request(url, init);
      expect(req.redirect).toBe("manual");
      expect(req.method).toBe("POST");
      expect(req.url).toBe("https://api.stripe.com/v1/checkout/sessions");
      return mock.mock.calls.length === 1
        ? Response.json(checkout)
        : Response.json(checkout, {
            status: 307,
            headers: { Location: "https://redirect.invalid/" },
          });
    });
  try {
    await expect(request()).resolves.toEqual(checkout);
    await expect(request()).rejects.toThrow("Stripe unavailable");
    expect(mock).toHaveBeenCalledTimes(2);
  } finally {
    mock.mockRestore();
  }
});

it.each([
  [100, "Pro", 2000],
  [99, "Pro", 2000],
  [100, "Team", 10000],
] as const)(
  "isolates %i Free spend at first verified %s activation",
  async (spent, plan, remaining) => {
    const ledger = newAccount(),
      { cycle } = await ledger.snapshot();
    expect(await ledger.reserve("free", "read", spent, 0, cycle, null)).toBe(
      "ok",
    );
    await ledger.settle("free", spent);
    const verified = { ...paid(), plan, firstPaidInvoice: "in_first" };
    await Promise.all([ledger.sync(verified), ledger.sync(verified)]);
    expect(await ledger.snapshot()).toMatchObject({
      remaining,
      used: 0,
      reserved: 0,
      cycle: cycle + 1,
    });
    expect(
      await ledger.reserve("free", "read", spent, 1, cycle + 1, null),
    ).toBe("duplicate");
  },
);

it("settles old jobs separately, preserves paid holds and resets only once at renewal", async () => {
  const ledger = newAccount(),
    { cycle } = await ledger.snapshot();
  expect(await ledger.reserve("free", "report", 10, 0, cycle, "job")).toBe(
    "ok",
  );
  const pro = { ...paid(), firstPaidInvoice: "in_initial" };
  await ledger.sync(pro);
  expect(await ledger.authorized("job")).toBe(true);
  expect(await ledger.snapshot()).toMatchObject({
    remaining: 2000,
    reserved: 0,
  });
  expect(await ledger.reserve("stale", "read", 1, 0, cycle, null)).toBe(
    "stale",
  );
  expect(
    await ledger.reserve("paid", "report", 10, 1, cycle + 1, "paid-job"),
  ).toBe("ok");
  await Promise.all([
    ledger.settle("free", 10),
    ledger.sync({ ...pro, plan: "Team", revision: 2 }),
  ]);
  expect(await ledger.snapshot()).toMatchObject({
    remaining: 9990,
    reserved: 10,
    used: 0,
  });
  await ledger.settle("paid", 10);
  const renewed = {
    ...pro,
    renewal: pro.end,
    revision: 3,
    start: pro.end,
    end: pro.end + 86400000,
  };
  await ledger.sync(renewed);
  expect(await ledger.snapshot()).toMatchObject({
    remaining: 2000,
    cycle: cycle + 2,
  });
  expect(await ledger.reserve("new", "read", 1, 3, cycle + 2, null)).toBe("ok");
  await ledger.settle("new", 1);
  await ledger.sync({ ...renewed, revision: 4 });
  await ledger.sync(pro);
  expect(await ledger.snapshot()).toMatchObject({
    remaining: 1999,
    cycle: cycle + 2,
  });
});
