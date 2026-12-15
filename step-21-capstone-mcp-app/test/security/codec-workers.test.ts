import type { ServerContext } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  ConfirmationConfigError,
  argsHashFor,
  canonicalStringify,
  confirmationBind,
  createConfirmationCodec,
  declaresElicitation,
  getRequestStateCodec,
  type ConfirmationPayload,
} from "../../src/security/confirmations";

/**
 * Step 18 codec proofs in the Workers runtime (tenancy-unit config): the
 * HMAC confirmation codec, its org/user/client/method binding, expiry and
 * tamper refusal, canonical args hashing, elicitation-capability detection,
 * and the env-secret wiring. Pure scope/audit proofs live in `unit.test.ts`.
 */

const TEST_SECRET = "codec-workers-test-secret-at-least-32-chars";

interface FakeCtxOptions {
  clientId?: string;
  orgId?: string;
  userId?: string;
  membershipId?: string;
  method?: string;
}

function fakeCtx(options: FakeCtxOptions = {}): ServerContext {
  return {
    mcpReq: { method: options.method ?? "tools/call" },
    http: {
      authInfo: {
        clientId: options.clientId ?? "client-a",
        extra: {
          props: {
            tenant: {
              orgId: options.orgId ?? "org-1",
              userId: options.userId ?? "user-1",
              membershipId: options.membershipId ?? "mem-1",
            },
          },
        },
      },
    },
  } as unknown as ServerContext;
}

const basePayload: ConfirmationPayload = {
  v: 1,
  tool: "remove_member",
  orgId: "org-1",
  userId: "user-1",
  callerMembershipId: "mem-1",
  argsHash: "a".repeat(64),
  jti: "0f8fad5b-d9cb-469f-a165-70867728950e",
};

describe("confirmation codec (createRequestStateCodec wiring)", () => {
  it("round-trips a sealed payload under the same bound context", async () => {
    const codec = createConfirmationCodec(TEST_SECRET);
    const ctx = fakeCtx();
    const sealed = await codec.mint(basePayload, ctx);
    expect(sealed.startsWith("v1.")).toBe(true);
    const decoded = await codec.verify(sealed, ctx);
    expect(decoded).toEqual(basePayload);
  });

  it("rejects a tampered state", async () => {
    const codec = createConfirmationCodec(TEST_SECRET);
    const ctx = fakeCtx();
    const sealed = await codec.mint(basePayload, ctx);
    const tampered = sealed.slice(0, -2) + (sealed.endsWith("AA") ? "BB" : "AA");
    await expect(codec.verify(tampered, ctx)).rejects.toThrow();
  });

  it("rejects an expired state", async () => {
    const { createRequestStateCodec } = await import(
      "@modelcontextprotocol/server"
    );
    const expiredCodec = createRequestStateCodec<ConfirmationPayload>({
      key: TEST_SECRET,
      ttlSeconds: -1,
      bind: confirmationBind,
    });
    const ctx = fakeCtx();
    const sealed = await expiredCodec.mint(basePayload, ctx);
    await expect(expiredCodec.verify(sealed, ctx)).rejects.toThrow(/expired/);
  });

  it("rejects replay under a different client, company, user or method (bind)", async () => {
    const codec = createConfirmationCodec(TEST_SECRET);
    const sealed = await codec.mint(basePayload, fakeCtx());
    await expect(
      codec.verify(sealed, fakeCtx({ clientId: "client-b" })),
    ).rejects.toThrow(/bind/);
    await expect(codec.verify(sealed, fakeCtx({ orgId: "org-2" }))).rejects.toThrow(
      /bind/,
    );
    await expect(
      codec.verify(sealed, fakeCtx({ userId: "user-2" })),
    ).rejects.toThrow(/bind/);
    await expect(
      codec.verify(sealed, fakeCtx({ membershipId: "mem-2" })),
    ).rejects.toThrow(/bind/);
    await expect(
      codec.verify(sealed, fakeCtx({ method: "resources/read" })),
    ).rejects.toThrow(/bind/);
  });

  it("refuses secrets shorter than 32 bytes at construction", () => {
    expect(() => createConfirmationCodec("too-short")).toThrow(
      ConfirmationConfigError,
    );
  });

  it("builds the codec from the REQUEST_STATE_HMAC_SECRET binding", async () => {
    // The tenancy-unit + main Vitest configs bind a test-only secret; the
    // same secret must mint/verify in the workers runtime.
    const secret = env.REQUEST_STATE_HMAC_SECRET;
    expect(secret && secret.length >= 32).toBe(true);
    const codec = getRequestStateCodec();
    const ctx = fakeCtx();
    const sealed = await codec.mint(basePayload, ctx);
    await expect(codec.verify(sealed, ctx)).resolves.toEqual(basePayload);
  });
});

describe("args binding", () => {
  it("canonicalises object key order but not array order", async () => {
    const a = await argsHashFor({ b: 1, a: { d: 4, c: 3 }, list: [1, 2] });
    const b = await argsHashFor({ list: [1, 2], a: { c: 3, d: 4 }, b: 1 });
    const c = await argsHashFor({ list: [2, 1], a: { c: 3, d: 4 }, b: 1 });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(canonicalStringify({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
  });
});

describe("elicitation capability detection", () => {
  const CAPS_KEY = "io.modelcontextprotocol/clientCapabilities";

  function ctxWith(
    envelope: Record<string, unknown> | undefined,
    meta?: Record<string, unknown>,
  ): ServerContext {
    return { mcpReq: { envelope, _meta: meta } } as unknown as ServerContext;
  }

  it("accepts modern-envelope clients declaring elicitation", () => {
    expect(
      declaresElicitation(ctxWith({ [CAPS_KEY]: { elicitation: { form: {} } } })),
    ).toBe(true);
  });

  it("refuses modern clients without elicitation", () => {
    expect(declaresElicitation(ctxWith({ [CAPS_KEY]: {} }))).toBe(false);
    expect(declaresElicitation(ctxWith({}))).toBe(false);
  });

  it("refuses legacy rounds even when _meta declares elicitation (two-call path)", () => {
    expect(
      declaresElicitation(
        ctxWith(undefined, { [CAPS_KEY]: { elicitation: { form: {} } } }),
      ),
    ).toBe(false);
  });
});
