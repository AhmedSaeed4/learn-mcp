
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { getCompanyEventsStub, VERIFIED_URL_TTL_MS } from "../../src/durable-objects/company-events";

it("keeps CompanyEvents records, verification, renewal, and deletion inside the owning company and principal", async () => {
  const company = crypto.randomUUID();
  const other = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const subscriptionId = crypto.randomUUID();
  const url = "https://webhook.stockroom.test/orders";
  const nowMs = Date.now();
  const first = getCompanyEventsStub(env, company);
  const input = {
    subscriptionId, userId, name: "order.created", argumentsJson: "{}",
    url, secret: "synthetic-test-only", nowMs, refreshBeforeMs: nowMs + 5000,
  } as const;

  expect(await first.upsertSubscription(input)).toBeTruthy();
  await first.recordUrlVerified(userId, url, nowMs);
  const sameObject = getCompanyEventsStub(env, company);
  const otherObject = getCompanyEventsStub(env, other);
  expect(await sameObject.isUrlVerified(userId, url, nowMs + 1)).toBe(true);
  expect(await sameObject.isUrlVerified(userId, url, nowMs + VERIFIED_URL_TTL_MS)).toBe(false);
  expect(await otherObject.isUrlVerified(userId, url, nowMs + 1)).toBe(false);
  expect(await sameObject.isUrlVerified("other-user", url, nowMs + 1)).toBe(false);
  expect((await sameObject.listSubscriptionsForEvent(input.name, nowMs)).map((item) => item.subscriptionId))
    .toEqual([subscriptionId]);
  expect(await sameObject.listSubscriptionsForEvent(input.name, nowMs + 5000)).toEqual([]);
  expect(await otherObject.listSubscriptionsForEvent(input.name, nowMs)).toEqual([]);
  expect(await sameObject.upsertSubscription({ ...input, nowMs: nowMs + 6000, refreshBeforeMs: nowMs + 9000 }))
    .toBeTruthy();
  expect(await sameObject.countActiveSubscriptions(nowMs + 6001)).toBe(1);
  expect(await sameObject.unsubscribe(subscriptionId, "other-user")).toBe(false);
  expect(await otherObject.unsubscribe(subscriptionId, userId)).toBe(false);
  expect(await sameObject.unsubscribe(subscriptionId, userId)).toBe(true);
  expect(await sameObject.countActiveSubscriptions(nowMs + 7000)).toBe(0);
});
