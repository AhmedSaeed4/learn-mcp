import { describe, expect, it, vi } from "vitest";
import {
  canonicalJsonStringify,
  deriveSubscriptionId,
  grantSubscriptionTtlMs,
  isValidEventCursor,
  orderCreatedPayloadSchema,
  parseEventCursor,
  salesThresholdReachedPayloadSchema,
  eventOccurrenceSchema,
  truncateUtf16Safe,
  unsubscribeEventsParamsSchema,
} from "../../src/events/types";
import { toEventOccurrence } from "../../src/events/occurrence";
import {
  checkWebhookUrlSyntax,
  dohDnsResolver,
  isPublicIp,
  parseIpv4,
  parseIpv6,
  validateWebhookUrl,
  type DnsResolver,
} from "../../src/events/webhook-security";
import {
  constantTimeEqual,
  deliverVerificationChallenge,
  deliverWebhookEvent,
  signWebhookPayload,
  validateWebhookSecret,
} from "../../src/events/webhook";
import { isThresholdCrossed } from "../../src/db/queries";
import { eventQueueMessageSchema } from "../../src/events/types";
import {
  EVENT_QUEUE_SEND_CHUNK,
  type EventQueueSender,
  sendEventQueueMessages,
} from "../../src/queues/event-messages";

const publicResolver: DnsResolver = async () => ["93.184.216.34"];

function testSecret(byte = 7, length = 32): string {
  return `whsec_${btoa(String.fromCharCode(...new Uint8Array(length).fill(byte)))}`;
}

describe("webhook URL SSRF validation", () => {
  it("accepts public https callbacks (hostname, public IP literal, explicit 443)", async () => {
    expect(
      (await validateWebhookUrl("https://hooks.example.com/events", { resolveDns: publicResolver })).ok,
    ).toBe(true);
    expect(
      (await validateWebhookUrl("https://93.184.216.34/hook", { resolveDns: publicResolver })).ok,
    ).toBe(true);
    expect(
      (await validateWebhookUrl("https://hooks.example.com:443/hook", { resolveDns: publicResolver })).ok,
    ).toBe(true);
    expect(
      (await validateWebhookUrl("https://[2606:4700:4700::1111]/hook", { resolveDns: publicResolver })).ok,
    ).toBe(true);
  });

  it("rejects non-https, credentials, and non-443 ports before any DNS lookup", async () => {
    const exploding: DnsResolver = async () => {
      throw new Error("resolver must not be called");
    };
    expect(
      await validateWebhookUrl("http://hooks.example.com/hook", { resolveDns: exploding }),
    ).toMatchObject({ ok: false, reason: "not_https" });
    expect(
      await validateWebhookUrl("https://user:pass@hooks.example.com/hook", { resolveDns: exploding }),
    ).toMatchObject({ ok: false, reason: "credentials_in_url" });
    expect(
      await validateWebhookUrl("https://hooks.example.com:8443/hook", { resolveDns: exploding }),
    ).toMatchObject({ ok: false, reason: "port_not_allowed" });
    expect(
      await validateWebhookUrl("ftp://hooks.example.com/hook", { resolveDns: exploding }),
    ).toMatchObject({ ok: false, reason: "not_https" });
    expect(
      await validateWebhookUrl("not a url", { resolveDns: exploding }),
    ).toMatchObject({ ok: false, reason: "invalid_url" });
  });

  it("rejects local and private hostnames without DNS", async () => {
    const exploding: DnsResolver = async () => {
      throw new Error("resolver must not be called");
    };
    for (const url of [
      "https://localhost/hook",
      "https://localhost./hook",
      "https://api.localhost/hook",
      "https://printer.local/hook",
      "https://metadata.internal/hook",
      "https://db.corp/hook",
      "https://router/hook",
    ]) {
      expect(
        await validateWebhookUrl(url, { resolveDns: exploding }),
        url,
      ).toMatchObject({ ok: false, reason: "hostname_blocked" });
    }
  });

  it("rejects every non-public IPv4 literal range (including cloud metadata)", async () => {
    const exploding: DnsResolver = async () => {
      throw new Error("resolver must not be called");
    };
    for (const ip of [
      "127.0.0.1",
      "127.1.2.3",
      "10.0.0.5",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.10",
      "169.254.169.254",
      "169.254.0.1",
      "0.0.0.0",
      "100.64.0.1",
      "100.127.255.254",
      "192.0.0.1",
      "192.0.2.1",
      "198.51.100.9",
      "203.0.113.9",
      "198.18.0.1",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
    ]) {
      expect(
        await validateWebhookUrl(`https://${ip}/hook`, { resolveDns: exploding }),
        ip,
      ).toMatchObject({ ok: false, reason: "non_public_ip" });
    }
    // Just outside the private ranges stays public.
    for (const ip of ["172.32.0.1", "172.15.0.1", "100.128.0.1", "100.63.0.1", "11.0.0.1"]) {
      expect(isPublicIp(ip), ip).toBe(true);
    }
  });

  it("rejects non-public IPv6 literals (loopback, ULA, link-local, mapped, compatible, 6to4, docs)", async () => {
    const exploding: DnsResolver = async () => {
      throw new Error("resolver must not be called");
    };
    for (const ip of [
      "::1",
      "::",
      "::127.0.0.1",
      "::0:0:192.168.0.1",
      "fe80::1",
      "fc00::1",
      "fd12:3456::1",
      "ff02::1",
      "::ffff:127.0.0.1",
      "::ffff:10.0.0.1",
      "::ffff:169.254.169.254",
      "2002:7f00:1::",
      "2002:c0a8:1::",
      "2002:a9fe:a9fe::",
      "2001:db8::1",
      "100::1",
      "64:ff9b::a9fe:a9fe",
    ]) {
      expect(
        await validateWebhookUrl(`https://[${ip}]/hook`, { resolveDns: exploding }),
        ip,
      ).toMatchObject({ ok: false, reason: "non_public_ip" });
    }
    expect(isPublicIp("::ffff:8.8.8.8")).toBe(true);
    expect(isPublicIp("::8.8.8.8")).toBe(true);
    expect(isPublicIp("2002:0808:0808::")).toBe(true); // 6to4 wrapping 8.8.8.8
    expect(isPublicIp("2606:4700:4700::1111")).toBe(true);
    expect(parseIpv6("::ffff:127.0.0.1")).toEqual([0, 0, 0, 0, 0, 0xffff, 0x7f00, 0x0001]);
    expect(parseIpv6("::127.0.0.1")).toEqual([0, 0, 0, 0, 0, 0, 0x7f00, 0x0001]);
    expect(parseIpv6("2001:db8::1")).toEqual([0x2001, 0xdb8, 0, 0, 0, 0, 0, 1]);
    expect(parseIpv4("999.1.1.1")).toBeNull();
    expect(parseIpv6("not-an-ip")).toBeNull();
  });

  it("fails closed on DNS answers containing any private address or lookup failure", async () => {
    expect(
      await validateWebhookUrl("https://hooks.example.com/hook", {
        resolveDns: async () => ["93.184.216.34", "192.168.0.1"],
      }),
    ).toMatchObject({ ok: false, reason: "non_public_ip" });
    expect(
      await validateWebhookUrl("https://hooks.example.com/hook", {
        resolveDns: async () => ["::ffff:127.0.0.1"],
      }),
    ).toMatchObject({ ok: false, reason: "non_public_ip" });
    expect(
      await validateWebhookUrl("https://hooks.example.com/hook", {
        resolveDns: async () => {
          throw new Error("ENOTFOUND");
        },
      }),
    ).toMatchObject({ ok: false, reason: "dns_lookup_failed" });
    expect(
      await validateWebhookUrl("https://hooks.example.com/hook", {
        resolveDns: async () => [],
      }),
    ).toMatchObject({ ok: false, reason: "dns_lookup_failed" });
  });

  it("syntax check needs no DNS (unsubscribe cleanup path)", () => {
    expect(checkWebhookUrlSyntax("https://hooks.example.com/hook")).toMatchObject({ ok: true });
    expect(checkWebhookUrlSyntax("http://hooks.example.com/hook")).toMatchObject({
      ok: false,
      reason: "not_https",
    });
    expect(checkWebhookUrlSyntax("https://127.0.0.1/hook")).toMatchObject({
      ok: false,
      reason: "non_public_ip",
    });
  });
});

describe("DNS-over-HTTPS answer filtering", () => {
  function stubDohAnswers(answers: {
    A?: Array<{ type?: number; data?: string }>;
    AAAA?: Array<{ type?: number; data?: string }>;
  }): void {
    vi.stubGlobal(
      "fetch",
      (async (input: unknown) => {
        const type = new URL(String(input)).searchParams.get("type");
        const Answer = type === "A" ? answers.A ?? [] : answers.AAAA ?? [];
        return new Response(JSON.stringify({ Answer }), { status: 200 });
      }) as unknown as typeof fetch,
    );
  }

  it("ignores CNAME records and accepts a CNAME chain with public A/AAAA answers", async () => {
    stubDohAnswers({
      A: [
        { type: 5, data: "edge.cdn.example." },
        { type: 1, data: "93.184.216.34" },
      ],
      AAAA: [
        { type: 5, data: "edge.cdn.example." },
        { type: 28, data: "2606:4700:4700::1111" },
      ],
    });
    try {
      expect(await dohDnsResolver("hooks.example.com")).toEqual([
        "93.184.216.34",
        "2606:4700:4700::1111",
      ]);
      expect(
        await validateWebhookUrl("https://hooks.example.com/events", {
          resolveDns: dohDnsResolver,
        }),
      ).toMatchObject({ ok: true });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects CNAME-only and empty answer sets (fail closed)", async () => {
    for (const answers of [
      {
        A: [{ type: 5, data: "edge.cdn.example." }],
        AAAA: [{ type: 5, data: "edge.cdn.example." }],
      },
      { A: [], AAAA: [] },
    ]) {
      stubDohAnswers(answers);
      try {
        expect(
          await validateWebhookUrl("https://hooks.example.com/events", {
            resolveDns: dohDnsResolver,
          }),
        ).toMatchObject({ ok: false, reason: "dns_lookup_failed" });
      } finally {
        vi.unstubAllGlobals();
      }
    }
  });

  it("rejects a CNAME chain that ends in a private A answer", async () => {
    stubDohAnswers({
      A: [
        { type: 5, data: "internal.example." },
        { type: 1, data: "10.0.0.5" },
      ],
    });
    try {
      expect(
        await validateWebhookUrl("https://hooks.example.com/events", {
          resolveDns: dohDnsResolver,
        }),
      ).toMatchObject({ ok: false, reason: "non_public_ip" });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("Standard Webhooks signing and secret validation", () => {
  it("validates whsec_ secrets by decoded length (24–64 bytes)", () => {
    expect(validateWebhookSecret(testSecret(1, 24)).ok).toBe(true);
    expect(validateWebhookSecret(testSecret(1, 64)).ok).toBe(true);
    expect(validateWebhookSecret(testSecret(1, 23)).ok).toBe(false);
    expect(validateWebhookSecret(testSecret(1, 65)).ok).toBe(false);
    expect(validateWebhookSecret("not-a-secret").ok).toBe(false);
    expect(validateWebhookSecret("whsec_!!!not-base64!!!").ok).toBe(false);
    expect(validateWebhookSecret(testSecret(9, 32))).toMatchObject({ ok: true });
  });

  it("signs `<id>.<timestamp>.<body>` with HMAC-SHA256 as `v1,<base64>`", async () => {
    const secret = validateWebhookSecret(testSecret(3, 32));
    if (!secret.ok) throw new Error("test secret must validate");
    const body = JSON.stringify({ eventId: "evt_1", name: "order.created" });
    const signature = await signWebhookPayload({
      secretBytes: secret.bytes,
      webhookId: "evt_1",
      timestampSec: 1700000000,
      body,
    });
    // Independently recompute the expected signature.
    const key = await crypto.subtle.importKey(
      "raw",
      secret.bytes as BufferSource,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const raw = await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(`evt_1.1700000000.${body}`),
    );
    const expected = `v1,${btoa(String.fromCharCode(...new Uint8Array(raw)))}`;
    expect(signature).toBe(expected);
    // A different body or timestamp must not verify against this signature.
    const other = await signWebhookPayload({
      secretBytes: secret.bytes,
      webhookId: "evt_1",
      timestampSec: 1700000000,
      body: `${body} `,
    });
    expect(other).not.toBe(signature);
    expect(constantTimeEqual("abc", "abc")).toBe(true);
    expect(constantTimeEqual("abc", "abd")).toBe(false);
    expect(constantTimeEqual("abc", "abcd")).toBe(false);
  });
});

describe("verification handshake and webhook delivery (injected fetch/DNS)", () => {
  const secretValue = testSecret(5, 32);
  const secretBytes = validateWebhookSecret(secretValue);
  if (!secretBytes.ok) throw new Error("test secret must validate");

  it("activates only on an exact challenge echo, with signed headers and no redirects", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (input: unknown, init?: RequestInit) => {
      seen.push({ url: String(input), init: init ?? {} });
      const body = JSON.parse(String(init?.body)) as { challenge: string };
      return new Response(JSON.stringify({ challenge: body.challenge }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const result = await deliverVerificationChallenge(
      {
        url: "https://hooks.example.com/events",
        secretBytes: secretBytes.bytes,
        subscriptionId: "sub_test123",
      },
      { fetchImpl, resolveDns: publicResolver, nowSec: () => 1700000000 },
    );
    expect(result).toMatchObject({ ok: true });
    expect(seen).toHaveLength(1);
    const init = seen[0]!.init;
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    expect(init.signal).toBeDefined();
    const headers = init.headers as Record<string, string>;
    expect(headers["webhook-id"]).toMatch(/^msg_verification_/);
    expect(headers["webhook-timestamp"]).toBe("1700000000");
    expect(headers["X-MCP-Subscription-Id"]).toBe("sub_test123");
    expect(headers["webhook-signature"]).toMatch(/^v1,/);
    expect(String(init.body)).toContain('"type":"verification"');
  });

  it("rejects wrong echoes and categorizes HTTP failures without leaking bodies", async () => {
    const wrongEcho = (async () =>
      new Response(JSON.stringify({ challenge: "nope" }), { status: 200 })) as unknown as typeof fetch;
    expect(
      await deliverVerificationChallenge(
        { url: "https://hooks.example.com/events", secretBytes: secretBytes.bytes, subscriptionId: "sub_x" },
        { fetchImpl: wrongEcho, resolveDns: publicResolver },
      ),
    ).toMatchObject({ ok: false, category: "challenge_failed", retryable: false });

    const serverError = (async () =>
      new Response("secret internals", { status: 503 })) as unknown as typeof fetch;
    const failed = await deliverWebhookEvent(
      {
        url: "https://hooks.example.com/events",
        secretBytes: secretBytes.bytes,
        subscriptionId: "sub_x",
        webhookId: "evt_9",
        body: "{}",
      },
      { fetchImpl: serverError, resolveDns: publicResolver },
    );
    expect(failed).toMatchObject({ ok: false, category: "http_5xx", retryable: true });
    expect(JSON.stringify(failed)).not.toContain("secret internals");
  });

  it("treats 410/413/3xx as permanent and timeouts as transient; private DNS never fetches", async () => {
    const respond =
      (status: number) =>
      (async () => new Response("", { status })) as unknown as typeof fetch;
    const base = {
      url: "https://hooks.example.com/events",
      secretBytes: secretBytes.bytes,
      subscriptionId: "sub_x",
      webhookId: "evt_1",
      body: "{}",
    };
    expect(
      await deliverWebhookEvent(base, { fetchImpl: respond(410), resolveDns: publicResolver }),
    ).toMatchObject({ ok: false, category: "http_410", retryable: false });
    expect(
      await deliverWebhookEvent(base, { fetchImpl: respond(413), resolveDns: publicResolver }),
    ).toMatchObject({ ok: false, category: "http_413", retryable: false });
    expect(
      await deliverWebhookEvent(base, { fetchImpl: respond(302), resolveDns: publicResolver }),
    ).toMatchObject({ ok: false, category: "http_3xx", retryable: false });
    expect(
      await deliverWebhookEvent(base, { fetchImpl: respond(429), resolveDns: publicResolver }),
    ).toMatchObject({ ok: false, category: "http_4xx", retryable: true });

    const timeoutFetch = (async () => {
      const error = new Error("timed out");
      error.name = "TimeoutError";
      throw error;
    }) as unknown as typeof fetch;
    expect(
      await deliverWebhookEvent(base, { fetchImpl: timeoutFetch, resolveDns: publicResolver }),
    ).toMatchObject({ ok: false, category: "timeout", retryable: true });

    let fetchCalled = false;
    const trackingFetch = (async () => {
      fetchCalled = true;
      return new Response("", { status: 200 });
    }) as unknown as typeof fetch;
    const blocked = await deliverWebhookEvent(
      { ...base, url: "https://hooks.example.com/events" },
      { fetchImpl: trackingFetch, resolveDns: async () => ["10.0.0.1"] },
    );
    expect(blocked).toMatchObject({ ok: false, category: "non_public_ip", retryable: false });
    expect(fetchCalled).toBe(false);
  });
});

describe("event types, payload schemas, cursors, and subscription identity", () => {
  it("keeps payloads strict: no personal-data extras, no missing fields", () => {
    const good = {
      orderId: "ORD-1",
      customerId: "CUST-1",
      customerName: "Acme",
      total: 12.5,
      currency: "USD",
      status: "pending",
      orderDate: "2026-12-09",
      itemCount: 2,
    };
    expect(orderCreatedPayloadSchema.safeParse(good).success).toBe(true);
    expect(
      orderCreatedPayloadSchema.safeParse({ ...good, phone: "555" }).success,
    ).toBe(false);
    expect(
      orderCreatedPayloadSchema.safeParse({ ...good, customerName: undefined }).success,
    ).toBe(false);
    expect(
      salesThresholdReachedPayloadSchema.safeParse({
        month: "2026-12",
        total: 100,
        threshold: 100,
        currency: "USD",
        orderId: "ORD-1",
      }).success,
    ).toBe(true);
    expect(
      eventOccurrenceSchema.safeParse({
        eventId: "evt_1",
        name: "order.created",
        timestamp: "2026-12-09T00:00:00.000Z",
        data: good,
        cursor: "42",
      }).success,
    ).toBe(true);
  });

  it("canonicalizes arguments and derives stable, key-sensitive subscription ids", async () => {
    expect(canonicalJsonStringify({ b: 1, a: { d: 4, c: 3 } })).toBe(
      canonicalJsonStringify({ a: { c: 3, d: 4 }, b: 1 }),
    );
    const base = {
      orgId: "org_1",
      userId: "user_1",
      url: "https://hooks.example.com/x",
      name: "order.created",
      arguments: {},
    };
    const id = await deriveSubscriptionId(base);
    expect(id).toMatch(/^sub_[0-9a-f]{32}$/);
    expect(await deriveSubscriptionId(base)).toBe(id);
    expect(await deriveSubscriptionId({ ...base, userId: "user_2" })).not.toBe(id);
    expect(await deriveSubscriptionId({ ...base, orgId: "org_2" })).not.toBe(id);
    expect(
      await deriveSubscriptionId({ ...base, name: "sales.threshold_reached" }),
    ).not.toBe(id);
  });

  it("parses only decimal non-negative cursors", () => {
    expect(parseEventCursor("0")).toBe(0);
    expect(parseEventCursor("123")).toBe(123);
    expect(parseEventCursor(null)).toBeNull();
    expect(parseEventCursor("-1")).toBeNull();
    expect(parseEventCursor("1.5")).toBeNull();
    expect(parseEventCursor("abc")).toBeNull();
    expect(isValidEventCursor("42")).toBe(true);
    expect(isValidEventCursor("")).toBe(false);
  });

  it("grants subscription TTLs without exceeding the request (except the floor)", () => {
    expect(grantSubscriptionTtlMs(null)).toBeNull();
    expect(grantSubscriptionTtlMs(undefined)).toBe(3_600_000);
    expect(grantSubscriptionTtlMs(60_000)).toBe(60_000);
    expect(grantSubscriptionTtlMs(5_000)).toBe(60_000);
    expect(grantSubscriptionTtlMs(365 * 24 * 60 * 60_000)).toBe(86_400_000);
  });

  it("accepts both ChatGPT and SEP-3415 unsubscribe delivery shapes", () => {
    const base = { name: "order.created", arguments: {} };
    expect(
      unsubscribeEventsParamsSchema.safeParse({
        ...base,
        delivery: { mode: "webhook", url: "https://hooks.example.com/events" },
      }).success,
    ).toBe(true);
    expect(
      unsubscribeEventsParamsSchema.safeParse({
        ...base,
        delivery: { url: "https://hooks.example.com/events" },
      }).success,
    ).toBe(true);
    expect(
      unsubscribeEventsParamsSchema.safeParse({
        ...base,
        delivery: { mode: "poll", url: "https://hooks.example.com/events" },
      }).success,
    ).toBe(false);
  });

  it("truncates customer names at code-unit boundaries without lone surrogates", () => {
    expect(truncateUtf16Safe("abc", 5)).toBe("abc");
    expect(truncateUtf16Safe("abcde", 3)).toBe("abc");
    // 499 ASCII units + one astral emoji (2 units): cap 500 keeps 499, drops the pair.
    const astralAtBoundary = `${"a".repeat(499)}\u{1F600}`;
    expect(truncateUtf16Safe(astralAtBoundary, 500)).toBe("a".repeat(499));
    // 300 emoji (600 units): cap 500 keeps exactly 250 whole emoji.
    expect(truncateUtf16Safe("\u{1F600}".repeat(300), 500)).toBe(
      "\u{1F600}".repeat(250),
    );
  });

  it("keeps an overlong stored customerName deliverable by clipping it on read", () => {
    const occurrence = toEventOccurrence({
      event_id: "evt_1",
      name: "order.created",
      data: {
        orderId: "ORD-1",
        customerId: "CUST-1",
        customerName: "x".repeat(600),
        total: 1,
        currency: "USD",
        status: "confirmed",
        orderDate: "2026-12-09",
        itemCount: 1,
      },
      seq: "1",
      created_at: "2026-12-09T00:00:00.000Z",
    });
    expect(occurrence).not.toBeNull();
    expect(occurrence!.data).toMatchObject({ customerName: "x".repeat(500) });
  });

  it("threshold crossing is `total >= threshold` (ledger decides once-per-month)", () => {
    expect(isThresholdCrossed(100, 100)).toBe(true);
    expect(isThresholdCrossed(101, 100)).toBe(true);
    expect(isThresholdCrossed(99.99, 100)).toBe(false);
    expect(isThresholdCrossed(0, 0)).toBe(true);
    expect(isThresholdCrossed(Number.NaN, 100)).toBe(false);
  });

  it("queue messages require the tenant envelope and a known event name", () => {
    const good = {
      version: 1,
      envelope: { orgId: "org_1", userId: "user_1", requestId: "req_1" },
      eventId: "evt_1",
      name: "order.created",
    };
    expect(eventQueueMessageSchema.safeParse(good).success).toBe(true);
    expect(
      eventQueueMessageSchema.safeParse({ ...good, envelope: { orgId: "org_1" } }).success,
    ).toBe(false);
    expect(
      eventQueueMessageSchema.safeParse({ ...good, name: "order.deleted" }).success,
    ).toBe(false);
    expect(
      eventQueueMessageSchema.safeParse({ ...good, version: 2 }).success,
    ).toBe(false);
  });
});

describe("EVENTS_QUEUE producer", () => {
  function makeEvent(index: number): {
    version: 1;
    envelope: { orgId: string; userId: string; requestId: string };
    eventId: string;
    name: "order.created";
  } {
    return {
      version: 1,
      envelope: { orgId: "org_1", userId: "user_1", requestId: `req_${index}` },
      eventId: `evt_${index}`,
      name: "order.created",
    };
  }

  it("sends each EventQueueMessage as its own sendBatch entry, never an array body", async () => {
    const entries: unknown[] = [];
    const batchSizes: number[] = [];
    const queue = {
      async sendBatch(batch: Iterable<{ body: unknown }>) {
        let size = 0;
        for (const item of batch) {
          entries.push(item);
          size += 1;
        }
        batchSizes.push(size);
      },
    } as unknown as EventQueueSender;

    const messages = Array.from(
      { length: EVENT_QUEUE_SEND_CHUNK * 2 + 5 },
      (_, index) => makeEvent(index),
    );
    expect(await sendEventQueueMessages(queue, messages)).toBe(messages.length);

    // Chunked at the Queues per-sendBatch limit, every entry `{ body: object }`.
    expect(batchSizes).toEqual([EVENT_QUEUE_SEND_CHUNK, EVENT_QUEUE_SEND_CHUNK, 5]);
    expect(entries).toHaveLength(messages.length);
    for (const entry of entries as Array<{ body: unknown }>) {
      expect(Array.isArray(entry.body)).toBe(false);
      // Same first check handleEventsQueueBatch runs: no malformed drops.
      expect(eventQueueMessageSchema.safeParse(entry.body).success).toBe(true);
    }
  });

  it("does nothing (and opens no batch) for an empty message list", async () => {
    let calls = 0;
    const queue = {
      async sendBatch() {
        calls += 1;
      },
    } as unknown as EventQueueSender;
    expect(await sendEventQueueMessages(queue, [])).toBe(0);
    expect(calls).toBe(0);
  });
});
